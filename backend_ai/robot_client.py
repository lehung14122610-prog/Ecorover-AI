"""ACK-driven robot state. Each STOP invalidates previously issued commands."""

from __future__ import annotations

import asyncio
from collections import deque
import math
import os
import re
import time

import httpx

from robot_config import rover_ip, video_source

CAM_PRESETS = {"C0": 20, "C1": 90, "C2": 160}
MOVES = {"F", "V", "B", "L", "R"}
SIMPLE = MOVES | {"S", "G", "D", "Q", "T", "H"} | CAM_PRESETS.keys()


def normalize_uart_command(raw_cmd):
    cmd = str(raw_cmd).strip().upper()
    cmd = {"1": "C0", "2": "C1", "3": "C2"}.get(cmd, cmd)
    if cmd in SIMPLE:
        return cmd
    if re.fullmatch(r"P-?\d{1,3}", cmd):
        return f"P{max(10, min(170, int(cmd[1:])))}"
    raise ValueError("Invalid UART command")


class RobotClient:
    def __init__(self, mode=None, esp32_ip=None, transport=None):
        self.mode = (mode or os.getenv("ROBOT_MODE", "SIMULATOR")).upper()
        if self.mode not in ("SIMULATOR", "ESP32_HTTP"):
            raise ValueError("Invalid robot mode")
        self.esp32_ip = rover_ip(esp32_ip)
        self.transport = transport
        self.lock = asyncio.Lock()
        self.generation = self.seq = 0
        self.epoch = ""
        self.network = None
        self.connected = False
        self.latched = self.mode != "SIMULATOR"
        self.camera_ready = lambda: False
        self.history = deque(maxlen=100)
        self._has_connected = False
        self.home_estimate_valid = True
        self.x_cm = self.y_cm = self.heading = 0.0
        self.drive_since = time.monotonic()
        self.cam_angle = 90 if self.mode == "SIMULATOR" else None
        self.drive_state = "S" if not self.latched else "UNKNOWN"
        self.gripper_closed = False if not self.latched else None
        self.arm_state = "REST" if not self.latched else "UNKNOWN"
        self.distance_cm = 28.0 if not self.latched else None
        self.line = "00000" if not self.latched else None
        self.distance_ts = self.line_ts = 0.0
        self.sensor_error = "unknown"
        self.pending = self.last_actuation = self.last_fault = None
        self.last_cmd = self.last_reply = ""
        self.last_ts = 0.0
        self.last_ack_at = 0.0

    async def connect(self):
        self.generation += 1
        generation = self.generation
        self.latched = True
        self.connected = False
        self.distance_cm = self.line = None
        self.sensor_error = "unknown"
        async with self.lock:
            async with self.client() as http:
                response = await http.get("/health")
                response.raise_for_status()
                health = response.json()
                if (
                    health.get("protocol") != 1
                    or health.get("network") not in ("AP", "STA")
                    or not re.fullmatch(r"[0-9a-f]{8}", str(health.get("epoch", "")))
                ):
                    raise ValueError("Invalid bridge health")
                if generation != self.generation:
                    return self.record("S", "ERR:SUPERSEDED", "failed")
                if self._has_connected:
                    self.home_estimate_valid = False
                self.epoch, self.network = health["epoch"], health["network"]
            for cmd in ("S", "Q", "T", "H", "C1"):
                if generation != self.generation:
                    return self.record(cmd, "ERR:SUPERSEDED", "failed")
                if cmd == "C1" and not (self.sensors_ok() and self.camera_ready()):
                    return self.record(cmd, "ERR:SAFETY", "failed")
                entry = await self._exchange(cmd, generation)
                if not entry["ok"]:
                    return entry
            self.last_fault = None
            self._has_connected = True
            self.connected, self.latched = True, False
            return entry

    def client(self):
        return httpx.AsyncClient(
            base_url="http://" + self.esp32_ip,
            transport=self.transport,
            timeout=0.6,
            trust_env=False,
        )

    def sensors_ok(self):
        return (
            self.distance_cm is not None
            and self.line == "00000"
            and (
                self.mode == "SIMULATOR"
                or time.monotonic() - min(self.line_ts, self.distance_ts) < 1.5
            )
        )

    def _expected_reply(self, cmd):
        if cmd == "Q":
            return f"DIST:{int(self.distance_cm)}"
        if cmd == "T":
            return "LINE:" + self.line
        if cmd in MOVES:
            return "OK:MOVE:" + cmd
        return {
            "S": "OK:STOP",
            "G": "DONE:GRAB",
            "D": "DONE:DROP",
            "H": "OK:HEARTBEAT",
        }.get(cmd, "OK:CAM")

    def mark_station(self):
        self.x_cm = self.y_cm = self.heading = 0.0
        self.drive_since = time.monotonic()
        self.home_estimate_valid = True

    def estimate_pose(self):
        dt = min(0.5, max(0.0, time.monotonic() - self.drive_since))
        speed = {"V": 8.0, "F": 16.0, "B": -16.0}.get(self.drive_state, 0.0)
        turn = {"R": 1.6, "L": -1.6}.get(self.drive_state, 0.0)
        return (
            self.x_cm + speed * dt * math.cos(self.heading),
            self.y_cm + speed * dt * math.sin(self.heading),
            self.heading + turn * dt,
        )

    def _drive(self, new_state):
        self.x_cm, self.y_cm, self.heading = self.estimate_pose()
        self.drive_since = time.monotonic()
        self.drive_state = new_state

    def _apply_ack(self, cmd, reply):
        if cmd == "Q":
            if (
                not re.fullmatch(r"DIST:\d{1,3}", reply)
                or not 2 <= int(reply[5:]) <= 400
            ):
                raise ValueError("Invalid sonar")
            self.distance_cm = float(reply[5:])
            self.distance_ts = time.monotonic()
            self.sensor_error = ""
        elif cmd == "T":
            if not re.fullmatch(r"LINE:[01]{5}", reply):
                raise ValueError("Invalid line telemetry")
            self.line, self.line_ts = reply[5:], time.monotonic()
        else:
            if reply != self._expected_reply(cmd):
                raise ValueError(
                    reply if re.fullmatch(r"ERR:[A-Z_]{1,32}", reply) else "Invalid ACK"
                )
            if cmd in MOVES or cmd == "S":
                self._drive(cmd)
                if self.mode == "SIMULATOR" and cmd in ("F", "V", "B"):
                    self.distance_cm = min(
                        90.0,
                        max(10.0, self.distance_cm + (2.5 if cmd == "B" else -2.5)),
                    )
            elif cmd in ("G", "D"):
                self.gripper_closed = cmd == "G"
                self.arm_state = "CARRY" if self.gripper_closed else "REST"
                self._drive("S")
            elif cmd in CAM_PRESETS or cmd.startswith("P"):
                self.cam_angle = (
                    CAM_PRESETS[cmd] if cmd in CAM_PRESETS else int(cmd[1:])
                )

    def record(self, cmd, reply, status):
        self.last_cmd, self.last_reply, self.last_ts = cmd, reply, time.time()
        entry = dict(
            cmd=cmd,
            reply=reply,
            status=status,
            ok=status == "completed",
            timestamp=self.last_ts,
            mode=self.mode,
            uart_frame=cmd + "\n",
        )
        if cmd not in ("Q", "T", "H"):
            self.last_actuation = entry
        if not entry["ok"]:
            self.last_fault = entry
        self.history.appendleft(entry)
        return entry

    async def _exchange(self, cmd, generation):
        self.seq += 1
        seq = self.seq
        epoch = self.epoch
        self.pending = {"cmd": cmd, "seq": seq, "status": "pending"}
        try:
            if self.mode == "SIMULATOR":
                reply = self._expected_reply(cmd)
            else:
                async with asyncio.timeout(2.5 if cmd in ("G", "D") else 1.1):
                    async with self.client() as http:
                        res = await http.get(
                            "/cmd", params={"c": cmd, "seq": seq, "epoch": epoch}
                        )
                        while res.status_code == 202 and generation == self.generation:
                            self.pending = {
                                "cmd": cmd,
                                "seq": seq,
                                "status": "accepted",
                            }
                            await asyncio.sleep(0.035)
                            res = await http.get(
                                "/result",
                                params={
                                    "seq": seq,
                                    "epoch": res.headers["X-Rover-Epoch"],
                                },
                            )
                        res.raise_for_status()
                        reply = res.text.strip()
                        if generation != self.generation:
                            return self.record(cmd, "ERR:SUPERSEDED", "failed")
                        if res.headers.get("X-Rover-Seq") != str(seq):
                            raise ValueError("Mismatched ACK")
                        if cmd == "S":
                            epoch = res.headers.get("X-Rover-Epoch", "")
                            if not re.fullmatch(r"[0-9a-f]{8}", epoch):
                                raise ValueError("Missing stop epoch")
                            self.epoch = epoch
            self._apply_ack(cmd, reply)
            self.last_ack_at = time.monotonic()
            return self.record(cmd, reply, "completed")
        except (ValueError, KeyError, httpx.HTTPError, TimeoutError) as exc:
            if generation != self.generation:
                return self.record(cmd, "ERR:SUPERSEDED", "failed")
            self.connected, self.latched, self.drive_state = False, True, "UNKNOWN"
            timed_out = isinstance(exc, (TimeoutError, httpx.TimeoutException))
            if cmd in ("T", "Q"):
                self.sensor_error = "timeout" if timed_out else "invalid"
                self.line = self.distance_cm = None
            return self.record(
                cmd,
                str(exc) if isinstance(exc, ValueError) else "ERR:LINK",
                "timeout" if timed_out else "failed",
            )
        finally:
            if self.pending and self.pending["seq"] == seq:
                self.pending = None

    async def emergency_stop(self):
        self.latched = True
        self.generation += 1
        return await self._exchange("S", self.generation)

    async def send_command(self, raw_cmd):
        cmd = normalize_uart_command(raw_cmd)
        generation = self.generation
        async with self.lock:
            if generation != self.generation:
                return self.record(cmd, "ERR:SUPERSEDED", "failed")
            if cmd not in ("S", "Q", "T", "H") and (
                self.latched
                or (
                    self.mode == "ESP32_HTTP"
                    and (
                        not self.connected
                        or not self.sensors_ok()
                        or not self.camera_ready()
                    )
                )
            ):
                return self.record(cmd, "ERR:SAFETY", "failed")
            entry = await self._exchange(cmd, generation)
            if (
                self.mode == "ESP32_HTTP"
                and not entry["ok"]
                and generation == self.generation
                and cmd != "S"
            ):
                await self.emergency_stop()
            return entry

    def get_state(self):
        age = time.monotonic() - self.distance_ts
        physical = self.mode == "ESP32_HTTP"
        sonar = self.sensor_error or ("stale" if age >= 1.5 else "fresh")
        return dict(
            mode=self.mode,
            esp32_ip=self.esp32_ip,
            network=self.network,
            video_source=video_source(self.mode, self.esp32_ip),
            connected=self.connected and time.monotonic() - self.last_ack_at < 2,
            safety_blocked=self.latched
            or (physical and not (self.camera_ready() and self.sensors_ok())),
            pending=self.pending,
            last_actuation=self.last_actuation,
            last_fault=self.last_fault,
            cam_angle=self.cam_angle,
            gripper_closed=self.gripper_closed,
            arm_state=self.arm_state,
            drive_state=(
                "UNKNOWN"
                if physical
                and self.drive_state in MOVES
                and time.monotonic() - self.drive_since > 0.5
                else self.drive_state
            ),
            distance_cm=self.distance_cm if not physical or sonar == "fresh" else None,
            distance_status=sonar if physical else "simulated",
            line=self.line
            if not physical or time.monotonic() - self.line_ts < 1.5
            else None,
            last_cmd=self.last_cmd,
            last_reply=self.last_reply,
            last_ts=self.last_ts,
            recent_uart=list(self.history)[:15],
        )
