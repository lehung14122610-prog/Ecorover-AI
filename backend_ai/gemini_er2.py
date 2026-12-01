"""
EcoRover AI — Bộ não thị giác Gemini Robotics-ER 2 (SDK google-genai)
- Hỗ trợ 2 chế độ Gemini Robotics-ER 2 trên Google AI Studio (v1beta):
  1. ER2_SNAPSHOT: `gemini-robotics-er-2-preview` (thinking_level="MEDIUM"),
     ép trả JSON chuẩn {found, target_type, confidence, box_2d, suggested_action, reason},
     có rate limiter (AI_MIN_INTERVAL_SEC) và chặn trần lượt gọi (MAX_AI_CALLS_PER_SESSION).
  2. ER2_LIVE: `gemini-robotics-er-2-streaming-preview` (Live Session `bidiGenerateContent`),
     truyền khung hình liên tục qua `send_realtime_input` và điều khiển trực tiếp
     qua Function Calling (behavior=BLOCKING).
- Tự nhận diện/fallback khi ở chế độ thuần Vertex AI (không hỗ trợ Live API):
  báo nhẹ cần khóa AI Studio và giữ an toàn ở ER2_SNAPSHOT.
"""
from __future__ import annotations

import asyncio
from collections import deque
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import time
from typing import Any, Awaitable, Callable

import cv2
import httpx
import numpy as np
from google import genai
from google.genai import types

try:
    from zoneinfo import ZoneInfo
except Exception:  # pragma: no cover - fallback khi hệ thống thiếu tzdata
    ZoneInfo = None  # type: ignore[assignment]

SNAPSHOT_MODEL = "gemini-robotics-er-2-preview"
LIVE_MODEL = "gemini-robotics-er-2-streaming-preview"

DEFAULT_KEY_RPM = 5
DEFAULT_KEY_RPD = 20
RPM_WINDOW_SEC = 60.0
KEY_429_COOLDOWN_SEC = 62.0

VALID_ACTIONS = {"F", "B", "L", "R", "S", "G", "D", "SCAN"}


def mask_api_key(raw_key: str) -> str:
    """Che kín API key khi log hoặc hiển thị trạng thái (tuyệt đối không lộ key gốc)."""
    key = (raw_key or "").strip()
    if not key:
        return ""
    if len(key) <= 10:
        return key[:2] + "•" * max(4, len(key) - 4) + key[-2:]
    return f"{key[:6]}••••••{key[-4:]}"


def key_fingerprint(raw_key: str) -> str:
    """Tạo ID rút gọn bằng SHA-256 (12 ký tự hex) đồng bộ với Cloudflare Worker."""
    return hashlib.sha256((raw_key or "").strip().encode("utf-8")).hexdigest()[:12]


def parse_api_keys_input(raw_keys: str | list[str] | tuple[str, ...] | None) -> list[str]:
    """Tách danh sách key (phân cách bằng dấu phẩy, chấm phẩy hoặc xuống dòng) và khử trùng."""
    if not raw_keys:
        return []
    if isinstance(raw_keys, (list, tuple)):
        parts = [str(item) for item in raw_keys]
    else:
        parts = re.split(r"[\r\n,;]+", str(raw_keys))
    seen: set[str] = set()
    result: list[str] = []
    for part in parts:
        cleaned = part.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    return result


def get_pacific_day_key(now_wall: float | None = None) -> str:
    """Ngày reset quota miễn phí Google AI Studio theo múi giờ Pacific Time (America/Los_Angeles)."""
    ts = time.time() if now_wall is None else float(now_wall)
    if ZoneInfo is not None:
        try:
            return datetime.fromtimestamp(ts, tz=ZoneInfo("America/Los_Angeles")).strftime("%Y-%m-%d")
        except Exception:
            pass
    # Fallback PST UTC-8
    return datetime.fromtimestamp(ts, tz=timezone(timedelta(hours=-8))).strftime("%Y-%m-%d")


def is_rate_limit_error(err_str: str) -> bool:
    low = (err_str or "").lower()
    return (
        "429" in err_str
        or "resource_exhausted" in low
        or "quota" in low
        or "rate limit" in low
        or "too many requests" in low
    )


def is_invalid_key_error(err_str: str) -> bool:
    low = (err_str or "").lower()
    return (
        "api_key_invalid" in low
        or "api key not valid" in low
        or "permission_denied" in low
        or "unauthenticated" in low
    )


def detect_provider(api_key: str, configured_provider: str = "AUTO") -> str:
    """
    Xác định provider cho google-genai:
    - Khóa Google AI Studio thế hệ mới cũng có tiền tố 'AQ.' (bên cạnh 'AIza'),
      nên ở chế độ AUTO ưu tiên kết nối AI_STUDIO (v1beta, hỗ trợ cả Snapshot & Live),
      và tự động dự phòng sang VERTEX nếu khóa chỉ dành riêng cho Vertex AI.
    """
    mode = (configured_provider or "AUTO").strip().upper()
    if mode in {"VERTEX", "VERTEXAI"}:
        return "VERTEX"
    if mode in {"AI_STUDIO", "GEMINI_API", "STUDIO"}:
        return "AI_STUDIO"
    key = (api_key or "").strip()
    if not key:
        return "NONE"
    return "AI_STUDIO"


def create_genai_client(api_key: str, configured_provider: str = "AUTO") -> tuple[genai.Client | None, str]:
    key = (api_key or "").strip()
    provider = detect_provider(key, configured_provider)
    if not key:
        return None, "NONE"
    if provider == "VERTEX":
        return genai.Client(vertexai=True, api_key=key), "VERTEX"
    return (
        genai.Client(
            vertexai=False,
            api_key=key,
            http_options=types.HttpOptions(api_version="v1beta"),
        ),
        "AI_STUDIO",
    )


def compute_box_metrics(box_2d: list[int] | tuple[int, ...]) -> dict[str, Any]:
    """Chuẩn hóa box_2d [ymin, xmin, ymax, xmax] thang 0..1000 & tính vùng ngang 35%-65%."""
    if not isinstance(box_2d, (list, tuple)) or len(box_2d) != 4:
        return {
            "box_2d": [0, 0, 0, 0],
            "x_center_norm": 0.5,
            "y_center_norm": 0.5,
            "ymax_norm": 0.0,
            "zone": "NONE",
        }
    ymin, xmin, ymax, xmax = [max(0, min(1000, int(round(float(v))))) for v in box_2d]
    if ymax < ymin:
        ymin, ymax = ymax, ymin
    if xmax < xmin:
        xmin, xmax = xmax, xmin

    if ymax == 0 and xmax == 0:
        return {
            "box_2d": [0, 0, 0, 0],
            "x_center_norm": 0.5,
            "y_center_norm": 0.5,
            "ymax_norm": 0.0,
            "zone": "NONE",
        }

    x_center = ((xmin + xmax) / 2.0) / 1000.0
    y_center = ((ymin + ymax) / 2.0) / 1000.0
    ymax_norm = ymax / 1000.0

    if x_center < 0.35:
        zone = "LEFT"
    elif x_center > 0.65:
        zone = "RIGHT"
    else:
        zone = "CENTER"

    return {
        "box_2d": [ymin, xmin, ymax, xmax],
        "x_center_norm": round(x_center, 4),
        "y_center_norm": round(y_center, 4),
        "ymax_norm": round(ymax_norm, 4),
        "zone": zone,
    }


def action_from_box(found: bool, box_2d: list[int], grab_ymax_threshold: float = 0.82) -> str:
    if not found:
        return "SCAN"
    m = compute_box_metrics(box_2d)
    if m["zone"] == "LEFT":
        return "L"
    if m["zone"] == "RIGHT":
        return "R"
    if m["ymax_norm"] >= grab_ymax_threshold:
        return "G"
    return "F"


def parse_er2_json(raw_text: str) -> dict[str, Any]:
    """Giải mã an toàn phản hồi JSON từ Gemini Robotics-ER 2."""
    text = (raw_text or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)

    data: dict[str, Any] = {}
    try:
        parsed = json.loads(text)
        if isinstance(parsed, list) and parsed and isinstance(parsed[0], dict):
            data = parsed[0]
        elif isinstance(parsed, dict):
            data = parsed
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", text, flags=re.DOTALL)
        if match:
            data = json.loads(match.group(0))
        else:
            raise

    found = bool(data.get("found", False))
    target_type = str(data.get("target_type") or ("plastic_bottle" if found else "none")).strip().lower()
    conf_raw = float(data.get("confidence", 0.9 if found else 0.0) or 0.0)
    confidence = round(max(0.0, min(1.0, conf_raw)), 3)

    raw_box = data.get("box_2d") if found else [0, 0, 0, 0]
    metrics = compute_box_metrics(raw_box if isinstance(raw_box, (list, tuple)) else [0, 0, 0, 0])

    suggested = str(data.get("suggested_action") or "").strip().upper()
    if suggested not in VALID_ACTIONS:
        suggested = action_from_box(found, metrics["box_2d"])

    reason = str(data.get("reason") or ("Đã phát hiện mục tiêu" if found else "Không thấy rác tái chế trong khung hình")).strip()

    return {
        "found": found,
        "target_type": target_type,
        "confidence": confidence,
        "box_2d": metrics["box_2d"],
        "suggested_action": suggested,
        "reason": reason,
        "x_center_norm": metrics["x_center_norm"],
        "ymax_norm": metrics["ymax_norm"],
        "zone": metrics["zone"],
    }


def build_live_function_declarations() -> list[dict[str, Any]]:
    """Danh sách mô tả Function Calling (BLOCKING) dạng dict để kiểm tra/serialize."""
    return [
        {
            "name": "move_rover",
            "description": "Điều khiển xe EcoRover di chuyển (F=Tiến, B=Lùi, L=Trái, R=Phải, S=Dừng).",
            "behavior": "BLOCKING",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "direction": {
                        "type": "STRING",
                        "enum": ["F", "B", "L", "R", "S"],
                    }
                },
                "required": ["direction"],
            },
        },
        {
            "name": "operate_claw",
            "description": "Điều khiển tay đòn và ngàm kẹp MG90S (G=Hạ và kẹp rác, D=Mở ngàm thả rác).",
            "behavior": "BLOCKING",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "action": {
                        "type": "STRING",
                        "enum": ["G", "D"],
                    }
                },
                "required": ["action"],
            },
        },
        {
            "name": "set_camera_neck",
            "description": "Xoay góc cổ camera SG90 từ 10 đến 170 độ (20=Trái, 90=Giữa, 160=Phải).",
            "behavior": "BLOCKING",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "angle": {
                        "type": "INTEGER",
                    }
                },
                "required": ["angle"],
            },
        },
        {
            "name": "report_vision_target",
            "description": "Báo cáo tọa độ mục tiêu (chai nhựa hoặc trạm ArUco ID=0) lên HUD Buồng lái.",
            "behavior": "BLOCKING",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "found": {"type": "BOOLEAN"},
                    "target_type": {"type": "STRING"},
                    "ymin": {"type": "INTEGER"},
                    "xmin": {"type": "INTEGER"},
                    "ymax": {"type": "INTEGER"},
                    "xmax": {"type": "INTEGER"},
                    "note": {"type": "STRING"},
                },
                "required": ["found", "target_type"],
            },
        },
    ]


def build_live_sdk_tools() -> list[types.Tool]:
    """Tạo danh sách types.Tool chuẩn SDK google-genai với behavior=BLOCKING."""
    return [
        types.Tool(
            function_declarations=[
                types.FunctionDeclaration(
                    name="move_rover",
                    description="Điều khiển xe EcoRover di chuyển (F=Tiến, B=Lùi, L=Trái, R=Phải, S=Dừng).",
                    behavior=types.Behavior.BLOCKING,
                    parameters=types.Schema(
                        type=types.Type.OBJECT,
                        properties={
                            "direction": types.Schema(
                                type=types.Type.STRING,
                                enum=["F", "B", "L", "R", "S"],
                            )
                        },
                        required=["direction"],
                    ),
                ),
                types.FunctionDeclaration(
                    name="operate_claw",
                    description="Điều khiển tay đòn và ngàm kẹp MG90S (G=Kẹp rác, D=Mở ngàm thả rác).",
                    behavior=types.Behavior.BLOCKING,
                    parameters=types.Schema(
                        type=types.Type.OBJECT,
                        properties={
                            "action": types.Schema(
                                type=types.Type.STRING,
                                enum=["G", "D"],
                            )
                        },
                        required=["action"],
                    ),
                ),
                types.FunctionDeclaration(
                    name="set_camera_neck",
                    description="Xoay góc cổ camera SG90 từ 10 đến 170 độ (20=Trái, 90=Giữa, 160=Phải).",
                    behavior=types.Behavior.BLOCKING,
                    parameters=types.Schema(
                        type=types.Type.OBJECT,
                        properties={
                            "angle": types.Schema(type=types.Type.INTEGER),
                        },
                        required=["angle"],
                    ),
                ),
                types.FunctionDeclaration(
                    name="report_vision_target",
                    description="Cập nhật tọa độ mục tiêu (box_2d thang 0..1000) lên HUD Buồng lái.",
                    behavior=types.Behavior.BLOCKING,
                    parameters=types.Schema(
                        type=types.Type.OBJECT,
                        properties={
                            "found": types.Schema(type=types.Type.BOOLEAN),
                            "target_type": types.Schema(type=types.Type.STRING),
                            "ymin": types.Schema(type=types.Type.INTEGER),
                            "xmin": types.Schema(type=types.Type.INTEGER),
                            "ymax": types.Schema(type=types.Type.INTEGER),
                            "xmax": types.Schema(type=types.Type.INTEGER),
                            "note": types.Schema(type=types.Type.STRING),
                        },
                        required=["found", "target_type"],
                    ),
                ),
            ]
        )
    ]


class GeminiER2LiveSession:
    """
    Phiên Live API thời gian thực (`gemini-robotics-er-2-streaming-preview`):
    - Mở kết nối WebSocket 2 chiều tới Google AI Studio (`client.aio.live.connect`).
    - Đẩy khung hình camera định kỳ qua `send_realtime_input(video=...)`.
    - Tiếp nhận lời nhắc/lệnh tự nhiên bất kỳ lúc nào qua `send_prompt(...)`.
    - Thực thi Function Calling (BLOCKING) trả tool_response về phiên Live.
    """

    def __init__(
        self,
        client: genai.Client,
        tool_executor: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]],
        on_event: Callable[[dict[str, Any]], Awaitable[None] | None] | None = None,
        frame_interval_sec: float = 1.4,
    ) -> None:
        self.client = client
        self.tool_executor = tool_executor
        self.on_event = on_event
        self.frame_interval_sec = max(0.6, float(frame_interval_sec))

        self.active: bool = False
        self.status: str = "IDLE"  # IDLE | CONNECTING | STREAMING | ERROR | STOPPED
        self.model: str = LIVE_MODEL
        self.frames_sent: int = 0
        self.tool_calls_count: int = 0
        self.last_model_text: str = ""
        self.last_error: str | None = None
        self.started_at: float | None = None
        self.events: deque[dict[str, Any]] = deque(maxlen=25)

        self._session: Any = None
        self._task: asyncio.Task | None = None
        self._frame_provider: Callable[[], np.ndarray] | None = None
        self._stop_event = asyncio.Event()
        self._send_lock = asyncio.Lock()

    def _record_event(self, kind: str, message: str, extra: dict[str, Any] | None = None) -> dict[str, Any]:
        ev = {"ts": time.time(), "kind": kind, "message": message}
        if extra:
            ev.update(extra)
        self.events.appendleft(ev)
        return ev

    async def _emit(self, payload: dict[str, Any]) -> None:
        if self.on_event:
            res = self.on_event(payload)
            if asyncio.iscoroutine(res):
                await res

    @staticmethod
    def build_system_instruction(user_prompt: str = "") -> str:
        extra = f"\nƯu tiên từ người điều khiển: {user_prompt.strip()}" if user_prompt.strip() else ""
        return (
            "Bạn là bộ não điều khiển trực tiếp của xe robot EcoRover AI (Trường THCS Lương Thế Vinh).\n"
            "Nhiệm vụ theo luồng video góc nhìn thứ nhất:\n"
            "1. Dùng `set_camera_neck` (20/90/160) hoặc `move_rover` (L/R/F/S) để tìm và căn chai nhựa/rác tái chế vào vùng giữa 35%-65%.\n"
            "2. Gọi `report_vision_target` để vẽ khung theo dõi mục tiêu trên màn hình HUD.\n"
            "3. Khi vật thể nằm giữa và đủ gần (ymax >= 820), gọi `move_rover('S')` rồi `operate_claw('G')` để kẹp.\n"
            "4. Khi đang kẹp rác, tìm trạm ArUco ID=0, tiến tới gần rồi gọi `operate_claw('D')` để thả.\n"
            "Luôn trả lời ngắn gọn bằng tiếng Việt và gọi tool dứt khoát từng bước."
            f"{extra}"
        )

    async def start(
        self,
        frame_provider: Callable[[], np.ndarray],
        user_prompt: str = "",
    ) -> dict[str, Any]:
        if self.active and self._task and not self._task.done():
            return self.get_state()

        self._frame_provider = frame_provider
        self._stop_event = asyncio.Event()
        self.status = "CONNECTING"
        self.active = True
        self.last_error = None
        self.started_at = time.time()
        self.frames_sent = 0
        self.tool_calls_count = 0
        self._record_event("status", "Đang mở Gemini Robotics-ER 2 Live Session...")

        self._task = asyncio.create_task(self._session_loop(user_prompt))
        await asyncio.sleep(0.05)
        return self.get_state()

    async def _session_loop(self, user_prompt: str) -> None:
        config = types.LiveConnectConfig(
            response_modalities=["TEXT"],
            temperature=0.2,
            system_instruction=types.Content(
                role="system",
                parts=[types.Part(text=self.build_system_instruction(user_prompt))],
            ),
            tools=build_live_sdk_tools(),
        )

        try:
            async with self.client.aio.live.connect(model=self.model, config=config) as session:
                self._session = session
                self.status = "STREAMING"
                self._record_event("connected", f"Đã kết nối Live Session ({self.model})")
                await self._emit({"type": "live_connected"})

                # Gửi lời nhắc khởi động nhẹ để model bắt đầu quan sát luồng video
                async with self._send_lock:
                    await session.send_client_content(
                        turns=types.Content(
                            role="user",
                            parts=[
                                types.Part(
                                    text=(
                                        user_prompt.strip()
                                        or "Bắt đầu quan sát luồng camera và điều khiển EcoRover tìm rác tái chế."
                                    )
                                )
                            ],
                        ),
                        turn_complete=True,
                    )

                sender_task = asyncio.create_task(self._video_sender_loop(session))
                receiver_task = asyncio.create_task(self._receiver_loop(session))
                try:
                    done, pending = await asyncio.wait(
                        {sender_task, receiver_task},
                        return_when=asyncio.FIRST_EXCEPTION,
                    )
                    for d in done:
                        exc = d.exception()
                        if exc and not isinstance(exc, asyncio.CancelledError):
                            # Nếu đóng kết nối bình thường (code 1000) khi đã yêu cầu dừng thì bỏ qua
                            if self._stop_event.is_set() and "1000" in str(exc):
                                continue
                            raise exc
                finally:
                    for t in (sender_task, receiver_task):
                        if not t.done():
                            t.cancel()
                    await asyncio.gather(sender_task, receiver_task, return_exceptions=True)
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            self.status = "ERROR"
            self.last_error = str(exc)
            self._record_event("error", f"Live Session lỗi: {str(exc)[:180]}")
            await self._emit({"type": "live_error", "error": self.last_error})
        finally:
            self._session = None
            self.active = False
            if self.status not in ("ERROR",):
                self.status = "STOPPED"
            self._record_event("stopped", "Đã đóng Gemini Live Session")
            await self._emit({"type": "live_stopped"})

    async def _video_sender_loop(self, session: Any) -> None:
        while not self._stop_event.is_set() and self.active:
            if self._frame_provider is not None:
                frame = self._frame_provider()
                jpeg_bytes = GeminiER2Engine.encode_frame_jpeg(frame, width=480, height=360, quality=70)
                async with self._send_lock:
                    await session.send_realtime_input(
                        video=types.Blob(data=jpeg_bytes, mime_type="image/jpeg")
                    )
                self.frames_sent += 1
                await self._emit({"type": "live_frame_sent", "frames_sent": self.frames_sent})
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=self.frame_interval_sec)
            except asyncio.TimeoutError:
                continue

    async def _receiver_loop(self, session: Any) -> None:
        while not self._stop_event.is_set() and self.active:
            async for msg in session.receive():
                if self._stop_event.is_set():
                    break

                if msg.tool_call and msg.tool_call.function_calls:
                    responses: list[types.FunctionResponse] = []
                    for fc in msg.tool_call.function_calls:
                        self.tool_calls_count += 1
                        args = dict(fc.args or {})
                        result = await self.tool_executor(fc.name, args)
                        self._record_event(
                            "tool_call",
                            f"{fc.name}({json.dumps(args, ensure_ascii=False)}) -> {result.get('reply', 'OK')}",
                        )
                        responses.append(
                            types.FunctionResponse(
                                id=fc.id,
                                name=fc.name,
                                response=result,
                            )
                        )
                    async with self._send_lock:
                        await session.send_tool_response(function_responses=responses)
                    await self._emit({"type": "live_tool_call"})

                if msg.server_content and msg.server_content.model_turn:
                    chunks = [p.text for p in msg.server_content.model_turn.parts if getattr(p, "text", None)]
                    if chunks:
                        text_msg = "".join(chunks).strip()
                        if text_msg:
                            self.last_model_text = text_msg[:300]
                            self._record_event("model_text", self.last_model_text)
                            await self._emit({"type": "live_text", "text": self.last_model_text})

                if msg.go_away:
                    self._record_event("go_away", "Máy chủ Google yêu cầu làm mới phiên Live.")

            await asyncio.sleep(0.05)

    async def send_prompt(self, text: str) -> bool:
        cleaned = (text or "").strip()
        if not cleaned or not self.active or self._session is None:
            return False
        async with self._send_lock:
            await self._session.send_client_content(
                turns=types.Content(role="user", parts=[types.Part(text=cleaned)]),
                turn_complete=True,
            )
        self._record_event("user_prompt", cleaned)
        await self._emit({"type": "live_prompt", "text": cleaned})
        return True

    async def stop(self) -> dict[str, Any]:
        self._stop_event.set()
        self.active = False
        if self._task and not self._task.done():
            try:
                await asyncio.wait_for(self._task, timeout=0.8)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                if not self._task.done():
                    self._task.cancel()
                    try:
                        await self._task
                    except asyncio.CancelledError:
                        pass
        self._task = None
        self._session = None
        if self.status not in ("ERROR",):
            self.status = "STOPPED"
        return self.get_state()

    def get_state(self) -> dict[str, Any]:
        return {
            "active": self.active,
            "status": self.status,
            "model": self.model,
            "frames_sent": self.frames_sent,
            "tool_calls_count": self.tool_calls_count,
            "last_model_text": self.last_model_text,
            "last_error": self.last_error,
            "started_at": self.started_at,
            "recent_events": list(self.events)[:10],
        }


class LocalKeyRotationPool:
    """
    Bể xoay key Google AI Studio cục bộ (dàn trải đều RPD -> RPM -> LRU):
    - Mỗi key mặc định giới hạn 5 RPM (cửa sổ trượt 60s) & 20 RPD (reset theo ngày Pacific Time).
    - Nếu không cấu hình Cloudflare Worker Pool hoặc Worker trống/mất mạng, Backend AI
      dùng trực tiếp bể cục bộ từ `GEMINI_API_KEYS` / `GEMINI_API_KEY`.
    """

    def __init__(
        self,
        keys: list[str] | None = None,
        rpm_limit: int = DEFAULT_KEY_RPM,
        rpd_limit: int = DEFAULT_KEY_RPD,
        enforce_limits: bool = True,
    ) -> None:
        self.default_rpm = max(1, int(rpm_limit))
        self.default_rpd = max(1, int(rpd_limit))
        self.enforce_limits = bool(enforce_limits)
        self._entries: list[dict[str, Any]] = []
        self._seq_counter: int = 0
        self.set_keys(keys or [])

    def set_keys(self, keys: list[str]) -> None:
        cleaned = parse_api_keys_input(keys)
        today = get_pacific_day_key()
        self._entries = []
        for idx, raw_key in enumerate(cleaned):
            self._entries.append(
                {
                    "key_id": key_fingerprint(raw_key),
                    "label": f"Local Key #{idx + 1}",
                    "masked_key": mask_api_key(raw_key),
                    "_raw_key": raw_key,
                    "rpm_limit": self.default_rpm,
                    "rpd_limit": self.default_rpd,
                    "rpm_timestamps": deque(),
                    "rpd_day": today,
                    "rpd_used": 0,
                    "last_used_seq": 0,
                    "cooldown_until": 0.0,
                    "disabled": False,
                    "last_error": None,
                }
            )

    def has_any_key(self) -> bool:
        return len(self._entries) > 0

    def total_keys(self) -> int:
        return len(self._entries)

    def total_rpd_capacity(self) -> int:
        return sum(e["rpd_limit"] for e in self._entries if not e["disabled"])

    def reset(self) -> None:
        today = get_pacific_day_key()
        for e in self._entries:
            e["rpm_timestamps"].clear()
            e["rpd_day"] = today
            e["rpd_used"] = 0
            e["cooldown_until"] = 0.0
            e["disabled"] = False
            e["last_error"] = None

    def export_rpd_state(self) -> dict[str, int]:
        today = get_pacific_day_key()
        out: dict[str, int] = {}
        for e in self._entries:
            if e["rpd_day"] == today and int(e["rpd_used"]) > 0:
                out[str(e["key_id"])] = int(e["rpd_used"])
        return out

    def restore_rpd_state(self, day_key: str, rpd_map: dict[str, Any]) -> None:
        today = get_pacific_day_key()
        if day_key != today or not isinstance(rpd_map, dict):
            return
        for e in self._entries:
            saved = rpd_map.get(str(e["key_id"]))
            if saved is not None:
                e["rpd_day"] = today
                e["rpd_used"] = max(0, int(saved))

    def _refresh_entry(self, entry: dict[str, Any], now_mono: float, day_key: str) -> None:
        if entry["rpd_day"] != day_key:
            entry["rpd_day"] = day_key
            entry["rpd_used"] = 0
            entry["last_error"] = None
        cutoff = now_mono - RPM_WINDOW_SEC
        dq: deque[float] = entry["rpm_timestamps"]
        while dq and dq[0] <= cutoff:
            dq.popleft()
        if entry["cooldown_until"] > 0 and now_mono >= entry["cooldown_until"]:
            entry["cooldown_until"] = 0.0

    def _ranked_candidates(
        self,
        now_mono: float,
        day_key: str,
        exclude_key_ids: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        excluded = exclude_key_ids or set()
        candidates: list[tuple[tuple[float, float, int, int], dict[str, Any]]] = []
        for idx, entry in enumerate(self._entries):
            self._refresh_entry(entry, now_mono, day_key)
            if entry["disabled"] or entry["key_id"] in excluded:
                continue
            if entry["cooldown_until"] > now_mono:
                continue
            rpm_used = len(entry["rpm_timestamps"])
            rpd_used = int(entry["rpd_used"])
            if self.enforce_limits:
                if rpd_used >= entry["rpd_limit"] or rpm_used >= entry["rpm_limit"]:
                    continue
            rpd_ratio = rpd_used / max(1, entry["rpd_limit"])
            rpm_ratio = rpm_used / max(1, entry["rpm_limit"])
            sort_key = (rpd_ratio, rpm_ratio, int(entry["last_used_seq"]), idx)
            candidates.append((sort_key, entry))
        candidates.sort(key=lambda item: item[0])
        return [item[1] for item in candidates]

    def lease(
        self,
        exclude_key_ids: set[str] | None = None,
        now_mono: float | None = None,
        now_wall: float | None = None,
    ) -> dict[str, Any]:
        if not self._entries:
            return {
                "ok": False,
                "error_code": "MISSING_API_KEY",
                "error": "Không có khóa Google AI Studio cục bộ.",
                "pool_summary": self.get_summary(now_mono=now_mono, now_wall=now_wall),
            }

        mono = time.monotonic() if now_mono is None else float(now_mono)
        day_key = get_pacific_day_key(now_wall)
        ranked = self._ranked_candidates(mono, day_key, exclude_key_ids=exclude_key_ids)

        if ranked:
            chosen = ranked[0]
            self._seq_counter += 1
            chosen["rpm_timestamps"].append(mono)
            chosen["rpd_used"] += 1
            chosen["last_used_seq"] = self._seq_counter
            summary = self.get_summary(now_mono=mono, now_wall=now_wall)
            return {
                "ok": True,
                "source": "LOCAL_POOL",
                "key_id": chosen["key_id"],
                "label": chosen["label"],
                "masked_key": chosen["masked_key"],
                "api_key": chosen["_raw_key"],
                "rpm_used": len(chosen["rpm_timestamps"]),
                "rpm_limit": chosen["rpm_limit"],
                "rpd_used": chosen["rpd_used"],
                "rpd_limit": chosen["rpd_limit"],
                "pool_summary": summary,
            }

        # Hết key sẵn sàng tại thời điểm hiện tại -> tính retry_after ngắn nhất
        earliest_wait: float | None = None
        any_daily_left = False
        for entry in self._entries:
            if entry["disabled"]:
                continue
            if exclude_key_ids and entry["key_id"] in exclude_key_ids:
                continue
            if entry["rpd_used"] < entry["rpd_limit"]:
                any_daily_left = True
                wait_cd = max(0.0, entry["cooldown_until"] - mono)
                wait_rpm = (
                    max(0.0, entry["rpm_timestamps"][0] + RPM_WINDOW_SEC - mono)
                    if len(entry["rpm_timestamps"]) >= entry["rpm_limit"] and entry["rpm_timestamps"]
                    else 0.0
                )
                wait_sec = max(wait_cd, wait_rpm, 1.0)
                if earliest_wait is None or wait_sec < earliest_wait:
                    earliest_wait = wait_sec

        summary = self.get_summary(now_mono=mono, now_wall=now_wall)
        if not any_daily_left:
            return {
                "ok": False,
                "error_code": "DAILY_RPD_EXHAUSTED",
                "rate_limited": True,
                "daily_exhausted": True,
                "retry_after_sec": 60.0,
                "error": f"Toàn bộ {summary['active_keys']} key cục bộ đã đạt trần RPD hôm nay ({summary['total_rpd_capacity']} RPD).",
                "pool_summary": summary,
            }

        retry_sec = round(earliest_wait if earliest_wait is not None else 5.0, 1)
        return {
            "ok": False,
            "error_code": "RATE_LIMIT_429",
            "rate_limited": True,
            "daily_exhausted": False,
            "retry_after_sec": retry_sec,
            "error": f"Tất cả key cục bộ đang chạm ngưỡng RPM/hồi chiêu (thử lại sau {retry_sec:.0f}s).",
            "pool_summary": summary,
        }

    def report(
        self,
        key_id: str,
        ok: bool,
        status_code: int = 200,
        error: str = "",
        now_mono: float | None = None,
        now_wall: float | None = None,
    ) -> dict[str, Any]:
        mono = time.monotonic() if now_mono is None else float(now_mono)
        for entry in self._entries:
            if entry["key_id"] != key_id:
                continue
            if ok:
                entry["last_error"] = None
                entry["cooldown_until"] = 0.0
            elif status_code == 429 or is_rate_limit_error(error):
                entry["cooldown_until"] = max(entry["cooldown_until"], mono + KEY_429_COOLDOWN_SEC)
                entry["last_error"] = (error or "429 Rate Limit")[:180]
            elif status_code in (401, 403) or is_invalid_key_error(error):
                entry["disabled"] = True
                entry["last_error"] = (error or "Invalid API Key")[:180]
            else:
                entry["last_error"] = (error or "API Error")[:180]
            break
        return self.get_summary(now_mono=mono, now_wall=now_wall)

    def get_summary(
        self,
        now_mono: float | None = None,
        now_wall: float | None = None,
    ) -> dict[str, Any]:
        mono = time.monotonic() if now_mono is None else float(now_mono)
        day_key = get_pacific_day_key(now_wall)
        ranked = self._ranked_candidates(mono, day_key)
        next_entry = ranked[0] if ranked else None

        active_keys = 0
        ready_keys = 0
        throttled_keys = 0
        daily_exhausted_keys = 0
        disabled_keys = 0
        total_rpm_used = 0
        total_rpm_capacity = 0
        total_rpd_used = 0
        total_rpd_capacity = 0
        safe_keys: list[dict[str, Any]] = []

        for entry in self._entries:
            self._refresh_entry(entry, mono, day_key)
            rpm_used = len(entry["rpm_timestamps"])
            rpd_used = int(entry["rpd_used"])
            cd_left = max(0.0, round(entry["cooldown_until"] - mono, 1))
            if entry["disabled"]:
                status = "DISABLED"
                disabled_keys += 1
            elif rpd_used >= entry["rpd_limit"] and self.enforce_limits:
                status = "EXHAUSTED_RPD"
                active_keys += 1
                daily_exhausted_keys += 1
            elif cd_left > 0 or (rpm_used >= entry["rpm_limit"] and self.enforce_limits):
                status = "COOLDOWN"
                active_keys += 1
                throttled_keys += 1
            else:
                status = "READY"
                active_keys += 1
                ready_keys += 1

            if not entry["disabled"]:
                total_rpm_used += rpm_used
                total_rpm_capacity += entry["rpm_limit"]
                total_rpd_used += rpd_used
                total_rpd_capacity += entry["rpd_limit"]

            safe_keys.append(
                {
                    "key_id": entry["key_id"],
                    "label": entry["label"],
                    "masked_key": entry["masked_key"],
                    "rpm_used": rpm_used,
                    "rpm_limit": entry["rpm_limit"],
                    "rpd_used": rpd_used,
                    "rpd_limit": entry["rpd_limit"],
                    "status": status,
                    "cooldown_sec": cd_left,
                    "last_error": entry["last_error"],
                }
            )

        return {
            "source": "LOCAL_POOL",
            "pacific_day": day_key,
            "total_keys": len(self._entries),
            "active_keys": active_keys,
            "ready_keys": ready_keys,
            "throttled_keys": throttled_keys,
            "daily_exhausted_keys": daily_exhausted_keys,
            "disabled_keys": disabled_keys,
            "total_rpm_used": total_rpm_used,
            "total_rpm_capacity": total_rpm_capacity,
            "total_rpd_used": total_rpd_used,
            "total_rpd_capacity": total_rpd_capacity,
            "remaining_rpd": max(0, total_rpd_capacity - total_rpd_used),
            "next_key_id": next_entry["key_id"] if next_entry else None,
            "next_key_label": next_entry["label"] if next_entry else None,
            "next_key_masked": next_entry["masked_key"] if next_entry else None,
            "keys": safe_keys,
        }


class WorkerKeyPoolClient:
    """Khách gọi Cloudflare Worker `/api/ai/keys/lease` và `/api/ai/keys/report` để xoay key chung."""

    def __init__(
        self,
        worker_url: str | None = None,
        fallback_worker_url: str | None = None,
        secret: str | None = None,
        enabled: bool | None = None,
    ) -> None:
        self.worker_url = (
            worker_url if worker_url is not None else os.getenv("WORKER_URL", "http://127.0.0.1:8787")
        ).strip().rstrip("/")
        self.fallback_worker_url = (
            fallback_worker_url
            if fallback_worker_url is not None
            else os.getenv("WORKER_FALLBACK_URL", "")
        ).strip().rstrip("/")
        self.secret = (secret if secret is not None else os.getenv("ECOROVER_SECRET", "")).strip()
        if enabled is not None:
            self.enabled = bool(enabled)
        else:
            env_flag = os.getenv("USE_WORKER_KEY_POOL", "1").strip().lower()
            self.enabled = env_flag not in {"0", "false", "no", "off"}

    def is_configured(self) -> bool:
        return bool(self.enabled and self.secret and (self.worker_url or self.fallback_worker_url))

    def _candidate_urls(self) -> list[str]:
        urls = [u for u in (self.worker_url, self.fallback_worker_url) if u]
        dedup: list[str] = []
        for u in urls:
            if u not in dedup:
                dedup.append(u)
        return dedup

    async def lease_key(self, exclude_key_ids: list[str] | None = None) -> dict[str, Any]:
        if not self.is_configured():
            return {"ok": False, "unreachable": True, "error": "Worker key pool chưa bật hoặc thiếu ECOROVER_SECRET."}

        payload = {"exclude_key_ids": list(exclude_key_ids or [])}
        last_err = ""
        async with httpx.AsyncClient(timeout=4.0) as client:
            for base_url in self._candidate_urls():
                try:
                    resp = await client.post(
                        f"{base_url}/api/ai/keys/lease",
                        json=payload,
                        headers={"x-ecorover-secret": self.secret},
                    )
                    data = resp.json() if resp.content else {}
                    summary = data.get("pool_summary") if isinstance(data, dict) else None
                    if resp.status_code == 200 and data.get("ok") and data.get("api_key"):
                        return {**data, "source": "WORKER_POOL"}

                    total_keys = int((summary or {}).get("total_keys") or 0)
                    if resp.status_code == 404 or (resp.status_code == 429 and total_keys == 0):
                        return {
                            "ok": False,
                            "empty_pool": total_keys == 0,
                            "error": data.get("error") or "Worker pool trống.",
                            "pool_summary": summary,
                        }
                    if resp.status_code == 429:
                        return {
                            "ok": False,
                            "empty_pool": False,
                            "rate_limited": True,
                            "retry_after_sec": float(data.get("retry_after_sec") or 10.0),
                            "error": data.get("error") or "Worker pool đang hồi chiêu.",
                            "pool_summary": summary,
                        }
                    last_err = f"HTTP {resp.status_code}: {data.get('error', resp.text[:160])}"
                    if resp.status_code in (401, 403):
                        return {"ok": False, "unreachable": True, "error": last_err}
                except Exception as exc:
                    last_err = str(exc)
        return {"ok": False, "unreachable": True, "error": last_err or "Không kết nối được Cloudflare Worker."}

    async def fetch_pool_summary(self) -> dict[str, Any] | None:
        """Đọc tổng số lượt gọi đã dùng hôm nay từ Worker Key Pool (Firebase RTDB) ngay khi khởi động."""
        if not self.is_configured():
            return None
        async with httpx.AsyncClient(timeout=3.5) as client:
            for base_url in self._candidate_urls():
                try:
                    resp = await client.get(
                        f"{base_url}/api/admin/ai-keys",
                        headers={"x-ecorover-secret": self.secret},
                    )
                    if resp.status_code == 200:
                        data = resp.json()
                        summary = data.get("pool_summary") if isinstance(data, dict) else None
                        if isinstance(summary, dict):
                            return summary
                except Exception:
                    continue
        return None

    async def report_outcome(
        self,
        key_id: str,
        ok: bool,
        status_code: int = 200,
        error: str = "",
    ) -> dict[str, Any] | None:
        if not self.is_configured() or not key_id:
            return None
        payload = {
            "key_id": key_id,
            "ok": bool(ok),
            "status_code": int(status_code),
            "error": (error or "")[:200],
        }
        async with httpx.AsyncClient(timeout=3.0) as client:
            for base_url in self._candidate_urls():
                try:
                    resp = await client.post(
                        f"{base_url}/api/ai/keys/report",
                        json=payload,
                        headers={"x-ecorover-secret": self.secret},
                    )
                    if resp.status_code == 200:
                        data = resp.json()
                        return data.get("pool_summary") if isinstance(data, dict) else None
                except Exception:
                    continue
        return None


class GeminiER2Engine:
    def __init__(
        self,
        api_key: str | None = None,
        ai_provider: str | None = None,
        max_calls_per_session: int | None = None,
        min_interval_sec: float | None = None,
        api_keys: str | list[str] | None = None,
        use_worker_pool: bool | None = None,
        worker_pool_client: WorkerKeyPoolClient | None = None,
        per_key_rpm: int | None = None,
        per_key_rpd: int | None = None,
        quota_state_path: str | Path | None = None,
        persist_quota: bool | None = None,
    ) -> None:
        self.configured_provider = (ai_provider if ai_provider is not None else os.getenv("AI_PROVIDER", "AUTO")).strip()
        self.worker_pool = worker_pool_client or WorkerKeyPoolClient()

        explicit_single = api_key is not None
        explicit_multi = api_keys is not None

        if persist_quota is not None:
            self._persist_quota = bool(persist_quota)
        elif quota_state_path is not None:
            self._persist_quota = True
        else:
            # Mặc định lưu bền vững xuống đĩa cho app thật; các unit test truyền api_key giả sẽ tự cách ly
            self._persist_quota = not (explicit_single or explicit_multi)

        self._quota_state_path: Path = (
            Path(quota_state_path)
            if quota_state_path is not None
            else (Path(__file__).resolve().parent / ".quota_state.json")
        )

        if explicit_multi:
            raw_keys = parse_api_keys_input(api_keys)
            if api_key:
                raw_keys = parse_api_keys_input([api_key, *raw_keys])
        elif explicit_single:
            raw_keys = parse_api_keys_input(api_key)
        else:
            raw_keys = parse_api_keys_input([os.getenv("GEMINI_API_KEY", ""), os.getenv("GEMINI_API_KEYS", "")])

        if use_worker_pool is not None:
            self.use_worker_pool = bool(use_worker_pool)
        elif worker_pool_client is not None:
            self.use_worker_pool = True
        elif explicit_single or explicit_multi:
            # Khi test unit truyền thẳng api_key/api_keys thì không tự gọi mạng Worker
            self.use_worker_pool = False
        else:
            self.use_worker_pool = self.worker_pool.is_configured()

        rpm_cfg = int(per_key_rpm if per_key_rpm is not None else os.getenv("AI_KEY_RPM_LIMIT", str(DEFAULT_KEY_RPM)))
        rpd_cfg = int(per_key_rpd if per_key_rpd is not None else os.getenv("AI_KEY_RPD_LIMIT", str(DEFAULT_KEY_RPD)))

        # Chỉ áp ngưỡng 5 RPM / 20 RPD khi dùng AI_STUDIO hoặc có nhiều key xoay; nếu Vertex thuần + 1 key và max_calls cao hơn thì tôn trọng Vertex
        enforce_local_limits = (
            len(raw_keys) > 1
            or self.configured_provider.upper() != "VERTEX"
            or per_key_rpm is not None
            or per_key_rpd is not None
        )
        self.local_pool = LocalKeyRotationPool(
            raw_keys,
            rpm_limit=rpm_cfg,
            rpd_limit=rpd_cfg,
            enforce_limits=enforce_local_limits,
        )

        self.api_key = raw_keys[0] if raw_keys else ""
        self._client_cache: dict[str, tuple[genai.Client, str]] = {}
        self.client, self.provider = self._get_or_create_client(self.api_key)
        if not self.api_key and self.use_worker_pool and self.worker_pool.is_configured():
            # Khi key chỉ lưu trong Vault trên Admin Worker, giữ mặc định provider AI_STUDIO cho ER2_LIVE / status
            self.provider = detect_provider("AIzaWorkerPool", self.configured_provider)

        self._explicit_max_calls = max_calls_per_session is not None
        self._base_max_calls = int(
            max_calls_per_session
            if max_calls_per_session is not None
            else os.getenv("MAX_AI_CALLS_PER_SESSION", "40")
        )
        self.max_calls = (
            max(self._base_max_calls, self.local_pool.total_rpd_capacity())
            if not self._explicit_max_calls and self.local_pool.total_keys() > 1
            else self._base_max_calls
        )
        self.min_interval_sec = float(
            min_interval_sec
            if min_interval_sec is not None
            else os.getenv("AI_MIN_INTERVAL_SEC", "2.0")
        )

        self.calls_used: int = 0
        self.quota_day_key: str = get_pacific_day_key()
        self.last_call_ts: float = 0.0
        self.er2_cooldown_until: float = 0.0
        self.last_result: dict[str, Any] | None = None
        self.last_error: str | None = None
        self.active_key_id: str | None = key_fingerprint(self.api_key) if self.api_key else None
        self.active_key_masked: str = mask_api_key(self.api_key) if self.api_key else ""
        self.active_key_label: str = "Local Key #1" if self.api_key else ""
        self.active_key_source: str = "WORKER_POOL" if (self.use_worker_pool and self.worker_pool.is_configured()) else ("LOCAL_POOL" if self.api_key else "NONE")
        self.last_worker_pool_summary: dict[str, Any] | None = None
        self._lock = asyncio.Lock()
        self._load_persisted_quota()

    def _load_persisted_quota(self) -> None:
        if not self._persist_quota or not self._quota_state_path.is_file():
            return
        try:
            data = json.loads(self._quota_state_path.read_text(encoding="utf-8"))
            today = get_pacific_day_key()
            if str(data.get("pacific_day") or "") != today:
                return
            self.quota_day_key = today
            self.calls_used = max(0, int(data.get("calls_used") or 0))
            saved_max = int(data.get("max_calls") or 0)
            if not self._explicit_max_calls and saved_max > self.max_calls:
                self.max_calls = saved_max
            self.local_pool.restore_rpd_state(today, data.get("local_keys_rpd") or {})
        except Exception:
            pass

    def _save_persisted_quota(self) -> None:
        if not self._persist_quota:
            return
        try:
            today = get_pacific_day_key()
            self.quota_day_key = today
            payload = {
                "pacific_day": today,
                "calls_used": int(self.calls_used),
                "max_calls": int(self.max_calls),
                "local_keys_rpd": self.local_pool.export_rpd_state(),
                "updated_at": time.time(),
            }
            tmp_path = self._quota_state_path.with_suffix(".tmp")
            tmp_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
            tmp_path.replace(self._quota_state_path)
        except Exception:
            pass

    def _rollover_day_if_needed(self) -> None:
        today = get_pacific_day_key()
        if self.quota_day_key != today:
            self.quota_day_key = today
            self.calls_used = 0
            self.local_pool.reset()
            self._save_persisted_quota()

    def _apply_worker_pool_summary(self, summary: dict[str, Any]) -> None:
        if not isinstance(summary, dict) or int(summary.get("total_keys") or 0) <= 0:
            return
        self.last_worker_pool_summary = summary
        cap = int(summary.get("total_rpd_capacity") or 0)
        used = int(summary.get("total_rpd_used") or 0)
        if not self._explicit_max_calls and cap > 0:
            self.max_calls = max(self._base_max_calls, cap)
        if used >= 0:
            self.calls_used = used
        self._save_persisted_quota()

    async def sync_quota_from_worker(self) -> dict[str, Any]:
        """Đồng bộ ngay số lượt gọi đã dùng từ Worker Key Pool (Firebase RTDB) khi Backend AI khởi động."""
        self._rollover_day_if_needed()
        if self.use_worker_pool and self.worker_pool.is_configured():
            summary = await self.worker_pool.fetch_pool_summary()
            if isinstance(summary, dict) and int(summary.get("total_keys") or 0) > 0:
                self._apply_worker_pool_summary(summary)
        return self.get_quota_state()

    def _get_or_create_client(
        self,
        raw_key: str,
        key_id: str | None = None,
    ) -> tuple[genai.Client | None, str]:
        cleaned = (raw_key or "").strip()
        if not cleaned:
            return None, "NONE"
        kid = key_id or key_fingerprint(cleaned)
        cached = self._client_cache.get(kid)
        if cached is not None:
            return cached
        client, provider = create_genai_client(cleaned, self.configured_provider)
        if client is not None:
            self._client_cache[kid] = (client, provider)
        return client, provider

    def is_configured(self) -> bool:
        return bool(
            self.client is not None
            or self.local_pool.has_any_key()
            or (self.use_worker_pool and self.worker_pool.is_configured())
        )

    def _sync_active_lease_meta(self, lease: dict[str, Any], client: genai.Client | None, provider: str) -> None:
        self.client = client
        self.provider = provider
        self.active_key_id = lease.get("key_id")
        self.active_key_masked = str(lease.get("masked_key") or "")
        self.active_key_label = str(lease.get("label") or "")
        self.active_key_source = str(lease.get("source") or "LOCAL_POOL")
        summary = lease.get("pool_summary")
        if isinstance(summary, dict):
            if self.active_key_source == "WORKER_POOL":
                self._apply_worker_pool_summary(summary)
            else:
                cap = int(summary.get("total_rpd_capacity") or 0)
                if not self._explicit_max_calls and cap > 0:
                    self.max_calls = max(self._base_max_calls, cap)

    def _current_pool_summary(self) -> dict[str, Any]:
        if isinstance(self.last_worker_pool_summary, dict) and self.last_worker_pool_summary.get("total_keys", 0) > 0:
            return self.last_worker_pool_summary
        return self.local_pool.get_summary()

    def reset_quota(self) -> None:
        self.calls_used = 0
        self.quota_day_key = get_pacific_day_key()
        self.er2_cooldown_until = 0.0
        self.last_error = None
        self.local_pool.reset()
        self._save_persisted_quota()

    def get_er2_cooldown_remaining(self) -> float:
        return max(0.0, round(self.er2_cooldown_until - time.time(), 1))

    def trigger_429_cooldown(self, seconds: float = 25.0, reason: str = "") -> float:
        self.er2_cooldown_until = max(self.er2_cooldown_until, time.time() + float(seconds))
        if reason:
            self.last_error = reason
        return self.get_er2_cooldown_remaining()

    def get_quota_state(self) -> dict[str, Any]:
        elapsed = time.monotonic() - self.last_call_ts if self.last_call_ts > 0 else 999.0
        interval_left = max(0.0, round(self.min_interval_sec - elapsed, 2))
        cooldown_429 = self.get_er2_cooldown_remaining()
        pool_summary = self._current_pool_summary()
        return {
            "provider": self.provider,
            "calls_used": self.calls_used,
            "max_calls": self.max_calls,
            "remaining_calls": max(0, self.max_calls - self.calls_used),
            "min_interval_sec": self.min_interval_sec,
            "cooldown_remaining_sec": max(interval_left, cooldown_429),
            "er2_cooldown_until": self.er2_cooldown_until,
            "er2_429_cooldown_sec": cooldown_429,
            "in_429_cooldown": cooldown_429 > 0,
            "active_key_id": self.active_key_id,
            "active_key_masked": self.active_key_masked,
            "active_key_label": self.active_key_label,
            "active_key_source": self.active_key_source,
            "key_pool": pool_summary,
            "status": f"COOLDOWN_{int(round(cooldown_429))}S" if cooldown_429 > 0 else (
                "LIMIT_REACHED" if self.calls_used >= self.max_calls else "READY"
            ),
            "live_supported": self.provider == "AI_STUDIO" and self.is_configured(),
        }

    def check_live_availability(self) -> dict[str, Any]:
        """Kiểm tra điều kiện chạy ER2_LIVE (hỗ trợ Google AI Studio v1beta)."""
        if not self.is_configured() or self.provider != "AI_STUDIO":
            return {
                "ok": False,
                "active_engine": "ER2_SNAPSHOT",
                "model": LIVE_MODEL,
                "notice": (
                    "Chế độ ER2_LIVE (gemini-robotics-er-2-streaming-preview) cần kết nối Google AI Studio. "
                    "Hiện cấu hình đang ở Vertex AI nên hệ thống giữ an toàn ở ER2_SNAPSHOT."
                ),
                "tools": build_live_function_declarations(),
            }
        return {
            "ok": True,
            "active_engine": "ER2_LIVE",
            "model": LIVE_MODEL,
            "notice": "Sẵn sàng mở Gemini Robotics-ER 2 Live Session (Streaming + BLOCKING Function Calling).",
            "tools": build_live_function_declarations(),
        }

    async def _acquire_key_and_client(
        self,
        exclude_key_ids: list[str] | None = None,
    ) -> tuple[genai.Client | None, str, dict[str, Any]]:
        excluded = list(exclude_key_ids or [])

        # Ưu tiên 1: Bể xoay key tập trung qua Cloudflare Worker (được Admin quản lý trên Web)
        if self.use_worker_pool and self.worker_pool.is_configured():
            w_lease = await self.worker_pool.lease_key(exclude_key_ids=excluded)
            if isinstance(w_lease.get("pool_summary"), dict) and w_lease["pool_summary"].get("total_keys", 0) > 0:
                self.last_worker_pool_summary = w_lease["pool_summary"]
                cap = int(w_lease["pool_summary"].get("total_rpd_capacity") or 0)
                if not self._explicit_max_calls and cap > 0:
                    self.max_calls = max(self._base_max_calls, cap)

            if w_lease.get("ok") and w_lease.get("api_key"):
                w_lease = {**w_lease, "source": "WORKER_POOL"}
                client, provider = self._get_or_create_client(str(w_lease["api_key"]), key_id=w_lease.get("key_id"))
                if client is not None:
                    self._sync_active_lease_meta(w_lease, client, provider)
                    return client, provider, w_lease

            # Nếu Worker Pool CÓ key nhưng toàn bộ key đều chạm 5 RPM / 20 RPD -> tôn trọng rate limit bể chung
            if not w_lease.get("empty_pool") and not w_lease.get("unreachable"):
                return None, self.provider, w_lease

        # Ưu tiên 2: Bể xoay key cục bộ từ GEMINI_API_KEYS / GEMINI_API_KEY
        if self.local_pool.has_any_key():
            l_lease = self.local_pool.lease(exclude_key_ids=set(excluded))
            if l_lease.get("ok") and l_lease.get("api_key"):
                client, provider = self._get_or_create_client(str(l_lease["api_key"]), key_id=l_lease.get("key_id"))
                if client is not None:
                    self._sync_active_lease_meta(l_lease, client, provider)
                    return client, provider, l_lease
            return None, self.provider, l_lease

        # Ưu tiên 3: Client được tiêm trực tiếp trong bài test
        if self.client is not None:
            return self.client, self.provider, {
                "ok": True,
                "source": "INJECTED",
                "key_id": self.active_key_id or "injected",
                "label": self.active_key_label or "Injected Client",
                "masked_key": self.active_key_masked,
                "pool_summary": self._current_pool_summary(),
            }

        return None, "NONE", {
            "ok": False,
            "error_code": "MISSING_API_KEY",
            "error": "Chưa cấu hình GEMINI_API_KEY hoặc chưa nạp key trong Admin AI Key Pool.",
            "pool_summary": self._current_pool_summary(),
        }

    async def _report_lease_outcome(
        self,
        lease: dict[str, Any],
        ok: bool,
        status_code: int = 200,
        error: str = "",
    ) -> dict[str, Any]:
        key_id = str(lease.get("key_id") or "")
        source = str(lease.get("source") or "")
        if source == "WORKER_POOL" and key_id:
            w_summary = await self.worker_pool.report_outcome(key_id, ok=ok, status_code=status_code, error=error)
            if isinstance(w_summary, dict):
                self._apply_worker_pool_summary(w_summary)
                return w_summary
        elif source == "LOCAL_POOL" and key_id:
            summary = self.local_pool.report(key_id, ok=ok, status_code=status_code, error=error)
            self._save_persisted_quota()
            return summary
        return self._current_pool_summary()

    async def acquire_live_client(self) -> tuple[genai.Client | None, dict[str, Any]]:
        """Mượn một key Google AI Studio tốt nhất để mở Live Session (và báo cáo trạng thái bể)."""
        client, provider, lease = await self._acquire_key_and_client()
        if client is None or provider != "AI_STUDIO":
            return None, lease
        return client, lease

    @staticmethod
    def encode_frame_jpeg(frame_bgr: np.ndarray, width: int = 640, height: int = 480, quality: int = 78) -> bytes:
        resized = cv2.resize(frame_bgr, (width, height), interpolation=cv2.INTER_AREA)
        ok, buf = cv2.imencode(".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
        if not ok:
            raise RuntimeError("Không thể nén ảnh JPEG cho Gemini ER2.")
        return buf.tobytes()

    @staticmethod
    def build_prompt(task_mode: str = "trash", user_prompt: str = "") -> str:
        target_desc = (
            "mọi loại rác thu gom được gồm: chai nhựa ('plastic_bottle'), ly/cốc nhựa ('plastic_cup'), "
            "lon nhôm/lon nước ngọt ('aluminum_can'), giấy/khăn giấy/giấy vo tròn/bìa carton ('paper'), "
            "túi nilon/vỏ bánh kẹo/rác vụn khác ('other')"
            if task_mode != "zone"
            else "trạm tập kết rác hoặc bảng mã vuông đen trắng ArUco (target_type='drop_zone')"
        )
        custom_line = f"\nYêu cầu bổ sung từ người vận hành: {user_prompt.strip()}" if user_prompt.strip() else ""
        return (
            f"Bạn là bộ não thị giác của xe robot tự hành EcoRover AI. Hãy phân tích ảnh camera và tìm {target_desc}.\n"
            "QUY TẮC LOẠI TRỪ BẮT BUỘC (KHÔNG NHẬN NHẦM):\n"
            "- TUYỆT ĐỐI KHÔNG nhận nhầm Điện thoại (smartphone), Điều khiển từ xa (remote), Màn hình TV/Laptop, Chuột, Bàn phím, Sách vở đang học, Khuôn mặt/Bàn tay người không cầm rác thành rác! Nếu chỉ thấy các đồ vật đó -> trả về found=false.\n"
            "- Nếu người đang cầm rác (chai nhựa, giấy vo tròn, khăn giấy, vỏ bánh, lon nước, ly nhựa) trên tay -> chỉ khoanh box_2d đúng vào món rác đó.\n"
            "Quy tắc điều hướng:\n"
            "- Tọa độ box_2d theo chuẩn [ymin, xmin, ymax, xmax] thang 0..1000 (số nguyên).\n"
            "- Nếu tâm ngang < 350 -> suggested_action='L'; nếu > 650 -> suggested_action='R';\n"
            "- Nếu tâm ngang nằm trong vùng giữa 350..650: khi ymax >= 820 -> suggested_action='G' (hoặc 'D' nếu đang thả vào drop_zone), ngược lại 'F'.\n"
            "- Nếu không thấy rác -> found=false, target_type='none', confidence=0.0, box_2d=[0,0,0,0], suggested_action='SCAN'.\n"
            "Trả về ĐÚNG 1 JSON object duy nhất với đầy đủ 6 trường: "
            '{"found": bool, "target_type": str, "confidence": float, "box_2d": [ymin, xmin, ymax, xmax], "suggested_action": str, "reason": str}.'
            f"{custom_line}"
        )

    async def analyze_snapshot(
        self,
        frame_bgr: np.ndarray,
        task_mode: str = "trash",
        user_prompt: str = "",
        wait_for_rate_limit: bool = False,
    ) -> dict[str, Any]:
        if not self.is_configured():
            return {
                "ok": False,
                "error_code": "MISSING_API_KEY",
                "found": False,
                "target_type": "none",
                "confidence": 0.0,
                "box_2d": [0, 0, 0, 0],
                "suggested_action": "S",
                "reason": "Chưa cấu hình GEMINI_API_KEY hoặc chưa nạp key trong Admin AI Key Pool.",
            }

        async with self._lock:
            cooldown_429 = self.get_er2_cooldown_remaining()
            if cooldown_429 > 0:
                return {
                    "ok": False,
                    "error_code": "RATE_LIMIT_429",
                    "rate_limited": True,
                    "in_cooldown": True,
                    "cooldown_remaining_sec": cooldown_429,
                    "source_stream": "ER2",
                    "found": False,
                    "target_type": "none",
                    "confidence": 0.0,
                    "box_2d": [0, 0, 0, 0],
                    "suggested_action": "SCAN",
                    "pool_summary": self._current_pool_summary(),
                    "reason": f"ER-2 đang hồi chiêu chống 429 ({cooldown_429:.0f}s) — tự động dùng YOLO Offline.",
                }

            if self.calls_used >= self.max_calls:
                return {
                    "ok": False,
                    "error_code": "MAX_CALLS_EXCEEDED",
                    "rate_limited": True,
                    "found": False,
                    "target_type": "none",
                    "confidence": 0.0,
                    "box_2d": [0, 0, 0, 0],
                    "suggested_action": "S",
                    "pool_summary": self._current_pool_summary(),
                    "reason": f"Đã đạt trần {self.max_calls} lượt gọi AI trong phiên này.",
                }

            now_mono = time.monotonic()
            elapsed = now_mono - self.last_call_ts if self.last_call_ts > 0 else 999.0
            if elapsed < self.min_interval_sec:
                wait_sec = self.min_interval_sec - elapsed
                if wait_for_rate_limit:
                    await asyncio.sleep(wait_sec)
                else:
                    cached = dict(self.last_result) if self.last_result else {
                        "found": False,
                        "target_type": "none",
                        "confidence": 0.0,
                        "box_2d": [0, 0, 0, 0],
                        "suggested_action": "SCAN",
                        "reason": f"Đang chờ nhịp rate-limit ({wait_sec:.1f}s)",
                    }
                    cached["ok"] = True
                    cached["throttled"] = True
                    return cached

            jpeg_bytes = self.encode_frame_jpeg(frame_bgr)
            prompt_text = self.build_prompt(task_mode=task_mode, user_prompt=user_prompt)

            config = types.GenerateContentConfig(
                temperature=0.1,
                response_mime_type="application/json",
                thinking_config=types.ThinkingConfig(thinking_level="MEDIUM"),
            )

            exclude_key_ids: list[str] = []
            max_attempts = 3
            last_lease: dict[str, Any] = {}
            last_err_str = ""
            is_429 = False

            for attempt in range(max_attempts):
                client, provider, lease = await self._acquire_key_and_client(exclude_key_ids=exclude_key_ids)
                last_lease = lease
                if client is None:
                    rate_limited = bool(lease.get("rate_limited"))
                    retry_sec = float(lease.get("retry_after_sec") or 0.0)
                    cd_set = 0.0
                    if rate_limited and retry_sec > 0:
                        cd_set = self.trigger_429_cooldown(min(25.0, retry_sec), reason=str(lease.get("error") or ""))
                    return {
                        "ok": False,
                        "error_code": lease.get("error_code") or ("RATE_LIMIT_429" if rate_limited else "MISSING_API_KEY"),
                        "rate_limited": rate_limited,
                        "in_cooldown": cd_set > 0,
                        "cooldown_remaining_sec": cd_set,
                        "retry_after_sec": retry_sec,
                        "source_stream": "ER2",
                        "found": False,
                        "target_type": "none",
                        "confidence": 0.0,
                        "box_2d": [0, 0, 0, 0],
                        "suggested_action": "SCAN" if rate_limited else "S",
                        "pool_summary": lease.get("pool_summary") or self._current_pool_summary(),
                        "reason": str(lease.get("error") or "Không còn API key khả dụng trong bể xoay."),
                    }

                key_id = str(lease.get("key_id") or "")
                t0 = time.perf_counter()
                try:
                    response = await asyncio.to_thread(
                        client.models.generate_content,
                        model=SNAPSHOT_MODEL,
                        contents=[
                            types.Part.from_bytes(data=jpeg_bytes, mime_type="image/jpeg"),
                            prompt_text,
                        ],
                        config=config,
                    )
                    if str(lease.get("source") or "") != "WORKER_POOL":
                        self.calls_used += 1
                    self.last_call_ts = time.monotonic()
                    latency_ms = int((time.perf_counter() - t0) * 1000)
                    pool_summary = await self._report_lease_outcome(lease, ok=True, status_code=200)
                    self._save_persisted_quota()
                    parsed = parse_er2_json(response.text or "{}")
                    parsed.update(
                        {
                            "ok": True,
                            "throttled": False,
                            "engine": "ER2_SNAPSHOT",
                            "source_stream": "ER2",
                            "provider": provider,
                            "model": SNAPSHOT_MODEL,
                            "latency_ms": latency_ms,
                            "calls_used": self.calls_used,
                            "key_id": key_id,
                            "key_masked": lease.get("masked_key", ""),
                            "key_label": lease.get("label", ""),
                            "key_source": lease.get("source", "LOCAL_POOL"),
                            "pool_summary": pool_summary,
                        }
                    )
                    self.last_result = parsed
                    self.last_error = None
                    return parsed
                except Exception as exc:
                    err_str = str(exc)
                    raw_key = str(lease.get("api_key") or self.api_key or "")
                    # Nếu AUTO đang thử AI_STUDIO với khóa AQ. thuần Vertex -> tự động thử lại qua Vertex AI
                    if (
                        self.configured_provider.upper() == "AUTO"
                        and provider == "AI_STUDIO"
                        and raw_key.startswith("AQ.")
                        and ("API_KEY_INVALID" in err_str or "400" in err_str or "401" in err_str)
                    ):
                        try:
                            vertex_client = genai.Client(vertexai=True, api_key=raw_key)
                            response = await asyncio.to_thread(
                                vertex_client.models.generate_content,
                                model=SNAPSHOT_MODEL,
                                contents=[
                                    types.Part.from_bytes(data=jpeg_bytes, mime_type="image/jpeg"),
                                    prompt_text,
                                ],
                                config=config,
                            )
                            if key_id:
                                self._client_cache[key_id] = (vertex_client, "VERTEX")
                            self.client = vertex_client
                            self.provider = "VERTEX"
                            if str(lease.get("source") or "") != "WORKER_POOL":
                                self.calls_used += 1
                            self.last_call_ts = time.monotonic()
                            latency_ms = int((time.perf_counter() - t0) * 1000)
                            pool_summary = await self._report_lease_outcome(lease, ok=True, status_code=200)
                            self._save_persisted_quota()
                            parsed = parse_er2_json(response.text or "{}")
                            parsed.update(
                                {
                                    "ok": True,
                                    "throttled": False,
                                    "engine": "ER2_SNAPSHOT",
                                    "source_stream": "ER2",
                                    "provider": "VERTEX",
                                    "model": SNAPSHOT_MODEL,
                                    "latency_ms": latency_ms,
                                    "calls_used": self.calls_used,
                                    "key_id": key_id,
                                    "key_masked": lease.get("masked_key", ""),
                                    "key_label": lease.get("label", ""),
                                    "key_source": lease.get("source", "LOCAL_POOL"),
                                    "pool_summary": pool_summary,
                                }
                            )
                            self.last_result = parsed
                            self.last_error = None
                            return parsed
                        except Exception as vertex_exc:
                            err_str = str(vertex_exc)

                    last_err_str = err_str
                    is_429 = is_rate_limit_error(err_str)
                    is_inv = is_invalid_key_error(err_str)
                    status_code = 429 if is_429 else (401 if is_inv else 500)
                    await self._report_lease_outcome(lease, ok=False, status_code=status_code, error=err_str)

                    if (is_429 or is_inv) and key_id and attempt + 1 < max_attempts:
                        exclude_key_ids.append(key_id)
                        continue
                    break

            self.last_error = last_err_str
            cooldown_sec = 0.0
            if is_429:
                cooldown_sec = self.trigger_429_cooldown(25.0, reason=last_err_str)

            return {
                "ok": False,
                "error_code": "RATE_LIMIT_429" if is_429 else "GEMINI_API_ERROR",
                "rate_limited": is_429,
                "in_cooldown": is_429,
                "cooldown_remaining_sec": cooldown_sec,
                "error": last_err_str,
                "engine": "ER2_SNAPSHOT",
                "source_stream": "ER2",
                "provider": self.provider,
                "model": SNAPSHOT_MODEL,
                "calls_used": self.calls_used,
                "key_id": last_lease.get("key_id", ""),
                "key_masked": last_lease.get("masked_key", ""),
                "pool_summary": self._current_pool_summary(),
                "found": False,
                "target_type": "none",
                "confidence": 0.0,
                "box_2d": [0, 0, 0, 0],
                "suggested_action": "S",
                "reason": (
                    f"ER-2 báo 429 Quota -> Tự động hồi chiêu 25s và chuyển 100% sang YOLO Offline."
                    if is_429
                    else f"Lỗi gọi Gemini ER2: {last_err_str[:160]}"
                ),
            }
