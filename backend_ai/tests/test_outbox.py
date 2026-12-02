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
