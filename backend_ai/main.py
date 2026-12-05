"""Local FastAPI cockpit, camera safety monitoring and YOLO26s / Worker ER-2 orchestration."""
from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import math
import os
from pathlib import Path
import threading
import time
from typing import Any

import cv2
import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.middleware.trustedhost import TrustedHostMiddleware
import numpy as np
from pydantic import BaseModel

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

from autonomous_fsm import AutonomousFSM, FSMPhase
from cloud_sync import CloudSyncClient
from gemini_er2 import GeminiER2Engine
from generate_aruco import generate_aruco_marker_png
from robot_config import rover_ip, video_source as configured_video
from robot_client import RobotClient
from vision_local import LocalVisionEngine, box_iou_1000, detect_aruco_zone


class CameraStream:
    """Quản lý đọc Webcam laptop (VIDEO_SOURCE=0) hoặc tự sinh khung hình giả lập 640x480."""

    def __init__(self, source: str | int = "0") -> None:
        self.raw_source = str(source).strip()
        self.cap: cv2.VideoCapture | None = None
        self.using_synthetic: bool = False
        self.received_at = 0.0
        self.frame_seq = 0
        self._cached_raw_jpeg_seq = 0
        self._cached_raw_jpeg: bytes | None = None
        self.lock = threading.Lock()
        self.latest_frame: np.ndarray | None = None
        self.running = False
        self._thread: threading.Thread | None = None
        self._tick = 0
        self._aruco_patches = {}

    def _prepare_aruco_patch(self,marker_id=0):
        if marker_id not in self._aruco_patches:
            path = BASE_DIR / "assets" / f"aruco_zone_id{marker_id}.png"
            if not path.exists():
                generate_aruco_marker_png(path,marker_id=marker_id)
            self._aruco_patches[marker_id] = cv2.resize(cv2.imread(str(path)),(120,120))
        return self._aruco_patches[marker_id]

    def generate_synthetic_frame(self, cam_angle: int = 90, show_aruco: bool = False) -> np.ndarray:
        """Tạo frame mô phỏng 640x480 mượt khi máy tính không cắm webcam hoặc camera bận."""
        self._tick += 1
        h, w = 480, 640
        frame = np.zeros((h, w, 3), dtype=np.uint8)

        frame[:210, :] = (28, 22, 8)
        frame[210:, :] = (20, 34, 10)

        pan_px = int((90 - cam_angle) * 2.2)
        for i in range(-6, 7):
            x_top = w // 2 + i * 32 + (pan_px % 32)
            x_bot = w // 2 + i * 96 + (pan_px % 96)
            cv2.line(frame, (x_top, 210), (x_bot, h), (65, 90, 30), 1)

        if show_aruco:
            patch = self._prepare_aruco_patch(fsm_controller.target_zone_id or 0)
            ax = max(20, min(w - 140, w // 2 - 60 + int(math.sin(self._tick * 0.05) * 25) + pan_px // 2))
            ay = 225
            frame[ay : ay + 120, ax : ax + 120] = patch
        else:
            bx = max(60, min(w - 60, int(w * 0.5 + math.sin(self._tick * 0.04) * 26 + pan_px * 0.6)))
            by = 320
            cv2.rectangle(frame, (bx - 22, by - 52), (bx + 22, by + 44), (210, 165, 45), -1)
            cv2.rectangle(frame, (bx - 22, by - 14), (bx + 22, by + 12), (110, 200, 50), -1)
            cv2.rectangle(frame, (bx - 9, by - 64), (bx + 9, by - 52), (235, 110, 20), -1)

        cv2.putText(
            frame,
            "SYNTHETIC FALLBACK STREAM (NO WEBCAM)",
            (14, h - 14),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.46,
            (160, 230, 190),
            1,
            cv2.LINE_AA,
        )
        return frame

    def start(self) -> None:
        if self.running:
            return
        self.running = True
        if os.getenv("ECOROVER_FORCE_SYNTHETIC_CAM", "0") == "1":
            self.using_synthetic = True
            return
        self._thread = threading.Thread(target=self._capture_worker, daemon=True)
        self._thread.start()

    def _open_capture(self) -> cv2.VideoCapture | None:
        src: int | str = int(self.raw_source) if self.raw_source.isdigit() else self.raw_source
        if isinstance(src, int) and os.name == "nt":
            cap = cv2.VideoCapture(src, cv2.CAP_DSHOW)
            if cap.isOpened():
                cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
                cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
                return cap
            cap.release()
        if isinstance(src,str) and src.startswith("http://"):
            cap = cv2.VideoCapture(src, cv2.CAP_FFMPEG, [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 2500, cv2.CAP_PROP_READ_TIMEOUT_MSEC, 1200])
        else:
            cap = cv2.VideoCapture(src)
        if cap.isOpened():
            cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
            cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
            return cap
        cap.release()
        return None

    def _capture_worker(self) -> None:
        cap = self._open_capture()
        if cap is None:
            self.using_synthetic = True
            return
        self.cap = cap
        fail_streak = 0
        is_http = self.raw_source.startswith("http://")
        while self.running:
            ok, frame = cap.read()
            if ok and frame is not None and frame.size > 0:
                fail_streak = 0
                if frame.shape[1] != 640 or frame.shape[0] != 480:
                    frame = cv2.resize(frame, (640, 480), interpolation=cv2.INTER_AREA)
                with self.lock:
                    self.latest_frame = frame
                    self.received_at = time.monotonic()
                    self.frame_seq += 1
                    self._cached_raw_jpeg = None
                    self.using_synthetic = False
            else:
                fail_streak += 1
                with self.lock:
                    self.using_synthetic = True
                    self.latest_frame = None
                    self.received_at = 0.0
                    self._cached_raw_jpeg = None
                if is_http and fail_streak >= 2:
                    break
                time.sleep(0.05)
            time.sleep(0.025)
        cap.release()

    def fresh(self):
        return not self.using_synthetic and self.latest_frame is not None and time.monotonic()-self.received_at < 0.75

    def get_frame(self, cam_angle: int = 90, show_aruco: bool = False, physical: bool = False) -> np.ndarray:
        with self.lock:
            if self.fresh():
                return self.latest_frame.copy()
        if physical:
            raise RuntimeError("Camera unavailable or stale")
        self.using_synthetic = True
        return self.generate_synthetic_frame(cam_angle=cam_angle, show_aruco=show_aruco)

    def get_fresh_raw_jpeg(self) -> tuple[int, bytes] | None:
        with self.lock:
            if not self.fresh():
                return None
            if self._cached_raw_jpeg is not None and self._cached_raw_jpeg_seq == self.frame_seq:
                return self.frame_seq, self._cached_raw_jpeg
            frame = self.latest_frame.copy()
            seq = self.frame_seq
        ok, encoded = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
        if not ok:
            return None
        data = encoded.tobytes()
        with self.lock:
            if self.frame_seq == seq and self.fresh():
                self._cached_raw_jpeg_seq = seq
                self._cached_raw_jpeg = data
        return seq, data

    def stop(self) -> None:
        self.running = False
        with self.lock:
            self.using_synthetic = True
            self.latest_frame = None
            self.received_at = 0.0
            self._cached_raw_jpeg = None
        # The capture thread owns the OpenCV handle, including release.

    def join(self, timeout: float = 2.0) -> None:
        thread = self._thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=timeout)


def draw_hud_overlay(
    frame_bgr: np.ndarray,
    fsm: AutonomousFSM,
    robot: RobotClient,
    gemini: GeminiER2Engine,
    vision: LocalVisionEngine,
) -> np.ndarray:
    """
    Vẽ HUD trực quan cho chế độ HYBRID / YOLO / ER-2:
    - Cảnh báo đỏ rõ ràng nếu YOLO gặp lỗi nạp model/DLL.
    - Khung mờ các vật thể phụ YOLO nhìn thấy (ambient_boxes) để người dùng dễ căn webcam.
    - Khung XANH LÁ cho mục tiêu rác YOLO, khung VÀNG TÍM cho biển ArUco ID=0, khung CYAN cho xác nhận ER-2.
    - Hiển thị đồng thời YOLO FPS & đếm ngược hồi chiêu ER-2 (nếu dính 429).
    """
    canvas = frame_bgr.copy()
    h, w = canvas.shape[:2]

    x35 = int(w * 0.35)
    x65 = int(w * 0.65)
    y_grab = int(h * 0.82)

    # Vạch gióng dọc hành lang giữa 35% - 65%
    for y in range(36, h - 46, 16):
        cv2.line(canvas, (x35, y), (x35, min(y + 9, h - 46)), (140, 210, 60), 2)
        cv2.line(canvas, (x65, y), (x65, min(y + 9, h - 46)), (140, 210, 60), 2)

    cv2.line(canvas, (x35, y_grab), (x65, y_grab), (80, 190, 255), 1, cv2.LINE_AA)
    cv2.putText(
        canvas,
        "GRAB y>=0.82",
        (x35 + 6, y_grab - 5),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.4,
        (80, 205, 255),
        1,
        cv2.LINE_AA,
    )

    cx, cy = w // 2, h // 2
    cv2.line(canvas, (cx - 10, cy), (cx + 10, cy), (190, 240, 80), 1)
    cv2.line(canvas, (cx, cy - 10), (cx, cy + 10), (190, 240, 80), 1)

    # Xác định DUY NHẤT 1 khung mục tiêu rác sống động (TUYỆT ĐỐI KHÔNG chồng 2 khung hoặc để khung tĩnh trên khoảng không!)
    primary_box: list[int] | None = None
    yolo_det = fsm.yolo_detection
    er2_recent = fsm.get_recent_er2_detection()

    # 1. Vẽ khung mờ các vật thể phụ YOLO (chỉ vẽ vật KHÔNG chồng lên khung mục tiêu chính)
    if vision.show_ambient_boxes and vision.last_ambient_boxes:
        active_b = (yolo_det.get("box_2d") if (yolo_det and yolo_det.get("found")) else None)
        ambient_layer = canvas.copy()
        for amb in vision.last_ambient_boxes:
            if amb.get("is_target"):
                continue
            b = amb.get("box_2d") or [0, 0, 0, 0]
            if len(b) != 4:
                continue
            if active_b and box_iou_1000(b, active_b) > 0.30:
                continue
            p1 = (int(b[1] / 1000 * w), int(b[0] / 1000 * h))
            p2 = (int(b[3] / 1000 * w), int(b[2] / 1000 * h))
            cv2.rectangle(ambient_layer, p1, p2, (165, 165, 130), 1)
            lbl = f"{amb.get('coco_name', 'obj')} {int(float(amb.get('confidence', 0))*100)}%"
            cv2.putText(
                ambient_layer,
                lbl,
                (p1[0] + 3, max(46, p1[1] - 4)),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.38,
                (190, 195, 165),
                1,
                cv2.LINE_AA,
            )
        cv2.addWeighted(ambient_layer, 0.55, canvas, 0.45, 0, canvas)

    # 2. Chế độ HYBRID / OFFLINE_YOLO: CHỈ vẽ duy nhất 1 khung đang bám thực tế ([OV-640] hoặc [ER2-TRACK]),
    #    KHÔNG BAO GIỜ vẽ thêm khung tĩnh [ER-2] đè lên hay để lơ lửng trên khoảng không!
    if yolo_det and yolo_det.get("found") and fsm.active_engine in ("HYBRID", "OFFLINE_YOLO"):
        b = yolo_det.get("box_2d") or [0, 0, 0, 0]
        if len(b) == 4 and any(b):
            primary_box = b
            p1 = (int(b[1] / 1000 * w), int(b[0] / 1000 * h))
            p2 = (int(b[3] / 1000 * w), int(b[2] / 1000 * h))
            is_er2_track = bool(yolo_det.get("er2_tracked"))
            is_ov_track = bool(yolo_det.get("coasting") and not is_er2_track)
            box_color = (245, 225, 35) if is_er2_track else ((130, 235, 110) if is_ov_track else (75, 235, 95))
            cv2.rectangle(canvas, p1, p2, box_color, 2)
            conf_pct = int(round(float(yolo_det.get("confidence") or 0.0) * 100))
            coco_raw = yolo_det.get("coco_label") or yolo_det.get("target_type", "trash")
            if is_er2_track:
                sc = float(yolo_det.get("track_scale") or 1.0)
                match_pct = int(round(float(yolo_det.get("match_score") or 0.0) * 100))
                tag = f"[ER2-TRACK {match_pct}% {sc:.2f}x] {yolo_det.get('target_type', 'trash')} -> {yolo_det.get('suggested_action', '')}"
            elif is_ov_track:
                sc = float(yolo_det.get("track_scale") or 1.0)
                match_pct = int(round(float(yolo_det.get("match_score") or 0.0) * 100))
                tag = f"[OV-TRACK {match_pct}% {sc:.2f}x] {coco_raw} -> {yolo_det.get('suggested_action', '')}"
            else:
                er2_ok_tag = " | ER2 OK" if (fsm.active_engine == "HYBRID" and er2_recent and er2_recent.get("found")) else ""
                tag = f"[OV-640] {coco_raw} {conf_pct}%{er2_ok_tag} -> {yolo_det.get('suggested_action', '')}"
            (tw, _), _ = cv2.getTextSize(tag, cv2.FONT_HERSHEY_SIMPLEX, 0.41, 1)
            cv2.rectangle(canvas, (p1[0], max(32, p1[1] - 19)), (min(w, p1[0] + tw + 10), max(32, p1[1])), box_color, -1)
            cv2.putText(
                canvas,
                tag,
                (p1[0] + 4, max(45, p1[1] - 5)),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.41,
                (8, 22, 12),
                1,
                cv2.LINE_AA,
            )

    # 3. Khung CYAN tĩnh [ER-2]: CHỈ vẽ ở chế độ thuần ER2_SNAPSHOT / ER2_LIVE (khi không có bộ bám cục bộ)
    #    và giới hạn 3.0s để không bao giờ đứng yên lâu trên khoảng không!
    if (
        primary_box is None
        and fsm.active_engine in ("ER2_SNAPSHOT", "ER2_LIVE")
    ):
        er2_det = fsm.get_recent_er2_detection(ttl_sec=3.0)
        if er2_det and er2_det.get("found"):
            b = er2_det.get("box_2d") or [0, 0, 0, 0]
            if len(b) == 4 and any(b):
                p1 = (int(b[1] / 1000 * w), int(b[0] / 1000 * h))
                p2 = (int(b[3] / 1000 * w), int(b[2] / 1000 * h))
                cyan = (245, 225, 35)
                cv2.rectangle(canvas, p1, p2, cyan, 2)
                conf_pct = int(round(float(er2_det.get("confidence") or 0.0) * 100))
                tag = f"[ER-2] {er2_det.get('target_type', 'trash')} {conf_pct}%"
                (tw, _), _ = cv2.getTextSize(tag, cv2.FONT_HERSHEY_SIMPLEX, 0.42, 1)
                cv2.rectangle(canvas, (p1[0], max(32, p1[1] - 19)), (min(w, p1[0] + tw + 10), max(32, p1[1])), cyan, -1)
                cv2.putText(
                    canvas,
                    tag,
                    (p1[0] + 4, max(45, p1[1] - 5)),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.42,
                    (12, 18, 20),
                    1,
                    cv2.LINE_AA,
                )

    # 4. Vẽ khung ArUco ID=0 nếu xuất hiện trong khung hình
    aruco_det = fsm.aruco_detection
    if aruco_det and aruco_det.get("found"):
        b = aruco_det.get("box_2d") or [0, 0, 0, 0]
        if len(b) == 4:
            p1 = (int(b[1] / 1000 * w), int(b[0] / 1000 * h))
            p2 = (int(b[3] / 1000 * w), int(b[2] / 1000 * h))
            gold = (45, 200, 255)
            cv2.rectangle(canvas, p1, p2, gold, 2)
            cv2.putText(
                canvas,
                f"[ARUCO ID:{aruco_det.get('marker_id')}] -> {aruco_det.get('suggested_action', 'F')}",
                (p1[0], max(46, p1[1] - 6)),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.44,
                gold,
                2,
                cv2.LINE_AA,
            )

    # 5. Thanh trạng thái trên/dưới (kèm dòng debug raw_top ở góc dưới HUD)
    overlay = canvas.copy()
    cv2.rectangle(overlay, (0, 0), (w, 32), (14, 18, 10), -1)
    cv2.rectangle(overlay, (0, h - 44), (w, h), (14, 18, 10), -1)
    cv2.addWeighted(overlay, 0.80, canvas, 0.20, 0, canvas)

    cd_429 = gemini.get_er2_cooldown_remaining()
    slot_wait = gemini.get_next_slot_remaining()
    if gemini.is_mission_exhausted():
        er2_txt = f"ER2:LIMIT({gemini.calls_used}/{gemini.max_calls})"
    elif gemini.is_rpd_exhausted():
        er2_txt = f"ER2:RPD({gemini.project_rpd_used}/{gemini.project_rpd_limit})"
    elif cd_429 > 0:
        er2_txt = f"ER2:COOLDOWN {cd_429:.0f}s"
    elif slot_wait > 0:
        er2_txt = f"ER2:WAIT {slot_wait:.0f}s"
    elif fsm.active_engine == "HYBRID" and fsm.is_er2_periodic_in_flight():
        er2_txt = "ER2:SCANNING..."
    elif fsm.active_engine == "HYBRID" and (fsm.running or (time.time() - _last_mjpeg_ts) <= 3.5):
        next_in = fsm.get_hybrid_er2_next_in_sec()
        eff_int = fsm.get_effective_er2_interval_sec()
        er2_txt = f"ER2:{eff_int:.1f}s(next {next_in:.0f}s)" if eff_int != fsm.hybrid_er2_interval_sec else f"ER2:{fsm.hybrid_er2_interval_sec:.0f}s(next {next_in:.0f}s)"
    else:
        used_lbl = gemini.calls_used if gemini.known else "-"
        er2_txt = f"ER2:READY({used_lbl}/{gemini.max_calls})"
    dev_short = "iGPU" if vision.device != "cpu" else "CPU"
    yolo_txt = (
        f"OV-{dev_short}:{vision.yolo_fps:.0f}fps"
        if vision.yolo_status == "READY"
        else f"OV-{dev_short}:{vision.yolo_status}"
    )

    top_text = f"{fsm.active_engine} | {yolo_txt} | {er2_txt} | FSM:{fsm.phase.value}"
    top_color = (90, 195, 255) if cd_429 > 0 else (165, 245, 200)
    cv2.putText(canvas, top_text, (8, 21), cv2.FONT_HERSHEY_SIMPLEX, 0.41, top_color, 1, cv2.LINE_AA)

    raw_line = f"{vision.last_raw_top}  (conf>=15% @ {vision.imgsz}px)"[:86]
    cv2.putText(canvas, raw_line, (8, h - 26), cv2.FONT_HERSHEY_SIMPLEX, 0.41, (135, 240, 215), 1, cv2.LINE_AA)

    bot_text = f"UART TX:{robot.last_cmd} -> {robot.last_reply} | CAM:{robot.cam_angle}deg | ZONE 35%-65%"
    cv2.putText(canvas, bot_text, (8, h - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (235, 225, 140), 1, cv2.LINE_AA)

    # 6. Cảnh báo đỏ nổi bật nếu OpenVINO YOLO gặp lỗi nạp/export model (KHÔNG nuốt lỗi im lặng)
    if vision.yolo_status == "ERROR" and vision.yolo_error:
        cv2.rectangle(canvas, (0, 32), (w, 60), (25, 25, 190), -1)
        err_short = f"OPENVINO ERROR: {vision.yolo_error}"[:78]
        cv2.putText(
            canvas,
            err_short,
            (10, 51),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.44,
            (255, 255, 255),
            1,
            cv2.LINE_AA,
        )

    return canvas


class TelemetryHub:
    def __init__(self) -> None:
        self.clients: set[WebSocket] = set()

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self.clients.add(ws)

    def disconnect(self, ws: WebSocket) -> None:
        self.clients.discard(ws)

    async def broadcast(self, payload: dict[str, Any]) -> None:
        if not self.clients:
            return
        stale: list[WebSocket] = []
        for ws in list(self.clients):
            try:
                await ws.send_json(payload)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.clients.discard(ws)


# Khởi tạo các thành phần lõi (mặc định HYBRID)
robot_client = RobotClient()
camera_stream = CameraStream(configured_video(robot_client.mode, robot_client.esp32_ip))
robot_client.camera_ready = lambda: camera_stream.fresh()
_connection_lock = asyncio.Lock()
gemini_engine = GeminiER2Engine()
local_vision = LocalVisionEngine()
cloud_sync = CloudSyncClient(worker=gemini_engine.worker)
ws_hub = TelemetryHub()

_bg_vision_stop = threading.Event()
_bg_vision_thread: threading.Thread | None = None
_hybrid_preview_task: asyncio.Task | None = None
_last_mjpeg_ts: float = 0.0


def get_current_raw_frame() -> np.ndarray:
    want_aruco = fsm_controller.phase in (FSMPhase.PAN_FIND_ZONE, FSMPhase.RETURN_AND_DROP)
    return camera_stream.get_frame(cam_angle=robot_client.cam_angle, show_aruco=want_aruco, physical=robot_client.mode=="ESP32_HTTP")


def _background_offline_vision_loop() -> None:
    """
    Luồng Offline YOLO + ArUco chạy nền liên tục:
    - Khởi động nạp model của nhóm `best.pt` ngay khi bật server để biết rõ `yolo_status` = READY hay ERROR.
    - Cập nhật khung bám màu xanh lá mượt cho cả `/video_feed` lẫn `/ws/telemetry` ngay cả khi chưa bật Auto-Hunt.
    """
    local_vision.warmup()
    while not _bg_vision_stop.is_set():
        try:
            if fsm_controller.active_engine in ("HYBRID", "OFFLINE_YOLO") and not fsm_controller.running:
                raw = get_current_raw_frame()
                yolo_det = local_vision.detect_trash_yolo(raw)
                aruco_det = detect_aruco_zone(raw, target_id=fsm_controller.target_zone_id or 0)
                fsm_controller.update_continuous_offline_vision(yolo_det, aruco_det)
        except Exception:
            pass
        _bg_vision_stop.wait(0.025)


def build_status_payload() -> dict[str, Any]:
    vis_health = local_vision.get_health()
    return {
        "ok": True,
        "service": "ecorover-backend-ai",
        "timestamp": time.time(),
        "yolo_status": vis_health["yolo_status"],
        "yolo_model_name": vis_health["yolo_model_name"],
        "yolo_fps": vis_health["yolo_fps"],
        "yolo_error": vis_health["yolo_error"],
        "raw_top": vis_health["raw_top"],
        "robot": robot_client.get_state(),
        "sync_queue": cloud_sync.queue_depth,
        "worker_url": gemini_engine.worker.url or None,
        "fsm": fsm_controller.get_state(),
        "ai_quota": gemini_engine.get_quota_state(),
        "camera": {
            "source": camera_stream.raw_source,
            "fresh": camera_stream.fresh(),
            "using_synthetic": camera_stream.using_synthetic,
            "frame_seq": camera_stream.frame_seq,
        },
        "local_vision": vis_health,
        "ai_events": fsm_controller.get_ai_events(50),
    }


async def broadcast_current_status() -> None:
    await ws_hub.broadcast(build_status_payload())


fsm_controller = AutonomousFSM(
    robot=robot_client,
    gemini_engine=gemini_engine,
    local_vision=local_vision,
    cloud_sync=cloud_sync,
    default_engine=os.getenv("DEFAULT_AI_ENGINE", "HYBRID"),
    hybrid_er2_interval_sec=float(os.getenv("HYBRID_ER2_INTERVAL_SEC", "10.0")),
    on_state_change=broadcast_current_status,
)
fsm_controller._frame_provider = get_current_raw_frame


async def _hybrid_preview_er2_scheduler() -> None:
    """
    Khi người dùng đang mở trực tiếp tab `Backend AI (:8000)` (`/video_feed`) ở chế độ HYBRID
    (ngay cả khi chưa bấm Tự hành 5 pha), tự động kích hoạt luồng ER-2 định kỳ 10s bất đồng bộ
    để dễ kiểm tra cả OpenVINO lẫn ER-2 ngay trên Terminal Thị giác. Tự ngưng khi đóng tab!
    """
    try:
        while True:
            await asyncio.sleep(0.5)
            if fsm_controller.maybe_recover_hybrid():
                await broadcast_current_status()
            if (
                fsm_controller.active_engine == "HYBRID"
                and not fsm_controller.running
                and (time.time() - _last_mjpeg_ts) <= 3.0
                and local_vision.yolo_status == "READY"
            ):
                if robot_client.mode == "ESP32_HTTP" and not camera_stream.fresh():
                    continue
                raw = get_current_raw_frame()
                fsm_controller.maybe_trigger_periodic_er2(raw, active_det=fsm_controller.yolo_detection)
    except asyncio.CancelledError:
        pass


async def monitor_robot():
    while True:
        await asyncio.sleep(.15)
        if robot_client.mode != "ESP32_HTTP" or not robot_client.connected or robot_client.latched:
            continue
        for cmd in ("Q","T","H"):
            entry = await robot_client.send_command(cmd)
            if not entry["ok"] or (cmd == "T" and robot_client.line != "00000"):
                await fsm_controller.emergency_stop()
                break


async def monitor_camera():
    # Camera STOP must not queue behind the UART poll for an active servo sequence.
    while True:
        await asyncio.sleep(.08)
        if robot_client.mode=="ESP32_HTTP" and robot_client.connected and not robot_client.latched and not camera_stream.fresh():
            await fsm_controller.emergency_stop()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global _bg_vision_thread, _hybrid_preview_task
    if not (BASE_DIR / "assets" / "aruco_zone_id0.png").exists():
        generate_aruco_marker_png()
    quota_task=asyncio.create_task(gemini_engine.sync_quota_from_worker())
    camera_stream.start()
    _bg_vision_stop.clear()
    _bg_vision_thread = threading.Thread(target=_background_offline_vision_loop, daemon=True)
    _bg_vision_thread.start()
    _hybrid_preview_task = asyncio.create_task(_hybrid_preview_er2_scheduler())
    delivery = asyncio.create_task(cloud_sync.run())
    camera_guard = asyncio.create_task(monitor_camera())
    monitor = asyncio.create_task(monitor_robot())
    yield
    delivery.cancel()
    monitor.cancel()
    camera_guard.cancel()
    quota_task.cancel()
    await asyncio.gather(monitor, delivery, camera_guard, quota_task, return_exceptions=True)
    if _hybrid_preview_task and not _hybrid_preview_task.done():
        _hybrid_preview_task.cancel()
        try:
            await _hybrid_preview_task
        except asyncio.CancelledError:
            pass
    _bg_vision_stop.set()
    await fsm_controller.stop()
    camera_stream.stop()


app = FastAPI(
    title="EcoRover AI — Hybrid Vision & Autonomous Controller",
    version="2.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5500", "http://127.0.0.1:5500"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


LOCAL_UI = {"http://localhost:5500", "http://127.0.0.1:5500"}
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost","127.0.0.1","testserver"])

@app.middleware("http")
async def local_cockpit(request, call_next):
    origin=request.headers.get("origin")
    if origin and origin not in LOCAL_UI:
        return JSONResponse({"ok":False},status_code=403)
    return await call_next(request)


@app.post("/api/member-session")
async def member_session(request: Request):
    if request.headers.get("origin") not in LOCAL_UI:
        raise HTTPException(403,"Local cockpit required")
    bearer=request.headers.get("Authorization","")
    gemini_engine.worker.token=bearer[7:] if bearer.startswith("Bearer ") else None
    if gemini_engine.worker.token:
        gemini_engine.auth_rejected = False
        gemini_engine._until = 0.0
        await gemini_engine.sync_quota_from_worker()
        if gemini_engine.known:
            await asyncio.to_thread(cloud_sync.wake_pending)
            fsm_controller.maybe_recover_hybrid()
        else:
            fsm_controller.active_engine = "OFFLINE_YOLO"
            fsm_controller.hybrid_fallback_reason = (
                gemini_engine.last_failure or "WORKER_UNAVAILABLE"
            )
    else:
        gemini_engine.known=False
        gemini_engine.auth_rejected = False
        fsm_controller.active_engine="OFFLINE_YOLO"
    await broadcast_current_status()
    return {"ok":True,"cloud_ready":gemini_engine.known}


class CmdRequest(BaseModel):
    cmd: str
    mode: str | None = None
    esp32_ip: str | None = None


class AutoHuntRequest(BaseModel):
    enable: bool = True
    continuous: bool = True
    engine: str | None = None
    prompt: str | None = None
    session_id: str | None = None


class PromptRequest(BaseModel):
    prompt: str = ""


class EngineRequest(BaseModel):
    engine: str
    reset_quota: bool = False


class VisionOptionsRequest(BaseModel):
    conf_threshold: float | None = None
    include_fuzzy_containers: bool | None = None
    show_ambient_boxes: bool | None = None


class SingleFrameTestRequest(BaseModel):
    engine: str | None = None
    prompt: str | None = None
    task_mode: str = "trash"


@app.get("/api/status")
async def api_status() -> dict[str, Any]:
    return build_status_payload()


@app.post("/api/ai-events/clear")
async def api_clear_ai_events() -> dict[str, Any]:
    fsm_controller.clear_ai_events()
    await broadcast_current_status()
    return {"ok": True, "ai_events": fsm_controller.get_ai_events(50)}


class ConnectRequest(BaseModel):
    esp32_ip: str | None = None


@app.post("/api/robot/connect")
async def connect_robot(req: ConnectRequest):
    global camera_stream
    if _connection_lock.locked():
        raise HTTPException(409,"Connection check already running")
    async with _connection_lock:
        if robot_client.mode == "SIMULATOR":
            if req.esp32_ip:
                raise HTTPException(409,"Set ROBOT_MODE=ESP32_HTTP to connect hardware")
            robot_client.latched = False
            return {"ok":True, "robot":robot_client.get_state()}
        try:
            ip = rover_ip(req.esp32_ip or robot_client.esp32_ip)
            was_connected = robot_client.connected
            connect_generation = robot_client.generation+1
            previous = await fsm_controller.emergency_stop()
            if was_connected and not previous["ok"]:
                raise ValueError("Previous rover STOP unconfirmed")
            robot_client.connected = False
            robot_client.esp32_ip = ip
            source = configured_video(robot_client.mode,ip)
            if camera_stream.raw_source != source or not camera_stream.fresh():
                old_stream = camera_stream
                old_stream.stop()
                await asyncio.to_thread(old_stream.join, 2.0)
                camera_stream = CameraStream(source)
                camera_stream.start()
                for _ in range(40):
                    if camera_stream.fresh(): break
                    await asyncio.sleep(.075)
            if not camera_stream.fresh():
                raise ValueError("Waiting for live ESP32 camera")
            if robot_client.generation != connect_generation:
                raise ValueError("Reconnect superseded by STOP")
            entry = await robot_client.connect()
            if not entry["ok"] or not robot_client.sensors_ok():
                await robot_client.emergency_stop()
                raise ValueError("STOP or sensor check failed")
            await broadcast_current_status()
            return {"ok":True,"robot":robot_client.get_state()}
        except (ValueError, OSError, httpx.HTTPError) as exc:
            await broadcast_current_status()
            raise HTTPException(503, "Rover connection failed") from exc


@app.post("/api/cmd")
async def api_send_cmd(req: CmdRequest) -> dict[str, Any]:
    if _connection_lock.locked() and req.cmd.strip().upper() != "S":
        raise HTTPException(409,"Reconnect in progress")
    if req.mode and req.mode != robot_client.mode:
        raise HTTPException(409, "Use configured ROBOT_MODE")
    if fsm_controller.running and req.cmd.upper() != "S":
        raise HTTPException(409,"Autonomy owns motion commands")
    if req.cmd.upper()=="S":
        stopped=await fsm_controller.emergency_stop()
        await broadcast_current_status()
        return {
            "ok": stopped["ok"],
            "mode": stopped["mode"],
            "entry": stopped["entry"],
            "robot": stopped["robot"],
        }
    try:
        entry = await robot_client.send_command(req.cmd)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await broadcast_current_status()
    return {"ok": entry["ok"], "entry": entry, "robot": robot_client.get_state()}


@app.post("/api/engine")
async def api_set_engine(req: EngineRequest) -> dict[str, Any]:
    if req.reset_quota:
        raise HTTPException(status_code=403, detail="Worker owns the session quota")
    try:
        res = fsm_controller.set_engine(req.engine)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await broadcast_current_status()
    return {
        **res,
        "ai_quota": gemini_engine.get_quota_state(),
        "local_vision": local_vision.get_health(),
    }


@app.post("/api/vision-options")
async def api_vision_options(req: VisionOptionsRequest) -> dict[str, Any]:
    health = local_vision.set_options(
        conf_threshold=req.conf_threshold,
        include_fuzzy_containers=req.include_fuzzy_containers,
        show_ambient_boxes=req.show_ambient_boxes,
    )
    await broadcast_current_status()
    return {"ok": True, "local_vision": health}


@app.post("/api/prompt")
async def api_set_prompt(req: PromptRequest) -> dict[str, Any]:
    res = await fsm_controller.send_prompt_live_aware(req.prompt)
    await broadcast_current_status()
    return {"ok": True, **res}


@app.post("/api/live-session/start")
async def api_live_session_start(req: AutoHuntRequest | None = None) -> dict[str, Any]:
    req = req or AutoHuntRequest(enable=True, engine="ER2_LIVE")
    eng_res = fsm_controller.set_engine("ER2_LIVE")
    if not eng_res.get("ok"):
        raise HTTPException(status_code=400, detail=eng_res.get("notice", "ER2_LIVE unavailable"))
    if req.prompt is not None:
        fsm_controller.set_prompt(req.prompt)
    state = await fsm_controller.start(
        frame_provider=get_current_raw_frame,
        continuous=req.continuous,
        session_id=req.session_id,
    )
    await broadcast_current_status()
    return {"ok": True, "fsm": state, "live_session": state.get("live_session")}


@app.post("/api/live-session/stop")
async def api_live_session_stop() -> dict[str, Any]:
    state = await fsm_controller.stop()
    await broadcast_current_status()
    return {"ok": True, "fsm": state, "live_session": state.get("live_session")}


@app.post("/api/auto-hunt")
async def api_auto_hunt(req: AutoHuntRequest) -> dict[str, Any]:
    engine_notice = None
    if req.engine:
        try:
            eng_res = fsm_controller.set_engine(req.engine)
            if not eng_res.get("ok"):
                engine_notice = eng_res.get("notice")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    if req.prompt is not None:
        fsm_controller.set_prompt(req.prompt)

    if req.enable:
        if _connection_lock.locked():
            raise HTTPException(409,"Reconnect in progress")
        if robot_client.mode == "ESP32_HTTP" and (robot_client.get_state()["safety_blocked"] or local_vision.yolo_status != "READY"):
            raise HTTPException(409,"Robot, camera, sensors and trained model must be ready")
        if robot_client.mode == "SIMULATOR": robot_client.latched = False
        state = await fsm_controller.start(
            frame_provider=get_current_raw_frame,
            continuous=req.continuous,
            session_id=req.session_id,
        )
    else:
        state = await fsm_controller.stop()

    await broadcast_current_status()
    return {"ok": True, "fsm": state, "engine_notice": engine_notice}


@app.post("/api/emergency-stop")
async def api_emergency_stop() -> dict[str, Any]:
    res = await fsm_controller.emergency_stop()
    await broadcast_current_status()
    return res


@app.post("/api/test-single-frame")
async def api_test_single_frame(req: SingleFrameTestRequest | None = None) -> dict[str, Any]:
    req = req or SingleFrameTestRequest()
    chosen_engine = (req.engine or fsm_controller.active_engine).strip().upper()
    prompt_text = req.prompt if req.prompt is not None else fsm_controller.user_prompt
    if fsm_controller.running:
        raise HTTPException(409,"Stop autonomy before a manual frame test")
    try:
        frame = get_current_raw_frame()
    except RuntimeError as exc:
        raise HTTPException(503,"Camera unavailable") from exc
    if fsm_controller.should_skip_periodic_er2():
        chosen_engine="OFFLINE_YOLO"

    live_notice = None
    if chosen_engine == "ER2_LIVE":
        live_check = gemini_engine.check_live_availability()
        if not live_check["ok"]:
            live_notice = live_check["notice"]
            chosen_engine = "HYBRID"

    if req.task_mode == "zone":
        detection = detect_aruco_zone(frame, target_id=fsm_controller.target_zone_id or 0)
        fsm_controller.aruco_detection = detection
    elif chosen_engine == "OFFLINE_YOLO":
        detection = await asyncio.to_thread(local_vision.detect_trash_yolo, frame)
        fsm_controller.yolo_detection = detection
        aruco_check = detect_aruco_zone(frame, target_id=fsm_controller.target_zone_id or 0)
        fsm_controller.aruco_detection = aruco_check
        if not detection.get("found") and aruco_check.get("found"):
            detection = aruco_check
    elif chosen_engine == "HYBRID":
        # Chạy song song cả Offline YOLO (khung xanh lá) lẫn Online ER-2 (khung cyan, nếu không hồi chiêu 429)
        yolo_det = await asyncio.to_thread(local_vision.detect_trash_yolo, frame)
        aruco_det = detect_aruco_zone(frame, target_id=fsm_controller.target_zone_id or 0)
        fsm_controller.yolo_detection = yolo_det
        fsm_controller.aruco_detection = aruco_det

        er2_det = None
        if (
            gemini_engine.is_configured()
            and gemini_engine.get_quota_wait_remaining() <= 0
            and not gemini_engine.is_mission_exhausted()
            and not gemini_engine.is_rpd_exhausted()
        ):
            fsm_controller.record_ai_event("ER2", "▶ Soi thử 1 khung hình (HYBRID — gọi Gemini ER-2)...", "warn")
            er2_det = await gemini_engine.analyze_snapshot(
                frame_bgr=frame,
                task_mode=req.task_mode,
                user_prompt=prompt_text,
                wait_for_rate_limit=False,
            )
            if er2_det.get("ok") and not er2_det.get("throttled"):
                fsm_controller.er2_detection = er2_det
                fsm_controller.er2_detection_ts = time.time()
                if er2_det.get("found"):
                    track_ttl = max(fsm_controller.hybrid_er2_interval_sec + 1.5, 11.5)
                    if not (yolo_det.get("found") and not yolo_det.get("er2_tracked")):
                        live_now = get_current_raw_frame()
                        seeded_ok = local_vision.tracker.seed_from_er2(
                            er2_det,
                            frame_bgr=frame,
                            live_frame_bgr=live_now,
                            ttl_sec=track_ttl,
                        )
                        fsm_controller.er2_guidance_active = seeded_ok
                    fsm_controller.record_ai_event(
                        "ER2",
                        f"✓ Soi thử ER-2: {er2_det.get('target_type')} ({float(er2_det.get('confidence', 0)):.0%}) -> Bám thích ứng {track_ttl:.0f}s",
                        "ok",
                    )
                else:
                    fsm_controller.record_ai_event(
                        "ER2",
                        f"• Soi thử ER-2: Không thấy rác ({er2_det.get('reason', '')})",
                        "info",
                    )

        if er2_det and er2_det.get("ok") and er2_det.get("found"):
            detection = {
                **er2_det,
                "hybrid_yolo_found": yolo_det.get("found", False),
                "reason": f"[HYBRID] YOLO={'Thấy' if yolo_det.get('found') else 'Quét'} | ER-2: {er2_det.get('reason', '')}",
            }
        elif yolo_det.get("found"):
            cd = gemini_engine.get_er2_cooldown_remaining()
            cd_msg = f" (ER-2 hồi chiêu {cd:.0f}s)" if cd > 0 else ""
            detection = {**yolo_det, "reason": f"[HYBRID • YOLO]{cd_msg} {yolo_det.get('reason', '')}"}
        elif aruco_det.get("found"):
            detection = aruco_det
        else:
            detection = er2_det if (er2_det and er2_det.get("ok")) else yolo_det
    else:
        detection = await gemini_engine.analyze_snapshot(
            frame_bgr=frame,
            task_mode=req.task_mode,
            user_prompt=prompt_text,
            wait_for_rate_limit=True,
        )
        if detection.get("ok"):
            fsm_controller.er2_detection = detection
            fsm_controller.er2_detection_ts = time.time()

    fsm_controller.last_detection = detection
    annotated = draw_hud_overlay(frame, fsm_controller, robot_client, gemini_engine, local_vision)
    small = cv2.resize(annotated, (320, 240), interpolation=cv2.INTER_AREA)
    ok_enc, buf = cv2.imencode(".jpg", small, [int(cv2.IMWRITE_JPEG_QUALITY), 75])
    preview_b64 = (
        "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii") if ok_enc else ""
    )

    await broadcast_current_status()
    return {
        "ok": bool(detection.get("ok", True)) or bool(fsm_controller.yolo_detection and fsm_controller.yolo_detection.get("ok")),
        "engine_used": chosen_engine,
        "live_notice": live_notice,
        "using_synthetic_camera": camera_stream.using_synthetic,
        "detection": detection,
        "local_vision": local_vision.get_health(),
        "ai_quota": gemini_engine.get_quota_state(),
        "preview_base64": preview_b64,
    }


async def _raw_mjpeg_generator(request: Request):
    last_seq = -1
    while True:
        if await request.is_disconnected():
            break
        if robot_client.mode != "ESP32_HTTP":
            break
        item = camera_stream.get_fresh_raw_jpeg()
        if item is None:
            break
        seq, frame_bytes = item
        if seq != last_seq:
            last_seq = seq
            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n"
                + f"Content-Length: {len(frame_bytes)}\r\n\r\n".encode("ascii")
                + frame_bytes
                + b"\r\n"
            )
        await asyncio.sleep(0.03)


@app.get("/api/camera/raw")
async def camera_raw_feed(request: Request) -> StreamingResponse:
    if robot_client.mode != "ESP32_HTTP":
        raise HTTPException(409, "Raw rover stream requires ESP32_HTTP mode")
    if not camera_stream.fresh():
        raise HTTPException(503, "ESP32 camera unavailable or stale")
    return StreamingResponse(
        _raw_mjpeg_generator(request),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        },
    )


async def _mjpeg_generator(request: Request):
    global _last_mjpeg_ts
    while True:
        if await request.is_disconnected():
            break
        try:
            raw = get_current_raw_frame()
        except RuntimeError:
            await asyncio.sleep(0.1)
            continue
        _last_mjpeg_ts = time.time()
        hud = draw_hud_overlay(raw, fsm_controller, robot_client, gemini_engine, local_vision)
        ok, encoded = cv2.imencode(".jpg", hud, [int(cv2.IMWRITE_JPEG_QUALITY), 76])
        if ok:
            frame_bytes = encoded.tobytes()
            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n"
                + f"Content-Length: {len(frame_bytes)}\r\n\r\n".encode("ascii")
                + frame_bytes
                + b"\r\n"
            )
        await asyncio.sleep(0.065)


@app.get("/video_feed")
async def video_feed(request: Request) -> StreamingResponse:
    return StreamingResponse(
        _mjpeg_generator(request),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        },
    )


@app.websocket("/ws/telemetry")
async def ws_telemetry(websocket: WebSocket) -> None:
    if websocket.headers.get("origin") not in (None,"http://localhost:5500","http://127.0.0.1:5500"):
        await websocket.close(code=1008)
        return
    await ws_hub.connect(websocket)
    try:
        await websocket.send_json(build_status_payload())
        while True:
            try:
                msg = await asyncio.wait_for(websocket.receive_json(), timeout=0.5)
                msg_type = str(msg.get("type") or "").lower()
                if msg_type == "estop":
                    await fsm_controller.emergency_stop()
                elif msg_type == "cmd" and msg.get("cmd"):
                    await api_send_cmd(CmdRequest(cmd=str(msg["cmd"])))
                await websocket.send_json(build_status_payload())
            except asyncio.TimeoutError:
                await websocket.send_json(build_status_payload())
    except WebSocketDisconnect:
        ws_hub.disconnect(websocket)
    except Exception:
        ws_hub.disconnect(websocket)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "main:app",
        host="127.0.0.1",
        port=int(os.getenv("BACKEND_PORT", "8000")),
        reload=False,
    )
