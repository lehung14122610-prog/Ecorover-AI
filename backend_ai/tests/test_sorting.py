"""Offline FSM integration with real OpenCV marker decoding and simulated mechanics."""

from pathlib import Path
import sys
import time

import cv2
import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from autonomous_fsm import AutonomousFSM, FSMPhase, ZONE_IDS
from cloud_sync import CloudSyncClient
from gemini_er2 import GeminiER2Engine
from robot_client import RobotClient
from vision_local import LocalVisionEngine

FRAME = np.zeros((480, 640, 3), np.uint8)


def marker_scene(marker_id):
    scene = np.full_like(FRAME, 80)
    marker = cv2.imread(str(ROOT / "assets" / f"aruco_zone_id{marker_id}.png"))
    scene[180:440, 190:450] = cv2.resize(marker, (260, 260))
    return scene


def make_fsm(tmp_path):
    return AutonomousFSM(
        RobotClient(),
        GeminiER2Engine(),
        LocalVisionEngine(),
        CloudSyncClient(db_path=tmp_path / "events.sqlite3"),
        default_engine="OFFLINE_YOLO",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("kind,marker_id", ZONE_IDS.items())
async def test_sorted_cycle_rejects_neighbor_bin(tmp_path, kind, marker_id):
    fsm = make_fsm(tmp_path)
    item = {
        "found": True,
        "target_type": kind,
        "box_2d": [520, 400, 880, 600],
        "confidence": 0.8,
    }
    for _ in range(3):
        await fsm.step_once(FRAME, item)
    assert fsm.carrying_trash and fsm.target_zone_id == marker_id
    await fsm.step_once(marker_scene((marker_id + 1) % 3))
    assert fsm.phase == FSMPhase.PAN_FIND_ZONE and fsm.cloud_sync.pending() == 0
    await fsm.step_once(marker_scene(marker_id))
    assert fsm.phase == FSMPhase.RETURN_AND_DROP
    fsm.robot.distance_cm = 60
    await fsm.step_once(marker_scene(marker_id))
    assert fsm.carrying_trash and fsm.cloud_sync.pending() == 0
    fsm.robot.distance_cm = 18
    await fsm.step_once(marker_scene(marker_id))
    assert fsm.last_drop == {"reply": "DONE:DROP", "marker_id": marker_id, "type": kind}
    assert fsm.cycles_completed == 1 and fsm.cloud_sync.pending() == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("cmd", ["G", "D"])
async def test_failed_manipulation_never_scores(tmp_path, cmd):
    fsm = make_fsm(tmp_path)
    original = fsm.robot.send_command

    async def send(command):
        if command == cmd:
            return {"ok": False, "reply": "ERR:ABORTED"}
        return await original(command)

    fsm.robot.send_command = send
    fsm.locked_waste_type = "paper"
    if cmd == "D":
        fsm.carrying_trash = True
        fsm.target_zone_id = 2
        fsm.phase = FSMPhase.RETURN_AND_DROP
        with pytest.raises(RuntimeError):
            await fsm.step_once(marker_scene(2))
    else:
        fsm.phase = FSMPhase.APPROACH_AND_GRAB
        with pytest.raises(RuntimeError):
            await fsm.step_once(
                FRAME,
                {"found": True, "target_type": "paper", "box_2d": [400, 400, 900, 600]},
            )
    assert fsm.carrying_trash == (cmd == "D")
    assert fsm.cycles_completed == 0 and fsm.cloud_sync.pending() == 0


@pytest.mark.asyncio
async def test_search_timeout_latches_stop(tmp_path):
    fsm = make_fsm(tmp_path)
    fsm.search_since = time.monotonic() - 70
    await fsm.step_once(FRAME)
    assert fsm.robot.latched and fsm.phase == FSMPhase.EMERGENCY_STOP
