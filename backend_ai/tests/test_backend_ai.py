"""
Bộ kiểm thử tự động pytest cho Backend AI (Chế độ HYBRID + YOLO26s OpenVINO 640px Intel GPU/CPU + Gemini ER-2):
- Nạp & tự động export `models/best.pt` (YOLO26s) -> `models/best_openvino_model/` (`imgsz=640`, `iou=0.45`)
- Ưu tiên Intel Iris Xe GPU (`xpu`) và tự động quay về `cpu` an toàn nếu driver GPU lỗi
- Suy luận nội bộ `conf=0.15` sinh chuỗi debug `raw_top` trên HUD `/video_feed`
- Ngưỡng tự tin riêng: `bottle >= 0.28`, `can >= 0.28`, `paper >= 0.35` (bỏ `paper > 40%` diện tích, ưu tiên `bottle`/`can` khi `IoU > 0.4`)
- Chế độ mặc định HYBRID: OpenVINO bám liên tục 0 tốn API, chỉ gọi Gemini ER-2 khi xác nhận mục tiêu mới hoặc sau 2 nhịp quét trống
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import sys
import time

os.environ["ECOROVER_FORCE_SYNTHETIC_CAM"] = "1"
os.environ["YOLO_CONF"] = "0.28"
os.environ["YOLO_IOU"] = "0.45"
os.environ["YOLO_IMGSZ"] = "640"
os.environ["DEFAULT_AI_ENGINE"] = "HYBRID"

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import cv2
from fastapi.testclient import TestClient
import numpy as np
import pytest

from autonomous_fsm import AutonomousFSM, FSMPhase, classify_zone_35_65
from cloud_sync import (
    WASTE_IMPACT_ESTIMATES,
    CloudSyncClient,
    compress_frame_base64_320x240,
    normalize_waste_type,
)
from gemini_er2 import GeminiER2Engine, action_from_box, detect_provider
from generate_aruco import generate_aruco_marker_png
from main import app, draw_hud_overlay
from robot_client import RobotClient, normalize_uart_command
from vision_local import (
    CLASS_MIN_CONF,
    CUSTOM_CLASS_MAP,
    INTERNAL_RAW_CONF,
    MAX_PAPER_AREA_RATIO,
    PAPER_CONTAINER_OVERLAP_IOU,
    SOURCE_META_FILENAME,
    LocalVisionEngine,
    TrashObjectTracker,
    build_raw_top_summary,
    detect_aruco_zone,
    filter_custom_detections,
    filter_distractor_overlaps,
    openvino_cache_is_fresh,
)


def test_yolo26_thresholds_paper_40pct_cap_iou_04_and_raw_top():
    assert CUSTOM_CLASS_MAP == {
        "bottle": "plastic_bottle",
        "can": "aluminum_can",
        "paper": "paper",
    }
    assert CLASS_MIN_CONF == {"bottle": 0.28, "can": 0.28, "paper": 0.35}
    assert INTERNAL_RAW_CONF == pytest.approx(0.15)
    assert MAX_PAPER_AREA_RATIO == pytest.approx(0.40)
    assert PAPER_CONTAINER_OVERLAP_IOU == pytest.approx(0.40)

    low_raw = [
        {"coco_label": "bottle", "confidence": 0.18, "box_2d": [300, 400, 500, 480], "area_ratio": 0.016},
        {"coco_label": "paper", "confidence": 0.22, "box_2d": [350, 200, 480, 320], "area_ratio": 0.015},
    ]
    assert build_raw_top_summary(low_raw) == "RAW: paper 22% | bottle 18%"
    assert build_raw_top_summary([]) == "RAW: none"

    # Kiểm tra ngưỡng lọc: bottle>=0.28, can>=0.28, paper>=0.35 & diện tích paper<=40% & ưu tiên bottle/can khi IoU > 0.4
    raw_boxes = [
        {"coco_label": "bottle", "confidence": 0.26, "box_2d": [200, 300, 500, 450]},  # < 0.28 -> loại
        {"coco_label": "paper", "confidence": 0.33, "box_2d": [200, 300, 450, 450]},   # < 0.35 -> loại
        {"coco_label": "paper", "confidence": 0.85, "box_2d": [100, 100, 800, 750]},   # 45.5% (> 40%) -> loại!
        {"coco_label": "paper", "confidence": 0.72, "box_2d": [310, 405, 670, 565]},   # IoU ~0.88 (> 0.4) với can -> loại!
        {"coco_label": "can", "confidence": 0.31, "box_2d": [300, 400, 680, 570]},     # >= 0.28 -> giữ & thắng paper!
    ]
    kept = filter_custom_detections(raw_boxes, base_conf_floor=0.28)
    assert len(kept) == 1
    assert kept[0]["coco_label"] == "can" and kept[0]["target_type"] == "aluminum_can"

    # Giấy vo tròn nằm riêng (IoU = 0 <= 0.4), diện tích 4% (<= 40%), conf=0.38 (>= 0.35) -> nhận tốt!
    separate_pair = [
        {"coco_label": "bottle", "confidence": 0.45, "box_2d": [300, 100, 600, 250]},
        {"coco_label": "paper", "confidence": 0.38, "box_2d": [450, 520, 650, 720]},
    ]
    kept_both = filter_custom_detections(separate_pair, base_conf_floor=0.28)
    assert {c["target_type"] for c in kept_both} == {"plastic_bottle", "paper"}

    paper_est = WASTE_IMPACT_ESTIMATES["paper"]
    assert paper_est["weight_grams"] == pytest.approx(5.0)
    assert paper_est["co2_grams"] == pytest.approx(7.5)


def test_distractor_shield_and_anti_flicker_tracker():
    candidates = [
        {"target_type": "plastic_bottle", "coco_label": "bottle", "confidence": 0.22, "box_2d": [300, 400, 620, 580]}
    ]
    distractors = [
        {"name": "cell phone", "confidence": 0.78, "box_2d": [305, 402, 618, 578]}
    ]
    assert filter_distractor_overlaps(candidates, distractors) == []

    tracker = TrashObjectTracker(min_hits=1, max_coast_frames=6)
    scene1 = np.full((480, 640, 3), 40, dtype=np.uint8)
    cv2.rectangle(scene1, (260, 180), (340, 360), (220, 180, 60), -1)
    cv2.putText(scene1, "PAPER", (265, 275), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (255, 255, 255), 2)

    det1 = {
        "ok": True,
        "found": True,
        "target_type": "paper",
        "coco_label": "paper",
        "confidence": 0.41,
        "box_2d": [375, 406, 750, 531],
    }
    locked = tracker.update(det1, frame_bgr=scene1)
    assert locked is not None and locked["found"] is True and locked["target_type"] == "paper"

    scene2 = np.full((480, 640, 3), 40, dtype=np.uint8)
    cv2.rectangle(scene2, (300, 180), (380, 360), (220, 180, 60), -1)
    cv2.putText(scene2, "PAPER", (305, 275), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (255, 255, 255), 2)
    coasted = tracker.update(None, frame_bgr=scene2)
    assert coasted is not None and coasted["found"] is True and coasted["coasting"] is True
    assert coasted["box_2d"][1] > locked["box_2d"][1]

    # 3. Kiểm tra bám vật KHÓ từ ER-2:
    #    (a) Vật vừa trượt sang phải vừa đi ra xa (thu nhỏ còn 0.72x) trên nền phòng phức tạp -> khung bám co nhỏ & bám ĐÚNG vật!
    rng = np.random.default_rng(7)
    bg_room = rng.integers(30, 85, size=(480, 640, 3), dtype=np.uint8)
    # Vẽ thêm tủ gỗ/cạnh tường nhiễu trên nền để đảm bảo tracker KHÔNG nhảy sang nền!
    cv2.rectangle(bg_room, (20, 40), (190, 440), (45, 75, 115), -1)
    cv2.rectangle(bg_room, (470, 60), (620, 420), (60, 80, 95), -1)

    def draw_target_obj(base_bg: np.ndarray, cx: int, cy: int, scale: float) -> np.ndarray:
        frm = base_bg.copy()
        hw = int(round(40 * scale))
        hh = int(round(88 * scale))
        cv2.rectangle(frm, (cx - hw, cy - hh), (cx + hw, cy + hh), (225, 180, 50), -1)
        cv2.rectangle(frm, (cx - hw, cy - int(hh * 0.25)), (cx + hw, cy + int(hh * 0.25)), (85, 205, 70), -1)
        cv2.putText(frm, "PET", (cx - int(hw * 0.65), cy + 5), cv2.FONT_HERSHEY_SIMPLEX, max(0.35, 0.65 * scale), (255, 255, 255), 2)
        return frm

    er2_tracker = TrashObjectTracker(min_hits=1, max_coast_frames=6, default_er2_ttl_sec=11.0, lost_grace_sec=0.25)
    f0 = draw_target_obj(bg_room, 300, 270, 1.0)
    hard_obj = {
        "ok": True,
        "found": True,
        "target_type": "plastic_bottle",
        "confidence": 0.90,
        "box_2d": [379, 406, 746, 531],
    }
    assert er2_tracker.seed_from_er2(hard_obj, frame_bgr=f0, ttl_sec=11.0) is True
    last_track = None
    for step in range(1, 36):
        cx = 300 + step * 2  # Dịch chậm sang phải 70px
        sc = 1.0 - (step / 35.0) * 0.28  # Đồng thời đi ra xa (thu nhỏ dần từ 1.0x xuống 0.72x!)
        frm = draw_target_obj(bg_room, cx, 270, sc)
        last_track = er2_tracker.update(None, frame_bgr=frm)
        assert last_track is not None and last_track["found"] is True and last_track["er2_tracked"] is True
    assert last_track is not None
    assert last_track["track_scale"] < 0.85  # Khung đã tự co nhỏ theo vật đi ra xa!
    assert abs(last_track["x_center_norm"] - (370 / 640.0)) < 0.08  # Tâm khung bám đúng vật, KHÔNG nhảy sang tủ gỗ!

    #    (b) Rút vật thể đi khỏi khung hình -> sau 0.30s (> 0.25s) PHẢI tắt khung ngay!
    time.sleep(0.30)
    empty_res = er2_tracker.update(None, frame_bgr=bg_room)
    assert empty_res is None
    assert er2_tracker.consume_er2_dropped_flag() is True

    #    (c) Tái định vị sống khi vật đã dịch xa 200px trong 1.5s chờ ER-2 trả về!
    f_moved_far = draw_target_obj(bg_room, 500, 260, 0.85)
    assert er2_tracker.seed_from_er2(hard_obj, frame_bgr=f0, live_frame_bgr=f_moved_far, ttl_sec=11.0) is True
    reloc_track = er2_tracker.update(None, frame_bgr=f_moved_far)
    assert reloc_track is not None and abs(reloc_track["x_center_norm"] - (500 / 640.0)) < 0.08

    #    (d) Nếu vật đã biến mất hoàn toàn trong lúc chờ ER-2 -> seed_from_er2 trả False, 0 dựng khung ma!
    assert er2_tracker.seed_from_er2(hard_obj, frame_bgr=f0, live_frame_bgr=bg_room, ttl_sec=11.0) is False

    #    (e) YOLO Offline bám liên tục > 1.0s (không bị cắt ngang ở 0.45s nữa!) khi YOLO chớp tắt
    yolo_tracker = TrashObjectTracker(min_hits=1, max_yolo_coast_sec=4.5, lost_grace_sec=0.25)
    yolo_hit = {
        "ok": True,
        "found": True,
        "target_type": "plastic_bottle",
        "coco_label": "bottle",
        "confidence": 0.52,
        "box_2d": [379, 406, 746, 531],
    }
    assert yolo_tracker.update(yolo_hit, frame_bgr=f0) is not None
    yolo_tracker.last_hit_ts = time.monotonic() - 1.2  # Giả lập YOLO đã chớp hụt 1.2 giây!
    f_yolo_moved = draw_target_obj(bg_room, 345, 270, 0.88)
    ov_track = yolo_tracker.update(None, frame_bgr=f_yolo_moved)
    assert ov_track is not None and ov_track["found"] is True and ov_track["source_stream"] == "OV_TRACK"
    assert abs(ov_track["x_center_norm"] - (345 / 640.0)) < 0.08

    #    (f) Khi OpenVINO bắt được mục tiêu -> tiếp quản ngay lập tức (er2_tracked=False)
    er2_tracker.seed_from_er2(hard_obj, frame_bgr=f0, ttl_sec=11.0)
    ov_takeover = er2_tracker.update(det1, frame_bgr=scene1)
    assert ov_takeover is not None and ov_takeover["er2_tracked"] is False

    #    (d) HUD ở chế độ HYBRID KHÔNG vẽ khung tĩnh ER-2 lơ lửng khi bộ bám đã tắt!
    fsm_hud = AutonomousFSM(RobotClient(), GeminiER2Engine(api_key=""), LocalVisionEngine(preferred_device="cpu"), CloudSyncClient(), default_engine="HYBRID")
    fsm_hud.yolo_detection = {"found": False}
    fsm_hud.er2_detection = hard_obj
    fsm_hud.er2_detection_ts = time.time()
    blank = np.zeros((480, 640, 3), dtype=np.uint8)
    hud_no_ghost = draw_hud_overlay(blank, fsm_hud, RobotClient(), GeminiER2Engine(api_key=""), LocalVisionEngine(preferred_device="cpu"))
    # Vùng trung tâm (nơi hard_obj cũ nằm) phải KHÔNG có màu khung cyan (245, 225, 35)!
    cyan_pixels = np.sum((hud_no_ghost[160:380, 240:360, 0] > 220) & (hud_no_ghost[160:380, 240:360, 1] > 200) & (hud_no_ghost[160:380, 240:360, 2] < 60))
    assert int(cyan_pixels) == 0


def test_real_yolo26_openvino_640_blank_bg_and_gpu_to_cpu_fallback():
    vis = LocalVisionEngine()
    assert vis.imgsz == 640
    assert vis.conf_threshold == pytest.approx(0.28)
    assert vis.iou_threshold == pytest.approx(0.45)

    health = vis.warmup()
    assert health["yolo_status"] == "READY"
    assert health["yolo_model_name"] == "best_openvino_model"
    assert health["yolo_error"] is None
    assert health["yolo_fps"] > 0.0
    assert health["openvino_ready"] is True
    assert health["loaded_classes"] == {0: "bottle", 1: "can", 2: "paper"}
    assert openvino_cache_is_fresh(vis.model_path, vis.openvino_dir, 640) is True

    # Kiểm tra ảnh nền trống -> 0 vật thể
    blank_bg = np.full((480, 640, 3), 235, dtype=np.uint8)
    empty_res = vis.detect_trash_yolo(blank_bg, use_temporal_tracker=False)
    assert empty_res["ok"] is True
    assert empty_res["found"] is False
    assert empty_res["ambient_boxes"] == []
    assert empty_res["raw_top"].startswith("RAW:")

    # Kiểm tra cơ chế tự động quay về CPU an toàn nếu driver Intel GPU gặp lỗi
    fb_vis = LocalVisionEngine(preferred_device="xpu")
    fb_vis.device = "xpu"

    class FakeFailingGpuModel:
        names = {0: "bottle", 1: "can", 2: "paper"}

        def predict(self, *args, **kwargs):
            raise RuntimeError("Simulated Intel OpenCL GPU driver error")

    fb_vis._ov_model = FakeFailingGpuModel()
    fb_vis._loaded_sig = json.loads((fb_vis.openvino_dir / SOURCE_META_FILENAME).read_text(encoding="utf-8"))
    fb_vis._last_sig_check_ts = 1e18
    fb_res = fb_vis.detect_trash_yolo(blank_bg, use_temporal_tracker=False)
    assert fb_res["ok"] is True
    assert fb_vis.device == "cpu"
    assert fb_vis.gpu_fallback_reason is not None and "Simulated Intel OpenCL" in fb_vis.gpu_fallback_reason

    # Xác nhận KHÔNG nuốt lỗi im lặng khi đường dẫn model hỏng
    broken = LocalVisionEngine(model_name="models/missing_nonexistent_model.pt")
    res = broken.detect_trash_yolo(np.zeros((240, 320, 3), dtype=np.uint8))
    assert res["ok"] is False
    assert broken.yolo_status == "ERROR"
    assert broken.yolo_error is not None and len(broken.yolo_error) > 0

    hud = draw_hud_overlay(
        np.zeros((480, 640, 3), dtype=np.uint8),
        AutonomousFSM(RobotClient(), GeminiER2Engine(api_key=""), broken, CloudSyncClient()),
        RobotClient(),
        GeminiER2Engine(api_key=""),
        broken,
    )
    assert hud.shape == (480, 640, 3)


def test_three_zone_and_grab_threshold():
    assert classify_zone_35_65(0.20) == "LEFT"
    assert classify_zone_35_65(0.35) == "CENTER"
    assert classify_zone_35_65(0.50) == "CENTER"
    assert classify_zone_35_65(0.65) == "CENTER"
    assert classify_zone_35_65(0.80) == "RIGHT"

    assert action_from_box(True, [300, 100, 600, 300]) == "L"
    assert action_from_box(True, [300, 700, 600, 900]) == "R"
    assert action_from_box(True, [400, 420, 700, 580]) == "F"
    assert action_from_box(True, [500, 420, 850, 580]) == "G"


@pytest.mark.asyncio
async def test_robot_simulator_commands():
    assert normalize_uart_command("p5") == "P10"
    assert normalize_uart_command("P195") == "P170"
    with pytest.raises(ValueError):
        normalize_uart_command("INVALID_CMD")

    robot = RobotClient(mode="SIMULATOR")
    r_cam = await robot.send_command("C0")
    assert r_cam["reply"] == "OK:CAM" and robot.cam_angle == 20

    r_grab = await robot.send_command("G")
    assert r_grab["reply"] == "DONE:GRAB" and robot.gripper_closed is True

    r_drop = await robot.send_command("D")
    assert r_drop["reply"] == "DONE:DROP" and robot.gripper_closed is False


@pytest.mark.asyncio
async def test_er2_429_cooldown_and_quota_guard():
    assert detect_provider("AQ.Ab8RN6Id-test", "AUTO") == "AI_STUDIO"
    assert detect_provider("AQ.Ab8RN6Id-test", "VERTEX") == "VERTEX"

    er2 = GeminiER2Engine(
        api_key="AQ.Ab8RN6Id-dummy",
        ai_provider="AUTO",
        max_calls_per_session=5,
        min_interval_sec=0.0,
    )
    rem = er2.trigger_429_cooldown(25.0, reason="429 RESOURCE_EXHAUSTED")
    assert 23.0 <= rem <= 25.5
    q = er2.get_quota_state()
    assert q["in_429_cooldown"] is True

    frame = np.zeros((480, 640, 3), dtype=np.uint8)
    res = await er2.analyze_snapshot(frame)
    assert res["ok"] is False
    assert res["in_cooldown"] is True
    assert er2.calls_used == 0


@pytest.mark.asyncio
async def test_quota_counter_persists_across_restarts_and_syncs_worker_vault(tmp_path: Path):
    """Đảm bảo bộ đếm số lượt gọi ER-2 KHÔNG bị reset về 0 sau khi khởi động lại Backend AI."""
    q_file = tmp_path / ".quota_state.json"

    # 1. Lưu bền vững trên đĩa qua 2 lần khởi tạo (giả lập tắt & bật lại start_ai.bat)
    eng1 = GeminiER2Engine(
        api_key="AQ.Ab8RN6Id-persist-test",
        ai_provider="AUTO",
        quota_state_path=q_file,
        persist_quota=True,
    )
    eng1.calls_used = 17
    eng1.local_pool.lease()
    eng1.local_pool.lease()
    eng1._save_persisted_quota()

    eng2 = GeminiER2Engine(
        api_key="AQ.Ab8RN6Id-persist-test",
        ai_provider="AUTO",
        quota_state_path=q_file,
        persist_quota=True,
    )
    assert eng2.calls_used == 17
    assert eng2.local_pool.get_summary()["total_rpd_used"] == 2

    # 2. Đồng bộ trực tiếp số lượt đã dùng từ Cloudflare Worker Key Pool (Firebase RTDB) khi khởi động
    class FakeWorkerPool:
        def is_configured(self) -> bool:
            return True

        async def fetch_pool_summary(self):
            return {
                "total_keys": 3,
                "active_keys": 3,
                "ready_keys": 3,
                "total_rpd_used": 23,
                "total_rpd_capacity": 60,
            }

    eng3 = GeminiER2Engine(
        api_key="AQ.Ab8RN6Id-worker-sync",
        ai_provider="AUTO",
        use_worker_pool=True,
        worker_pool_client=FakeWorkerPool(),  # type: ignore[arg-type]
        quota_state_path=q_file,
        persist_quota=True,
    )
    q_state = await eng3.sync_quota_from_worker()
    assert q_state["calls_used"] == 23
    assert q_state["max_calls"] == 60
    assert q_state["remaining_calls"] == 37


@pytest.mark.asyncio
async def test_hybrid_periodic_10s_nonblocking_handoff_and_skip_grab_drop():
    """
    Kiểm tra đầy đủ luồng HYBRID định kỳ 10s bất đồng bộ:
    1. Không khóa vòng lặp OpenVINO khi ER-2 đang phản hồi chậm ở luồng nền.
    2. Chỉ kích hoạt đúng 1 lượt ER-2 trong mỗi chu kỳ `HYBRID_ER2_INTERVAL_SEC`.
    3. Khi ER-2 thấy giấy vo tròn/vật ở xa mà OpenVINO chưa thấy -> dùng tọa độ ER-2 dẫn xe tiến lại gần
       cho đến khi OpenVINO nhìn thấy và tiếp quản hoàn toàn, rồi đẩy `reason` tiếng Việt lên Cloud.
    4. Tự tạm bỏ qua lượt gọi ER-2 định kỳ khi xe đang ở bước kẹp/thả rác hoặc đang mang rác về trạm ArUco.
    """
    robot = RobotClient(mode="SIMULATOR")
    er2 = GeminiER2Engine(api_key="AQ.dummy", ai_provider="AUTO", min_interval_sec=0.0)
    er2_call_counter = 0

    async def slow_er2_snapshot(*_args, **_kwargs):
        nonlocal er2_call_counter
        er2_call_counter += 1
        await asyncio.sleep(0.25)  # Giả lập độ trễ mạng 250ms của API đám mây
        return {
            "ok": True,
            "throttled": False,
            "source_stream": "ER2",
            "found": True,
            "target_type": "paper",
            "confidence": 0.94,
            "box_2d": [360, 440, 560, 560],  # Ở xa (ymax=0.56), nằm vùng giữa -> dẫn xe tiến thẳng 'F'
            "suggested_action": "F",
            "reason": "Phát hiện giấy vo tròn ở xa — dẫn xe tiến lại gần",
        }

    er2.analyze_snapshot = slow_er2_snapshot  # type: ignore[method-assign]

    local_vis = LocalVisionEngine(preferred_device="cpu")
    yolo_should_find = False

    def fake_yolo(_frame):
        if yolo_should_find:
            return {
                "ok": True,
                "source_stream": "YOLO",
                "found": True,
                "target_type": "paper",
                "coco_label": "paper",
                "confidence": 0.68,
                "box_2d": [460, 430, 860, 570],
                "suggested_action": "G",
                "reason": "OpenVINO đã bắt được paper ở gần",
                "raw_top": "RAW: paper 68%",
                "x_center_norm": 0.5,
                "ymax_norm": 0.86,
                "zone": "CENTER",
                "ambient_boxes": [],
            }
        return {
            "ok": True,
            "source_stream": "YOLO",
            "found": False,
            "target_type": "none",
            "confidence": 0.0,
            "box_2d": [0, 0, 0, 0],
            "suggested_action": "SCAN",
            "reason": "OpenVINO chưa thấy",
            "raw_top": "RAW: paper 19%",
            "ambient_boxes": [],
        }

    local_vis.detect_trash_yolo = fake_yolo  # type: ignore[method-assign]

    pushed_logs: list[dict] = []

    class DummyCloud(CloudSyncClient):
        async def push_collection_log(self, frame_bgr, **kwargs):
            pushed_logs.append(kwargs)
            return {"ok": True, **kwargs}

    fsm = AutonomousFSM(
        robot,
        er2,
        local_vis,
        DummyCloud(secret="c" * 32),
        default_engine="HYBRID",
        hybrid_er2_interval_sec=10.0,
    )
    fsm.continuous = False
    assert fsm.hybrid_er2_interval_sec == pytest.approx(10.0)
    frame = np.zeros((480, 640, 3), dtype=np.uint8)

    # Nhịp 1 ở Pha 1: kích hoạt ER-2 bất đồng bộ ở nền (250ms) nhưng step_once PHẢI trả về ngay (< 120ms, KHÔNG chặn OpenVINO!)
    t0 = time.perf_counter()
    await fsm.step_once(frame)
    step1_dt = time.perf_counter() - t0
    assert step1_dt < 0.12, f"step_once bị chặn bởi ER-2 ({step1_dt:.3f}s)"
    assert fsm.is_er2_periodic_in_flight() is True

    # Trong khi ER-2 vẫn đang chạy nền, gọi step_once tiếp vẫn không bị chặn và không mở thêm tác vụ trùng
    t1 = time.perf_counter()
    await fsm.step_once(frame)
    assert (time.perf_counter() - t1) < 0.12

    # Đợi tác vụ ER-2 nền hoàn tất (250ms)
    assert fsm._er2_verify_task is not None
    await fsm._er2_verify_task
    assert er2_call_counter == 1
    assert fsm.er2_guidance_active is True

    # Nhịp tiếp theo ở Pha 1: OpenVINO vẫn chưa thấy -> dùng tọa độ ER-2 khóa mục tiêu & chuyển sang Pha 2
    await fsm.step_once(frame)
    assert fsm.phase == FSMPhase.ALIGN_BODY_TO_CAM
    assert fsm.locked_waste_type == "paper"

    # Pha 2 -> Pha 3
    await fsm.step_once(frame)
    assert fsm.phase == FSMPhase.APPROACH_AND_GRAB

    # Pha 3 nhịp 1: OpenVINO vẫn chưa thấy -> tọa độ ER-2 dẫn xe tiến thẳng 'F' lại gần (chưa đủ 10s nên 0 gọi thêm ER-2!)
    await fsm.step_once(frame)
    assert robot.drive_state == "F"
    assert fsm.phase == FSMPhase.APPROACH_AND_GRAB
    assert er2_call_counter == 1

    # Pha 3 nhịp 2: xe đã lại gần -> OpenVINO nhìn thấy & tiếp quản ngay (tắt er2_guidance_active), kẹp 'G' -> Pha 4!
    # Kể cả khi ép đồng hồ quá 10s, bước vào tầm kẹp (ymax=0.86 >= 0.82) PHẢI bỏ qua lượt gọi ER-2 định kỳ!
    fsm.last_hybrid_er2_trigger_ts = time.monotonic() - 15.0
    yolo_should_find = True
    await fsm.step_once(frame)
    assert fsm.er2_guidance_active is False
    assert robot.gripper_closed is True
    assert fsm.phase == FSMPhase.PAN_FIND_ZONE
    assert er2_call_counter == 1  # Đã tự bỏ qua lượt ER-2 vì đang kẹp rác!

    # Đang ở Pha 4 (PAN_FIND_ZONE) & Pha 5 (RETURN_AND_DROP) dù đã quá 10s -> PHẢI bỏ qua lượt gọi ER-2 định kỳ!
    fsm.last_hybrid_er2_trigger_ts = time.monotonic() - 20.0
    assert fsm.maybe_trigger_periodic_er2(frame) is False
    aruco_img = cv2.imread(str(generate_aruco_marker_png()))
    scene = np.full((480, 640, 3), 80, dtype=np.uint8)
    scene[180:440, 190:450] = cv2.resize(aruco_img, (260, 260))
    await fsm.step_once(scene)
    assert fsm.phase == FSMPhase.RETURN_AND_DROP
    assert fsm.maybe_trigger_periodic_er2(scene) is False

    await fsm.step_once(scene)  # Thả rác & đẩy reason tiếng Việt của ER-2 lên Cloud
    assert er2_call_counter == 1
    assert len(pushed_logs) == 1
    assert pushed_logs[0]["waste_type"] == "paper"
    assert "giấy vo tròn" in pushed_logs[0]["note"]


@pytest.mark.asyncio
async def test_hybrid_periodic_er2_simulated_429_does_not_block_openvino():
    """Giả lập lỗi 429 ở luồng ER-2 định kỳ 10s: tự đặt hồi chiêu 25s, OpenVINO vẫn bám & kẹp bình thường không bị gián đoạn."""
    robot = RobotClient(mode="SIMULATOR")
    er2 = GeminiER2Engine(api_key="AQ.dummy", ai_provider="AUTO", min_interval_sec=0.0)
    calls = 0

    async def fake_er2_429(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        cd = er2.trigger_429_cooldown(25.0, reason="429 RESOURCE_EXHAUSTED")
        return {
            "ok": False,
            "error_code": "RATE_LIMIT_429",
            "rate_limited": True,
            "in_cooldown": True,
            "cooldown_remaining_sec": cd,
            "found": False,
            "target_type": "none",
            "confidence": 0.0,
            "box_2d": [0, 0, 0, 0],
            "suggested_action": "SCAN",
            "reason": "ER-2 báo 429 Quota",
        }

    er2.analyze_snapshot = fake_er2_429  # type: ignore[method-assign]

    local_vis = LocalVisionEngine(preferred_device="cpu")
    local_vis.detect_trash_yolo = lambda _f: {  # type: ignore[method-assign]
        "ok": True,
        "source_stream": "YOLO",
        "found": True,
        "target_type": "plastic_bottle",
        "coco_label": "bottle",
        "confidence": 0.76,
        "box_2d": [460, 420, 740, 580],
        "suggested_action": "F",
        "reason": "OpenVINO bám chai mượt",
        "raw_top": "RAW: bottle 76%",
        "x_center_norm": 0.5,
        "ymax_norm": 0.74,
        "zone": "CENTER",
        "ambient_boxes": [],
    }

    fsm = AutonomousFSM(
        robot,
        er2,
        local_vis,
        CloudSyncClient(secret="c" * 32),
        default_engine="HYBRID",
        hybrid_er2_interval_sec=0.05,
    )
    frame = np.zeros((480, 640, 3), dtype=np.uint8)

    # Pha 1 -> OpenVINO khóa chai ngay + kích hoạt ER-2 nền gặp 429
    await fsm.step_once(frame)
    assert fsm.phase == FSMPhase.ALIGN_BODY_TO_CAM
    assert fsm._er2_verify_task is not None
    await fsm._er2_verify_task
    assert calls == 1
    assert er2.get_er2_cooldown_remaining() > 20.0

    # Dù đã quá chu kỳ 0.05s, đang hồi chiêu 25s -> KHÔNG gọi lại ER-2, OpenVINO vẫn điều khiển xe tiến thẳng 'F' mượt mà!
    await asyncio.sleep(0.06)
    await fsm.step_once(frame)  # Pha 2 -> Pha 3
    assert fsm.phase == FSMPhase.APPROACH_AND_GRAB
    await fsm.step_once(frame)  # Pha 3 -> OpenVINO lái tiến 'F'
    assert robot.drive_state == "F"
    assert calls == 1  # Không dính thêm lượt gọi ER-2 nào khi đang hồi chiêu 429!


def test_aruco_generate_and_detect(tmp_path: Path):
    marker_file = generate_aruco_marker_png(tmp_path / "aruco_zone_id0.png")
    img = cv2.imread(str(marker_file))
    assert img is not None and img.shape == (600, 600, 3)
    assert int(img[10, 10, 0]) == 255

    scene = np.full((480, 640, 3), 60, dtype=np.uint8)
    scene[160:340, 230:410] = cv2.resize(img, (180, 180), interpolation=cv2.INTER_AREA)
    det = detect_aruco_zone(scene, target_id=0)
    assert det["found"] is True and det["marker_id"] == 0 and det["zone"] == "CENTER"


def test_base64_compression_under_45kb():
    rng = np.random.default_rng(42)
    noisy_frame = rng.integers(0, 256, size=(480, 640, 3), dtype=np.uint8)
    b64_str, byte_size = compress_frame_base64_320x240(noisy_frame)
    assert b64_str.startswith("data:image/jpeg;base64,")
    assert byte_size < 45 * 1024


def test_fastapi_default_hybrid_and_status_fields():
    with TestClient(app) as client:
        r_status = client.get("/api/status")
        assert r_status.status_code == 200
        st = r_status.json()
        assert st["ok"] is True
        assert st["fsm"]["active_engine"] == "HYBRID"
        assert st["fsm"]["hybrid_er2_interval_sec"] == pytest.approx(10.0)
        assert isinstance(st.get("ai_events"), list) and len(st["ai_events"]) >= 1
        assert "yolo_status" in st
        assert "yolo_model_name" in st
        assert "yolo_fps" in st
        assert "yolo_error" in st
        assert "raw_top" in st
        assert st["local_vision"]["imgsz"] == 640
        assert st["local_vision"]["yolo_model_name"] == "best_openvino_model"

        r_vis = client.post("/api/vision-options", json={"show_ambient_boxes": True, "conf_threshold": 0.28})
        assert r_vis.status_code == 200
        assert r_vis.json()["local_vision"]["conf_threshold"] == pytest.approx(0.28)

        r_stop = client.post("/api/emergency-stop")
        assert r_stop.status_code == 200
        assert r_stop.json()["robot_reply"] == "OK:STOP"

        r_clear = client.post("/api/ai-events/clear")
        assert r_clear.status_code == 200
        assert r_clear.json()["ok"] is True

        with client.websocket_connect("/ws/telemetry") as ws:
            snap = ws.receive_json()
            assert snap["fsm"]["active_engine"] == "HYBRID"
            assert "local_vision" in snap
            assert isinstance(snap.get("ai_events"), list)


@pytest.mark.asyncio
async def test_live_session_blocking_tools_and_cloud_sync():
    robot = RobotClient(mode="SIMULATOR")
    er2 = GeminiER2Engine(api_key="AQ.Ab8RN6Id-test", ai_provider="AUTO")
    local_vis = LocalVisionEngine(preferred_device="cpu")
    synced: list[dict] = []

    class DummyCloud(CloudSyncClient):
        async def push_collection_log(self, frame_bgr, **kwargs):
            _, sz = compress_frame_base64_320x240(frame_bgr)
            rec = {"ok": True, "byte_size": sz, **kwargs}
            synced.append(rec)
            self.last_sync = rec
            return rec

    fsm = AutonomousFSM(robot, er2, local_vis, DummyCloud(secret="b" * 32), default_engine="ER2_LIVE")
    fsm._frame_provider = lambda: np.zeros((480, 640, 3), dtype=np.uint8)

    await fsm.execute_live_tool("operate_claw", {"action": "G"})
    r_drop = await fsm.execute_live_tool("operate_claw", {"action": "D"})
    assert r_drop["cloud_synced"] is True and len(synced) == 1
