"""
Sinh mã ArUco chuẩn DICT_4X4_50 (ID=0) kích thước 600x600px có viền trắng rõ nét
để in dán lên trạm tập kết rác tái chế của EcoRover AI.
"""
from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np


def generate_aruco_marker_png(
    output_path: str | Path | None = None,
    canvas_size: int = 600,
    border_px: int = 80,
    marker_id: int = 0,
) -> Path:
    base_dir = Path(__file__).resolve().parent
    out_file = Path(output_path) if output_path else (base_dir / "assets" / f"aruco_zone_id{marker_id}.png")
    out_file.parent.mkdir(parents=True, exist_ok=True)

    inner_size = canvas_size - 2 * border_px
    if inner_size <= 100:
        raise ValueError("Kích thước viền quá lớn so với ảnh 600x600px.")

    dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
    if hasattr(cv2.aruco, "generateImageMarker"):
        marker_img = cv2.aruco.generateImageMarker(dictionary, marker_id, inner_size)
    else:
        marker_img = np.zeros((inner_size, inner_size), dtype=np.uint8)
        cv2.aruco.drawMarker(dictionary, marker_id, inner_size, marker_img, 1)

    canvas = np.full((canvas_size, canvas_size, 3), 255, dtype=np.uint8)
    marker_bgr = cv2.cvtColor(marker_img, cv2.COLOR_GRAY2BGR)
    canvas[border_px : border_px + inner_size, border_px : border_px + inner_size] = marker_bgr

    ok = cv2.imwrite(str(out_file), canvas)
    if not ok:
        raise RuntimeError(f"Không thể ghi ảnh ArUco tại {out_file}")
    return out_file


if __name__ == "__main__":
    for marker_id in range(3):
        print(generate_aruco_marker_png(marker_id=marker_id))
