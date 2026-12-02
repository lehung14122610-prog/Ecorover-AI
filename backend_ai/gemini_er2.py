"""Worker-only Gemini snapshot client and shared image geometry."""

from __future__ import annotations
import asyncio
import base64
import json
import re
import time
from typing import Any
import cv2
import httpx
import numpy as np
from worker_client import WorkerClient

LIVE_MODEL = "gemini-robotics-er-2-streaming-preview"
VALID_ACTIONS = {"SCAN", "L", "R", "F", "S", "G", "D"}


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


def action_from_box(
    found: bool, box_2d: list[int], grab_ymax_threshold: float = 0.82
) -> str:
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

    found = data.get("found") is True and data.get("target_type") in (
        "plastic_bottle",
        "aluminum_can",
        "paper",
    )
    target_type = (
        str(data.get("target_type") or ("plastic_bottle" if found else "none"))
        .strip()
        .lower()
    )
    conf_raw = float(data.get("confidence", 0.9 if found else 0.0) or 0.0)
    confidence = round(max(0.0, min(1.0, conf_raw)), 3)

    raw_box = data.get("box_2d") if found else [0, 0, 0, 0]
    metrics = compute_box_metrics(
        raw_box if isinstance(raw_box, (list, tuple)) else [0, 0, 0, 0]
    )

    suggested = str(data.get("suggested_action") or "").strip().upper()
    if suggested not in VALID_ACTIONS:
        suggested = action_from_box(found, metrics["box_2d"])

    reason = str(
        data.get("reason")
        or (
            "Đã phát hiện mục tiêu"
            if found
            else "Không thấy rác tái chế trong khung hình"
        )
    ).strip()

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


class GeminiER2Engine:
    def __init__(self, worker=None):
        self.worker = worker or WorkerClient()
        self.calls_used = 0
        self.max_calls = 200
        self.known = False
        self._until = 0.0
        self.last_failure = None
        self._lock = asyncio.Lock()

    def is_configured(self):
        return self.worker.configured()

    def get_er2_cooldown_remaining(self):
        return max(0.0, self._until - time.monotonic())

    def trigger_429_cooldown(self, seconds=30.0, reason=""):
        self.last_failure = "RATE_LIMIT"
        self._until = max(self._until, time.monotonic() + seconds)
        return self.get_er2_cooldown_remaining()

    def check_live_availability(self):
        return {
            "ok": False,
            "notice": "Worker streaming unavailable",
            "model": LIVE_MODEL,
        }

    def _observe(self, data):
        if type(data.get("calls_used")) is int and data.get("max_calls") == 200:
            self.calls_used = data["calls_used"]
            self.known = True

    def get_quota_state(self):
        delay = self.get_er2_cooldown_remaining()
        return {
            "provider": "Cloudflare Worker",
            "model": "gemini-robotics-er-2-preview",
            "calls_used": self.calls_used if self.known else None,
            "max_calls": self.max_calls,
            "remaining_calls": self.max_calls - self.calls_used if self.known else None,
            "er2_cooldown_until": time.time() + delay if delay else 0,
            "cooldown_remaining_sec": delay,
            "in_429_cooldown": bool(delay) and self.last_failure == "RATE_LIMIT",
            "live_supported": False,
            "status": (
                "LIMIT_REACHED"
                if self.known and self.calls_used >= self.max_calls
                else "READY"
                if self.known and not delay
                else "OFFLINE_YOLO"
            ),
        }

    async def sync_quota_from_worker(self):
        try:
            res = await self.worker.call("GET", "/api/ai/quota")
            res.raise_for_status()
            self._observe(res.json())
        except (httpx.HTTPError, ValueError):
            self.known = False
        return self.get_quota_state()

    async def analyze_snapshot(
        self, frame_bgr, task_mode="trash", user_prompt="", wait_for_rate_limit=False
    ):
        offline = {
            "ok": False,
            "found": False,
            "source_stream": "ER2",
            "reason": "OFFLINE_YOLO",
        }
        if self.known and self.calls_used >= self.max_calls:
            return {**offline, "quota_exhausted": True}
        if (
            self._lock.locked()
            or not self.is_configured()
            or self.get_er2_cooldown_remaining()
        ):
            return {
                **offline,
                "throttled": True,
                "in_cooldown": bool(self.get_er2_cooldown_remaining()),
            }
        async with self._lock:
            try:
                jpeg = await asyncio.to_thread(self.encode_frame_jpeg, frame_bgr)
                prompt = (
                    "Detect discarded plastic_bottle, aluminum_can or paper only. Ignore people and electronics. "
                    "Return JSON with found (boolean), target_type, confidence, box_2d [ymin,xmin,ymax,xmax] "
                    "on a 0..1000 scale, reason in Vietnamese. " + user_prompt[:300]
                )
                res = await self.worker.call(
                    "POST",
                    "/api/ai/er2-snapshot",
                    {
                        "prompt": prompt,
                        "image_base64": base64.b64encode(jpeg).decode("ascii"),
                    },
                )
                data = res.json()
                self._observe(data)
                res.raise_for_status()
                self.last_failure = None
                return {
                    **parse_er2_json(data["raw_text"]),
                    "ok": True,
                    "source_stream": "ER2",
                }
            except (
                httpx.HTTPError,
                ValueError,
                KeyError,
                TypeError,
                OverflowError,
                cv2.error,
            ) as exc:
                limited = (
                    isinstance(exc, httpx.HTTPStatusError)
                    and exc.response.status_code == 429
                )
                self.last_failure = "RATE_LIMIT" if limited else "WORKER_UNAVAILABLE"
                self._until = time.monotonic() + 30.0
                return {
                    **offline,
                    "reason": self.last_failure,
                    "rate_limited": limited,
                    "in_cooldown": True,
                    "cooldown_remaining_sec": self.get_er2_cooldown_remaining(),
                }

    @staticmethod
    def encode_frame_jpeg(
        frame_bgr: np.ndarray, width: int = 640, height: int = 480, quality: int = 78
    ) -> bytes:
        resized = cv2.resize(frame_bgr, (width, height), interpolation=cv2.INTER_AREA)
        ok, buf = cv2.imencode(
            ".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), quality]
        )
        if not ok:
            raise RuntimeError("Không thể nén ảnh JPEG cho Gemini ER2.")
        return buf.tobytes()
