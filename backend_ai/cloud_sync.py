"""
EcoRover AI — Nén ảnh bằng chứng JPEG 320x240 (< 45KB) Base64 và đồng bộ lên Cloudflare Worker.
SQLite outbox and Firebase-authenticated delivery.
Hỗ trợ đầy đủ loại rác `paper` (ước tính 5g giấy, giảm 7.5g CO2 = 5 * 1.5).
"""

from __future__ import annotations

import base64
import asyncio
import json
import os
from pathlib import Path
import sqlite3
import uuid
from contextlib import closing
from worker_client import WorkerClient
import time
from typing import Any

import cv2
import httpx
import numpy as np

MAX_EVIDENCE_BYTES = 45 * 1024  # < 45KB theo chuẩn Chặng 2

# Bảng ước tính khối lượng & CO2 đồng bộ với Cloudflare Worker
WASTE_IMPACT_ESTIMATES: dict[str, dict[str, float]] = {
    "plastic_bottle": {
        "weight_grams": 18.0,
        "plastic_grams": 18.0,
        "paper_grams": 0.0,
        "co2_grams": 27.0,
    },
    "plastic_cup": {
        "weight_grams": 18.0,
        "plastic_grams": 18.0,
        "paper_grams": 0.0,
        "co2_grams": 27.0,
    },
    "aluminum_can": {
        "weight_grams": 15.0,
        "plastic_grams": 0.0,
        "paper_grams": 0.0,
        "co2_grams": 27.0,
    },
    "paper": {
        "weight_grams": 5.0,
        "plastic_grams": 0.0,
        "paper_grams": 5.0,
        "co2_grams": 7.5,
    },  # 5g * 1.5 = 7.5g CO2
    "other": {
        "weight_grams": 18.0,
        "plastic_grams": 18.0,
        "paper_grams": 0.0,
        "co2_grams": 27.0,
    },
}


def normalize_waste_type(raw_type: str | None) -> str:
    """Chuẩn hóa nhãn rác từ OpenVINO (`bottle`/`can`/`paper`) và Gemini ER-2 về chuẩn Cloud."""
    if not raw_type:
        return "plastic_bottle"
    cleaned = str(raw_type).strip().lower()
    if cleaned in WASTE_IMPACT_ESTIMATES:
        return cleaned
    if (
        cleaned in {"bottle", "pet", "plastic"}
        or "bottle" in cleaned
        or "chai" in cleaned
    ):
        return "plastic_bottle"
    if "cup" in cleaned or "ly" in cleaned:
        return "plastic_cup"
    if cleaned in {"can", "tin", "metal"} or "can" in cleaned or "lon" in cleaned:
        return "aluminum_can"
    if (
        "paper" in cleaned
        or "giay" in cleaned
        or "cardboard" in cleaned
        or "carton" in cleaned
        or "tissue" in cleaned
    ):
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
        ok, encoded = cv2.imencode(
            ".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), quality]
        )
        if not ok:
            continue
        b64_str = "data:image/jpeg;base64," + base64.b64encode(
            encoded.tobytes()
        ).decode("ascii")
        byte_len = len(b64_str.encode("utf-8"))
        if byte_len < max_bytes:
            return b64_str, byte_len

    smoothed = cv2.GaussianBlur(resized, (5, 5), 0)
    ok, encoded = cv2.imencode(".jpg", smoothed, [int(cv2.IMWRITE_JPEG_QUALITY), 10])
    if not ok:
        raise RuntimeError("Không thể nén khung hình JPEG 320x240.")
    b64_str = "data:image/jpeg;base64," + base64.b64encode(encoded.tobytes()).decode(
        "ascii"
    )
    return b64_str, len(b64_str.encode("utf-8"))


class CloudSyncClient:
    def __init__(self, worker=None, db_path=None):
        self.worker = worker or WorkerClient()
        self.path = Path(
            db_path
            or os.getenv("OUTBOX_PATH")
            or Path(__file__).with_name("outbox.sqlite3")
        )
        self.last_sync = None
        try:
            self.queue_depth = self.pending()
        except (sqlite3.Error, OSError):
            self.queue_depth = None
        self.lock = asyncio.Lock()

    def _open(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=5)
        db.execute(
            "CREATE TABLE IF NOT EXISTS outbox (event_id TEXT PRIMARY KEY, payload TEXT NOT NULL, attempts INTEGER DEFAULT 0, next_try REAL DEFAULT 0)"
        )
        return db

    def pending(self):
        if not self.path.exists():
            return 0
        with closing(self._open()) as db:
            return db.execute("SELECT count(*) FROM outbox").fetchone()[0]

    def _queue(self, frame, fields):
        image, size = compress_frame_base64_320x240(frame)
        fields["image_base64"] = image
        with closing(self._open()) as db, db:
            db.execute(
                "INSERT INTO outbox (event_id,payload) VALUES (?,?)",
                (fields["event_id"], json.dumps(fields, ensure_ascii=False)),
            )
        return {
            "ok": True,
            "status": "queued",
            "event_id": fields["event_id"],
            "byte_size": size,
        }

    async def push_collection_log(
        self,
        frame_bgr,
        waste_type,
        confidence,
        session_id=None,
        source="ESP32_HTTP",
        note="",
        *,
        drop_ack,
    ):
        if drop_ack != "DONE:DROP" or waste_type not in (
            "plastic_bottle",
            "aluminum_can",
            "paper",
        ):
            raise ValueError("Validated drop and class required")
        fields = dict(
            event_id=str(uuid.uuid4()),
            drop_ack=drop_ack,
            waste_type=waste_type,
            source=source,
            confidence=confidence,
            session_id=session_id,
            note=note[:240],
            captured_ms=int(time.time() * 1000),
        )
        self.last_sync = await asyncio.to_thread(self._queue, frame_bgr, fields)
        self.queue_depth = await asyncio.to_thread(self.pending)
        return self.last_sync

    def wake_pending(self) -> int:
        """Reset retry backoff on queued outbox rows when connectivity/auth recovers."""
        if not self.path.exists():
            return 0
        with closing(self._open()) as db, db:
            cur = db.execute("UPDATE outbox SET attempts=0, next_try=0 WHERE next_try>0 OR attempts>0")
            count = db.execute("SELECT count(*) FROM outbox").fetchone()[0]
        self.queue_depth = count
        return cur.rowcount

    def _next(self):
        with closing(self._open()) as db:
            return db.execute(
                "SELECT event_id,payload,attempts FROM outbox WHERE next_try<=? ORDER BY rowid LIMIT 1",
                (time.time(),),
            ).fetchone()

    def _finish(self, event_id, retry_at=None):
        with closing(self._open()) as db, db:
            if retry_at is None:
                db.execute("DELETE FROM outbox WHERE event_id=?", (event_id,))
            else:
                db.execute(
                    "UPDATE outbox SET attempts=attempts+1,next_try=? WHERE event_id=?",
                    (retry_at, event_id),
                )

    async def flush_one(self):
        if not self.worker.configured() or not self.path.exists():
            return False
        async with self.lock:
            row = await asyncio.to_thread(self._next)
            if not row:
                return False
            event_id, payload, attempts = row
            try:
                res = await self.worker.call("POST", "/api/logs", json.loads(payload))
                res.raise_for_status()
                data = res.json()
                if not data.get("ok") or data.get("event_id") != event_id:
                    raise ValueError("Unconfirmed delivery")
            except (httpx.HTTPError, ValueError):
                await asyncio.to_thread(
                    self._finish,
                    event_id,
                    time.time() + min(300, 2 ** min(attempts + 1, 8)),
                )
                self.last_sync = {"ok": False, "status": "retry", "event_id": event_id}
                return False
            await asyncio.to_thread(self._finish, event_id)
            self.queue_depth = await asyncio.to_thread(self.pending)
            self.last_sync = {"ok": True, "status": "delivered", "event_id": event_id}
            return True

    async def run(self):
        while True:
            try:
                if self.queue_depth is None:
                    self.queue_depth = await asyncio.to_thread(self.pending)
                delivered = await self.flush_one()
            except (sqlite3.Error, OSError):
                self.queue_depth = None
                self.last_sync = {"ok": False, "status": "storage_unavailable"}
                delivered = False
            await asyncio.sleep(0.2 if delivered else 2)
