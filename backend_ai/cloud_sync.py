"""
EcoRover AI — Nén ảnh bằng chứng JPEG 320x240 (< 45KB) Base64 và đồng bộ lên Cloudflare Worker.
Gửi POST <WORKER_URL>/api/logs kèm header x-ecorover-secret.
Hỗ trợ đầy đủ loại rác `paper` (ước tính 5g giấy, giảm 7.5g CO2 = 5 * 1.5).
"""
from __future__ import annotations

import base64
import os
import time
from typing import Any

import cv2
import httpx
import numpy as np

MAX_EVIDENCE_BYTES = 45 * 1024  # < 45KB theo chuẩn Chặng 2

# Bảng ước tính khối lượng & CO2 đồng bộ với Cloudflare Worker
WASTE_IMPACT_ESTIMATES: dict[str, dict[str, float]] = {
    "plastic_bottle": {"weight_grams": 18.0, "plastic_grams": 18.0, "paper_grams": 0.0, "co2_grams": 27.0},
    "plastic_cup": {"weight_grams": 18.0, "plastic_grams": 18.0, "paper_grams": 0.0, "co2_grams": 27.0},
    "aluminum_can": {"weight_grams": 15.0, "plastic_grams": 0.0, "paper_grams": 0.0, "co2_grams": 27.0},
    "paper": {"weight_grams": 5.0, "plastic_grams": 0.0, "paper_grams": 5.0, "co2_grams": 7.5},  # 5g * 1.5 = 7.5g CO2
    "other": {"weight_grams": 18.0, "plastic_grams": 18.0, "paper_grams": 0.0, "co2_grams": 27.0},
}


def normalize_waste_type(raw_type: str | None) -> str:
    """Chuẩn hóa nhãn rác từ OpenVINO (`bottle`/`can`/`paper`) và Gemini ER-2 về chuẩn Cloud."""
    if not raw_type:
        return "plastic_bottle"
    cleaned = str(raw_type).strip().lower()
    if cleaned in WASTE_IMPACT_ESTIMATES:
        return cleaned
    if cleaned in {"bottle", "pet", "plastic"} or "bottle" in cleaned or "chai" in cleaned:
        return "plastic_bottle"
    if "cup" in cleaned or "ly" in cleaned:
        return "plastic_cup"
    if cleaned in {"can", "tin", "metal"} or "can" in cleaned or "lon" in cleaned:
        return "aluminum_can"
    if "paper" in cleaned or "giay" in cleaned or "cardboard" in cleaned or "carton" in cleaned or "tissue" in cleaned:
        return "paper"
    return "other"


def compress_frame_base64_320x240(
    frame_bgr: np.ndarray,
    max_bytes: int = MAX_EVIDENCE_BYTES,
) -> tuple[str, int]:
    """Thu nhỏ khung hình về 320x240 JPEG Base64 và đảm bảo tổng kích thước < 45KB."""
    if frame_bgr is None or frame_bgr.size == 0:
        frame_bgr = np.zeros((240, 320, 3), dtype=np.uint8)

    resized = cv2.resize(frame_bgr, (320, 240), interpolation=cv2.INTER_AREA)

    for quality in (72, 60, 48, 38, 28, 20, 12, 7):
        ok, encoded = cv2.imencode(".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
        if not ok:
            continue
        b64_str = "data:image/jpeg;base64," + base64.b64encode(encoded.tobytes()).decode("ascii")
        byte_len = len(b64_str.encode("utf-8"))
        if byte_len < max_bytes:
            return b64_str, byte_len

    smoothed = cv2.GaussianBlur(resized, (5, 5), 0)
    ok, encoded = cv2.imencode(".jpg", smoothed, [int(cv2.IMWRITE_JPEG_QUALITY), 10])
    if not ok:
        raise RuntimeError("Không thể nén khung hình JPEG 320x240.")
    b64_str = "data:image/jpeg;base64," + base64.b64encode(encoded.tobytes()).decode("ascii")
    return b64_str, len(b64_str.encode("utf-8"))


class CloudSyncClient:
    def __init__(
        self,
        worker_url: str | None = None,
        fallback_worker_url: str | None = None,
        secret: str | None = None,
    ) -> None:
        self.worker_url = (
            worker_url if worker_url is not None else os.getenv("WORKER_URL", "http://127.0.0.1:8787")
        ).rstrip("/")
        self.fallback_worker_url = (
            fallback_worker_url
            if fallback_worker_url is not None
            else os.getenv("WORKER_FALLBACK_URL", "")
        ).rstrip("/")
        self.secret = (secret if secret is not None else os.getenv("ECOROVER_SECRET", "")).strip()
        self.last_sync: dict[str, Any] | None = None

    async def push_collection_log(
        self,
        frame_bgr: np.ndarray,
        waste_type: str = "plastic_bottle",
        confidence: float = 0.95,
        session_id: str | None = None,
        source: str = "backend_ai_auto",
        note: str = "Autonomous 5-Phase Drop Completed",
    ) -> dict[str, Any]:
        norm_type = normalize_waste_type(waste_type)
        impact = WASTE_IMPACT_ESTIMATES[norm_type]
        image_base64, byte_size = compress_frame_base64_320x240(frame_bgr)

        if not self.secret:
            result = {
                "ok": False,
                "error": "Thiếu ECOROVER_SECRET trong backend_ai/.env",
                "waste_type": norm_type,
                "byte_size": byte_size,
                "timestamp": time.time(),
            }
            self.last_sync = result
            return result

        payload: dict[str, Any] = {
            "waste_type": norm_type,
            "weight_grams": impact["weight_grams"],
            "co2_grams": impact["co2_grams"],
            "confidence": round(float(confidence), 3),
            "source": source,
            "note": str(note or "").strip()[:240],
            "image_base64": image_base64,
        }
        if session_id:
            payload["session_id"] = session_id

        headers = {
            "Content-Type": "application/json",
            "x-ecorover-secret": self.secret,
        }

        targets = [self.worker_url]
        if self.fallback_worker_url and self.fallback_worker_url != self.worker_url:
            targets.append(self.fallback_worker_url)

        last_err = ""
        for base in targets:
            if not base:
                continue
            endpoint = f"{base}/api/logs"
            try:
                async with httpx.AsyncClient(timeout=8.0) as client:
                    resp = await client.post(endpoint, headers=headers, json=payload)
                data = resp.json() if resp.headers.get("content-type", "").startswith("application/json") else {}
                if resp.status_code in (200, 201) and data.get("ok"):
                    result = {
                        "ok": True,
                        "endpoint": endpoint,
                        "waste_type": norm_type,
                        "weight_grams": impact["weight_grams"],
                        "co2_grams": impact["co2_grams"],
                        "byte_size": byte_size,
                        "kb_size": round(byte_size / 1024, 1),
                        "log_id": (data.get("log") or {}).get("log_id"),
                        "session_id": (data.get("session") or {}).get("session_id"),
                        "total_items": (data.get("session") or {}).get("total_items"),
                        "timestamp": time.time(),
                    }
                    self.last_sync = result
                    return result
                last_err = f"HTTP {resp.status_code}: {data.get('error') or resp.text[:120]}"
            except Exception as exc:
                last_err = f"{endpoint} -> {exc}"

        result = {
            "ok": False,
            "error": last_err or "Không thể kết nối Worker API",
            "waste_type": norm_type,
            "byte_size": byte_size,
            "timestamp": time.time(),
        }
        self.last_sync = result
        return result
