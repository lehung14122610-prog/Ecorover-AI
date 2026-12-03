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
async def test_retry_after_pacing_and_hybrid_auto_recovery(tmp_path):
    """Respect Retry-After, adjust dispatch to project RPM while keeping 10s check cycle, and auto-recover HYBRID."""
    import time

    responses = [
        httpx.Response(
            200,
            json={
                "ok": True,
                "calls_used": 1,
                "max_calls": 200,
                "project_rpm_used": 1,
                "project_rpm_limit": 5,
                "project_rpd_used": 1,
                "project_rpd_limit": 20,
                "next_slot_in_sec": 0,
                "cooldown_remaining_sec": 0,
                "raw_text": '{"found": false, "target_type": "none", "confidence": 0.0, "box_2d": [0,0,0,0], "reason": "Trống"}',
            },
        ),
        httpx.Response(
            429,
            headers={"Retry-After": "18"},
            json={
                "ok": False,
                "calls_used": 5,
                "max_calls": 200,
                "project_rpm_used": 5,
                "project_rpm_limit": 5,
                "project_rpd_used": 5,
                "project_rpd_limit": 20,
                "limit_reason": "project_rpm",
                "retry_after_sec": 18,
                "next_slot_in_sec": 18,
                "cooldown_remaining_sec": 0,
            },
        ),
        httpx.Response(
            200,
            json={
                "ok": True,
                "calls_used": 6,
                "max_calls": 200,
                "project_rpm_used": 1,
                "project_rpm_limit": 5,
                "project_rpd_used": 6,
                "project_rpd_limit": 20,
                "next_slot_in_sec": 0,
                "cooldown_remaining_sec": 0,
                "raw_text": '{"found": false, "target_type": "none", "confidence": 0.0, "box_2d": [0,0,0,0], "reason": "Đã phục hồi"}',
            },
        ),
    ]
    call_count = 0

    def upstream(req):
        nonlocal call_count
        idx = min(call_count, len(responses) - 1)
        call_count += 1
        return responses[idx]

    engine = GeminiER2Engine(
        WorkerClient("https://team.invalid", "dummy", httpx.MockTransport(upstream))
    )
    fsm = AutonomousFSM(
        RobotClient(),
        engine,
        LocalVisionEngine(preferred_device="cpu"),
        CloudSyncClient(db_path=tmp_path / "recover.sqlite3"),
        default_engine="HYBRID",
        hybrid_er2_interval_sec=10.0,
    )
    frame = np.zeros((40, 40, 3), np.uint8)

    # 1. First call succeeds; check cycle stays 10s while dispatch spacing adjusts for 5 RPM (12.5s)
    await fsm._async_hybrid_er2_scan(frame)
    assert fsm.active_engine == "HYBRID"
    assert fsm.hybrid_er2_interval_sec == pytest.approx(10.0)
    assert fsm.get_effective_er2_interval_sec() == pytest.approx(12.5)
    fsm.last_hybrid_er2_trigger_ts = time.monotonic() - 10.5
    assert fsm.maybe_trigger_periodic_er2(frame) is False  # Deferred past 10s to respect 5 RPM spacing

    # 2. Second call hits 429 with Retry-After: 18 -> respects 18s cooldown and drops to OFFLINE_YOLO
    await fsm._async_hybrid_er2_scan(frame)
    assert fsm.active_engine == "OFFLINE_YOLO"
    assert fsm.desired_engine == "HYBRID"
    cd = engine.get_er2_cooldown_remaining()
    assert 15.0 <= cd <= 18.5
    q_cd = engine.get_quota_state()
    assert q_cd["status"] == "COOLDOWN"
    assert q_cd["project_rpm_used"] == 5 and q_cd["project_rpm_limit"] == 5
    assert q_cd["project_rpd_used"] == 5 and q_cd["project_rpd_limit"] == 20
    assert fsm.get_state()["hybrid_auto_recover_pending"] is True
    assert fsm.maybe_trigger_periodic_er2(frame) is False

    # 3. Once Retry-After & next_slot expire, HYBRID recovers automatically and dispatches call #3
    engine._until = time.monotonic() - 1.0
    engine._next_slot_until = time.monotonic() - 1.0
    fsm.last_hybrid_er2_trigger_ts = time.monotonic() - 15.0
    assert fsm.maybe_trigger_periodic_er2(frame) is True
    assert fsm.active_engine == "HYBRID"
    assert fsm._er2_verify_task is not None
    await fsm._er2_verify_task
    assert call_count == 3
    assert engine.calls_used == 6
    assert engine.get_quota_state()["status"] == "READY"

    # 4. Explicit OFFLINE_YOLO selection must NOT auto-recover to HYBRID
    fsm.set_engine("OFFLINE_YOLO")
    assert fsm.desired_engine == "OFFLINE_YOLO"
    assert fsm.maybe_recover_hybrid() is False
    assert fsm.active_engine == "OFFLINE_YOLO"


@pytest.mark.asyncio
async def test_project_rpd_exhaustion_blocks_recovery_until_reset(tmp_path):
    """When 20/20 project RPD is reached, backend stays OFFLINE_YOLO until daily reset."""
    import time

    def upstream(_req):
        return httpx.Response(
            429,
            headers={"Retry-After": "7200"},
            json={
                "ok": False,
                "calls_used": 20,
                "max_calls": 200,
                "project_rpm_used": 1,
                "project_rpm_limit": 5,
                "project_rpd_used": 20,
                "project_rpd_limit": 20,
                "limit_reason": "project_rpd",
                "retry_after_sec": 7200,
            },
        )

    engine = GeminiER2Engine(
        WorkerClient("https://team.invalid", "dummy", httpx.MockTransport(upstream))
    )
    fsm = AutonomousFSM(
        RobotClient(),
        engine,
        LocalVisionEngine(preferred_device="cpu"),
        CloudSyncClient(db_path=tmp_path / "rpd.sqlite3"),
        default_engine="HYBRID",
    )
    frame = np.zeros((40, 40, 3), np.uint8)
    await fsm._async_hybrid_er2_scan(frame)
    assert fsm.active_engine == "OFFLINE_YOLO"
    assert engine.is_rpd_exhausted() is True
    assert engine.get_quota_state()["status"] == "RPD_LIMIT_REACHED"
    assert engine.get_er2_cooldown_remaining() > 7000
    assert fsm.maybe_recover_hybrid() is False

    # After PT day rollover timestamp expires, recovery becomes eligible again
    engine._until = time.monotonic() - 1.0
    engine._rpd_reset_until = time.monotonic() - 1.0
    assert fsm.maybe_recover_hybrid() is True
    assert fsm.active_engine == "HYBRID"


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
