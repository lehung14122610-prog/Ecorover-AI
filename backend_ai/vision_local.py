"""
EcoRover AI — Thị giác cục bộ Tốc Độ Cao bằng Intel OpenVINO (YOLO26s 640px + OpenCV ArUco)
Tối ưu cho HP EliteBook 630 G9 (Intel Core i5 + Intel Iris Xe Graphics):
  1. Tự động export `backend_ai/models/best.pt` -> `backend_ai/models/best_openvino_model/` (`imgsz=640`)
     và lưu chữ ký `.source_meta.json` (`size_bytes`, `mtime_ns`, `imgsz`) để tự xuất lại khi thay model mới.
  2. Nạp chuẩn qua `YOLO("backend_ai/models/best_openvino_model", task="detect")` và in `model.names` ra console.
  3. Ưu tiên tăng tốc phần cứng trên Intel Iris Xe GPU (OpenVINO `GPU.0` qua `device="xpu"`, ~36 FPS @ 640px),
     tự động quay về `device="cpu"` an toàn nếu driver Intel GPU lỗi hoặc máy không có iGPU Intel.
  4. Chạy nội bộ ở ngưỡng `conf=0.15` để vẽ chuỗi debug `RAW` ở góc dưới HUD `/video_feed`, đồng thời lọc chuẩn:
     - `bottle` -> `plastic_bottle`: `conf >= 0.28`
     - `can`    -> `aluminum_can`:   `conf >= 0.28`
     - `paper`  -> `paper`:          `conf >= 0.35`, bỏ khung `paper` chiếm > 40% diện tích khung hình
     - Ưu tiên `bottle`/`can` nếu khung `paper` chồng lên với `IoU > 0.4`.
"""
from __future__ import annotations

from collections import Counter, deque
import json
import os
from pathlib import Path
import shutil
import threading
import time
from typing import Any

import cv2
import numpy as np

from gemini_er2 import action_from_box, compute_box_metrics

# Ánh xạ chính xác 3 nhãn của model tự train `best.pt` ({0: 'bottle', 1: 'can', 2: 'paper'})
CUSTOM_CLASS_MAP: dict[str, str] = {
    "bottle": "plastic_bottle",
    "can": "aluminum_can",
    "paper": "paper",
}

# Ngưỡng tự tin tối thiểu riêng cho từng lớp (YOLO26s 640px)
CLASS_MIN_CONF: dict[str, float] = {
    "bottle": 0.28,
    "can": 0.28,
    "paper": 0.35,
}

INTERNAL_RAW_CONF: float = 0.15
MAX_PAPER_AREA_RATIO: float = 0.40
PAPER_CONTAINER_OVERLAP_IOU: float = 0.40

WASTE_VI_LABELS: dict[str, str] = {
    "plastic_bottle": "Chai nhựa",
    "plastic_cup": "Ly nhựa",
    "aluminum_can": "Lon nhôm",
    "paper": "Giấy / Carton",
    "other": "Rác tái chế",
}

SOURCE_META_FILENAME = ".source_meta.json"


def box_iou_1000(box_a: list[int], box_b: list[int]) -> float:
    """Tính IoU giữa 2 khung [ymin, xmin, ymax, xmax] thang 0..1000."""
    if len(box_a) != 4 or len(box_b) != 4:
        return 0.0
    ya1, xa1, ya2, xa2 = box_a
    yb1, xb1, yb2, xb2 = box_b
    inter_y1 = max(ya1, yb1)
    inter_x1 = max(xa1, xb1)
    inter_y2 = min(ya2, yb2)
    inter_x2 = min(xa2, xb2)
    inter_h = max(0, inter_y2 - inter_y1)
    inter_w = max(0, inter_x2 - inter_x1)
    inter_area = float(inter_h * inter_w)
    if inter_area <= 0:
        return 0.0
    area_a = float(max(1, ya2 - ya1) * max(1, xa2 - xa1))
    area_b = float(max(1, yb2 - yb1) * max(1, xb2 - xb1))
    return inter_area / max(1.0, area_a + area_b - inter_area)


def build_raw_top_summary(raw_items: list[dict[str, Any]], max_items: int = 3) -> str:
    """
    Tạo chuỗi debug ngắn `raw_top` từ các phát hiện thô ở ngưỡng nội bộ `conf >= 0.15`
    (ví dụ: `RAW: paper 22% | bottle 18%` hoặc `RAW: none`) để vẽ lên góc dưới HUD `/video_feed`.
    """
    if not raw_items:
        return "RAW: none"
    ordered = sorted(raw_items, key=lambda x: float(x.get("confidence") or 0.0), reverse=True)[:max_items]
    parts: list[str] = []
    for item in ordered:
        lbl = str(item.get("coco_label") or "obj").strip().lower()
        pct = int(round(float(item.get("confidence") or 0.0) * 100))
        area = float(item.get("area_ratio") or 0.0)
        if lbl == "paper" and area > MAX_PAPER_AREA_RATIO:
            parts.append(f"{lbl}(>40%) {pct}%")
        else:
            parts.append(f"{lbl} {pct}%")
    return "RAW: " + " | ".join(parts)


def filter_custom_detections(
    raw_items: list[dict[str, Any]],
    base_conf_floor: float = 0.28,
) -> list[dict[str, Any]]:
    """
    Áp dụng luật lọc chuẩn cho 3 lớp `bottle`, `can`, `paper`:
      1. Ngưỡng tự tin riêng: `bottle >= 0.28`, `can >= 0.28`, `paper >= 0.35`
         (tôn trọng `base_conf_floor` nếu người dùng chủ động kéo cao hơn).
      2. Bỏ qua mọi khung `paper` chiếm hơn 40% diện tích khung hình (`area_ratio > 0.40`).
      3. Ưu tiên `bottle` / `can` nếu khung `paper` chồng lên cùng vị trí (`IoU > 0.4`).
    """
    valid_containers: list[dict[str, Any]] = []
    valid_papers: list[dict[str, Any]] = []

    for item in raw_items:
        raw_name = str(item.get("coco_label") or "").strip()
        low = raw_name.lower()
        mapped_type = CUSTOM_CLASS_MAP.get(low)
        if mapped_type is None:
            continue

        conf = float(item.get("confidence") or 0.0)
        req_conf = max(CLASS_MIN_CONF[low], float(base_conf_floor))
        if conf < req_conf:
            continue

        box_2d = item.get("box_2d") or [0, 0, 0, 0]
        if "area_ratio" in item and item["area_ratio"] is not None:
            area_ratio = float(item["area_ratio"])
        else:
            area_ratio = (max(0, box_2d[2] - box_2d[0]) * max(0, box_2d[3] - box_2d[1])) / 1_000_000.0

        if low == "paper":
            if area_ratio > MAX_PAPER_AREA_RATIO:
                continue
            valid_papers.append(
                {
                    **item,
                    "target_type": mapped_type,
                    "coco_label": raw_name,
                    "confidence": conf,
                    "box_2d": box_2d,
                    "area_ratio": area_ratio,
                }
            )
        else:
            if area_ratio > 0.92:
                continue
            valid_containers.append(
                {
                    **item,
                    "target_type": mapped_type,
                    "coco_label": raw_name,
                    "confidence": conf,
                    "box_2d": box_2d,
                    "area_ratio": area_ratio,
                }
            )

    kept_papers: list[dict[str, Any]] = []
    for p_cand in valid_papers:
        overlapped_with_container = any(
            box_iou_1000(p_cand["box_2d"], c_cand["box_2d"]) > PAPER_CONTAINER_OVERLAP_IOU
            for c_cand in valid_containers
        )
        if not overlapped_with_container:
            kept_papers.append(p_cand)

    return valid_containers + kept_papers


def filter_distractor_overlaps(
    trash_candidates: list[dict[str, Any]],
    distractor_boxes: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Giữ hàm lọc vùng nhiễu cầm tay để tương thích ngược & kiểm thử đơn vị."""
    if not trash_candidates or not distractor_boxes:
        return trash_candidates

    kept: list[dict[str, Any]] = []
    for cand in trash_candidates:
        c_box = cand["box_2d"]
        c_conf = float(cand["confidence"])
        blocked = False
        for dist in distractor_boxes:
            d_box = dist["box_2d"]
            d_conf = float(dist["confidence"])
            iou = box_iou_1000(c_box, d_box)
            if iou >= 0.55 and d_conf >= 0.52 and d_conf >= (c_conf + 0.20):
                blocked = True
                break
        if not blocked:
            kept.append(cand)
    return kept


class TrashObjectTracker:
    """
    Bộ bám mượt Chống Trôi Hợp Nhất cho CẢ YOLO Offline lẫn Gemini ER-2:
    - Mẫu neo BẤT BIẾN (cắt gọn 86% lõi khung để loại viền nền, KHÔNG trộn ảnh nền gây trôi mẫu).
    - Tái định vị toàn khung sống (`relocalize_on_live_frame`) ngay khi ER-2 trả kết quả sau 1–2s chờ mạng:
      nếu vật đã dịch sang chỗ khác thì nhảy đúng sang vị trí hiện tại; nếu vật đã rút đi thì không tạo khung ma!
    - Tự động co giãn 5 tỉ lệ quanh `current_scale` (`0.40x` -> `1.65x`) + kiểm chứng 2 tầng BGR & màu HSV
      (vừa bám mượt vật xoay nghiêng/đưa ra xa, vừa chặn bắt bậy tường/tủ gỗ).
    - Thống nhất thời lượng bám cho cả YOLO Offline (`4.5s`) và ER-2 (`11.5s`) miễn là ảnh vẫn khớp thật,
      và nhả ngay sau `0.30s` nếu vật thể thực sự biến mất khỏi khung hình.
    """

    def __init__(
        self,
        ema_alpha: float = 0.65,
        max_coast_frames: int = 6,
        min_hits: int = 1,
        max_yolo_coast_sec: float = 4.5,
        default_er2_ttl_sec: float = 11.5,
        lost_grace_sec: float = 0.30,
    ) -> None:
        self.ema_alpha = ema_alpha
        self.max_coast_frames = max_coast_frames
        self.min_hits = min_hits
        self.max_yolo_coast_sec = max_yolo_coast_sec
        self.default_er2_ttl_sec = default_er2_ttl_sec
        self.lost_grace_sec = lost_grace_sec

        self._lock = threading.Lock()
        self.locked: bool = False
        self.smoothed_box: list[float] | None = None
        self.hit_streak: int = 0
        self.miss_streak: int = 0
        self.last_conf: float = 0.0
        self.last_raw_label: str = ""
        self.type_votes: deque[str] = deque(maxlen=6)
        self.suppressed_regions: list[tuple[list[int], float]] = []

        # Mẫu neo BẤT BIẾN (không trộn nền; chỉ làm mới khi có phát hiện trực tiếp thật từ YOLO/ER-2)
        self.anchor_bgr: np.ndarray | None = None
        self.anchor_hsv_hist: np.ndarray | None = None
        self.anchor_val_hist: np.ndarray | None = None
        self.anchor_mean_sat: float = 0.0
        self.anchor_size_hw: tuple[int, int] = (0, 0)
        self.anchor_pad_frac: float = 0.07
        self.current_scale: float = 1.0

        # Trạng thái bám theo thời gian thực
        self.seeded_by_er2: bool = False
        self.er2_seed_ts: float = 0.0
        self.er2_track_ttl_sec: float = default_er2_ttl_sec
        self.last_hit_ts: float = 0.0
        self.last_template_ok_ts: float = 0.0
        self.last_match_score: float = 0.0
        self.just_dropped_er2: bool = False

    def reset(self) -> None:
        with self._lock:
            self._reset_unlocked()

    def _reset_unlocked(self, dropped_er2: bool = False) -> None:
        self.locked = False
        self.smoothed_box = None
        self.hit_streak = 0
        self.miss_streak = 0
        self.last_conf = 0.0
        self.last_raw_label = ""
        self.anchor_bgr = None
        self.anchor_hsv_hist = None
        self.anchor_val_hist = None
        self.anchor_mean_sat = 0.0
        self.anchor_size_hw = (0, 0)
        self.current_scale = 1.0
        self.seeded_by_er2 = False
        self.er2_seed_ts = 0.0
        self.last_hit_ts = 0.0
        self.last_template_ok_ts = 0.0
        self.last_match_score = 0.0
        self.just_dropped_er2 = dropped_er2
        self.type_votes.clear()

    def suppress_false_positive_region(self, box_2d: list[int], duration_sec: float = 6.0) -> None:
        with self._lock:
            if len(box_2d) == 4 and any(box_2d):
                self.suppressed_regions.append((list(box_2d), time.time() + duration_sec))
            self._reset_unlocked(dropped_er2=True)

    @staticmethod
    def _compute_core_color_signature(patch_bgr: np.ndarray) -> tuple[np.ndarray, np.ndarray, float]:
        """Tính biểu đồ màu HSV (Hue-Sat & Value) từ lõi 78% bên trong để bỏ viền nền."""
        ph, pw = patch_bgr.shape[:2]
        my = max(0, int(ph * 0.11))
        mx = max(0, int(pw * 0.11))
        core = patch_bgr[my : max(my + 4, ph - my), mx : max(mx + 4, pw - mx)]
        if core.size == 0:
            core = patch_bgr
        hsv = cv2.cvtColor(core, cv2.COLOR_BGR2HSV)
        mean_sat = float(np.mean(hsv[:, :, 1]))
        hs_hist = cv2.calcHist([hsv], [0, 1], None, [18, 12], [0, 180, 0, 256])
        cv2.normalize(hs_hist, hs_hist, 0, 1, cv2.NORM_MINMAX)
        v_hist = cv2.calcHist([hsv], [2], None, [16], [0, 256])
        cv2.normalize(v_hist, v_hist, 0, 1, cv2.NORM_MINMAX)
        return hs_hist, v_hist, mean_sat

    def _color_similarity_unlocked(self, cand_patch_bgr: np.ndarray) -> float:
        if self.anchor_hsv_hist is None or self.anchor_val_hist is None or cand_patch_bgr.size == 0:
            return 1.0
        cand_hs, cand_v, cand_sat = self._compute_core_color_signature(cand_patch_bgr)
        hs_corr = max(0.0, float(cv2.compareHist(self.anchor_hsv_hist, cand_hs, cv2.HISTCMP_CORREL)))
        v_corr = max(0.0, float(cv2.compareHist(self.anchor_val_hist, cand_v, cv2.HISTCMP_CORREL)))
        if self.anchor_mean_sat < 42.0 and cand_sat < 58.0:
            return 0.45 * hs_corr + 0.55 * v_corr
        if abs(self.anchor_mean_sat - cand_sat) > 85.0:
            return min(hs_corr, 0.34)
        return 0.70 * hs_corr + 0.30 * v_corr

    @staticmethod
    def _bgr_template_match_map(roi_bgr: np.ndarray, tpl_bgr: np.ndarray) -> np.ndarray:
        """So khớp mẫu trên cả 3 kênh màu B-G-R (loại nhiễu bóng xám tốt hơn ảnh đơn sắc)."""
        res_b = cv2.matchTemplate(roi_bgr[:, :, 0], tpl_bgr[:, :, 0], cv2.TM_CCOEFF_NORMED)
        res_g = cv2.matchTemplate(roi_bgr[:, :, 1], tpl_bgr[:, :, 1], cv2.TM_CCOEFF_NORMED)
        res_r = cv2.matchTemplate(roi_bgr[:, :, 2], tpl_bgr[:, :, 2], cv2.TM_CCOEFF_NORMED)
        return (res_b + res_g + res_r) / 3.0

    @staticmethod
    def _passes_dual_tier_check(bgr_corr: float, color_sim: float) -> bool:
        """
        Kiểm chứng 2 tầng chống trôi:
        - Tầng 1 (Cấu trúc rất rõ): BGR >= 0.52 và Màu HSV >= 0.38 (chịu bóng đổ / chai trong suốt).
        - Tầng 2 (Vật hơi xoay nghiêng): BGR >= 0.44 và Màu HSV >= 0.62 (màu sắc lõi khớp rất chắc).
        """
        if bgr_corr >= 0.52 and color_sim >= 0.38:
            return True
        if bgr_corr >= 0.44 and color_sim >= 0.62:
            return True
        return False

    def _capture_anchor_unlocked(
        self,
        frame_bgr: np.ndarray,
        box_2d: list[int],
        tight_crop: bool = True,
    ) -> bool:
        if frame_bgr is None or frame_bgr.size == 0:
            return False
        small = cv2.resize(frame_bgr, (320, 240), interpolation=cv2.INTER_AREA)
        y1 = max(0, min(230, int(box_2d[0] * 240 / 1000)))
        x1 = max(0, min(310, int(box_2d[1] * 320 / 1000)))
        y2 = max(y1 + 10, min(240, int(box_2d[2] * 240 / 1000)))
        x2 = max(x1 + 10, min(320, int(box_2d[3] * 320 / 1000)))
        ph, pw = y2 - y1, x2 - x1
        if not (10 <= ph <= 220 and 10 <= pw <= 290):
            return False

        # Cắt gọn 7% mỗi mép khung (còn 86% lõi) để bỏ nền thừa xung quanh khung ER-2 / YOLO!
        pad_frac = 0.07 if (tight_crop and ph >= 24 and pw >= 24) else 0.0
        iy1 = y1 + int(round(ph * pad_frac))
        ix1 = x1 + int(round(pw * pad_frac))
        iy2 = max(iy1 + 10, y2 - int(round(ph * pad_frac)))
        ix2 = max(ix1 + 10, x2 - int(round(pw * pad_frac)))
        patch = small[iy1:iy2, ix1:ix2].copy()
        if patch.shape[0] < 10 or patch.shape[1] < 10:
            return False

        self.anchor_bgr = patch
        self.anchor_size_hw = (patch.shape[0], patch.shape[1])
        self.anchor_pad_frac = pad_frac
        self.current_scale = 1.0
        hs_hist, v_hist, mean_sat = self._compute_core_color_signature(patch)
        self.anchor_hsv_hist = hs_hist
        self.anchor_val_hist = v_hist
        self.anchor_mean_sat = mean_sat
        return True

    def _expand_core_to_full_box_1000(self, ny1: int, nx1: int, ny2: int, nx2: int) -> list[float]:
        """Khôi phục lại viền nhẹ xung quanh lõi 86% để khung vẽ bao vừa khít vật thể."""
        ch = max(1.0, float(ny2 - ny1))
        cw = max(1.0, float(nx2 - nx1))
        denom = max(0.5, 1.0 - 2.0 * self.anchor_pad_frac)
        full_h = ch / denom
        full_w = cw / denom
        cy = 0.5 * (ny1 + ny2)
        cx = 0.5 * (nx1 + nx2)
        fy1 = max(0.0, cy - 0.5 * full_h)
        fx1 = max(0.0, cx - 0.5 * full_w)
        fy2 = min(240.0, cy + 0.5 * full_h)
        fx2 = min(320.0, cx + 0.5 * full_w)
        return [
            fy1 * 1000.0 / 240.0,
            fx1 * 1000.0 / 320.0,
            fy2 * 1000.0 / 240.0,
            fx2 * 1000.0 / 320.0,
        ]

    def _global_relocalize_unlocked(self, live_frame_bgr: np.ndarray) -> tuple[list[float] | None, float]:
        """
        Tái định vị toàn khung hình sống (320x240) ngay khi ER-2 vừa trả kết quả sau 1–2s chờ mạng:
        - Nếu vật đã di chuyển sang chỗ khác trong lúc chờ ER-2 -> nhảy thẳng khung về đúng vị trí sống!
        - Nếu vật đã rút khỏi camera trong lúc chờ ER-2 -> trả None để KHÔNG tạo khung ma!
        """
        if self.anchor_bgr is None or live_frame_bgr is None or live_frame_bgr.size == 0:
            return None, 0.0
        base_h, base_w = self.anchor_size_hw
        if base_h < 10 or base_w < 10:
            return None, 0.0

        small = cv2.resize(live_frame_bgr, (320, 240), interpolation=cv2.INTER_AREA)
        best_combined = -1.0
        best_rect: tuple[int, int, int, int] | None = None
        best_scale = 1.0

        for cand_scale in (1.0, 0.85, 1.15, 0.72):
            tw = max(10, int(round(base_w * cand_scale)))
            th = max(10, int(round(base_h * cand_scale)))
            if th >= 232 or tw >= 312:
                continue
            tpl = (
                self.anchor_bgr
                if (th == base_h and tw == base_w)
                else cv2.resize(self.anchor_bgr, (tw, th), interpolation=cv2.INTER_AREA)
            )
            res_map = self._bgr_template_match_map(small, tpl)
            _, max_val, _, max_loc = cv2.minMaxLoc(res_map)
            bgr_corr = float(max_val)
            if bgr_corr < 0.48:
                continue
            nx1, ny1 = max_loc[0], max_loc[1]
            nx2, ny2 = nx1 + tw, ny1 + th
            color_sim = self._color_similarity_unlocked(small[ny1:ny2, nx1:nx2])
            if not self._passes_dual_tier_check(bgr_corr, color_sim):
                continue
            combined = 0.62 * bgr_corr + 0.38 * color_sim + (0.02 if cand_scale == 1.0 else 0.0)
            if combined > best_combined:
                best_combined = combined
                best_rect = (ny1, nx1, ny2, nx2)
                best_scale = cand_scale

        if best_rect is None or best_combined < 0.52:
            return None, 0.0
        ny1, nx1, ny2, nx2 = best_rect
        self.current_scale = best_scale
        return self._expand_core_to_full_box_1000(ny1, nx1, ny2, nx2), min(1.0, best_combined)

    def seed_from_er2(
        self,
        det: dict[str, Any],
        frame_bgr: np.ndarray | None = None,
        live_frame_bgr: np.ndarray | None = None,
        ttl_sec: float | None = None,
    ) -> bool:
        """
        Mồi mục tiêu khó từ Gemini ER-2:
        - Lấy mẫu neo bất biến từ `frame_bgr` (đúng tấm ảnh ER-2 đã phân tích).
        - Nếu truyền kèm `live_frame_bgr` (khung webcam sống lúc ER-2 trả về sau ~1.5s),
          tự động tái định vị toàn khung để bám đúng vị trí mới (hoặc hủy luôn nếu vật đã rời khỏi màn hình!).
        """
        box = det.get("box_2d") or [0, 0, 0, 0]
        if not det.get("found") or len(box) != 4 or not any(box):
            return False
        with self._lock:
            if self._is_suppressed_unlocked(box):
                return False

            captured_ok = self._capture_anchor_unlocked(frame_bgr, box, tight_crop=True) if frame_bgr is not None else False
            init_box = [float(v) for v in box]
            init_score = 1.0

            if captured_ok and live_frame_bgr is not None and live_frame_bgr.size > 0:
                reloc_box, reloc_score = self._global_relocalize_unlocked(live_frame_bgr)
                if reloc_box is None:
                    # Trong 1.5s chờ ER-2, vật đã biến mất khỏi camera -> KHÔNG dựng khung ma!
                    self._reset_unlocked(dropped_er2=True)
                    return False
                init_box = reloc_box
                init_score = reloc_score

            now_mono = time.monotonic()
            self.smoothed_box = init_box
            self.locked = True
            self.seeded_by_er2 = True
            self.just_dropped_er2 = False
            self.er2_seed_ts = now_mono
            self.er2_track_ttl_sec = max(5.0, float(ttl_sec if ttl_sec is not None else self.default_er2_ttl_sec))
            self.last_hit_ts = now_mono
            self.last_template_ok_ts = now_mono
            self.last_match_score = init_score
            self.hit_streak = max(self.hit_streak, 2)
            self.miss_streak = 0
            self.last_conf = float(det.get("confidence") or 0.85)
            raw_type = str(det.get("target_type") or "plastic_bottle").strip().lower()
            wtype = CUSTOM_CLASS_MAP.get(raw_type, raw_type)
            self.type_votes.clear()
            self.type_votes.append(wtype)
            self.type_votes.append(wtype)
            self.last_raw_label = str(det.get("coco_label") or f"ER2:{wtype}")
            return True

    def _is_suppressed_unlocked(self, box_2d: list[int]) -> bool:
        now = time.time()
        self.suppressed_regions = [(b, exp) for (b, exp) in self.suppressed_regions if exp > now]
        for sup_box, _ in self.suppressed_regions:
            if box_iou_1000(box_2d, sup_box) >= 0.45:
                return True
        return False

    def _track_anchor_unlocked(self, frame_bgr: np.ndarray) -> tuple[list[float] | None, float]:
        """Bám đa tỉ lệ (5 tỉ lệ quanh current_scale, 0.40x..1.65x) + kiểm chứng 2 tầng BGR & màu HSV."""
        if self.anchor_bgr is None or self.smoothed_box is None or frame_bgr is None or frame_bgr.size == 0:
            return None, 0.0
        base_h, base_w = self.anchor_size_hw
        if base_h < 10 or base_w < 10:
            return None, 0.0

        small = cv2.resize(frame_bgr, (320, 240), interpolation=cv2.INTER_AREA)

        cur_y1 = self.smoothed_box[0] * 240.0 / 1000.0
        cur_x1 = self.smoothed_box[1] * 320.0 / 1000.0
        cur_y2 = self.smoothed_box[2] * 240.0 / 1000.0
        cur_x2 = self.smoothed_box[3] * 320.0 / 1000.0
        cur_cx = 0.5 * (cur_x1 + cur_x2)
        cur_cy = 0.5 * (cur_y1 + cur_y2)
        cur_w = max(12.0, cur_x2 - cur_x1)
        cur_h = max(12.0, cur_y2 - cur_y1)

        pad_x = min(72, max(36, int(cur_w * 0.95)))
        pad_y = min(60, max(32, int(cur_h * 0.95)))

        scale_factors = (1.0, 0.92, 1.08, 0.84, 1.16)
        best_combined = -1.0
        best_rect: tuple[int, int, int, int] | None = None
        best_scale = self.current_scale

        for sf in scale_factors:
            cand_scale = max(0.40, min(1.65, self.current_scale * sf))
            tw = max(10, int(round(base_w * cand_scale)))
            th = max(10, int(round(base_h * cand_scale)))
            if th >= 230 or tw >= 310:
                continue

            sy1 = max(0, int(round(cur_cy - th * 0.5 - pad_y)))
            sx1 = max(0, int(round(cur_cx - tw * 0.5 - pad_x)))
            sy2 = min(240, int(round(cur_cy + th * 0.5 + pad_y)))
            sx2 = min(320, int(round(cur_cx + tw * 0.5 + pad_x)))
            roi = small[sy1:sy2, sx1:sx2]
            if roi.shape[0] <= th or roi.shape[1] <= tw:
                continue

            tpl = (
                self.anchor_bgr
                if (th == base_h and tw == base_w)
                else cv2.resize(self.anchor_bgr, (tw, th), interpolation=cv2.INTER_AREA)
            )

            res_map = self._bgr_template_match_map(roi, tpl)
            _, max_val, _, max_loc = cv2.minMaxLoc(res_map)
            bgr_corr = float(max_val)
            if bgr_corr < 0.44:
                continue

            nx1 = sx1 + max_loc[0]
            ny1 = sy1 + max_loc[1]
            nx2 = nx1 + tw
            ny2 = ny1 + th
            color_sim = self._color_similarity_unlocked(small[ny1:ny2, nx1:nx2])
            if not self._passes_dual_tier_check(bgr_corr, color_sim):
                continue

            scale_bonus = 0.015 if sf == 1.0 else (0.006 if sf in (0.92, 1.08) else 0.0)
            combined = 0.60 * bgr_corr + 0.40 * color_sim + scale_bonus
            if combined > best_combined:
                best_combined = combined
                best_rect = (ny1, nx1, ny2, nx2)
                best_scale = cand_scale

        if best_rect is None or best_combined < 0.50:
            return None, 0.0

        ny1, nx1, ny2, nx2 = best_rect
        self.current_scale = 0.65 * best_scale + 0.35 * self.current_scale
        return self._expand_core_to_full_box_1000(ny1, nx1, ny2, nx2), min(1.0, best_combined)

    def consume_er2_dropped_flag(self) -> bool:
        with self._lock:
            val = self.just_dropped_er2
            self.just_dropped_er2 = False
            return val

    def update(
        self,
        candidate: dict[str, Any] | None,
        frame_bgr: np.ndarray | None = None,
    ) -> dict[str, Any] | None:
        with self._lock:
            now_mono = time.monotonic()

            if candidate is not None and candidate.get("found"):
                c_box = candidate["box_2d"]
                if self._is_suppressed_unlocked(c_box):
                    candidate = None

            if candidate is not None and candidate.get("found"):
                c_box = [float(v) for v in candidate["box_2d"]]
                conf = float(candidate["confidence"])
                wtype = str(candidate["target_type"])
                raw_lbl = str(candidate.get("coco_label") or wtype)
                was_same_obj = False

                if self.smoothed_box is not None:
                    iou_prev = box_iou_1000([int(v) for v in self.smoothed_box], [int(v) for v in c_box])
                    if iou_prev >= 0.15:
                        was_same_obj = True
                        a = self.ema_alpha
                        self.smoothed_box = [
                            a * c_box[i] + (1.0 - a) * self.smoothed_box[i] for i in range(4)
                        ]
                        self.hit_streak += 1
                    else:
                        self.smoothed_box = c_box
                        self.hit_streak = max(1, self.min_hits)
                        self.type_votes.clear()
                else:
                    self.smoothed_box = c_box
                    self.hit_streak = max(1, self.min_hits)

                self.seeded_by_er2 = False
                self.just_dropped_er2 = False
                self.last_hit_ts = now_mono
                self.last_template_ok_ts = now_mono
                self.last_match_score = 1.0
                self.miss_streak = 0
                self.last_conf = conf
                self.last_raw_label = raw_lbl
                self.type_votes.append(wtype)

                # Chụp mẫu neo sắc nét từ chính khung YOLO gốc (không dùng khung EMA bị trễ khi vật đang di chuyển!)
                if frame_bgr is not None and (self.anchor_bgr is None or not was_same_obj or conf >= 0.42):
                    self._capture_anchor_unlocked(frame_bgr, [int(round(v)) for v in c_box], tight_crop=True)

                if self.hit_streak >= self.min_hits:
                    self.locked = True

                if self.locked and self.smoothed_box is not None:
                    int_box = [max(0, min(1000, int(round(v)))) for v in self.smoothed_box]
                    voted_type = Counter(self.type_votes).most_common(1)[0][0]
                    metrics = compute_box_metrics(int_box)
                    suggested = action_from_box(True, metrics["box_2d"], grab_ymax_threshold=0.82)
                    vi_name = WASTE_VI_LABELS.get(voted_type, voted_type)
                    return {
                        **candidate,
                        "found": True,
                        "stabilized": True,
                        "coasting": False,
                        "er2_tracked": False,
                        "target_type": voted_type,
                        "coco_label": self.last_raw_label,
                        "confidence": round(conf, 3),
                        "box_2d": metrics["box_2d"],
                        "suggested_action": suggested,
                        "x_center_norm": metrics["x_center_norm"],
                        "ymax_norm": metrics["ymax_norm"],
                        "zone": metrics["zone"],
                        "reason": f"OpenVINO khóa {vi_name} [{self.last_raw_label} {conf:.0%}] ({metrics['zone']})",
                    }
                return None

            # Bám liên tục thống nhất cho CẢ vật từ YOLO Offline (tới 4.5s) lẫn vật khó từ ER-2 (tới 11.5s)!
            if self.locked and self.smoothed_box is not None:
                self.miss_streak += 1
                is_er2 = self.seeded_by_er2
                max_ttl = self.er2_track_ttl_sec if is_er2 else self.max_yolo_coast_sec
                age_sec = now_mono - (self.er2_seed_ts if is_er2 else self.last_hit_ts)

                if age_sec <= max_ttl:
                    tracked_box, score = (
                        self._track_anchor_unlocked(frame_bgr)
                        if frame_bgr is not None
                        else (None, 0.0)
                    )
                    if tracked_box is not None:
                        self.last_template_ok_ts = now_mono
                        self.last_match_score = score
                        a = 0.62
                        self.smoothed_box = [
                            a * tracked_box[i] + (1.0 - a) * self.smoothed_box[i] for i in range(4)
                        ]
                        keep_alive = True
                    else:
                        lost_sec = now_mono - self.last_template_ok_ts
                        keep_alive = (
                            (lost_sec <= self.lost_grace_sec)
                            if (frame_bgr is not None and self.anchor_bgr is not None)
                            else (self.miss_streak <= self.max_coast_frames)
                        )

                    if keep_alive:
                        int_box = [max(0, min(1000, int(round(v)))) for v in self.smoothed_box]
                        voted_type = Counter(self.type_votes).most_common(1)[0][0] if self.type_votes else "plastic_bottle"
                        rem_sec = max(0.0, round(max_ttl - age_sec, 1))
                        metrics = compute_box_metrics(int_box)
                        suggested = action_from_box(True, metrics["box_2d"], grab_ymax_threshold=0.82)
                        vi_name = WASTE_VI_LABELS.get(voted_type, voted_type)
                        return {
                            "ok": True,
                            "engine": "HYBRID_TRACKER" if is_er2 else "OFFLINE_YOLO",
                            "source_stream": "ER2_TRACK" if is_er2 else "OV_TRACK",
                            "found": True,
                            "stabilized": True,
                            "coasting": True,
                            "er2_tracked": is_er2,
                            "er2_track_remaining_sec": rem_sec,
                            "track_scale": round(self.current_scale, 2),
                            "match_score": round(self.last_match_score, 2),
                            "target_type": voted_type,
                            "coco_label": self.last_raw_label,
                            "confidence": round(max(0.35, self.last_conf * 0.95), 3),
                            "box_2d": metrics["box_2d"],
                            "suggested_action": suggested,
                            "x_center_norm": metrics["x_center_norm"],
                            "ymax_norm": metrics["ymax_norm"],
                            "zone": metrics["zone"],
                            "reason": (
                                f"Bám vật khó ER-2: {vi_name} (khớp {self.last_match_score:.0%}, {self.current_scale:.2f}x)"
                                if is_er2
                                else f"Bám mượt YOLO: {vi_name} (khớp {self.last_match_score:.0%}, {self.current_scale:.2f}x)"
                            ),
                        }

                self._reset_unlocked(dropped_er2=is_er2)
                return None

            self._reset_unlocked(dropped_er2=False)
            return None


def marker_pose_ok(points, width, height):
    # Conservative image-plane alignment gate. Range is independently checked by sonar.
    edges = np.roll(points,-1,axis=0)-points
    lengths = np.linalg.norm(edges,axis=1)
    return bool(lengths.min() >= .07*min(width,height) and lengths.min() >= .65*lengths.max()
                and abs(edges[0,1]) <= .35*lengths[0] and edges[0,0]>0)


def detect_aruco_zone(
    frame_bgr: np.ndarray,
    target_id: int = 0,
    drop_ymax_threshold: float = 0.76,
) -> dict[str, Any]:
    """Phát hiện mã ArUco DICT_4X4_50 ID=0 trên khung hình BGR."""
    if frame_bgr is None or frame_bgr.size == 0:
        return {
            "ok": True,
            "source_stream": "ARUCO",
            "found": False,
            "target_type": "none",
            "confidence": 0.0,
            "box_2d": [0, 0, 0, 0],
            "suggested_action": "SCAN",
            "reason": "Khung hình rỗng",
            "x_center_norm": 0.5,
            "ymax_norm": 0.0,
            "zone": "NONE",
        }

    h, w = frame_bgr.shape[:2]
    gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY) if frame_bgr.ndim == 3 else frame_bgr

    if not hasattr(cv2, "aruco"):
        return {
            "ok": False,
            "source_stream": "ARUCO",
            "found": False,
            "target_type": "none",
            "confidence": 0.0,
            "box_2d": [0, 0, 0, 0],
            "suggested_action": "SCAN",
            "reason": "OpenCV hiện tại thiếu module cv2.aruco",
            "x_center_norm": 0.5,
            "ymax_norm": 0.0,
            "zone": "NONE",
        }

    dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
    if hasattr(cv2.aruco, "ArucoDetector"):
        params = cv2.aruco.DetectorParameters()
        detector = cv2.aruco.ArucoDetector(dictionary, params)
        corners, ids, _ = detector.detectMarkers(gray)
    else:
        params = cv2.aruco.DetectorParameters_create()
        corners, ids, _ = cv2.aruco.detectMarkers(gray, dictionary, parameters=params)

    if ids is None or len(ids) == 0:
        return {
            "ok": True,
            "engine": "ARUCO_LOCAL",
            "source_stream": "ARUCO",
            "found": False,
            "target_type": "none",
            "confidence": 0.0,
            "box_2d": [0, 0, 0, 0],
            "suggested_action": "SCAN",
            "reason": f"Chưa thấy mã ArUco ID={target_id}",
            "x_center_norm": 0.5,
            "ymax_norm": 0.0,
            "zone": "NONE",
        }

    flat_ids = ids.flatten().tolist()
    for idx, marker_id in enumerate(flat_ids):
        if int(marker_id) == int(target_id):
            pts = corners[idx].reshape(-1, 2)
            xmin_px = float(np.min(pts[:, 0]))
            xmax_px = float(np.max(pts[:, 0]))
            ymin_px = float(np.min(pts[:, 1]))
            ymax_px = float(np.max(pts[:, 1]))

            box_2d = [
                int(round(ymin_px / h * 1000)),
                int(round(xmin_px / w * 1000)),
                int(round(ymax_px / h * 1000)),
                int(round(xmax_px / w * 1000)),
            ]
            metrics = compute_box_metrics(box_2d)
            if metrics["zone"] == "LEFT":
                suggested = "L"
            elif metrics["zone"] == "RIGHT":
                suggested = "R"
            elif metrics["ymax_norm"] >= drop_ymax_threshold:
                suggested = "D"
            else:
                suggested = "F"

            return {
                "ok": True,
                "engine": "ARUCO_LOCAL",
                "source_stream": "ARUCO",
                "found": True,
                "marker_id": int(target_id),
                "detected_ids": flat_ids,
                "pose_ok": marker_pose_ok(pts,w,h),
                "target_type": "drop_zone",
                "confidence": 0.99,
                "box_2d": metrics["box_2d"],
                "suggested_action": suggested,
                "reason": f"Đã khóa trạm thả rác ArUco ID={target_id} ({metrics['zone']})",
                "x_center_norm": metrics["x_center_norm"],
                "ymax_norm": metrics["ymax_norm"],
                "zone": metrics["zone"],
            }

    station_centers = [corners[i].reshape(-1,2)[:,0].mean()/w for i,mid in enumerate(flat_ids) if mid in (0,1,2)]
    return {
        "detected_ids": flat_ids,
        "station_center": float(np.mean(station_centers)) if station_centers else None,
        "ok": True,
        "engine": "ARUCO_LOCAL",
        "source_stream": "ARUCO",
        "found": False,
        "target_type": "none",
        "confidence": 0.0,
        "box_2d": [0, 0, 0, 0],
        "suggested_action": "SCAN",
        "reason": f"Thấy mã ArUco {flat_ids} nhưng không phải ID={target_id}",
        "x_center_norm": 0.5,
        "ymax_norm": 0.0,
        "zone": "NONE",
    }


def compute_source_signature(pt_path: Path, imgsz: int) -> dict[str, Any]:
    """Lấy chữ ký kích thước + mtime + imgsz của file `.pt` để tự động re-export khi thay model mới."""
    st = pt_path.stat()
    return {
        "source_name": pt_path.name,
        "size_bytes": int(st.st_size),
        "mtime_ns": int(st.st_mtime_ns),
        "mtime": round(float(st.st_mtime), 3),
        "imgsz": int(imgsz),
    }


def openvino_cache_is_fresh(pt_path: Path, ov_dir: Path, imgsz: int) -> bool:
    """Kiểm tra thư mục `best_openvino_model/` đã tồn tại đủ `.xml`/`.bin` và khớp đúng `best.pt` + `imgsz` hiện tại."""
    if not pt_path.is_file() or not ov_dir.is_dir():
        return False
    if not any(ov_dir.glob("*.xml")) or not any(ov_dir.glob("*.bin")):
        return False
    meta_file = ov_dir / SOURCE_META_FILENAME
    if not meta_file.is_file():
        return False
    try:
        saved = json.loads(meta_file.read_text(encoding="utf-8"))
        cur = compute_source_signature(pt_path, imgsz)
        return (
            int(saved.get("size_bytes", -1)) == cur["size_bytes"]
            and int(saved.get("mtime_ns", -1)) == cur["mtime_ns"]
            and int(saved.get("imgsz", -1)) == cur["imgsz"]
        )
    except Exception:
        return False


def select_openvino_device(preferred: str | None = None) -> tuple[str, str]:
    """
    Chọn thiết bị OpenVINO tối ưu trên laptop Intel (HP EliteBook 630 G9 — Intel Iris Xe):
      - Đo thực tế YOLO26s 640px: Intel Iris Xe (`GPU.0` qua `device="xpu"`) đạt ~36 FPS so với CPU ~6.4 FPS.
      - Nếu máy có Intel GPU trong `openvino.Core().available_devices` -> ưu tiên `xpu` (Intel GPU).
      - Nếu cấu hình ép CPU (`YOLO_OPENVINO_DEVICE=cpu`) hoặc không có GPU -> chạy `cpu`.
    """
    req = (preferred if preferred is not None else os.getenv("YOLO_OPENVINO_DEVICE", "AUTO")).strip().lower()
    if req == "cpu":
        return "cpu", "OpenVINO CPU"

    try:
        import openvino as ov

        core = ov.Core()
        avail = [str(d).upper() for d in core.available_devices]
        gpu_devs = [d for d in avail if d == "GPU" or d.startswith("GPU.")]
        if gpu_devs and req in ("auto", "gpu", "intel:gpu", "xpu"):
            gpu_name = "Intel Iris Xe GPU"
            try:
                full = str(core.get_property(gpu_devs[0], "FULL_DEVICE_NAME") or "").strip()
                if full:
                    gpu_name = full
            except Exception:
                pass
            # Trong Ultralytics 8.4+, device="xpu" ánh xạ trực tiếp tới OpenVINO GPU.0 không gây spam cảnh báo deprecated
            return "xpu", f"OpenVINO Intel GPU ({gpu_name})"
    except Exception:
        pass

    return "cpu", "OpenVINO CPU"


class LocalVisionEngine:
    """
    Động cơ thị giác Offline chạy `models/best.pt` (YOLO26s) bằng OpenVINO (`imgsz=640`):
    - Nạp chuẩn qua `YOLO("backend_ai/models/best_openvino_model", task="detect")` và in `model.names` ra console.
    - Ưu tiên Intel Iris Xe GPU (`xpu` -> OpenVINO `GPU.0`, ~36 FPS), tự động quay về `cpu` an toàn nếu GPU lỗi driver.
    - Ngưỡng riêng: `bottle >= 0.28`, `can >= 0.28`, `paper >= 0.35` (bỏ `paper > 40%` diện tích, ưu tiên `bottle`/`can` khi `IoU > 0.4`).
    """

    def __init__(
        self,
        model_name: str | None = None,
        imgsz: int | None = None,
        conf_threshold: float | None = None,
        iou_threshold: float | None = None,
        preferred_device: str | None = None,
        show_ambient_boxes: bool = False,
    ) -> None:
        self.base_dir = Path(__file__).resolve().parent
        rel_model = (model_name or os.getenv("YOLO_MODEL_PATH", "models/best.pt")).strip()
        cand_path = Path(rel_model)
        self.model_path: Path = cand_path if cand_path.is_absolute() else (self.base_dir / cand_path)
        self.imgsz: int = int(imgsz if imgsz is not None else os.getenv("YOLO_IMGSZ", "640"))
        self.conf_threshold: float = float(
            conf_threshold if conf_threshold is not None else os.getenv("YOLO_CONF", "0.28")
        )
        self.iou_threshold: float = float(
            iou_threshold if iou_threshold is not None else os.getenv("YOLO_IOU", "0.45")
        )
        self.show_ambient_boxes: bool = show_ambient_boxes

        self._ov_model = None
        self._loaded_sig: dict[str, Any] | None = None
        self._last_sig_check_ts: float = 0.0
        self._device_warmed: bool = False
        self._cold_fps_only: bool = False
        self._lock = threading.Lock()

        self.device, base_dev_label = select_openvino_device(preferred_device)
        self.device_label: str = f"{base_dev_label} ({self.imgsz}px)"
        self.gpu_fallback_reason: str | None = None
        self.tracker = TrashObjectTracker(ema_alpha=0.65, max_coast_frames=6, min_hits=1)

        self.yolo_status: str = "UNINITIALIZED"
        self.yolo_model_name: str = f"{self.model_path.stem}_openvino_model"
        self.yolo_fps: float = 0.0
        self.yolo_error: str | None = None
        self.last_inference_ms: float = 0.0
        self.warmup_ms: float = 0.0
        self.export_count: int = 0
        self.loaded_classes: dict[int, str] = {}
        self.last_raw_top: str = "RAW: none"
        self.last_ambient_boxes: list[dict[str, Any]] = []

    @property
    def openvino_dir(self) -> Path:
        return self.model_path.parent / f"{self.model_path.stem}_openvino_model"

    def _export_to_openvino_unlocked(self, sig: dict[str, Any]) -> Path:
        from ultralytics import YOLO

        self.yolo_status = "EXPORTING"
        ov_dir = self.openvino_dir
        if ov_dir.exists():
            for child in list(ov_dir.rglob("*")):
                if child.is_file():
                    try:
                        child.unlink()
                    except OSError:
                        pass
            for _ in range(3):
                shutil.rmtree(ov_dir, ignore_errors=True)
                if not ov_dir.exists():
                    break
                time.sleep(0.12)

        pt_model = YOLO(str(self.model_path), task="detect")
        exported_raw = pt_model.export(format="openvino", imgsz=self.imgsz)
        exported_path = Path(str(exported_raw))
        if exported_path.resolve() != ov_dir.resolve() and exported_path.exists():
            ov_dir.mkdir(parents=True, exist_ok=True)
            for item in exported_path.iterdir():
                dest = ov_dir / item.name
                if dest.exists() and dest.is_file():
                    dest.unlink()
                shutil.move(str(item), str(dest))
            shutil.rmtree(exported_path, ignore_errors=True)

        meta_payload = {
            **sig,
            "exported_at": time.time(),
            "format": "openvino",
        }
        (ov_dir / SOURCE_META_FILENAME).write_text(
            json.dumps(meta_payload, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
        self.export_count += 1
        return ov_dir

    def _resolve_openvino_load_arg(self, ov_dir: Path) -> str:
        rel_std = Path("backend_ai/models/best_openvino_model")
        if ov_dir.name == "best_openvino_model" and rel_std.is_dir() and rel_std.resolve() == ov_dir.resolve():
            return "backend_ai/models/best_openvino_model"
        return str(ov_dir)

    def _ensure_openvino_model(self):
        now = time.monotonic()
        if self._ov_model is not None and self._loaded_sig is not None:
            if (now - self._last_sig_check_ts) < 2.5:
                return self._ov_model
            self._last_sig_check_ts = now
            if self.model_path.is_file():
                cur_sig = compute_source_signature(self.model_path, self.imgsz)
                if (
                    cur_sig["size_bytes"] == self._loaded_sig["size_bytes"]
                    and cur_sig["mtime_ns"] == self._loaded_sig["mtime_ns"]
                    and cur_sig["imgsz"] == self._loaded_sig["imgsz"]
                    and self.openvino_dir.is_dir()
                ):
                    return self._ov_model
            self._ov_model = None

        with self._lock:
            if self._ov_model is not None and self._loaded_sig is not None:
                if self.model_path.is_file():
                    cur_sig = compute_source_signature(self.model_path, self.imgsz)
                    if (
                        cur_sig["size_bytes"] == self._loaded_sig["size_bytes"]
                        and cur_sig["mtime_ns"] == self._loaded_sig["mtime_ns"]
                        and cur_sig["imgsz"] == self._loaded_sig["imgsz"]
                        and self.openvino_dir.is_dir()
                    ):
                        return self._ov_model
                self._ov_model = None

            try:
                if not self.model_path.is_file():
                    raise FileNotFoundError(f"Không tìm thấy model gốc: {self.model_path}")

                import openvino  # noqa: F401
                from ultralytics import YOLO

                sig = compute_source_signature(self.model_path, self.imgsz)
                ov_dir = self.openvino_dir
                self.yolo_model_name = ov_dir.name

                if not openvino_cache_is_fresh(self.model_path, ov_dir, self.imgsz):
                    ov_dir = self._export_to_openvino_unlocked(sig)

                self.yolo_status = "LOADING"
                ov_load_arg = self._resolve_openvino_load_arg(ov_dir)
                ov_model = YOLO(ov_load_arg, task="detect")
                raw_names = getattr(ov_model, "names", None) or {}
                self.loaded_classes = {int(k): str(v) for k, v in dict(raw_names).items()}
                print(
                    f'[OpenVINO] Loaded YOLO("{ov_load_arg}", task="detect", device="{self.device}") -> model.names = {ov_model.names}',
                    flush=True,
                )

                self._ov_model = ov_model
                self._loaded_sig = sig
                self._last_sig_check_ts = time.monotonic()
                self._device_warmed = False
                self._cold_fps_only = False
                self.yolo_model_name = ov_dir.name
                self.yolo_status = "WARMING_UP"
                self.yolo_error = None
                return self._ov_model
            except Exception as exc:
                self._ov_model = None
                self.yolo_status = "ERROR"
                self.yolo_error = f"{type(exc).__name__}: {exc}"
                raise

    def _fallback_to_cpu_after_gpu_error(self, gpu_exc: Exception) -> None:
        self.gpu_fallback_reason = f"{type(gpu_exc).__name__}: {gpu_exc}"
        print(
            f"[OpenVINO] Intel GPU gặp sự cố ({self.gpu_fallback_reason}) -> tự động chuyển an toàn về CPU!",
            flush=True,
        )
        self.device = "cpu"
        self.device_label = f"OpenVINO CPU Fallback ({self.imgsz}px)"
        self._ov_model = None
        self._device_warmed = False
        self._cold_fps_only = False
        self.yolo_fps = 0.0

    def warmup(self) -> dict[str, Any]:
        """Nạp/export OpenVINO ngay khi bật Backend AI, biên dịch trên Intel GPU (hoặc fallback CPU) rồi đo FPS thực sau warmup."""
        try:
            self.yolo_status = "WARMING_UP"
            dummy = np.zeros((480, 640, 3), dtype=np.uint8)
            # Lượt 1: biên dịch kernel OpenVINO (GPU.0/CPU) — không tính thời gian biên dịch vào FPS
            compile_res = self.detect_trash_yolo(
                dummy, use_temporal_tracker=False, update_fps=False
            )
            if not compile_res.get("ok"):
                return self.get_health()
            # Lượt 2-3: đo FPS ổn định sau khi đã biên dịch xong
            self.yolo_fps = 0.0
            self._cold_fps_only = False
            for _ in range(2):
                self.detect_trash_yolo(
                    dummy, use_temporal_tracker=False, update_fps=True
                )
            self.tracker.reset()
        except Exception as exc:
            self.yolo_status = "ERROR"
            self.yolo_error = f"{type(exc).__name__}: {exc}"
        return self.get_health()

    def set_options(
        self,
        conf_threshold: float | None = None,
        include_fuzzy_containers: bool | None = None,
        show_ambient_boxes: bool | None = None,
    ) -> dict[str, Any]:
        if conf_threshold is not None:
            self.conf_threshold = max(0.10, min(0.90, float(conf_threshold)))
        if show_ambient_boxes is not None:
            self.show_ambient_boxes = bool(show_ambient_boxes)
        _ = include_fuzzy_containers
        return self.get_health()

    def get_health(self) -> dict[str, Any]:
        return {
            "yolo_status": self.yolo_status,
            "yolo_model_name": self.yolo_model_name,
            "yolo_fps": round(self.yolo_fps, 1),
            "yolo_error": self.yolo_error,
            "raw_top": self.last_raw_top,
            "last_inference_ms": round(self.last_inference_ms, 1),
            "warmup_ms": round(self.warmup_ms, 1),
            "device": self.device_label,
            "device_code": self.device,
            "gpu_fallback_reason": self.gpu_fallback_reason,
            "imgsz": self.imgsz,
            "weights_path": str(self.model_path),
            "weights_exists": self.model_path.is_file(),
            "openvino_dir": str(self.openvino_dir),
            "openvino_ready": self.openvino_dir.is_dir(),
            "loaded_classes": self.loaded_classes,
            "class_min_conf": dict(CLASS_MIN_CONF),
            "internal_raw_conf": INTERNAL_RAW_CONF,
            "max_paper_area_ratio": MAX_PAPER_AREA_RATIO,
            "overlap_iou_threshold": PAPER_CONTAINER_OVERLAP_IOU,
            "conf_threshold": self.conf_threshold,
            "iou_threshold": self.iou_threshold,
            "show_ambient_boxes": self.show_ambient_boxes,
        }

    def detect_trash_yolo(
        self,
        frame_bgr: np.ndarray,
        use_temporal_tracker: bool = True,
        update_fps: bool = True,
    ) -> dict[str, Any]:
        """
        Suy luận OpenVINO YOLO26s (`imgsz=640`, ngưỡng nội bộ `conf=0.15` để lấy chuỗi debug `raw_top`),
        chạy ưu tiên trên Intel Iris Xe GPU và tự động chuyển về CPU nếu lỗi driver GPU.
        Lọc chuẩn: `bottle >= 0.28`, `can >= 0.28`, `paper >= 0.35` (bỏ `paper > 40%` diện tích, ưu tiên `bottle`/`can` khi `IoU > 0.4`).
        """
        if frame_bgr is None or frame_bgr.size == 0:
            return {
                "ok": False,
                "engine": "OFFLINE_YOLO",
                "source_stream": "YOLO",
                "yolo_status": self.yolo_status,
                "yolo_model_name": self.yolo_model_name,
                "yolo_fps": round(self.yolo_fps, 1),
                "yolo_error": "Khung hình đầu vào rỗng",
                "raw_top": self.last_raw_top,
                "found": False,
                "target_type": "none",
                "confidence": 0.0,
                "box_2d": [0, 0, 0, 0],
                "suggested_action": "SCAN",
                "reason": "Khung hình rỗng",
                "ambient_boxes": [],
            }

        h, w = frame_bgr.shape[:2]
        internal_conf = min(INTERNAL_RAW_CONF, self.conf_threshold)

        try:
            ov_model = self._ensure_openvino_model()
            t0 = time.perf_counter()
            try:
                results = ov_model.predict(
                    source=frame_bgr,
                    imgsz=self.imgsz,
                    conf=internal_conf,
                    iou=self.iou_threshold,
                    device=self.device,
                    verbose=False,
                )
            except Exception as gpu_exc:
                if self.device != "cpu":
                    # Tự động quay về CPU an toàn nếu driver Intel GPU gặp lỗi
                    self._fallback_to_cpu_after_gpu_error(gpu_exc)
                    ov_model = self._ensure_openvino_model()
                    t0 = time.perf_counter()
                    results = ov_model.predict(
                        source=frame_bgr,
                        imgsz=self.imgsz,
                        conf=internal_conf,
                        iou=self.iou_threshold,
                        device="cpu",
                        verbose=False,
                    )
                else:
                    raise
            if update_fps:
                self.yolo_status = "READY"
            self.yolo_error = None
        except Exception as exc:
            self.yolo_status = "ERROR"
            self.yolo_error = f"{type(exc).__name__}: {exc}"
            self.last_raw_top = "RAW: error"
            return {
                "ok": False,
                "engine": "OFFLINE_YOLO",
                "source_stream": "YOLO",
                "yolo_status": "ERROR",
                "yolo_model_name": self.yolo_model_name,
                "yolo_fps": 0.0,
                "yolo_error": self.yolo_error,
                "raw_top": self.last_raw_top,
                "error": self.yolo_error,
                "found": False,
                "target_type": "none",
                "confidence": 0.0,
                "box_2d": [0, 0, 0, 0],
                "suggested_action": "S",
                "reason": f"Lỗi OpenVINO YOLO: {self.yolo_error[:140]}",
                "ambient_boxes": [],
            }

        dt_ms = (time.perf_counter() - t0) * 1000.0
        was_cold = not self._device_warmed
        self._device_warmed = True
        if not update_fps:
            self.warmup_ms = dt_ms
        else:
            self.last_inference_ms = dt_ms
            inst_fps = 1000.0 / max(1.0, dt_ms)
            if was_cold and dt_ms > 1000.0:
                self.warmup_ms = dt_ms
                self.yolo_fps = max(0.1, inst_fps)
                self._cold_fps_only = True
            elif self.yolo_fps <= 0.1 or self._cold_fps_only:
                self.yolo_fps = inst_fps
                self._cold_fps_only = False
            else:
                self.yolo_fps = self.yolo_fps * 0.7 + inst_fps * 0.3

        raw_items: list[dict[str, Any]] = []
        names = self.loaded_classes or getattr(ov_model, "names", {}) or {}

        if results and len(results) > 0 and results[0].boxes is not None:
            boxes = results[0].boxes
            for i in range(len(boxes)):
                conf = float(boxes.conf[i].item())
                cls_id = int(boxes.cls[i].item())
                x1, y1, x2, y2 = [float(v) for v in boxes.xyxy[i].tolist()]
                box_2d = [
                    max(0, min(1000, int(round(y1 / h * 1000)))),
                    max(0, min(1000, int(round(x1 / w * 1000)))),
                    max(0, min(1000, int(round(y2 / h * 1000)))),
                    max(0, min(1000, int(round(x2 / w * 1000)))),
                ]
                raw_name = str(names.get(cls_id, f"cls_{cls_id}")).strip()
                area_ratio = ((x2 - x1) * (y2 - y1)) / float(max(1, w * h))
                raw_items.append(
                    {
                        "coco_label": raw_name,
                        "confidence": conf,
                        "box_2d": box_2d,
                        "area_ratio": area_ratio,
                    }
                )

        self.last_raw_top = build_raw_top_summary(raw_items, max_items=3)

        trash_candidates = filter_custom_detections(raw_items, base_conf_floor=self.conf_threshold)
        ambient_boxes: list[dict[str, Any]] = [
            {
                "coco_name": c["coco_label"],
                "target_type": c["target_type"],
                "confidence": round(c["confidence"], 2),
                "box_2d": c["box_2d"],
                "is_target": True,
            }
            for c in trash_candidates
        ]
        if self.show_ambient_boxes:
            kept_boxes = [c["box_2d"] for c in trash_candidates]
            for r_item in sorted(raw_items, key=lambda x: x["confidence"], reverse=True):
                if len(ambient_boxes) >= 8:
                    break
                if any(box_iou_1000(r_item["box_2d"], kb) >= 0.85 for kb in kept_boxes):
                    continue
                ambient_boxes.append(
                    {
                        "coco_name": r_item["coco_label"],
                        "confidence": round(r_item["confidence"], 2),
                        "box_2d": r_item["box_2d"],
                        "is_target": False,
                    }
                )

        raw_best: dict[str, Any] | None = None
        if trash_candidates:
            best = max(
                trash_candidates,
                key=lambda c: c["confidence"] * 0.80 + min(0.20, c["area_ratio"] * 1.2),
            )
            metrics = compute_box_metrics(best["box_2d"])
            suggested = action_from_box(True, metrics["box_2d"], grab_ymax_threshold=0.82)
            vi_name = WASTE_VI_LABELS.get(best["target_type"], best["target_type"])
            raw_best = {
                "ok": True,
                "engine": "OFFLINE_YOLO",
                "source_stream": "YOLO",
                "yolo_status": self.yolo_status,
                "yolo_model_name": self.yolo_model_name,
                "yolo_fps": round(self.yolo_fps, 1),
                "yolo_error": None,
                "raw_top": self.last_raw_top,
                "device": self.device_label,
                "found": True,
                "target_type": best["target_type"],
                "coco_label": best["coco_label"],
                "confidence": round(best["confidence"], 3),
                "box_2d": metrics["box_2d"],
                "suggested_action": suggested,
                "reason": f"OpenVINO thấy {vi_name} [{best['coco_label']} {best['confidence']:.0%}] ({metrics['zone']})",
                "x_center_norm": metrics["x_center_norm"],
                "ymax_norm": metrics["ymax_norm"],
                "zone": metrics["zone"],
                "ambient_boxes": ambient_boxes,
            }

        self.last_ambient_boxes = ambient_boxes

        if use_temporal_tracker:
            stabilized = self.tracker.update(raw_best, frame_bgr=frame_bgr)
            if stabilized is not None:
                stabilized["yolo_status"] = self.yolo_status
                stabilized["yolo_model_name"] = self.yolo_model_name
                stabilized["yolo_fps"] = round(self.yolo_fps, 1)
                stabilized["yolo_error"] = None
                stabilized["raw_top"] = self.last_raw_top
                stabilized["device"] = self.device_label
                stabilized["ambient_boxes"] = ambient_boxes
                return stabilized
        elif raw_best is not None:
            return raw_best

        er2_dropped = self.tracker.consume_er2_dropped_flag() if use_temporal_tracker else False
        return {
            "ok": True,
            "engine": "OFFLINE_YOLO",
            "source_stream": "YOLO",
            "yolo_status": self.yolo_status,
            "yolo_model_name": self.yolo_model_name,
            "yolo_fps": round(self.yolo_fps, 1),
            "yolo_error": None,
            "raw_top": self.last_raw_top,
            "device": self.device_label,
            "found": False,
            "er2_tracker_dropped": er2_dropped,
            "target_type": "none",
            "confidence": 0.0,
            "box_2d": [0, 0, 0, 0],
            "suggested_action": "SCAN",
            "reason": f"OpenVINO ({self.yolo_fps:.0f} FPS | {self.device_label}): {self.last_raw_top}",
            "x_center_norm": 0.5,
            "ymax_norm": 0.0,
            "zone": "NONE",
            "ambient_boxes": ambient_boxes,
        }
