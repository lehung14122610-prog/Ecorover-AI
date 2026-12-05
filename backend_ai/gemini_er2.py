"""Worker-only Gemini snapshot client and shared image geometry."""

from __future__ import annotations
import asyncio
import base64
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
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


def parse_retry_after_seconds(header_value: str | None) -> float:
    """Parse HTTP Retry-After header (delta-seconds or HTTP-date) into non-negative seconds."""
    raw = (header_value or "").strip()
    if not raw:
        return 0.0
    if raw.isdigit():
        return max(0.0, float(int(raw)))
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0.0, (dt - datetime.now(timezone.utc)).total_seconds())
    except (TypeError, ValueError, OverflowError):
        return 0.0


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
        self.project_rpm_used: int | None = None
        self.project_rpm_limit: int | None = None
        self.project_rpd_used: int | None = None
        self.project_rpd_limit: int | None = None
        self.day_pt: str | None = None
        self.limit_reason: str | None = None
        self.last_retry_after_sec: float = 0.0
        self._until = 0.0
        self._next_slot_until = 0.0
        self._rpd_reset_until = 0.0
        self.last_failure = None
        self.auth_rejected = False
        self._lock = asyncio.Lock()

    def is_configured(self):
        return self.worker.configured()

    def is_mission_exhausted(self) -> bool:
        return bool(self.known and self.calls_used >= self.max_calls)

    def is_rpd_exhausted(self) -> bool:
        if self.project_rpd_limit is None or self.project_rpd_used is None:
            return False
        if self.project_rpd_used < self.project_rpd_limit:
            return False
        if self._rpd_reset_until > 0.0 and time.monotonic() >= self._rpd_reset_until:
            return False
        return True

    def get_er2_cooldown_remaining(self):
        return max(0.0, self._until - time.monotonic())

    def get_next_slot_remaining(self) -> float:
        return max(0.0, self._next_slot_until - time.monotonic())

    def get_quota_wait_remaining(self) -> float:
        now = time.monotonic()
        waits = [max(0.0, self._until - now), max(0.0, self._next_slot_until - now)]
        if self.is_rpd_exhausted() and self._rpd_reset_until > now:
            waits.append(self._rpd_reset_until - now)
        return max(waits)

    def get_recommended_dispatch_interval(self, base_interval_sec: float = 10.0) -> float:
        """Keep the 10s check cycle while pacing requests smoothly within actual project RPM."""
        base = max(0.05, float(base_interval_sec))
        if self.project_rpm_limit is not None and self.project_rpm_limit >= 1:
            # Spread requests evenly across 60s with a small 0.5s buffer for network jitter
            # (e.g., 5 RPM -> 12.5s; 4 RPM -> 15.5s; 3 RPM -> 20.5s).
            rpm_spacing = round(60.0 / float(self.project_rpm_limit) + 0.5, 1)
            return max(base, rpm_spacing)
        return base

    def can_recover_hybrid(self) -> bool:
        if not self.is_configured() or self.auth_rejected:
            return False
        if self.is_mission_exhausted() or self.is_rpd_exhausted():
            return False
        if self.get_er2_cooldown_remaining() > 0.0:
            return False
        return True

    def trigger_429_cooldown(self, seconds=30.0, reason=""):
        wait = max(1.0, float(seconds))
        self.last_failure = "RATE_LIMIT"
        self.limit_reason = "upstream_429"
        self.last_retry_after_sec = wait
        self._until = max(self._until, time.monotonic() + wait)
        return self.get_er2_cooldown_remaining()

    def check_live_availability(self):
        return {
            "ok": False,
            "notice": "Worker streaming unavailable",
            "model": LIVE_MODEL,
        }

    def _observe(self, data, retry_after_header: str | None = None):
        if not isinstance(data, dict):
            return
        now_mono = time.monotonic()
        if (
            type(data.get("calls_used")) is int
            and type(data.get("max_calls")) is int
            and data["max_calls"] > 0
        ):
            self.calls_used = data["calls_used"]
            self.max_calls = data["max_calls"]
            self.known = True

        if type(data.get("project_rpm_limit")) is int and data["project_rpm_limit"] > 0:
            self.project_rpm_limit = data["project_rpm_limit"]
        if type(data.get("project_rpm_used")) is int and data["project_rpm_used"] >= 0:
            self.project_rpm_used = data["project_rpm_used"]
        if type(data.get("project_rpd_limit")) is int and data["project_rpd_limit"] > 0:
            self.project_rpd_limit = data["project_rpd_limit"]
        if type(data.get("project_rpd_used")) is int and data["project_rpd_used"] >= 0:
            self.project_rpd_used = data["project_rpd_used"]
        if isinstance(data.get("day_pt"), str) and data["day_pt"]:
            self.day_pt = data["day_pt"]

        header_wait = parse_retry_after_seconds(retry_after_header)
        body_retry = max(0.0, float(data.get("retry_after_sec") or 0.0))
        body_cd = max(0.0, float(data.get("cooldown_remaining_sec") or 0.0))
        body_slot = max(0.0, float(data.get("next_slot_in_sec") or 0.0))

        if body_slot > 0.0:
            self._next_slot_until = max(self._next_slot_until, now_mono + body_slot)
        elif data.get("ok") is True and "next_slot_in_sec" in data:
            self._next_slot_until = 0.0

        if body_cd > 0.0:
            self._until = max(self._until, now_mono + body_cd)
        elif data.get("ok") is True and "cooldown_remaining_sec" in data:
            self._until = 0.0

        if (
            self.project_rpd_limit is not None
            and self.project_rpd_used is not None
            and self.project_rpd_used >= self.project_rpd_limit
        ):
            rpd_wait = max(header_wait, body_retry, body_slot, 60.0)
            self._rpd_reset_until = max(self._rpd_reset_until, now_mono + rpd_wait)
            self.limit_reason = "project_rpd"
        elif (
            self.project_rpd_limit is not None
            and self.project_rpd_used is not None
            and self.project_rpd_used < self.project_rpd_limit
        ):
            self._rpd_reset_until = 0.0
            if self.limit_reason == "project_rpd":
                self.limit_reason = None

        reason = data.get("limit_reason")
        if isinstance(reason, str) and reason:
            self.limit_reason = reason
            if reason in ("project_cooldown", "upstream_429") and max(header_wait, body_retry, body_cd) > 0:
                self._until = max(self._until, now_mono + max(header_wait, body_retry, body_cd))
            elif reason == "project_rpm" and max(header_wait, body_retry, body_slot) > 0:
                self._next_slot_until = max(self._next_slot_until, now_mono + max(header_wait, body_retry, body_slot))
        elif data.get("ok") is True:
            self.last_failure = None
            if not self.is_mission_exhausted() and not self.is_rpd_exhausted():
                self.limit_reason = None

    def get_quota_state(self):
        delay = self.get_er2_cooldown_remaining()
        slot_wait = self.get_next_slot_remaining()
        rpd_exhausted = self.is_rpd_exhausted()
        mission_exhausted = self.is_mission_exhausted()
        rpm_remaining = (
            max(0, self.project_rpm_limit - self.project_rpm_used)
            if (self.project_rpm_limit is not None and self.project_rpm_used is not None)
            else None
        )
        rpd_remaining = (
            max(0, self.project_rpd_limit - self.project_rpd_used)
            if (self.project_rpd_limit is not None and self.project_rpd_used is not None)
            else None
        )
        if mission_exhausted:
            status = "LIMIT_REACHED"
        elif rpd_exhausted:
            status = "RPD_LIMIT_REACHED"
        elif delay > 0:
            status = "COOLDOWN"
        elif slot_wait > 0:
            status = "PACING"
        elif self.known:
            status = "READY"
        else:
            status = "OFFLINE_YOLO"
        return {
            "provider": "Cloudflare Worker",
            "model": "gemini-robotics-er-2-preview",
            "calls_used": self.calls_used if self.known else None,
            "max_calls": self.max_calls,
            "remaining_calls": self.max_calls - self.calls_used if self.known else None,
            "project_rpm_used": self.project_rpm_used if self.known else None,
            "project_rpm_limit": self.project_rpm_limit if self.known else None,
            "project_rpm_remaining": rpm_remaining if self.known else None,
            "project_rpd_used": self.project_rpd_used if self.known else None,
            "project_rpd_limit": self.project_rpd_limit if self.known else None,
            "project_rpd_remaining": rpd_remaining if self.known else None,
            "day_pt": self.day_pt if self.known else None,
            "er2_cooldown_until": time.time() + delay if delay else 0,
            "cooldown_remaining_sec": round(delay, 1),
            "er2_429_cooldown_sec": round(delay, 1) if self.last_failure == "RATE_LIMIT" else 0.0,
            "next_slot_in_sec": round(slot_wait, 1),
            "retry_after_sec": round(self.last_retry_after_sec, 1) if delay else 0.0,
            "limit_reason": self.limit_reason,
            "in_429_cooldown": bool(delay) and self.last_failure == "RATE_LIMIT",
            "can_recover_hybrid": self.can_recover_hybrid(),
            "recommended_interval_sec": self.get_recommended_dispatch_interval(10.0),
            "live_supported": False,
            "status": status,
        }

    async def sync_quota_from_worker(self):
        try:
            res = await self.worker.call("GET", "/api/ai/quota")
            res.raise_for_status()
            self.auth_rejected = False
            self.last_failure = None
            self._observe(res.json(), retry_after_header=res.headers.get("Retry-After"))
        except httpx.HTTPStatusError as exc:
            self.known = False
            status_code = exc.response.status_code
            if status_code in (401, 403):
                self.auth_rejected = True
                self.last_failure = "AUTH_UNAUTHORIZED" if status_code == 401 else "AUTH_FORBIDDEN"
                self.limit_reason = self.last_failure
            else:
                retry_wait = parse_retry_after_seconds(exc.response.headers.get("Retry-After"))
                self.last_failure = "RATE_LIMIT" if status_code == 429 else "WORKER_UNAVAILABLE"
                wait_sec = retry_wait if retry_wait > 0 else 30.0
                self.last_retry_after_sec = wait_sec
                self._until = max(self._until, time.monotonic() + wait_sec)
        except (httpx.HTTPError, ValueError):
            self.known = False
            self.last_failure = "WORKER_UNAVAILABLE"
            self.last_retry_after_sec = 30.0
            self._until = max(self._until, time.monotonic() + 30.0)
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
        if self.is_mission_exhausted():
            return {**offline, "quota_exhausted": True, "limit_reason": "mission_limit"}
        if self.is_rpd_exhausted():
            return {
                **offline,
                "quota_exhausted": True,
                "limit_reason": "project_rpd",
                "cooldown_remaining_sec": round(self.get_quota_wait_remaining(), 1),
            }
        cd_rem = self.get_er2_cooldown_remaining()
        slot_rem = self.get_next_slot_remaining()
        if (
            self._lock.locked()
            or not self.is_configured()
            or cd_rem > 0
            or slot_rem > 0
        ):
            return {
                **offline,
                "throttled": True,
                "in_cooldown": bool(cd_rem > 0),
                "cooldown_remaining_sec": round(cd_rem, 1),
                "next_slot_in_sec": round(slot_rem, 1),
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
                retry_hdr = res.headers.get("Retry-After")
                try:
                    data = res.json()
                except ValueError:
                    data = {}
                if isinstance(data, dict):
                    self._observe(data, retry_after_header=retry_hdr)
                res.raise_for_status()
                self.auth_rejected = False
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
                retry_wait = 0.0
                if isinstance(exc, httpx.HTTPStatusError):
                    retry_wait = parse_retry_after_seconds(
                        exc.response.headers.get("Retry-After")
                    )
                    try:
                        err_body = exc.response.json()
                        if isinstance(err_body, dict):
                            retry_wait = max(
                                retry_wait,
                                float(err_body.get("retry_after_sec") or 0.0),
                                float(err_body.get("cooldown_remaining_sec") or 0.0),
                            )
                    except ValueError:
                        pass

                now_mono = time.monotonic()
                auth_status = (
                    exc.response.status_code
                    if isinstance(exc, httpx.HTTPStatusError)
                    and exc.response.status_code in (401, 403)
                    else 0
                )
                if auth_status:
                    self.known = False
                    self.auth_rejected = True
                    self.last_failure = (
                        "AUTH_UNAUTHORIZED" if auth_status == 401 else "AUTH_FORBIDDEN"
                    )
                    self.limit_reason = self.last_failure
                    wait_sec = retry_wait if retry_wait > 0 else 30.0
                    self.last_retry_after_sec = wait_sec
                    self._until = max(self._until, now_mono + wait_sec)
                elif self.is_mission_exhausted():
                    self.last_failure = "MISSION_LIMIT"
                    self.limit_reason = "mission_limit"
                    wait_sec = retry_wait if retry_wait > 0 else 30.0
                    self.last_retry_after_sec = wait_sec
                    self._until = max(self._until, now_mono + wait_sec)
                elif self.is_rpd_exhausted():
                    self.last_failure = "PROJECT_RPD_LIMIT"
                    self.limit_reason = "project_rpd"
                    rpd_left = max(0.0, self._rpd_reset_until - now_mono)
                    wait_sec = max(retry_wait, rpd_left, 60.0)
                    self.last_retry_after_sec = wait_sec
                    self._until = max(self._until, now_mono + wait_sec)
                elif limited:
                    self.last_failure = "RATE_LIMIT"
                    wait_sec = retry_wait if retry_wait > 0 else 30.0
                    self.last_retry_after_sec = wait_sec
                    self._until = max(self._until, now_mono + wait_sec)
                else:
                    self.last_failure = "WORKER_UNAVAILABLE"
                    wait_sec = retry_wait if retry_wait > 0 else 30.0
                    self.last_retry_after_sec = wait_sec
                    self._until = max(self._until, now_mono + wait_sec)

                return {
                    **offline,
                    "reason": self.last_failure,
                    "limit_reason": self.limit_reason,
                    "rate_limited": limited,
                    "quota_exhausted": self.is_mission_exhausted() or self.is_rpd_exhausted(),
                    "in_cooldown": True,
                    "retry_after_sec": round(self.last_retry_after_sec, 1),
                    "cooldown_remaining_sec": round(self.get_er2_cooldown_remaining(), 1),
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
