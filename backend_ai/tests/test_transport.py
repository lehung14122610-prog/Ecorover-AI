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
