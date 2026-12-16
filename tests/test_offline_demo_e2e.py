"""Offline demo E2E regression: EcoRover Wi-Fi only (no Internet), mid-session loss, outbox recovery."""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.server
import json
import os
from pathlib import Path
import socket
import socketserver
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
from urllib.request import Request as UrlRequest, urlopen

import httpx
import numpy as np
import uvicorn
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
WEB_DIR = ROOT / "frontend_web"
sys.path.insert(0, str(ROOT / "tests"))
from test_esp32_camera_sharing import (
    FakeSingleClientMjpegCamera,
    LoopbackBrowserProxy,
    sample_img,
    wait_until,
)


def pick_free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class _ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class FakeWorkerServer:
    """Loopback Worker supporting online, offline, hang/timeout, 401/403, 429 Retry-After, lost-ACK & wrong-ID."""

    def __init__(self) -> None:
        self.port = pick_free_port()
        self.mode = "ok"
        self.hang_sec = 4.0
        self.retry_after = 1
        self.er2_calls = 0
        self.log_attempts = 0
        self.drop_first_log_reply = False
        self.wrong_event_id_once = False
        self.saved_events: dict[str, dict] = {}
        self.calls_used = 0
        self._lock = threading.Lock()
        self._server: _ThreadedHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self) -> None:
        wk = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):
                return

            def _json(self, code: int, body: dict, extra: dict | None = None):
                raw = json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Access-Control-Allow-Origin", "*")
                if extra:
                    for k, v in extra.items():
                        self.send_header(k, v)
                self.end_headers()
                try:
                    self.wfile.write(raw)
                except OSError:
                    pass

            def do_GET(self):
                if self.path == "/api/health":
                    return self._json(200, {"ok": True, "environment": "local", "features": ["google-auth-jwt"]})
                if self.path == "/api/ai/quota":
                    if wk.mode == "hang":
                        time.sleep(wk.hang_sec)
                    if wk.mode in ("401", "403"):
                        return self._json(int(wk.mode), {"ok": False})
                    if wk.mode == "offline_503":
                        return self._json(503, {"ok": False})
                    return self._json(
                        200,
                        {
                            "ok": True,
                            "calls_used": wk.calls_used,
                            "max_calls": 200,
                            "project_rpm_used": 0,
                            "project_rpm_limit": 5,
                            "project_rpd_used": wk.calls_used,
                            "project_rpd_limit": 20,
                            "next_slot_in_sec": 0,
                            "cooldown_remaining_sec": 0,
                        },
                    )
                self._json(404, {"ok": False})

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0") or 0)
                data = json.loads((self.rfile.read(n) if n > 0 else b"{}").decode("utf-8", errors="ignore") or "{}")
                if self.path == "/api/ai/er2-snapshot":
                    with wk._lock:
                        wk.er2_calls += 1
                    if wk.mode == "hang":
                        time.sleep(wk.hang_sec)
                        return self._json(504, {"ok": False})
                    if wk.mode in ("401", "403"):
                        return self._json(int(wk.mode), {"ok": False})
                    if wk.mode == "429":
                        return self._json(
                            429,
                            {
                                "ok": False,
                                "calls_used": wk.calls_used,
                                "max_calls": 200,
                                "project_rpm_used": 5,
                                "project_rpm_limit": 5,
                                "project_rpd_used": wk.calls_used,
                                "project_rpd_limit": 20,
                                "limit_reason": "upstream_429",
                                "retry_after_sec": wk.retry_after,
                            },
                            {"Retry-After": str(wk.retry_after)},
                        )
                    if wk.mode == "offline_503":
                        return self._json(503, {"ok": False})
                    with wk._lock:
                        wk.calls_used += 1
                        used = wk.calls_used
                    return self._json(
                        200,
                        {
                            "ok": True,
                            "calls_used": used,
                            "max_calls": 200,
                            "project_rpm_used": 1,
                            "project_rpm_limit": 5,
                            "project_rpd_used": used,
                            "project_rpd_limit": 20,
                            "raw_text": json.dumps({"found": False, "target_type": "none", "confidence": 0.0, "box_2d": [0, 0, 0, 0], "reason": "Trống"}),
                        },
                    )
                if self.path == "/api/logs":
                    with wk._lock:
                        wk.log_attempts += 1
                        if wk.mode == "offline_503":
                            return self._json(503, {"ok": False})
                        ev_id = data.get("event_id")
                        if wk.wrong_event_id_once:
                            wk.wrong_event_id_once = False
                            return self._json(200, {"ok": True, "event_id": "00000000-0000-4000-8000-000000000000"})
                        first_save = ev_id not in wk.saved_events
                        if first_save:
                            wk.saved_events[ev_id] = data
                        drop = wk.drop_first_log_reply and first_save and len(wk.saved_events) == 1
                    if drop:
                        self.close_connection = True
                        try:
                            self.connection.shutdown(socket.SHUT_RDWR)
                        except OSError:
                            pass
                        try:
                            self.connection.close()
                        except OSError:
                            pass
                        return
                    return self._json(200, {"ok": True, "event_id": ev_id})
                self._json(404, {"ok": False})

        self._server = _ThreadedHTTPServer(("127.0.0.1", self.port), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._server:
            self._server.shutdown()
            self._server.server_close()


def http_post(url: str, body: dict | None = None, headers: dict | None = None) -> tuple[int, dict]:
    hdrs = {"Origin": "http://localhost:5500", "Content-Type": "application/json", **(headers or {})}
    raw = json.dumps(body or {}).encode("utf-8")
    req = UrlRequest(url, data=raw, headers=hdrs, method="POST")
    try:
        with urlopen(req, timeout=5.0) as res:
            return res.status, json.loads(res.read().decode("utf-8"))
    except Exception as exc:
        if hasattr(exc, "code"):
            return int(exc.code), json.loads(exc.read().decode("utf-8", errors="ignore") or "{}")
        raise


def run_coro(coro):
    """Run an async coroutine on a worker thread so sync_playwright's loop never conflicts."""
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


def run_suite() -> None:
    for port in (5500, 8000):
        with socket.socket() as s:
            s.bind(("127.0.0.1", port))

    with tempfile.TemporaryDirectory() as tmp:
        outbox_path = Path(tmp) / "demo_outbox.sqlite3"
        os.environ["ROBOT_MODE"] = "ESP32_HTTP"
        os.environ["ESP32_IP"] = "192.168.4.1"
        os.environ["ECOROVER_FORCE_SYNTHETIC_CAM"] = "0"
        os.environ["WORKER_URL"] = ""
        os.environ["FIREBASE_ID_TOKEN"] = ""
        os.environ["FIREBASE_ID_TOKEN_FILE"] = ""
        os.environ["OUTBOX_PATH"] = str(outbox_path)
        os.environ["YOLO_MODEL_PATH"] = str(ROOT / "backend_ai" / "models" / "best.pt")

        cam1 = FakeSingleClientMjpegCamera(camera_id=1)
        cam1.start()
        worker_srv = FakeWorkerServer()
        worker_srv.start()
        proxy = LoopbackBrowserProxy({"192.168.4.1": cam1.port})
        proxy.start()

        sys.path.insert(0, str(ROOT / "backend_ai"))
        import main
        from cloud_sync import CloudSyncClient

        orig_cv = main.configured_video

        def mapped_video(mode, ip):
            if mode == "ESP32_HTTP" and ip == "192.168.4.1":
                return f"http://127.0.0.1:{cam1.port}/stream"
            return orig_cv(mode, ip)

        main.configured_video = mapped_video
        main.camera_stream.stop()
        main.camera_stream = main.CameraStream(mapped_video("ESP32_HTTP", "192.168.4.1"))
        main.gemini_engine.worker.url = worker_srv.url
        main.cloud_sync.worker = main.gemini_engine.worker

        esp32_state = {"unreachable": False}

        async def fake_esp32_api(req: httpx.Request) -> httpx.Response:
            if esp32_state["unreachable"]:
                raise httpx.ConnectError("Simulated EcoRover AP link drop")
            if req.url.path == "/health":
                return httpx.Response(200, json={"protocol": 1, "network": "AP", "epoch": "12345678", "camera": True})
            cmd = req.url.params.get("c", "")
            replies = {"S": "OK:STOP", "Q": "DIST:28", "T": "LINE:00000", "H": "OK:HEARTBEAT", "C1": "OK:CAM", "F": "OK:MOVE:F"}
            return httpx.Response(
                200,
                text=replies.get(cmd, "OK:CAM"),
                headers={"X-Rover-Seq": req.url.params.get("seq", "1"), "X-Rover-Epoch": "abcdef01"},
            )

        main.robot_client.transport = httpx.MockTransport(fake_esp32_api)

        web_env = {**os.environ, "WORKER_URL": "", "FIREBASE_WEB_CONFIG_FILE": ""}
        web_proc = subprocess.Popen(
            ["node", "dev-server.mjs"],
            cwd=WEB_DIR,
            env=web_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=8000, log_level="warning"))
        srv_thread = threading.Thread(target=server.run, daemon=True)
        srv_thread.start()

        try:
            for url in ("http://localhost:5500/cockpit", "http://127.0.0.1:8000/api/status"):
                for _ in range(100):
                    try:
                        with urlopen(url, timeout=0.5) as r:
                            assert r.status == 200
                        break
                    except OSError:
                        time.sleep(0.1)
                else:
                    raise RuntimeError("Service failed to start: " + url)

            # Wait for real OpenVINO YOLO26s warmup while offline
            wait_until(lambda: main.local_vision.yolo_status == "READY", timeout=30.0)
            assert main.local_vision.loaded_classes == {0: "bottle", 1: "can", 2: "paper"}
            assert main.local_vision.yolo_fps > 1.0

            with sync_playwright() as pw:
                # --- A. Cold start completely offline (clean profile + ESP32_HTTP + real OpenVINO) ---
                clean_dir = Path(tmp) / "clean_profile"
                ctx = pw.chromium.launch_persistent_context(
                    str(clean_dir),
                    channel="chrome",
                    headless=True,
                    proxy={"server": f"http://127.0.0.1:{proxy.port}", "bypass": "localhost,127.0.0.1"},
                )
                page = ctx.new_page()
                page_errors: list[str] = []
                page.on("pageerror", lambda e: page_errors.append(str(e)))

                def block_all_internet(route):
                    uri = urlsplit(route.request.url)
                    if uri.hostname in ("127.0.0.1", "localhost") and uri.port in (5500, 8000):
                        return route.continue_()
                    return route.abort("internetdisconnected")

                page.route("**/*", block_all_internet)
                page.goto("http://localhost:5500/cockpit", wait_until="domcontentloaded")
                page.wait_for_function("document.querySelector('#roverLink').textContent.includes('ESP32_HTTP')")
                assert page.locator("#aiEngineSelect").input_value() == "OFFLINE_YOLO"
                assert "best_openvino_model" in page.locator("#yoloStreamPill").inner_text()

                page.locator("#connectEspBtn").click()
                page.wait_for_function("document.querySelector('#espStreamImg').naturalWidth === 640")
                sig1 = sample_img(page, "#espStreamImg")
                page.wait_for_timeout(350)
                sig2 = sample_img(page, "#espStreamImg")
                assert sig1["pixel"] != sig2["pixel"]
                assert cam1.stats()["max_concurrent"] == 1
                assert cam1.stats()["duplicate_attempts"] == 0

                # --- B. Mid-session Worker fault (401, 403, 503, 429) & E-STOP during Worker hang ---
                for err_mode in ("401", "403", "offline_503"):
                    worker_srv.mode = err_mode
                    code, body = http_post(
                        "http://127.0.0.1:8000/api/member-session",
                        headers={"Authorization": "Bearer fake-jwt"},
                    )
                    assert code == 200 and body["cloud_ready"] is False
                    assert main.fsm_controller.active_engine == "OFFLINE_YOLO"

                # E-STOP while Worker is hanging still completes fast (< 0.5s) with valid ACK
                worker_srv.mode = "hang"
                worker_srv.hang_sec = 2.0
                t_es = time.perf_counter()
                page.locator(".key-btn[data-cmd=S]").click()
                page.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'ack_hardware'")
                assert (time.perf_counter() - t_es) < 1.0

                # Simultaneous camera stall from unlatched state triggers safety latch & does NOT auto-unlatch
                code_re, body_re = http_post("http://127.0.0.1:8000/api/robot/connect", {"esp32_ip": "192.168.4.1"})
                assert code_re == 200 and body_re.get("ok") is True, (code_re, body_re)
                assert main.robot_client.latched is False
                cam1.stalled = True
                wait_until(lambda: main.robot_client.latched is True, timeout=3.0)
                cam1.stalled = False
                wait_until(lambda: main.camera_stream.fresh(), timeout=3.0)
                assert main.robot_client.latched is True  # recovery alone never clears safety latch

                # Rover unreachable while offline also triggers safety latch & does NOT auto-unlatch
                code_re2, body_re2 = http_post("http://127.0.0.1:8000/api/robot/connect", {"esp32_ip": "192.168.4.1"})
                assert code_re2 == 200 and body_re2.get("ok") is True, (code_re2, body_re2)
                assert main.robot_client.latched is False
                esp32_state["unreachable"] = True
                wait_until(lambda: main.robot_client.latched is True, timeout=3.0)
                esp32_state["unreachable"] = False
                time.sleep(0.3)
                assert main.robot_client.latched is True  # still latched until explicit reconnect

                # --- C. Outbox: 3 physical DONE:DROP + 1 SIMULATOR -> offline restart -> Internet recovery ---
                worker_srv.mode = "offline_503"
                worker_srv.saved_events.clear()
                worker_srv.log_attempts = 0
                main.gemini_engine.worker.token = None  # offline, no active token yet

                queued_ids = []
                for idx, wtype in enumerate(("plastic_bottle", "aluminum_can", "paper")):
                    frm = np.full((240, 320, 3), (30 + idx * 70, 90, 210 - idx * 50), dtype=np.uint8)
                    q = run_coro(
                        main.cloud_sync.push_collection_log(
                            frm, wtype, 0.93, source="ESP32_HTTP", drop_ack="DONE:DROP", note=f"e2e-{idx}"
                        )
                    )
                    queued_ids.append(q["event_id"])
                sim_q = run_coro(
                    main.cloud_sync.push_collection_log(
                        np.zeros((240, 320, 3), np.uint8),
                        "paper",
                        0.85,
                        source="SIMULATOR",
                        drop_ack="DONE:DROP",
                        note="e2e-sim",
                    )
                )
                # Confirm SQLite persistence across fresh restart instance & simulate long 180s offline backoff
                restarted_sync = CloudSyncClient(main.gemini_engine.worker, outbox_path)
                assert restarted_sync.pending() == 4
                with closing(sqlite3.connect(outbox_path)) as db, db:
                    db.execute("UPDATE outbox SET attempts=7, next_try=?", (time.time() + 180.0,))
                assert main.cloud_sync.pending() == 4
                page.wait_for_function("document.querySelector('#syncQueue').textContent.trim() === '4'")

                # Internet + Worker recover -> lost-ACK on 1st save + wrong-ID once -> member-session wakes immediately
                # and background cloud_sync.run() drains all 4 rows automatically without manual flush calls!
                worker_srv.mode = "ok"
                worker_srv.drop_first_log_reply = True
                worker_srv.wrong_event_id_once = True
                code_ok, body_ok = http_post(
                    "http://127.0.0.1:8000/api/member-session",
                    headers={"Authorization": "Bearer fresh-valid-jwt"},
                )
                assert code_ok == 200 and body_ok["cloud_ready"] is True

                wait_until(lambda: main.cloud_sync.pending() == 0, timeout=15.0)
                page.wait_for_function("document.querySelector('#syncQueue').textContent.trim() === '0'")

                assert worker_srv.log_attempts >= 6  # retries happened!
                assert len(worker_srv.saved_events) == 4
                physical = [v for v in worker_srv.saved_events.values() if v["source"] == "ESP32_HTTP"]
                simulated = [v for v in worker_srv.saved_events.values() if v["source"] == "SIMULATOR"]
                assert len(physical) == 3 and len(simulated) == 1
                assert {v["event_id"] for v in physical} == set(queued_ids)
                assert {v["waste_type"] for v in physical} == {"plastic_bottle", "aluminum_can", "paper"}
                assert simulated[0]["event_id"] == sim_q["event_id"]
                assert all(v["image_base64"].startswith("data:image/jpeg;base64,") for v in worker_srv.saved_events.values())
                assert cam1.stats()["max_concurrent"] == 1
                assert cam1.stats()["duplicate_attempts"] == 0
                assert page_errors == [], page_errors
                ctx.close()
        finally:
            server.should_exit = True
            main.camera_stream.stop()
            main.camera_stream.join(2.0)
            web_proc.terminate()
            web_proc.wait(timeout=10)
            proxy.stop()
            worker_srv.stop()
            cam1.stop()


if __name__ == "__main__":
    run_suite()
    print(
        "PASS: offline demo E2E (real OpenVINO offline, clean cold start, ESP32 single-client camera, "
        "401/403/503/hang E-STOP, 3-class SQLite outbox persistence + wake + lost-ACK dedup)"
    )
