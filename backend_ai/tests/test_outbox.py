import hashlib
import io
import sqlite3
import sys
from pathlib import Path

import httpx
import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cloud_sync import CloudSyncClient
from worker_client import WorkerClient
from fetch_model import ensure_model
from sync_env import sync_env_file


@pytest.mark.asyncio
async def test_persist_retry_after_lost_ack(tmp_path):
    seen = set()

    def receive(req):
        import json

        event = json.loads(req.content)
        first = not seen
        seen.add(event["event_id"])
        if first:
            raise httpx.ReadTimeout("reply lost")
        return httpx.Response(200, json={"ok": True, "event_id": event["event_id"]})

    worker = WorkerClient("http://localhost", "dummy", httpx.MockTransport(receive))
    path = tmp_path / "e.sqlite3"
    client = CloudSyncClient(worker, path)
    await client.push_collection_log(
        np.zeros((20, 20, 3), np.uint8), "paper", 0.9, drop_ack="DONE:DROP"
    )
    assert client.pending() == 1 and not await client.flush_one()
    with sqlite3.connect(path) as db:
        db.execute("UPDATE outbox SET next_try=0")
    resumed = CloudSyncClient(worker, path)
    assert await resumed.flush_one() and resumed.pending() == 0 and len(seen) == 1


def test_onboarding_preserves_custom_config_and_checks_digest(tmp_path):
    (tmp_path / ".env.example").write_text("VIDEO_SOURCE=0")
    env = sync_env_file(tmp_path)
    env.write_text("VIDEO_SOURCE=7")
    assert sync_env_file(tmp_path).read_text() == "VIDEO_SOURCE=7"
    target = tmp_path / "best.pt"
    good = hashlib.sha256(b"dummy").hexdigest()
    with pytest.raises(ValueError):
        ensure_model(
            target,
            "https://weights.invalid",
            good,
            opener=lambda *a, **k: io.BytesIO(b"wrong"),
        )
    assert not target.exists()
    ensure_model(
        target,
        "https://weights.invalid",
        good,
        opener=lambda *a, **k: io.BytesIO(b"dummy"),
    )
    assert target.read_bytes() == b"dummy"


def test_model_redirect_keeps_team_token_on_original_origin():
    from urllib.request import Request
    from fetch_model import ModelRedirect

    request = Request(
        "https://team.invalid/models", headers={"Authorization": "Bearer dummy"}
    )
    handler = ModelRedirect()

    def redirect(url):
        return handler.redirect_request(request, None, 302, "Found", {}, url)

    assert redirect("https://team.invalid/release").has_header("Authorization")
    assert not redirect("https://assets.invalid/signed").has_header("Authorization")
    with pytest.raises(ValueError):
        redirect("http://assets.invalid/insecure")


def test_launcher_reads_only_nonsecret_frontend_sync_env(tmp_path, monkeypatch):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    import launcher

    (tmp_path / ".env").write_text(
        "WORKER_URL=https://ecorover-ai-api-staging.lehung14122610.workers.dev\n"
        "FIREBASE_ID_TOKEN=super-secret-must-not-sync\n"
        "FIREBASE_WEB_CONFIG_FILE=C:/staging/fb.json\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(launcher, "BACKEND", tmp_path)
    monkeypatch.delenv("WORKER_URL", raising=False)
    monkeypatch.delenv("FIREBASE_WEB_CONFIG_FILE", raising=False)
    monkeypatch.delenv("FIREBASE_ID_TOKEN", raising=False)
    synced = launcher.read_frontend_sync_env()
    assert synced["WORKER_URL"] == "https://ecorover-ai-api-staging.lehung14122610.workers.dev"
    assert synced["FIREBASE_WEB_CONFIG_FILE"] == "C:/staging/fb.json"
    assert "FIREBASE_ID_TOKEN" not in synced

    # Explicit empty WORKER_URL="" must NOT fall back to backend_ai/.env
    monkeypatch.setenv("WORKER_URL", "")
    monkeypatch.setenv("FIREBASE_WEB_CONFIG_FILE", "")
    isolated = launcher.read_frontend_sync_env()
    assert isolated["WORKER_URL"] == ""
    assert isolated["FIREBASE_WEB_CONFIG_FILE"] == ""


@pytest.mark.asyncio
async def test_three_class_outbox_restart_backoff_wake_wrong_id_and_lost_ack(tmp_path):
    from contextlib import closing
    import json
    import time

    saved: dict[str, dict] = {}
    attempts = 0
    drop_first_reply = True
    wrong_id_once = True

    def receive(req):
        nonlocal attempts, wrong_id_once
        attempts += 1
        body = json.loads(req.content)
        ev_id = body["event_id"]
        if wrong_id_once:
            wrong_id_once = False
            return httpx.Response(
                200, json={"ok": True, "event_id": "00000000-0000-4000-8000-000000000000"}
            )
        first_save = ev_id not in saved
        if first_save:
            saved[ev_id] = body
        if drop_first_reply and first_save and len(saved) == 1:
            raise httpx.ReadTimeout("saved but reply lost")
        return httpx.Response(200, json={"ok": True, "event_id": ev_id})

    worker = WorkerClient("http://127.0.0.1", "fake-token", httpx.MockTransport(receive))
    db_path = tmp_path / "offline_demo.sqlite3"
    sync1 = CloudSyncClient(worker, db_path)

    # Queue 3 distinct physical drops + 1 simulator drop; reject invalid drop_ack
    queued = []
    for idx, wtype in enumerate(("plastic_bottle", "aluminum_can", "paper")):
        img = np.full((60, 80, 3), (20 + idx * 80, 90, 200 - idx * 60), dtype=np.uint8)
        res = await sync1.push_collection_log(
            img, wtype, 0.92, source="ESP32_HTTP", drop_ack="DONE:DROP", note=f"item-{idx}"
        )
        assert res["ok"] and res["byte_size"] < 45 * 1024
        queued.append(res["event_id"])

    sim_res = await sync1.push_collection_log(
        np.zeros((60, 80, 3), np.uint8),
        "paper",
        0.88,
        source="SIMULATOR",
        drop_ack="DONE:DROP",
        note="sim-item",
    )
    with pytest.raises(ValueError):
        await sync1.push_collection_log(
            np.zeros((60, 80, 3), np.uint8), "paper", 0.9, drop_ack="ERR:DROP"
        )

    # Simulate long offline backoff (180s) and backend restart while still offline
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("UPDATE outbox SET attempts=7, next_try=?", (time.time() + 180.0,))
    restarted = CloudSyncClient(worker, db_path)
    assert restarted.queue_depth == 4 and restarted.pending() == 4
    assert await restarted.flush_one() is False  # still backed off

    # Re-auth/connectivity recovery wakes pending rows immediately and resets offline backoff attempts
    assert restarted.wake_pending() == 4
    with closing(sqlite3.connect(db_path)) as db:
        assert db.execute("SELECT MAX(attempts), MAX(next_try) FROM outbox").fetchone() == (0, 0)
    # Attempt 1 receives mismatched event_id -> must NOT delete item
    assert await restarted.flush_one() is False
    assert restarted.pending() == 4
    restarted.wake_pending()
    # Attempt 2 saves event #1 then drops reply -> stays queued for retry
    assert await restarted.flush_one() is False
    assert restarted.pending() == 4
    restarted.wake_pending()
    # Drain remaining items cleanly
    for _ in range(6):
        if restarted.pending() == 0:
            break
        await restarted.flush_one()

    assert restarted.pending() == 0
    assert attempts == 6  # 1 wrong-id + 1 lost-ack + 4 confirmed
    assert len(saved) == 4
    physical = [v for v in saved.values() if v["source"] == "ESP32_HTTP"]
    simulated = [v for v in saved.values() if v["source"] == "SIMULATOR"]
    assert len(physical) == 3 and len(simulated) == 1
    assert {v["event_id"] for v in physical} == set(queued)
    assert {v["waste_type"] for v in physical} == {"plastic_bottle", "aluminum_can", "paper"}
    assert simulated[0]["event_id"] == sim_res["event_id"]
    assert all(v["image_base64"].startswith("data:image/jpeg;base64,") for v in saved.values())
