"""
EcoRover AI — Giao tiếp điều khiển Robot (SIMULATOR & ESP32_HTTP)
Tập lệnh UART chuẩn kết thúc bằng \\n:
  F, B, L, R, S, G, D, Q, C0, C1, C2, P<10..170>
"""
from __future__ import annotations

import os
import re
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any

import httpx

SIMPLE_COMMANDS = {"F", "B", "L", "R", "S", "G", "D", "Q", "C0", "C1", "C2"}
PAN_PATTERN = re.compile(r"^P(-?\d+)$", re.IGNORECASE)

CAM_PRESETS = {
    "C0": 20,   # LEFT
    "C1": 90,   # CENTER
    "C2": 160,  # RIGHT
}


def normalize_uart_command(raw_cmd: str) -> str:
    """Chuẩn hóa và kiểm tra tập lệnh UART. Giới hạn góc P trong [10, 170]."""
    if not isinstance(raw_cmd, str):
        raise ValueError("Lệnh UART phải là chuỗi ký tự.")
    cleaned = raw_cmd.strip().upper()
    if not cleaned:
        raise ValueError("Lệnh UART rỗng.")

    if cleaned in SIMPLE_COMMANDS:
        return cleaned

    match = PAN_PATTERN.match(cleaned)
    if match:
        deg = int(match.group(1))
        clamped = max(10, min(170, deg))
        return f"P{clamped}"

    raise ValueError(f"Lệnh UART không hợp lệ: {raw_cmd!r}")


@dataclass
class RobotClient:
    mode: str = field(default_factory=lambda: os.getenv("ROBOT_MODE", "SIMULATOR").upper())
    esp32_ip: str = field(default_factory=lambda: os.getenv("ESP32_IP", "192.168.43.105").strip())
    cam_angle: int = 90
    gripper_closed: bool = False
    arm_state: str = "REST"  # REST=60, DOWN=10, CARRY=45
    drive_state: str = "S"
    distance_cm: float = 28.0
    last_cmd: str = "S"
    last_reply: str = "OK:STOP"
    last_ts: float = field(default_factory=time.time)
    history: deque[dict[str, Any]] = field(default_factory=lambda: deque(maxlen=100))

    def set_mode(self, mode: str, esp32_ip: str | None = None) -> None:
        normalized = mode.strip().upper()
        if normalized not in {"SIMULATOR", "ESP32_HTTP"}:
            raise ValueError(f"Chế độ robot không hợp lệ: {mode}")
        self.mode = normalized
        if esp32_ip:
            self.esp32_ip = esp32_ip.strip()

    def _apply_local_kinematics(self, cmd: str) -> str:
        """Cập nhật trạng thái nội bộ & sinh phản hồi chuẩn của chế độ SIMULATOR."""
        if cmd in CAM_PRESETS:
            self.cam_angle = CAM_PRESETS[cmd]
            return "OK:CAM"
        if cmd.startswith("P"):
            self.cam_angle = int(cmd[1:])
            return "OK:CAM"
        if cmd == "G":
            self.drive_state = "S"
            self.arm_state = "CARRY"
            self.gripper_closed = True
            return "DONE:GRAB"
        if cmd == "D":
            self.drive_state = "S"
            self.arm_state = "REST"
            self.gripper_closed = False
            return "DONE:DROP"
        if cmd == "S":
            self.drive_state = "S"
            return "OK:STOP"
        if cmd == "F":
            self.drive_state = "F"
            self.distance_cm = max(10.0, round(self.distance_cm - 2.5, 1))
            return "OK:MOVE:F"
        if cmd == "B":
            self.drive_state = "B"
            self.distance_cm = min(90.0, round(self.distance_cm + 2.5, 1))
            return "OK:MOVE:B"
        if cmd in {"L", "R"}:
            self.drive_state = cmd
            return f"OK:MOVE:{cmd}"
        if cmd == "Q":
            return f"DIST:{int(round(self.distance_cm))}"
        return "OK"

    async def send_command(self, raw_cmd: str) -> dict[str, Any]:
        cmd = normalize_uart_command(raw_cmd)
        sim_reply = self._apply_local_kinematics(cmd)
        now = time.time()

        reply = sim_reply
        ok = True
        error_msg = None

        if self.mode == "ESP32_HTTP":
            timeout_sec = 5.0 if cmd in {"G", "D"} else 2.0
            url = f"http://{self.esp32_ip}/cmd"
            try:
                async with httpx.AsyncClient(timeout=timeout_sec) as client:
                    resp = await client.get(url, params={"c": cmd})
                    resp.raise_for_status()
                    text = resp.text.strip()
                    reply = text or sim_reply
            except Exception as exc:
                ok = False
                error_msg = f"ESP32_HTTP ({self.esp32_ip}) lỗi: {exc}"
                reply = f"ERR:ESP32 ({sim_reply})"

        self.last_cmd = cmd
        self.last_reply = reply
        self.last_ts = now

        entry = {
            "timestamp": now,
            "cmd": cmd,
            "uart_frame": f"{cmd}\\n",
            "reply": reply,
            "mode": self.mode,
            "ok": ok,
        }
        if error_msg:
            entry["error"] = error_msg
        self.history.appendleft(entry)
        return entry

    def get_state(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "esp32_ip": self.esp32_ip,
            "cam_angle": self.cam_angle,
            "gripper_closed": self.gripper_closed,
            "arm_state": self.arm_state,
            "drive_state": self.drive_state,
            "distance_cm": self.distance_cm,
            "last_cmd": self.last_cmd,
            "last_reply": self.last_reply,
            "last_ts": self.last_ts,
            "recent_uart": list(self.history)[:15],
        }
