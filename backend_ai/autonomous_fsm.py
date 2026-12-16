"""
EcoRover AI — Máy Trạng Thái Tự Hành 5 Pha (Autonomous FSM) — Mặc định HYBRID
Chế độ HYBRID (Song song OpenVINO YOLO26s liên tục + Gemini ER-2 định kỳ 10s bất đồng bộ):
  - Luồng Offline (OpenVINO YOLO26s + ArUco ID=0) chạy liên tục mọi khung hình (khung XANH LÁ)
    để bám mục tiêu mượt mà không bao giờ bị nghẽn bởi độ trễ mạng.
  - Luồng Online ER-2 định kỳ mỗi `HYBRID_ER2_INTERVAL_SEC` (mặc định 10 giây) kích hoạt 1 tác vụ
    chạy bất đồng bộ ở luồng nền (khung CYAN) để xác nhận lại rác, phát hiện giấy vo tròn/vật ở xa
    mà OpenVINO chưa thấy, và lưu `reason` tiếng Việt đẩy lên `/live`.
  - Tự động tạm bỏ qua lượt gọi định kỳ khi xe đang ở bước kẹp/thả rác (hoặc đang mang rác về trạm ArUco).
  - Khi ER-2 phát hiện mục tiêu mà OpenVINO chưa bắt được -> dùng tọa độ ER-2 dẫn xe tiến lại gần
    cho đến khi OpenVINO nhìn thấy và tiếp quản hoàn toàn.
  - Chống Rate Limit 429: khi ER-2 báo 429 hoặc hết hạn mức project, tôn trọng `Retry-After` / quota thực tế từ Worker,
    tạm chuyển `OFFLINE_YOLO` chạy 100% bằng OpenVINO và tự phục hồi `HYBRID` khi hết hồi chiêu & quota cho phép.
"""
from __future__ import annotations

import asyncio
import math
from collections import deque
from datetime import datetime
import os
import threading
import time
from enum import Enum
from typing import Any, Callable

import numpy as np

from cloud_sync import CloudSyncClient, normalize_waste_type
from gemini_er2 import (
    LIVE_MODEL,
    GeminiER2Engine,
    action_from_box,
    compute_box_metrics,
)
from robot_client import RobotClient
from vision_local import LocalVisionEngine, detect_aruco_zone, box_iou_1000


class FSMPhase(str, Enum):
    IDLE = "IDLE"
    PAN_SCAN_TRASH = "PAN_SCAN_TRASH"
    ALIGN_BODY_TO_CAM = "ALIGN_BODY_TO_CAM"
    APPROACH_AND_GRAB = "APPROACH_AND_GRAB"
    PAN_FIND_ZONE = "PAN_FIND_ZONE"
    RETURN_AND_DROP = "RETURN_AND_DROP"
    EMERGENCY_STOP = "EMERGENCY_STOP"


VALID_ENGINES = {"HYBRID", "ER2_SNAPSHOT", "OFFLINE_YOLO", "ER2_LIVE"}

FIVE_PHASES_ORDER = [
    FSMPhase.PAN_SCAN_TRASH.value,
    FSMPhase.ALIGN_BODY_TO_CAM.value,
    FSMPhase.APPROACH_AND_GRAB.value,
    FSMPhase.PAN_FIND_ZONE.value,
    FSMPhase.RETURN_AND_DROP.value,
]

ZONE_IDS = {"plastic_bottle":0,"aluminum_can":1,"paper":2}

SCAN_ANGLES = [90, 45, 20, 90, 135, 160]


def classify_zone_35_65(x_center_norm: float) -> str:
    """Phân vùng ngang chuẩn 35% - 65% của khung hình."""
    if x_center_norm < 0.35:
        return "LEFT"
    if x_center_norm > 0.65:
        return "RIGHT"
    return "CENTER"


class AutonomousFSM:
    GrabYmaxThreshold: float = 0.82
    DropYmaxThreshold: float = 0.74

    def __init__(
        self,
        robot: RobotClient,
        gemini_engine: GeminiER2Engine,
        local_vision: LocalVisionEngine,
        cloud_sync: CloudSyncClient,
        default_engine: str = "HYBRID",
        hybrid_er2_interval_sec: float | None = None,
        on_state_change: Callable[[], Any] | None = None,
    ) -> None:
        self.robot = robot
        self.gemini = gemini_engine
        self.local_vision = local_vision
        self.cloud_sync = cloud_sync
        req_eng = (default_engine or "HYBRID").strip().upper()
        self.desired_engine = req_eng if req_eng in VALID_ENGINES else "HYBRID"
        if self.desired_engine == "ER2_LIVE":
            self.desired_engine = "OFFLINE_YOLO"
        self.active_engine = self.desired_engine
        self.hybrid_fallback_reason: str | None = None
        if not self.gemini.is_configured():
            self.active_engine = "OFFLINE_YOLO"
            if self.desired_engine == "HYBRID":
                self.hybrid_fallback_reason = "UNCONFIGURED"
        self.hybrid_er2_interval_sec: float = max(
            0.05,
            float(
                hybrid_er2_interval_sec
                if hybrid_er2_interval_sec is not None
                else os.getenv("HYBRID_ER2_INTERVAL_SEC", "10.0")
            ),
        )
        self.on_state_change = on_state_change

        self.running: bool = False
        self.continuous: bool = True
        self.phase: FSMPhase = FSMPhase.IDLE
        self.user_prompt: str = ""
        self.session_id: str | None = None

        self.scan_idx: int = 0
        self.lost_ticks: int = 0
        self.yolo_miss_streak: int = 0
        self.carrying_trash: bool = False
        self.is_grabbing_or_dropping: bool = False
        self.target_zone_id = None
        self.navigation = "SCAN"
        self.search_since = time.monotonic()
        self.step_started = time.monotonic()
        self.last_drop = None
        self.locked_waste_type: str = "plastic_bottle"
        self.locked_confidence: float = 0.90
        self.locked_reason: str = ""
        self.evidence_frame: np.ndarray | None = None

        # Trạng thái song song 2 luồng cho HYBRID (OpenVINO liên tục + ER-2 định kỳ 10s bất đồng bộ)
        self.yolo_detection: dict[str, Any] | None = None
        self.aruco_detection: dict[str, Any] | None = None
        self.er2_detection: dict[str, Any] | None = None
        self.er2_detection_ts: float = 0.0
        self.er2_guidance_active: bool = False
        self.last_hybrid_er2_trigger_ts: float = 0.0
        self._er2_verified_current_target: bool = False
        self._er2_verify_task: asyncio.Task | None = None

        self.cycles_completed: int = 0
        self.last_detection: dict[str, Any] | None = None
        self.last_action_note: str = f"Sẵn sàng (HYBRID: OpenVINO + ER-2 {self.hybrid_er2_interval_sec:.0f}s)"
        self._task: asyncio.Task | None = None
        self._frame_provider: Callable[[], np.ndarray] | None = None
        self.live_session = None

        # Nhật ký Terminal Thị Giác (hiển thị OpenVINO chạy lúc nào, gọi ER-2 lúc nào trên /cockpit)
        self._events_lock = threading.Lock()
        self._ai_events: deque[dict[str, Any]] = deque(maxlen=80)
        self._ai_event_seq: int = 0
        self._last_ov_log_ts: float = 0.0
        self._last_ov_log_sig: str = ""
        self._last_tracker_log_ts: float = 0.0
        self._last_skip_log_ts: float = 0.0
        self.record_ai_event(
            "HYBRID",
            f"Khởi tạo bộ não {self.active_engine} (OpenVINO liên tục + ER-2 định kỳ {self.hybrid_er2_interval_sec:.0f}s)",
            "info",
        )

    def set_engine(self, engine_name: str) -> dict[str, Any]:
        req = (engine_name or "HYBRID").strip().upper()
        if req not in VALID_ENGINES:
            raise ValueError(f"Engine không hợp lệ: {engine_name}")
        if req == "ER2_LIVE":
            live_check = self.gemini.check_live_availability()
            if not live_check["ok"]:
                self.desired_engine = "OFFLINE_YOLO"
                self.active_engine = "OFFLINE_YOLO"
                self.hybrid_fallback_reason = None
                self.last_action_note = live_check["notice"]
                return {**live_check, "active_engine": self.active_engine}
        self.desired_engine = req
        if req == "OFFLINE_YOLO":
            self.active_engine = "OFFLINE_YOLO"
            self.hybrid_fallback_reason = None
            notice = "Đã chuyển sang OFFLINE_YOLO"
        elif self.gemini.can_recover_hybrid():
            self.active_engine = req
            self.hybrid_fallback_reason = None
            notice = f"Đã chuyển sang {self.active_engine}"
        else:
            self.active_engine = "OFFLINE_YOLO"
            self.hybrid_fallback_reason = (
                self.gemini.limit_reason
                or self.gemini.last_failure
                or ("UNCONFIGURED" if not self.gemini.is_configured() else "COOLDOWN")
            )
            cd = self.gemini.get_er2_cooldown_remaining()
            if cd > 0 and not self.gemini.is_mission_exhausted() and not self.gemini.is_rpd_exhausted():
                notice = f"Đang hồi chiêu {cd:.0f}s — tạm chạy OFFLINE_YOLO và sẽ tự phục hồi {req}"
            else:
                notice = f"Tạm chạy OFFLINE_YOLO ({self.hybrid_fallback_reason})"
        self.last_action_note = notice
        return {
            "ok": True,
            "active_engine": self.active_engine,
            "desired_engine": self.desired_engine,
            "notice": notice,
        }

    def set_prompt(self, prompt: str) -> str:
        self.user_prompt = (prompt or "").strip()[:300]
        return self.user_prompt

    async def send_prompt_live_aware(self, prompt: str) -> dict[str, Any]:
        saved = self.set_prompt(prompt)
        pushed_to_live = False
        if self.live_session and self.live_session.active and saved:
            pushed_to_live = await self.live_session.send_prompt(saved)
            self.last_action_note = f"Live Session nhận lệnh: {saved}"
        return {"prompt": saved, "pushed_to_live": pushed_to_live}

    async def _notify_state_change(self) -> None:
        if self.on_state_change:
            res = self.on_state_change()
            if asyncio.iscoroutine(res):
                await res

    def record_ai_event(self, source: str, message: str, level: str = "info") -> dict[str, Any]:
        """Ghi 1 dòng log có dấu thời gian vào Terminal Thị giác OpenVINO / ER-2."""
        now = time.time()
        ts_str = datetime.fromtimestamp(now).strftime("%H:%M:%S.%f")[:-3]
        with self._events_lock:
            self._ai_event_seq += 1
            ev = {
                "id": self._ai_event_seq,
                "ts": now,
                "time": ts_str,
                "source": str(source or "HYBRID").upper(),
                "level": str(level or "info").lower(),
                "message": str(message or "").strip()[:220],
            }
            self._ai_events.append(ev)
            return ev

    def get_ai_events(self, limit: int = 50) -> list[dict[str, Any]]:
        with self._events_lock:
            return list(self._ai_events)[-limit:]

    def clear_ai_events(self) -> None:
        with self._events_lock:
            self._ai_events.clear()
        self.record_ai_event("HYBRID", "Đã xóa nhật ký Terminal Thị giác.", "info")

    def _log_openvino_observation(self, yolo_det: dict[str, Any]) -> None:
        """Ghi log OpenVINO thông minh: ghi ngay khi đổi mục tiêu / bàn giao, và nhịp tim 2.5s khi quét nền."""
        now_mono = time.monotonic()
        found = bool(yolo_det.get("found"))
        er2_tracked = bool(yolo_det.get("er2_tracked"))
        wtype = str(yolo_det.get("target_type") or "none")
        conf_pct = int(round(float(yolo_det.get("confidence") or 0.0) * 100))
        zone = str(yolo_det.get("zone") or "NONE")
        fps = float(yolo_det.get("yolo_fps") or self.local_vision.yolo_fps or 0.0)
        dev_short = "iGPU" if self.local_vision.device != "cpu" else "CPU"
        raw_top = str(yolo_det.get("raw_top") or self.local_vision.last_raw_top or "RAW: none")

        if er2_tracked:
            if (now_mono - self._last_tracker_log_ts) >= 2.0:
                self._last_tracker_log_ts = now_mono
                rem = float(yolo_det.get("er2_track_remaining_sec") or 0.0)
                score = int(round(float(yolo_det.get("match_score") or 0.0) * 100))
                self.record_ai_event(
                    "TRACKER",
                    f"Bám vật khó ER-2: {wtype} ({zone} • khớp ảnh {score}%, còn {rem:.1f}s) • {fps:.1f} FPS",
                    "info",
                )
            return

        sig = f"{'F' if found else 'N'}:{wtype}"
        changed = sig != self._last_ov_log_sig
        if changed:
            self._last_ov_log_sig = sig
            self._last_ov_log_ts = now_mono
            if found:
                self.record_ai_event(
                    "OPENVINO",
                    f"Khóa mục tiêu: {wtype} ({conf_pct}%, {zone}) • {fps:.1f} FPS ({dev_short})",
                    "ok",
                )
            else:
                self.record_ai_event(
                    "OPENVINO",
                    f"Không thấy vật đạt ngưỡng — tiếp tục quét ({fps:.1f} FPS | {raw_top})",
                    "info",
                )
            return

        if (now_mono - self._last_ov_log_ts) >= 2.5:
            self._last_ov_log_ts = now_mono
            if found:
                self.record_ai_event(
                    "OPENVINO",
                    f"Bám liên tục: {wtype} ({conf_pct}%, {zone}) • {fps:.1f} FPS ({dev_short})",
                    "info",
                )
            else:
                self.record_ai_event(
                    "OPENVINO",
                    f"Quét liên tục • {fps:.1f} FPS ({dev_short}) | Trống | {raw_top}",
                    "info",
                )

    def _handle_er2_tracker_drop_if_needed(self, yolo_det: dict[str, Any]) -> None:
        """Nếu bộ bám ảnh xác nhận vật thể ER-2 đã rời khung hình -> xóa ngay khung tĩnh & hủy dẫn đường!"""
        if yolo_det.get("er2_tracker_dropped"):
            self.er2_guidance_active = False
            self.er2_detection = None
            self.er2_detection_ts = 0.0
            self.record_ai_event(
                "TRACKER",
                "Vật thể ER-2 đã rời khung hình / đổi vị trí -> Tắt khung bám ngay (0 khung ma)",
                "info",
            )

    def update_continuous_offline_vision(
        self,
        yolo_det: dict[str, Any],
        aruco_det: dict[str, Any],
    ) -> None:
        """Cập nhật kết quả chạy nền liên tục của OpenVINO + ArUco để vẽ HUD mượt và ghi Terminal."""
        self.yolo_detection = yolo_det
        self.aruco_detection = aruco_det
        self._handle_er2_tracker_drop_if_needed(yolo_det)
        self._log_openvino_observation(yolo_det)
        if not self.running:
            if aruco_det.get("found"):
                self.last_detection = aruco_det
            elif yolo_det.get("found") or self.active_engine in ("HYBRID", "OFFLINE_YOLO"):
                self.last_detection = yolo_det

    def is_er2_periodic_in_flight(self) -> bool:
        return self._er2_verify_task is not None and not self._er2_verify_task.done()

    def get_effective_er2_interval_sec(self) -> float:
        return self.gemini.get_recommended_dispatch_interval(self.hybrid_er2_interval_sec)

    def get_hybrid_er2_next_in_sec(self) -> float:
        wait_quota = self.gemini.get_quota_wait_remaining()
        if self.last_hybrid_er2_trigger_ts <= 0.0:
            return max(0.0, round(wait_quota, 1))
        elapsed = time.monotonic() - self.last_hybrid_er2_trigger_ts
        wait_cycle = max(0.0, self.get_effective_er2_interval_sec() - elapsed)
        return max(0.0, round(max(wait_cycle, wait_quota), 1))

    def maybe_recover_hybrid(self) -> bool:
        """Tự phục hồi HYBRID khi người dùng muốn HYBRID, hết hồi chiêu Retry-After và quota cho phép."""
        if self.desired_engine != "HYBRID" or self.active_engine == "HYBRID":
            return False
        if not self.gemini.can_recover_hybrid():
            return False
        prev_reason = self.hybrid_fallback_reason
        self.active_engine = "HYBRID"
        self.hybrid_fallback_reason = None
        self.last_action_note = "Hết hồi chiêu & quota cho phép -> Tự phục hồi HYBRID"
        self.record_ai_event(
            "HYBRID",
            f"✓ Hết hồi chiêu ({prev_reason or 'quota'}) & quota cho phép -> Tự phục hồi HYBRID",
            "ok",
        )
        return True

    def should_skip_periodic_er2(self, active_det: dict[str, Any] | None = None) -> bool:
        """
        Tự động tạm bỏ qua lượt gọi ER-2 định kỳ 10s khi xe đang ở bước kẹp/thả rác
        (đang thực thi G/D, đang mang rác về trạm ArUco ở Pha 4–5, hoặc mục tiêu đã vào tầm kẹp ymax >= 0.82).
        """
        if self.is_grabbing_or_dropping or self.carrying_trash:
            return True
        if self.phase in (
            FSMPhase.PAN_FIND_ZONE,
            FSMPhase.RETURN_AND_DROP,
            FSMPhase.EMERGENCY_STOP,
        ):
            return True
        if self.phase == FSMPhase.APPROACH_AND_GRAB and active_det and active_det.get("found"):
            metrics = compute_box_metrics(active_det.get("box_2d") or [0, 0, 0, 0])
            if metrics["zone"] == "CENTER" and metrics["ymax_norm"] >= self.GrabYmaxThreshold:
                return True
        return False

    def get_active_er2_guidance(self) -> dict[str, Any] | None:
        """Trả về tọa độ dẫn đường từ ER-2 khi OpenVINO chưa bắt được (hiệu lực suốt chu kỳ 10s + đệm)."""
        if self.robot.mode=="ESP32_HTTP":
            return None  # Physical steering needs a match on the current video frame.
        if not self.er2_guidance_active or not self.er2_detection or not self.er2_detection.get("found"):
            return None
        ttl = max(self.hybrid_er2_interval_sec + 2.5, 12.5)
        if (time.time() - self.er2_detection_ts) > ttl:
            self.er2_guidance_active = False
            return None
        return self.er2_detection

    async def _async_hybrid_er2_scan(self, frame_bgr: np.ndarray) -> None:
        """
        Tác vụ ER-2 chạy hoàn toàn bất đồng bộ ở luồng nền mỗi HYBRID_ER2_INTERVAL_SEC (10s):
        - KHÔNG bao giờ khóa vòng lặp video / OpenVINO YOLO26s.
        - Xác nhận lại loại rác & lưu `reason` tiếng Việt để đẩy lên `/live`.
        - Nếu OpenVINO chưa thấy (giấy vo tròn hoặc chai ở xa), bật cờ `er2_guidance_active` để dẫn xe lại gần.
        - Nếu gặp lỗi 429 -> tôn trọng Retry-After, tạm chuyển OFFLINE_YOLO và tự phục hồi HYBRID khi quota cho phép.
        """
        try:
            if self.should_skip_periodic_er2() or not self.gemini.is_configured():
                return
            if self.gemini.get_quota_wait_remaining() > 0 or self.gemini.is_mission_exhausted() or self.gemini.is_rpd_exhausted():
                return

            self.record_ai_event(
                "ER2",
                f"▶ Gọi Gemini ER-2 (chu kỳ {self.hybrid_er2_interval_sec:.0f}s • bất đồng bộ nền, KHÔNG khóa OpenVINO)...",
                "warn",
            )
            await self._notify_state_change()

            started = time.monotonic()
            initial = self.yolo_detection or {}
            generation = self.robot.generation
            er2_det = await self.gemini.analyze_snapshot(
                frame_bgr,
                task_mode="trash",
                user_prompt=self.user_prompt,
                wait_for_rate_limit=False,
            )
            if er2_det.get("throttled"):
                return
            if not er2_det.get("ok"):
                self.active_engine = "OFFLINE_YOLO"
                self.hybrid_fallback_reason = (
                    er2_det.get("limit_reason")
                    or er2_det.get("reason")
                    or self.gemini.last_failure
                    or "WORKER_UNAVAILABLE"
                )
                cd = float(er2_det.get("cooldown_remaining_sec") or self.gemini.get_er2_cooldown_remaining() or 0.0)
                if self.gemini.is_mission_exhausted():
                    self.last_action_note = "Đạt trần 200 lượt/mission -> Chạy 100% OpenVINO"
                    self.record_ai_event("ER2", "⚠ Đạt trần 200 lượt/mission -> Chạy 100% OpenVINO", "err")
                elif self.gemini.is_rpd_exhausted():
                    self.last_action_note = f"Hết hạn mức ngày (RPD) project -> Chạy 100% OpenVINO (chờ {cd:.0f}s)"
                    self.record_ai_event("ER2", f"⚠ Đạt giới hạn RPD project -> Chạy 100% OpenVINO (Retry-After {cd:.0f}s)", "err")
                elif er2_det.get("rate_limited"):
                    self.last_action_note = f"ER-2 dính 429 (Retry-After {cd:.0f}s) -> Tạm chạy OpenVINO, tự phục hồi HYBRID"
                    self.record_ai_event("ER2", f"⚠ 429 Quota (Retry-After {cd:.0f}s) -> Tạm OFFLINE_YOLO, tự phục hồi HYBRID", "err")
                else:
                    self.last_action_note = f"ER-2 tạm gián đoạn ({self.hybrid_fallback_reason}) -> Tạm chạy OpenVINO ({cd:.0f}s)"
                    self.record_ai_event("ER2", f"✗ Lỗi gọi ER-2: {er2_det.get('reason', 'Unknown')} (hồi chiêu {cd:.0f}s)", "err")
                await self._notify_state_change()
                return
            current = self.yolo_detection or {}
            if (time.monotonic()-started > 3 or generation != self.robot.generation or
                    (self.robot.mode=="ESP32_HTTP" and not self.robot.camera_ready())):
                return
            if initial.get("found") and (not current.get("found") or
                    initial.get("target_type") != current.get("target_type") or
                    box_iou_1000(initial["box_2d"],current["box_2d"]) < .25):
                return
            if er2_det.get("found") and current.get("found") and (
                    er2_det.get("target_type") != current.get("target_type") or
                    box_iou_1000(er2_det["box_2d"],current["box_2d"]) < .2):
                return
            if self.should_skip_periodic_er2():
                self.record_ai_event(
                    "HYBRID",
                    "⏭ Bỏ qua kết quả ER-2 vì xe vừa chuyển sang bước kẹp/thả rác",
                    "info",
                )
                return

            if er2_det.get("ok"):
                self.er2_detection = er2_det
                self.er2_detection_ts = time.time()
                lat_ms = int(er2_det.get("latency_ms") or 0)
                lat_tag = f" ({lat_ms}ms)" if lat_ms > 0 else ""
                if er2_det.get("found"):
                    self.locked_waste_type = normalize_waste_type(
                        str(er2_det.get("target_type") or self.locked_waste_type)
                    )
                    self.locked_confidence = float(er2_det.get("confidence") or self.locked_confidence)
                    er2_reason = str(er2_det.get("reason") or "").strip()
                    if er2_reason:
                        self.locked_reason = er2_reason

                    # Chỉ xem là OpenVINO tự thấy nếu found=True và KHÔNG phải đang bám ké từ ER-2
                    yolo_raw_sees_now = bool(
                        self.yolo_detection
                        and self.yolo_detection.get("found")
                        and not self.yolo_detection.get("er2_tracked")
                    )
                    track_ttl = max(self.hybrid_er2_interval_sec + 1.5, 11.5)
                    if not yolo_raw_sees_now:
                        live_now = self._frame_provider() if self._frame_provider is not None else None
                        seeded_ok = self.local_vision.tracker.seed_from_er2(
                            er2_det,
                            frame_bgr=frame_bgr,
                            live_frame_bgr=live_now,
                            ttl_sec=track_ttl,
                        )
                        if seeded_ok:
                            self.er2_guidance_active = True
                            self.last_action_note = (
                                f"[ER-2 10s Dẫn đường: {self.locked_waste_type}] {er2_reason}"
                            )
                            self.record_ai_event(
                                "ER2",
                                f"✓ ER-2{lat_tag}: {self.locked_waste_type} ({self.locked_confidence:.0%}, {er2_det.get('zone', 'CENTER')}) -> Đã khớp khung sống & bám {track_ttl:.0f}s | {er2_reason}",
                                "ok",
                            )
                        else:
                            # Trong 1.5s chờ ER-2, vật đã biến mất khỏi camera -> hủy khung ma ngay!
                            self.er2_guidance_active = False
                            self.er2_detection = None
                            self.er2_detection_ts = 0.0
                            self.record_ai_event(
                                "TRACKER",
                                f"⏭ ER-2{lat_tag} thấy {self.locked_waste_type} trên ảnh cũ nhưng vật đã rời khung sống -> Hủy khung ma",
                                "info",
                            )
                    else:
                        self.er2_guidance_active = False
                        self.last_action_note = (
                            f"[ER-2 10s Xác nhận: {self.locked_waste_type}] {er2_reason}"
                        )
                        self.record_ai_event(
                            "ER2",
                            f"✓ ER-2{lat_tag} xác nhận: {self.locked_waste_type} ({self.locked_confidence:.0%}) | {er2_reason}",
                            "ok",
                        )
                    self._er2_verified_current_target = True
                else:
                    self.er2_guidance_active = False
                    self.record_ai_event(
                        "ER2",
                        f"• ER-2{lat_tag}: Không có rác tái chế ({er2_det.get('reason', '')})",
                        "info",
                    )
                    yolo_det = self.yolo_detection
                    if (
                        yolo_det
                        and yolo_det.get("found")
                        and not yolo_det.get("er2_tracked")
                        and float(yolo_det.get("confidence") or 0.0) < 0.50
                    ):
                        suspect_box = yolo_det.get("box_2d") or [0, 0, 0, 0]
                        self.local_vision.tracker.suppress_false_positive_region(suspect_box, duration_sec=6.0)
                        self.yolo_detection = None
                        if self.phase == FSMPhase.APPROACH_AND_GRAB:
                            await self.robot.send_command("S")
                            self._er2_verified_current_target = False
                            self.phase = FSMPhase.PAN_SCAN_TRASH
                        self.last_action_note = f"[ER-2 Loại trừ đồ vật không phải rác]: {er2_det.get('reason', '')}"
                        self.record_ai_event("HYBRID", self.last_action_note, "warn")
                if self.gemini.is_mission_exhausted() or self.gemini.is_rpd_exhausted():
                    self.active_engine = "OFFLINE_YOLO"
                    self.hybrid_fallback_reason = (
                        "MISSION_LIMIT" if self.gemini.is_mission_exhausted() else "PROJECT_RPD_LIMIT"
                    )
                    self.record_ai_event(
                        "HYBRID",
                        f"⚠ Đạt hạn mức ({self.hybrid_fallback_reason}) -> Tạm chuyển OFFLINE_YOLO",
                        "warn",
                    )
            await self._notify_state_change()
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    def maybe_trigger_periodic_er2(
        self,
        frame_bgr: np.ndarray,
        active_det: dict[str, Any] | None = None,
    ) -> bool:
        """Kích hoạt 1 lượt ER-2 bất đồng bộ theo chu kỳ kiểm tra 10s và quota thực tế project; tự phục hồi HYBRID khi đủ điều kiện."""
        self.maybe_recover_hybrid()
        if self.active_engine != "HYBRID":
            return False
        if self.should_skip_periodic_er2(active_det=active_det):
            now_m = time.monotonic()
            if (
                self.last_hybrid_er2_trigger_ts > 0.0
                and (now_m - self.last_hybrid_er2_trigger_ts) >= self.hybrid_er2_interval_sec
                and (now_m - self._last_skip_log_ts) >= 3.0
            ):
                self._last_skip_log_ts = now_m
                self.record_ai_event(
                    "HYBRID",
                    f"⏭ Tạm bỏ qua ER-2 định kỳ (xe đang ở bước kẹp/thả hoặc {self.phase.value})",
                    "info",
                )
            return False
        if self.gemini.is_mission_exhausted() or self.gemini.is_rpd_exhausted():
            self.active_engine = "OFFLINE_YOLO"
            self.hybrid_fallback_reason = (
                "MISSION_LIMIT" if self.gemini.is_mission_exhausted() else "PROJECT_RPD_LIMIT"
            )
            return False
        if not self.gemini.is_configured() or self.gemini.get_quota_wait_remaining() > 0:
            return False
        if self.is_er2_periodic_in_flight():
            return False

        now_mono = time.monotonic()
        eff_interval = self.get_effective_er2_interval_sec()
        if (
            self.last_hybrid_er2_trigger_ts > 0.0
            and (now_mono - self.last_hybrid_er2_trigger_ts) < eff_interval
        ):
            return False

        self.last_hybrid_er2_trigger_ts = now_mono
        self._er2_verify_task = asyncio.create_task(self._async_hybrid_er2_scan(frame_bgr.copy()))
        return True

    async def detect_trash_phase1(self, frame_bgr: np.ndarray) -> dict[str, Any]:
        """
        Nhận diện rác ở Pha 1 (PAN_SCAN_TRASH):
        - OFFLINE_YOLO : chỉ dùng YOLO (tự phục hồi HYBRID nếu hết hồi chiêu & quota cho phép).
        - ER2_SNAPSHOT : gọi ER-2 (nếu dính 429/lỗi mạng thì tự động fallback sang YOLO).
        - HYBRID       : chạy YOLO liên tục; ER-2 chạy nền theo chu kỳ 10s điều chỉnh theo quota project.
        """
        self.maybe_recover_hybrid()
        if self.active_engine == "OFFLINE_YOLO":
            det = await asyncio.to_thread(self.local_vision.detect_trash_yolo, frame_bgr)
            self.yolo_detection = det
            self.last_detection = det
            return det

        if self.active_engine == "ER2_SNAPSHOT":
            det = await self.gemini.analyze_snapshot(
                frame_bgr,
                task_mode="trash",
                user_prompt=self.user_prompt,
                wait_for_rate_limit=False,
            )
            if det.get("ok"):
                self.er2_detection = det
                self.er2_detection_ts = time.time()
            elif self.running:
                yolo_det = await asyncio.to_thread(self.local_vision.detect_trash_yolo, frame_bgr)
                yolo_det["fallback_from"] = "ER2_SNAPSHOT"
                self.yolo_detection = yolo_det
                det = yolo_det
            self.last_detection = det
            return det

        # Chế độ mặc định HYBRID: OpenVINO YOLO26s chạy liên tục mọi khung hình (0 bị khóa);
        # ER-2 kích hoạt bất đồng bộ mỗi HYBRID_ER2_INTERVAL_SEC (10s) ở luồng nền.
        yolo_det = await asyncio.to_thread(self.local_vision.detect_trash_yolo, frame_bgr)
        self.yolo_detection = yolo_det
        self._handle_er2_tracker_drop_if_needed(yolo_det)
        self._log_openvino_observation(yolo_det)

        if yolo_det.get("found"):
            self.yolo_miss_streak = 0
            if not yolo_det.get("er2_tracked"):
                if self.er2_guidance_active:
                    self.record_ai_event(
                        "HYBRID",
                        f"★ OpenVINO nhìn thấy {yolo_det.get('target_type')} ({float(yolo_det.get('confidence', 0)):.0%}) -> Tiếp quản từ ER-2!",
                        "ok",
                    )
                self.er2_guidance_active = False
            self.last_detection = yolo_det
            self.maybe_trigger_periodic_er2(frame_bgr, active_det=yolo_det)
            return yolo_det

        # OpenVINO chưa thấy -> kích hoạt ER-2 bất đồng bộ nếu tới chu kỳ 10s (KHÔNG chờ chặn luồng!)
        self.yolo_miss_streak += 1
        self.maybe_trigger_periodic_er2(frame_bgr, active_det=None)

        guided = self.get_active_er2_guidance()
        if guided is not None:
            self.last_detection = guided
            return guided

        self.last_detection = yolo_det
        return yolo_det

    async def detect_trash_phase3_tracking(self, frame_bgr: np.ndarray) -> dict[str, Any]:
        """
        Bám mục tiêu ở Pha 3 (APPROACH_AND_GRAB):
        - OFFLINE_YOLO : chạy 100% bằng OpenVINO (tự phục hồi HYBRID khi quota cho phép).
        - HYBRID       : OpenVINO chạy liên tục và tiếp quản ngay khi nhìn thấy rác (0 chặn luồng).
                         Mỗi 10s kiểm tra & điều chỉnh nhịp gọi ER-2 theo quota thực tế của project (tự bỏ qua nếu đang vào tầm kẹp/thả).
                         Nếu OpenVINO chưa thấy (giấy vo tròn hoặc chai ở xa), dùng bộ bám thích ứng ER-2
                         (hoặc tọa độ ER-2) dẫn xe tiến lại gần cho đến khi OpenVINO bắt được và tiếp quản!
        """
        self.maybe_recover_hybrid()
        if self.active_engine in ("HYBRID", "OFFLINE_YOLO"):
            yolo_det = await asyncio.to_thread(self.local_vision.detect_trash_yolo, frame_bgr)
            self.yolo_detection = yolo_det
            self._handle_er2_tracker_drop_if_needed(yolo_det)
            self._log_openvino_observation(yolo_det)
            if yolo_det.get("found"):
                if not yolo_det.get("er2_tracked"):
                    if self.er2_guidance_active:
                        self.record_ai_event(
                            "HYBRID",
                            f"★ OpenVINO nhìn thấy {yolo_det.get('target_type')} ({float(yolo_det.get('confidence', 0)):.0%}) -> Tiếp quản từ ER-2!",
                            "ok",
                        )
                    self.er2_guidance_active = False
                self.last_detection = yolo_det
                if self.active_engine == "HYBRID":
                    self.maybe_trigger_periodic_er2(frame_bgr, active_det=yolo_det)
                return yolo_det

            if self.active_engine == "HYBRID":
                self.maybe_trigger_periodic_er2(frame_bgr, active_det=None)
                guided = self.get_active_er2_guidance()
                if guided is not None:
                    self.last_detection = guided
                    return guided

            self.last_detection = yolo_det
            return yolo_det

        # Chế độ thuần ER2_SNAPSHOT
        det = await self.gemini.analyze_snapshot(
            frame_bgr,
            task_mode="trash",
            user_prompt=self.user_prompt,
            wait_for_rate_limit=False,
        )
        if not det.get("ok") and self.running:
            det = await asyncio.to_thread(self.local_vision.detect_trash_yolo, frame_bgr)
            self.yolo_detection = det
        else:
            self.er2_detection = det
            self.er2_detection_ts = time.time()
        self.last_detection = det
        return det

    async def detect_drop_zone(self, frame_bgr: np.ndarray) -> dict[str, Any]:
        marker = detect_aruco_zone(frame_bgr,target_id=self.target_zone_id,
                                   drop_ymax_threshold=self.DropYmaxThreshold)
        self.aruco_detection = self.last_detection = marker
        return marker

    async def _seek_station(self, detection):
        angle = SCAN_ANGLES[self.scan_idx % len(SCAN_ANGLES)]
        self.scan_idx += 1
        x,y,heading=self.robot.estimate_pose()
        station=detection.get("station_center")
        if station is not None:
            self.navigation="STATION"
            # Other bins locate the station; approach the cluster only with room to move.
            offset = station-.5 + (self.robot.cam_angle-90)/120
            cmd = ("R" if offset>0 else "L") if abs(offset)>.15 else "V"
        elif self.robot.home_estimate_valid and math.hypot(x,y)>35 and time.monotonic()-self.search_since<12:
            self.navigation="DEAD_RECKONING"
            error=math.atan2(-y,-x)-heading
            error=math.atan2(math.sin(error),math.cos(error))
            cmd = ("R" if error>0 else "L") if abs(error)>.35 else "V"
        else:
            self.navigation="SCAN"
            cmd="S"
        if cmd=="V" and (self.robot.distance_cm or 0)<25: cmd="S"
        await self._command(cmd)
        await self._command(f"P{angle}")

    async def _command(self, cmd):
        if cmd!="S" and self.robot.mode=="ESP32_HTTP" and time.monotonic()-self.step_started>.75:
            await self.robot.emergency_stop()
            self.running=False
            self.phase=FSMPhase.EMERGENCY_STOP
            raise RuntimeError("Stale perception")
        entry = await self.robot.send_command(cmd)
        if not entry["ok"] or (cmd in ("G","D") and entry["reply"]!={"G":"DONE:GRAB","D":"DONE:DROP"}[cmd]):
            self.running = False
            self.phase = FSMPhase.EMERGENCY_STOP
            raise RuntimeError("Command failed: " + entry["reply"])
        return entry

    async def step_once(
        self,
        frame_bgr: np.ndarray,
        detection_override: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Thực thi đúng 1 nhịp suy luận & điều khiển của máy trạng thái 5 pha."""
        self.step_started=time.monotonic()
        if self.phase == FSMPhase.EMERGENCY_STOP:
            return self.get_state()
        if self.step_started-self.search_since > (45 if self.carrying_trash else 60):
            await self.robot.emergency_stop()
            self.running=False
            self.phase=FSMPhase.EMERGENCY_STOP
            self.last_action_note="Search timeout"
            return self.get_state()
        if self.phase == FSMPhase.IDLE:
            self.phase = FSMPhase.PAN_SCAN_TRASH

        # PHA 1: PAN_SCAN_TRASH
        if self.phase == FSMPhase.PAN_SCAN_TRASH:
            det = (
                detection_override
                if detection_override is not None
                else await self.detect_trash_phase1(frame_bgr)
            )
            self.last_detection = det
            if det.get("found") and det.get("target_type") in ZONE_IDS:
                await self._command("S")
                self.locked_waste_type = normalize_waste_type(str(det.get("target_type") or "plastic_bottle"))
                self.locked_confidence = float(det.get("confidence") or 0.90)
                det_reason = str(det.get("reason") or "").strip()
                if det.get("source_stream") == "ER2" or not self.locked_reason:
                    self.locked_reason = det_reason
                self.evidence_frame = frame_bgr.copy()
                self.lost_ticks = 0
                self.phase = FSMPhase.ALIGN_BODY_TO_CAM
                src_tag = det.get("source_stream", self.active_engine)
                self.last_action_note = (
                    f"[{src_tag}] Phát hiện {self.locked_waste_type} -> Căn hướng thân xe"
                )
            else:
                angle = SCAN_ANGLES[self.scan_idx % len(SCAN_ANGLES)]
                self.scan_idx += 1
                if det.get("ok") and self.robot.sensors_ok() and self.robot.distance_cm > 20:
                    await self._command("V")
                else:
                    await self._command("S")
                await self._command(f"P{angle}")
                cd = self.gemini.get_er2_cooldown_remaining()
                cd_note = f" (ER-2 hồi chiêu {cd:.0f}s)" if cd > 0 else ""
                self.last_action_note = f"Quét cổ cam P{angle}° tìm rác{cd_note}"

        # PHA 2: ALIGN_BODY_TO_CAM
        elif self.phase == FSMPhase.ALIGN_BODY_TO_CAM:
            cam_deg = self.robot.cam_angle
            if abs(cam_deg-90)>12:
                await self._command("L" if cam_deg<90 else "R")
                await asyncio.sleep(min(.24,abs(cam_deg-90)/240))
            await self._command("S")
            await self._command("C1")
            self.last_action_note="Camera 90° — reacquire target"
            self.phase = FSMPhase.APPROACH_AND_GRAB

        # PHA 3: APPROACH_AND_GRAB (Bám vùng giữa 35%-65% bằng YOLO, kẹp khi ymax >= 0.82)
        elif self.phase == FSMPhase.APPROACH_AND_GRAB:
            det = (
                detection_override
                if detection_override is not None
                else await self.detect_trash_phase3_tracking(frame_bgr)
            )
            self.last_detection = det
            if not det.get("found") or det.get("target_type") != self.locked_waste_type:
                self.lost_ticks += 1
                await self._command("S")
                if self.lost_ticks >= 3:
                    self.lost_ticks = 0
                    self._er2_verified_current_target = False
                    self.phase = FSMPhase.PAN_SCAN_TRASH
                    self.last_action_note = "Mất dấu vật thể -> Quay lại quét PAN_SCAN_TRASH"
                else:
                    self.last_action_note = f"Tạm mất dấu ({self.lost_ticks}/3), giữ phanh chờ YOLO bắt lại"
            else:
                self.lost_ticks = 0
                self.evidence_frame = frame_bgr.copy()
                metrics = compute_box_metrics(det.get("box_2d") or [0, 0, 0, 0])
                zone = classify_zone_35_65(metrics["x_center_norm"])
                ymax_norm = metrics["ymax_norm"]

                if zone == "LEFT":
                    await self._command("L")
                    self.last_action_note = f"Lệch trái ({metrics['x_center_norm']:.0%} < 35%) -> Bẻ lái L"
                elif zone == "RIGHT":
                    await self._command("R")
                    self.last_action_note = f"Lệch phải ({metrics['x_center_norm']:.0%} > 65%) -> Bẻ lái R"
                else:
                    if ymax_norm >= self.GrabYmaxThreshold:
                        if self.robot.mode=="ESP32_HTTP" and (not self.robot.sensors_ok() or
                                not 2 <= self.robot.distance_cm <= 30 or self.robot.cam_angle!=90 or
                                det.get("er2_tracked") or det.get("coasting") or det.get("source_stream")=="ER2"):
                            await self._command("S")
                            return self.get_state()
                        self.is_grabbing_or_dropping = True
                        try:
                            await self._command("S")
                            grab_res = await self._command("G")
                        finally:
                            self.is_grabbing_or_dropping = False
                        self.target_zone_id = ZONE_IDS[self.locked_waste_type]
                        self.search_since = time.monotonic()
                        self.carrying_trash = True
                        self.er2_guidance_active = False
                        self._er2_verified_current_target = False
                        self.scan_idx = 0
                        self.phase = FSMPhase.PAN_FIND_ZONE
                        self.last_action_note = (
                            f"Đạt tầm kẹp (ymax={ymax_norm:.2f} >= 0.82) -> {grab_res['reply']} -> ArUco {self.target_zone_id}"
                        )
                    else:
                        await self._command("V")
                        self.last_action_note = (
                            f"Bám giữa ({metrics['x_center_norm']:.0%}), tiến tới mục tiêu (ymax={ymax_norm:.2f}/0.82)"
                        )

        # PHA 4: PAN_FIND_ZONE (Tìm biển ArUco ID=0 cục bộ)
        elif self.phase == FSMPhase.PAN_FIND_ZONE:
            zone_det = (
                detection_override
                if detection_override is not None
                else await self.detect_drop_zone(frame_bgr)
            )
            self.last_detection = zone_det
            if zone_det.get("found") and zone_det.get("marker_id")==self.target_zone_id and self.target_zone_id is not None:
                cam_deg = self.robot.cam_angle
                if cam_deg < 78:
                    await self._command("L")
                elif cam_deg > 102:
                    await self._command("R")
                await self._command("C1")
                self.lost_ticks = 0
                self.phase = FSMPhase.RETURN_AND_DROP
                self.navigation="TARGET_MARKER"
                self.last_action_note = f"ArUco {self.target_zone_id}"
            else:
                await self._seek_station(zone_det)

        # PHA 5: RETURN_AND_DROP
        elif self.phase == FSMPhase.RETURN_AND_DROP:
            zone_det = (
                detection_override
                if detection_override is not None
                else await self.detect_drop_zone(frame_bgr)
            )
            self.last_detection = zone_det
            if not zone_det.get("found") or self.target_zone_id is None or zone_det.get("marker_id")!=self.target_zone_id:
                self.lost_ticks += 1
                await self._command("S")
                if self.lost_ticks >= 3:
                    self.lost_ticks = 0
                    self.phase = FSMPhase.PAN_FIND_ZONE
                    self.last_action_note = "Mất dấu trạm ArUco -> Quét lại PAN_FIND_ZONE"
            else:
                self.lost_ticks = 0
                metrics = compute_box_metrics(zone_det.get("box_2d") or [0, 0, 0, 0])
                zone = classify_zone_35_65(metrics["x_center_norm"])
                ymax_norm = metrics["ymax_norm"]

                if zone == "LEFT":
                    await self._command("L")
                    self.last_action_note = "Căn trái về trạm ArUco (L)"
                elif zone == "RIGHT":
                    await self._command("R")
                    self.last_action_note = "Căn phải về trạm ArUco (R)"
                else:
                    if ymax_norm >= self.DropYmaxThreshold:
                        if (not self.carrying_trash or self.robot.cam_angle!=90 or not zone_det.get("pose_ok") or
                                not self.robot.sensors_ok() or not 2 <= self.robot.distance_cm <= 30):
                            await self._command("S")
                            self.last_action_note="Drop blocked: pose/range"
                            return self.get_state()
                        self.is_grabbing_or_dropping = True
                        try:
                            await self._command("S")
                            drop_res = await self._command("D")
                        finally:
                            self.is_grabbing_or_dropping = False
                        self.last_drop={"reply":drop_res["reply"],"marker_id":self.target_zone_id,"type":self.locked_waste_type}
                        self.robot.mark_station()
                        self.target_zone_id=None
                        self.search_since=time.monotonic()
                        self.carrying_trash = False
                        self.er2_guidance_active = False
                        snap = self.evidence_frame if self.evidence_frame is not None else frame_bgr
                        drop_note = (
                            self.locked_reason
                            or f"Cycle #{self.cycles_completed + 1} ({drop_res['reply']})"
                        )
                        sync_res = await self.cloud_sync.push_collection_log(
                            frame_bgr=snap,
                            waste_type=self.locked_waste_type,
                            confidence=self.locked_confidence,
                            session_id=self.session_id,
                            source=self.robot.mode, drop_ack=drop_res["reply"],
                            note=drop_note,
                        )
                        self.locked_reason = ""
                        self.cycles_completed += 1
                        if self.continuous and self.running:
                            self.phase = FSMPhase.PAN_SCAN_TRASH
                        else:
                            self.phase = FSMPhase.IDLE
                            self.running = False
                        self.last_action_note = (
                            f"Đã thả rác ({drop_res['reply']}) & đồng bộ Cloud: "
                            f"{'OK' if sync_res.get('ok') else sync_res.get('error')}"
                        )
                    else:
                        await self._command("V")
                        self.last_action_note = f"Đang tiến vào trạm thả rác (ymax={ymax_norm:.2f})"

        await self._notify_state_change()
        return self.get_state()

    async def _run_loop(self) -> None:
        try:
            while self.running:
                if self._frame_provider is not None:
                    frame = self._frame_provider()
                    await self.step_once(frame)
                await asyncio.sleep(0.35 if self.active_engine in ("HYBRID", "OFFLINE_YOLO") else 0.55)
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            self.last_action_note = f"Lỗi vòng lặp FSM: {exc}"
            self.running = False
            self.phase = FSMPhase.EMERGENCY_STOP
            await self.robot.emergency_stop()

    async def _on_live_event(self, event: dict[str, Any]) -> None:
        ev_type = event.get("type")
        if ev_type == "live_text" and event.get("text"):
            self.last_action_note = f"[LIVE] {event['text']}"
        elif ev_type == "live_error":
            err_msg = str(event.get("error", ""))
            if "429" in err_msg or "quota" in err_msg.lower():
                self.gemini.trigger_429_cooldown(25.0, reason=err_msg)
            self.running = False
            self.last_action_note = f"[LIVE ERROR] {err_msg}"
            await self.robot.send_command("S")
        elif ev_type == "live_stopped" and self.running:
            self.running = False
            self.phase = FSMPhase.IDLE
        await self._notify_state_change()

    async def start(
        self,
        frame_provider: Callable[[], np.ndarray],
        continuous: bool = True,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        if self.running and (
            (self._task and not self._task.done())
            or (self.live_session and self.live_session.active)
        ):
            return self.get_state()

        self._frame_provider = frame_provider
        self.continuous = continuous
        if session_id is not None:
            self.session_id = session_id or None
        if self.active_engine=="ER2_SNAPSHOT":
            self.active_engine="HYBRID" if self.gemini.is_configured() else "OFFLINE_YOLO"
        self.running = True
        self.phase = FSMPhase.PAN_FIND_ZONE if self.carrying_trash else FSMPhase.PAN_SCAN_TRASH
        self.search_since = time.monotonic()
        self.scan_idx = 0
        self.lost_ticks = 0
        self.yolo_miss_streak = 0
        self.is_grabbing_or_dropping = False
        self.er2_guidance_active = False
        self.last_hybrid_er2_trigger_ts = 0.0
        self._er2_verified_current_target = False

        self.last_action_note = f"Đã bật Tự hành 5 pha ({self.active_engine})"
        self._task = asyncio.create_task(self._run_loop())
        await self._notify_state_change()
        return self.get_state()

    async def stop(self) -> dict[str, Any]:
        self.running = False
        if self._er2_verify_task and not self._er2_verify_task.done():
            self._er2_verify_task.cancel()
        if self.live_session and self.live_session.active:
            await self.live_session.stop()
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        self._task = None
        self.phase = FSMPhase.IDLE
        await self.robot.send_command("S")
        self.last_action_note = "Đã dừng chế độ Tự hành / Live Session"
        await self._notify_state_change()
        return self.get_state()

    async def emergency_stop(self) -> dict[str, Any]:
        """Ngắt khẩn cấp ngay lập tức mọi tác vụ tự hành / Live Session và gửi lệnh phanh 'S'."""
        self.running = False
        stop_entry = await self.robot.emergency_stop()
        if self._er2_verify_task and not self._er2_verify_task.done():
            self._er2_verify_task.cancel()
        if self.live_session and self.live_session.active:
            await self.live_session.stop()
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        self._task = None
        self.phase = FSMPhase.EMERGENCY_STOP
        if stop_entry["ok"] and self.robot.mode == "ESP32_HTTP":
            self.last_action_note = (
                "PHANH KHẨN CẤP — Đã nhận ACK OK:STOP (phần mềm không đo bánh xe)"
            )
        elif stop_entry["ok"] and self.robot.mode == "SIMULATOR":
            self.last_action_note = "PHANH KHẨN CẤP — Chỉ dừng mô phỏng (SIMULATOR)"
        else:
            self.last_action_note = (
                f"PHANH KHẨN CẤP — CHƯA XÁC NHẬN ({stop_entry['reply']}); dùng dừng vật lý!"
            )
        await self._notify_state_change()
        return {
            "ok": stop_entry["ok"],
            "phase": self.phase.value,
            "running": self.running,
            "mode": self.robot.mode,
            "robot_reply": stop_entry["reply"],
            "entry": stop_entry,
            "robot": self.robot.get_state(),
            "timestamp": time.time(),
        }

    def get_recent_er2_detection(self, ttl_sec: float | None = None) -> dict[str, Any] | None:
        eff_ttl = ttl_sec if ttl_sec is not None else max(self.hybrid_er2_interval_sec + 1.0, 10.0)
        if self.er2_detection and (time.time() - self.er2_detection_ts) <= eff_ttl:
            return self.er2_detection
        return None

    def get_state(self) -> dict[str, Any]:
        phase_idx = (
            FIVE_PHASES_ORDER.index(self.phase.value) + 1
            if self.phase.value in FIVE_PHASES_ORDER
            else 0
        )
        live_state = (
            self.live_session.get_state()
            if self.live_session is not None
            else {
                "active": False,
                "status": "IDLE",
                "model": LIVE_MODEL,
                "frames_sent": 0,
                "tool_calls_count": 0,
                "last_model_text": "",
                "last_error": None,
                "started_at": None,
                "recent_events": [],
            }
        )
        return {
            "running": self.running,
            "active_engine": self.active_engine,
            "desired_engine": self.desired_engine,
            "hybrid_er2_interval_sec": self.hybrid_er2_interval_sec,
            "hybrid_er2_effective_interval_sec": self.get_effective_er2_interval_sec(),
            "hybrid_er2_next_in_sec": self.get_hybrid_er2_next_in_sec(),
            "hybrid_er2_in_flight": self.is_er2_periodic_in_flight(),
            "hybrid_fallback_reason": self.hybrid_fallback_reason,
            "hybrid_auto_recover_pending": (
                self.desired_engine == "HYBRID"
                and self.active_engine == "OFFLINE_YOLO"
                and self.gemini.is_configured()
                and not self.gemini.is_mission_exhausted()
            ),
            "er2_guidance_active": self.er2_guidance_active,
            "is_grabbing_or_dropping": self.is_grabbing_or_dropping,
            "phase": self.phase.value,
            "phase_index": phase_idx,
            "phases_order": FIVE_PHASES_ORDER,
            "carrying_trash": self.carrying_trash,
            "carried_type": self.locked_waste_type if self.carrying_trash else None,
            "target_zone_id":self.target_zone_id, "last_drop":self.last_drop,
            "detected_ids":(self.aruco_detection or {}).get("detected_ids",[]), "navigation":self.navigation,
            "cycles_completed": self.cycles_completed,
            "user_prompt": self.user_prompt,
            "session_id": self.session_id,
            "last_action_note": self.last_action_note,
            "last_detection": self.last_detection,
            "yolo_detection": self.yolo_detection,
            "er2_detection": self.get_recent_er2_detection(),
            "last_cloud_sync": self.cloud_sync.last_sync,
            "live_session": live_state,
        }
