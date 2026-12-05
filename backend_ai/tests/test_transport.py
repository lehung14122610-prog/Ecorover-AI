import asyncio
from pathlib import Path
import sys
import time

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from robot_client import RobotClient
from main import CameraStream


def hardware(handler):
    robot = RobotClient("ESP32_HTTP", transport=httpx.MockTransport(handler))
    robot.connected, robot.latched = True, False
    robot.line, robot.distance_cm = "00000", 28.0
    robot.line_ts = robot.distance_ts = time.monotonic()
    robot.camera_ready = lambda: True
    robot.epoch = "12345678"
    return robot


def response(req, body, status=200):
    return httpx.Response(
        status,
        text=body,
        headers={"X-Rover-Seq": req.url.params["seq"], "X-Rover-Epoch": "12345678"},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure", ["", "DONE:DROP", "ERR:BOUNDARY", "timeout", "wifi", "http"]
)
async def test_grab_failure_never_updates_gripper_and_requests_stop(failure):
    commands = []

    def handle(req):
        cmd = req.url.params["c"]
        commands.append(cmd)
        if cmd == "S":
            return response(req, "OK:STOP")
        if failure == "timeout":
            raise httpx.ReadTimeout("mock")
        if failure == "wifi":
            raise httpx.ConnectError("mock")
        return response(req, failure, 500 if failure == "http" else 200)

    robot = hardware(handle)
    entry = await robot.send_command("G")
    assert not entry["ok"] and robot.gripper_closed is None
    assert robot.latched and commands == ["G", "S"]


@pytest.mark.asyncio
async def test_estop_invalidates_queued_and_inflight_commands():
    entered, finish = asyncio.Event(), asyncio.Event()
    sent = []

    async def handle(req):
        cmd = req.url.params["c"]
        sent.append(cmd)
        if cmd == "F":
            entered.set()
            await finish.wait()
        return response(req, "OK:STOP" if cmd == "S" else "OK:MOVE:F")

    robot = hardware(handle)
    old = asyncio.create_task(robot.send_command("F"))
    await entered.wait()
    queued = asyncio.create_task(robot.send_command("B"))
    await asyncio.sleep(0)
    assert (await robot.emergency_stop())["ok"]
    finish.set()
    assert not (await old)["ok"] and not (await queued)["ok"]
    assert sent == ["F", "S"] and robot.drive_state == "S"


def test_stale_frame_and_sensor_never_become_real():
    cam = CameraStream()
    with pytest.raises(RuntimeError):
        cam.get_frame(physical=True)
    assert cam.get_frame().size
    robot = hardware(lambda req: response(req, "OK"))
    robot.distance_ts -= 10
    assert not robot.sensors_ok() and robot.get_state()["distance_cm"] is None


@pytest.mark.asyncio
async def test_emergency_stop_api_confirmation_metadata_and_origin_guard(monkeypatch):
    import main
    from autonomous_fsm import AutonomousFSM
    from cloud_sync import CloudSyncClient
    from gemini_er2 import GeminiER2Engine
    from vision_local import LocalVisionEngine

    sent = []
    fail_stop = False

    async def handle(req):
        cmd = req.url.params["c"]
        sent.append(cmd)
        if cmd == "S" and fail_stop:
            raise httpx.ReadTimeout("estop timeout")
        return response(req, "OK:STOP" if cmd == "S" else "DONE:GRAB")

    hw_robot = hardware(handle)
    fsm = AutonomousFSM(
        hw_robot,
        GeminiER2Engine(),
        LocalVisionEngine(preferred_device="cpu"),
        CloudSyncClient(),
    )
    monkeypatch.setattr(main, "robot_client", hw_robot)
    monkeypatch.setattr(main, "fsm_controller", fsm)

    transport = httpx.ASGITransport(app=main.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
        # Public origin must be rejected (403) before reaching robot
        denied = await client.post(
            "/api/emergency-stop",
            headers={"Origin": "https://ecoroverai.netlify.app"},
        )
        assert denied.status_code == 403
        assert sent == []

        # Localhost cockpit origin receives explicit ESP32_HTTP ACK metadata
        ok_res = await client.post(
            "/api/emergency-stop",
            headers={"Origin": "http://localhost:5500"},
        )
        assert ok_res.status_code == 200
        body = ok_res.json()
        assert body["ok"] is True
        assert body["mode"] == "ESP32_HTTP"
        assert body["robot_reply"] == "OK:STOP"
        assert body["entry"]["cmd"] == "S"
        assert body["entry"]["mode"] == "ESP32_HTTP"
        assert body["entry"]["status"] == "completed"
        assert body["robot"]["mode"] == "ESP32_HTTP"
        assert body["robot"]["drive_state"] == "S"
        assert body["robot"]["safety_blocked"] is True
        assert sent == ["S"]

        # When ESP32_HTTP STOP times out, response reports ok=False and drive_state=UNKNOWN
        fail_stop = True
        fail_res = await client.post(
            "/api/emergency-stop",
            headers={"Origin": "http://localhost:5500"},
        )
        assert fail_res.status_code == 200
        fail_body = fail_res.json()
        assert fail_body["ok"] is False
        assert fail_body["mode"] == "ESP32_HTTP"
        assert fail_body["entry"]["status"] == "timeout"
        assert fail_body["robot"]["drive_state"] == "UNKNOWN"
        assert fail_body["robot"]["safety_blocked"] is True

        # POST /api/cmd with cmd="S" also exposes mode + entry + robot
        fail_stop = False
        cmd_s = await client.post(
            "/api/cmd",
            json={"cmd": "S"},
            headers={"Origin": "http://127.0.0.1:5500"},
        )
        assert cmd_s.status_code == 200
        cmd_body = cmd_s.json()
        assert cmd_body["ok"] is True
        assert cmd_body["mode"] == "ESP32_HTTP"
        assert cmd_body["entry"]["reply"] == "OK:STOP"
        assert cmd_body["robot"]["drive_state"] == "S"

    # SIMULATOR mode reports mode="SIMULATOR" explicitly
    sim_robot = RobotClient("SIMULATOR")
    sim_fsm = AutonomousFSM(
        sim_robot,
        GeminiER2Engine(),
        LocalVisionEngine(preferred_device="cpu"),
        CloudSyncClient(),
    )
    monkeypatch.setattr(main, "robot_client", sim_robot)
    monkeypatch.setattr(main, "fsm_controller", sim_fsm)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
        sim_res = await client.post(
            "/api/emergency-stop",
            headers={"Origin": "http://localhost:5500"},
        )
        assert sim_res.status_code == 200
        sim_body = sim_res.json()
        assert sim_body["ok"] is True
        assert sim_body["mode"] == "SIMULATOR"
        assert sim_body["entry"]["mode"] == "SIMULATOR"
        assert sim_body["robot_reply"] == "OK:STOP"


@pytest.mark.asyncio
async def test_raw_camera_proxy_guards_stale_simulator_origin_and_hybrid_ts(monkeypatch):
    import numpy as np
    import main

    cam = main.CameraStream("http://192.168.4.1:81/stream")
    hw_robot = hardware(lambda req: response(req, "OK:STOP"))
    monkeypatch.setattr(main, "camera_stream", cam)
    monkeypatch.setattr(main, "robot_client", hw_robot)
    monkeypatch.setattr(main, "_last_mjpeg_ts", 0.0)

    transport = httpx.ASGITransport(app=main.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
        # Public origin rejected on both /api/camera/raw and /video_feed
        for path in ("/api/camera/raw", "/video_feed"):
            denied = await client.get(path, headers={"Origin": "https://ecoroverai.netlify.app"})
            assert denied.status_code == 403

        # Stale / unavailable ESP32 camera returns 503 (never serves synthetic frame)
        stale = await client.get("/api/camera/raw", headers={"Origin": "http://localhost:5500"})
        assert stale.status_code == 503

        # Populate one fresh frame in existing buffer -> streams JPEG cleanly without bumping _last_mjpeg_ts
        frame = np.full((240, 320, 3), (40, 120, 200), dtype=np.uint8)
        with cam.lock:
            cam.latest_frame = frame
            cam.received_at = time.monotonic()
            cam.frame_seq = 1
            cam.using_synthetic = False

        async with client.stream(
            "GET", "/api/camera/raw", headers={"Origin": "http://localhost:5500"}
        ) as resp:
            assert resp.status_code == 200
            assert resp.headers.get("access-control-allow-origin") == "http://localhost:5500"
            buf = b""
            async for chunk in resp.aiter_bytes():
                buf += chunk
                if b"\xff\xd8" in buf and b"\xff\xd9" in buf:
                    break
            assert b"Content-Type: image/jpeg" in buf
            assert b"\xff\xd8" in buf and b"\xff\xd9" in buf
        assert main._last_mjpeg_ts == 0.0

        # Stopping stream immediately clears cached frame so old frames are never treated as fresh
        cam.stop()
        assert not cam.fresh()
        assert cam.get_fresh_raw_jpeg() is None
        after_stop = await client.get("/api/camera/raw", headers={"Origin": "http://localhost:5500"})
        assert after_stop.status_code == 503

    # SIMULATOR mode rejects raw rover endpoint with 409
    monkeypatch.setattr(main, "robot_client", RobotClient("SIMULATOR"))
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
        sim_raw = await client.get("/api/camera/raw", headers={"Origin": "http://localhost:5500"})
        assert sim_raw.status_code == 409
