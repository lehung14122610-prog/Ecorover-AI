import asyncio
from pathlib import Path
import sys

import httpx
import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from autonomous_fsm import AutonomousFSM, FSMPhase
from cloud_sync import CloudSyncClient
from gemini_er2 import GeminiER2Engine
from robot_client import RobotClient
from vision_local import LocalVisionEngine
from worker_client import WorkerClient


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fault", ["ok", "stopped_during_health", "invalid_distance", "broken_line"]
)
async def test_reconnect_handshake_and_stop_priority(fault):
    health_started, release = asyncio.Event(), asyncio.Event()
    sent = []

    async def transport(req):
        if req.url.path == "/health":
            health_started.set()
            if fault == "stopped_during_health":
                await release.wait()
            return httpx.Response(
                200, json={"protocol": 1, "network": "STA", "epoch": "11111111"}
            )
        cmd = req.url.params["c"]
        sent.append(cmd)
        reply = {
            "S": "OK:STOP",
            "T": "LINE:10000" if fault == "broken_line" else "LINE:00000",
            "Q": "DIST:0" if fault == "invalid_distance" else "DIST:17",
            "C1": "OK:CAM",
            "H": "OK:HEARTBEAT",
        }
        return httpx.Response(
            200,
            text=reply[cmd],
            headers={"X-Rover-Epoch": "22222222", "X-Rover-Seq": req.url.params["seq"]},
        )

    robot = RobotClient("ESP32_HTTP", transport=httpx.MockTransport(transport))
    robot.camera_ready = lambda: True
    task = asyncio.create_task(robot.connect())
    await health_started.wait()
    if fault == "stopped_during_health":
        assert (await robot.emergency_stop())["ok"]
        release.set()
    result = await task
    assert result["ok"] == (fault == "ok")
    assert robot.connected == (fault == "ok") and robot.latched == (fault != "ok")
    if fault == "ok":
        assert (
            sent == ["S", "Q", "T", "H", "C1"]
            and robot.distance_cm == 17
            and robot.network == "STA"
        )
        assert robot.home_estimate_valid
        assert (await robot.connect())["ok"]
        assert not robot.home_estimate_valid
        robot.mark_station()
        assert robot.home_estimate_valid
    else:
        assert "C1" not in sent


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["429", "offline", "timeout", "session_cap"])
async def test_cloud_fault_switches_to_offline_without_second_request(fault, tmp_path):
    calls = []

    def upstream(req):
        calls.append(req.url.path)
        if fault == "offline":
            raise httpx.ConnectError("disconnected")
        if fault == "timeout":
            raise httpx.ReadTimeout("unavailable")
        return httpx.Response(
            429,
            json={
                "ok": False,
                "max_calls": 200,
                "calls_used": 200 if fault == "session_cap" else 5,
            },
        )

    engine = GeminiER2Engine(
        WorkerClient("https://team.invalid", "dummy", httpx.MockTransport(upstream))
    )
    fsm = AutonomousFSM(
        RobotClient(),
        engine,
        LocalVisionEngine(),
        CloudSyncClient(db_path=tmp_path / "x"),
    )
    frame = np.zeros((20, 20, 3), np.uint8)
    await fsm._async_hybrid_er2_scan(frame)
    assert fsm.active_engine == "OFFLINE_YOLO"
    assert not fsm.maybe_trigger_periodic_er2(frame)
    assert calls == ["/api/ai/er2-snapshot"]


@pytest.mark.asyncio
@pytest.mark.parametrize("loss", ["camera", "sonar"])
async def test_monitor_stops_fsm_and_requests_motor_stop(tmp_path, monkeypatch, loss):
    import main

    camera = main.CameraStream()
    sent = []

    async def transport(req):
        cmd = req.url.params["c"]
        sent.append(cmd)
        return httpx.Response(
            200,
            text="OK:STOP" if cmd == "S" else "ERR:SONAR",
            headers={"X-Rover-Epoch": "11111111", "X-Rover-Seq": req.url.params["seq"]},
        )

    robot = RobotClient("ESP32_HTTP", transport=httpx.MockTransport(transport))
    robot.latched = False
    robot.connected = True
    fsm = AutonomousFSM(
        robot,
        GeminiER2Engine(),
        LocalVisionEngine(),
        CloudSyncClient(db_path=tmp_path / "queue"),
    )
    fsm.running = True
    fsm.phase = FSMPhase.APPROACH_AND_GRAB
    monkeypatch.setattr(main, "robot_client", robot)
    monkeypatch.setattr(main, "camera_stream", camera)
    monkeypatch.setattr(main, "fsm_controller", fsm)
    monitor = asyncio.create_task(
        main.monitor_camera() if loss == "camera" else main.monitor_robot()
    )
    try:
        async with asyncio.timeout(2):
            while fsm.running or fsm.phase != FSMPhase.EMERGENCY_STOP:
                await asyncio.sleep(0.01)
        assert robot.latched and "S" in sent
    finally:
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
