"""Offline regression suite for single-owner ESP32_HTTP MJPEG camera sharing & safety."""
from __future__ import annotations

import http.server
import json
import os
from pathlib import Path
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
from urllib.request import Request as UrlRequest, urlopen

import cv2
import httpx
import numpy as np
import uvicorn
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
WEB_DIR = ROOT / "frontend_web"
MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
}


def pick_free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class _ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class FakeSingleClientMjpegCamera:
    """Single-client MJPEG server modeled after firmware_esp32cam.ino streamFrames()."""

    def __init__(self, camera_id: int = 1) -> None:
        self.camera_id = camera_id
        self.port = pick_free_port()
        self._lock = threading.Lock()
        self.active_clients = 0
        self.max_concurrent = 0
        self.frame_seq = 0
        self.stalled = False
        self.drop_stream = False
        self.events: list[dict] = []
        self._server: _ThreadedHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def next_jpeg(self) -> tuple[int, bytes]:
        with self._lock:
            self.frame_seq += 1
            n = self.frame_seq
        frame = np.zeros((240, 320, 3), dtype=np.uint8)
        r = (n * 53) % 240 + 15
        g = (n * 97) % 240 + 15
        b = 40 if self.camera_id == 1 else 220
        frame[10:90, 10:150] = (b, g, r)  # BGR
        frame[10:90, 170:310] = (255 - b, 255 - g, 255 - r)
        cv2.putText(
            frame,
            f"CAM{self.camera_id} FRAME {n}",
            (18, 165),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.85,
            (255, 255, 255),
            2,
            cv2.LINE_AA,
        )
        ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
        assert ok
        return n, buf.tobytes()

    def stats(self) -> dict:
        with self._lock:
            by_caller: dict[str, int] = {}
            for ev in self.events:
                by_caller[ev["caller"]] = by_caller.get(ev["caller"], 0) + 1
            return {
                "active_clients": self.active_clients,
                "max_concurrent": self.max_concurrent,
                "total_requests": len(self.events),
                "duplicate_attempts": sum(1 for e in self.events if e["duplicate"]),
                "rejected_or_waited": sum(1 for e in self.events if e["outcome"] != "accepted"),
                "legit_opens": sum(1 for e in self.events if not e["duplicate"] and e["outcome"] == "accepted"),
                "by_caller": by_caller,
                "events": list(self.events),
            }

    def start(self) -> None:
        cam = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):
                return

            def do_GET(self):
                if not self.path.startswith("/stream"):
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                ua = self.headers.get("User-Agent", "")
                caller = "browser" if ("Mozilla" in ua or "Chrome" in ua) else "backend"
                with cam._lock:
                    active_before = cam.active_clients
                    duplicate = active_before >= 1
                    cam.events.append(
                        {
                            "ts": round(time.time(), 3),
                            "caller": caller,
                            "active_before": active_before,
                            "duplicate": duplicate,
                            "outcome": "rejected_busy" if duplicate else "accepted",
                        }
                    )
                    if not duplicate:
                        cam.active_clients += 1
                        cam.max_concurrent = max(cam.max_concurrent, cam.active_clients)

                if duplicate:
                    body = b"ESP32-CAM busy"
                    self.send_response(503)
                    self.send_header("Content-Type", "text/plain")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    try:
                        self.wfile.write(body)
                    except OSError:
                        pass
                    return

                try:
                    if cam.drop_stream:
                        self.send_response(503)
                        self.send_header("Content-Length", "0")
                        self.send_header("Connection", "close")
                        self.end_headers()
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    while not cam.drop_stream:
                        if cam.stalled:
                            time.sleep(0.05)
                            continue
                        _, jpg = cam.next_jpeg()
                        hdr = (
                            f"--frame\r\n"
                            f"Content-Type: image/jpeg\r\n"
                            f"Content-Length: {len(jpg)}\r\n\r\n"
                        ).encode("ascii")
                        self.wfile.write(hdr)
                        self.wfile.write(jpg)
                        self.wfile.write(b"\r\n")
                        self.wfile.flush()
                        time.sleep(0.05)
                except OSError:
                    pass
                finally:
                    with cam._lock:
                        cam.active_clients = max(0, cam.active_clients - 1)

        self._server = _ThreadedHTTPServer(("127.0.0.1", self.port), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self.drop_stream = True
        if self._server:
            self._server.shutdown()
            self._server.server_close()


class LoopbackBrowserProxy:
    """Loopback-only browser proxy: redirects fake rover IPs to fake cameras and blocks all internet."""

    def __init__(self, ip_to_port: dict[str, int]) -> None:
        self.ip_to_port = ip_to_port
        self.port = pick_free_port()
        self.browser_direct_rover_requests: list[str] = []
        self._server: _ThreadedHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        proxy = self

        class ProxyHandler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):
                return

            def _forward(self):
                parsed = urlsplit(self.path)
                host = parsed.hostname or ""
                port = parsed.port or 80
                if host in proxy.ip_to_port and port == 81:
                    proxy.browser_direct_rover_requests.append(self.path)
                    target_host, target_port = "127.0.0.1", proxy.ip_to_port[host]
                elif host in ("127.0.0.1", "localhost") and port in (5500, 8000):
                    target_host, target_port = "127.0.0.1", port
                else:
                    self.send_response(403)
                    self.send_header("Content-Length", "0")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return

                rel = parsed.path or "/"
                if parsed.query:
                    rel += "?" + parsed.query
                length = int(self.headers.get("Content-Length", "0") or 0)
                body = self.rfile.read(length) if length > 0 else b""
                lines = [f"{self.command} {rel} HTTP/1.1"]
                for k, v in self.headers.items():
                    if k.lower() in ("proxy-connection", "connection"):
                        continue
                    lines.append(f"{k}: {v}")
                lines.append("Connection: close")
                raw = ("\r\n".join(lines) + "\r\n\r\n").encode("latin1") + body
                try:
                    with socket.create_connection((target_host, target_port), timeout=5.0) as up:
                        up.sendall(raw)
                        while True:
                            chunk = up.recv(16384)
                            if not chunk:
                                break
                            self.connection.sendall(chunk)
                except OSError:
                    try:
                        self.send_response(502)
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    except OSError:
                        pass

            do_GET = _forward
            do_POST = _forward
            do_OPTIONS = _forward

            def do_CONNECT(self):
                self.send_response(403)
                self.end_headers()

        self._server = _ThreadedHTTPServer(("127.0.0.1", self.port), ProxyHandler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._server:
            self._server.shutdown()
            self._server.server_close()


def sample_img(page, selector: str) -> dict:
    return page.evaluate(
        """(sel) => {
          const img = document.querySelector(sel);
          if (!img) return { exists: false };
          const info = {
            exists: true,
            hidden: img.hidden,
            src: img.getAttribute('src') || '',
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
          };
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            const c = document.createElement('canvas');
            c.width = 160;
            c.height = 120;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0, 160, 120);
            const patch = ctx.getImageData(25, 25, 1, 1).data;
            const topBar = ctx.getImageData(80, 4, 1, 1).data;
            info.pixel = [patch[0], patch[1], patch[2]];
            info.topBar = [topBar[0], topBar[1], topBar[2]];
          }
          return info;
        }""",
        selector,
    )


def http_json(url: str, *, method: str = "GET", body: dict | None = None, origin: str = "http://localhost:5500") -> tuple[int, dict]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Origin": origin}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = UrlRequest(url, data=data, headers=headers, method=method)
    try:
        with urlopen(req, timeout=4.0) as res:
            return res.status, json.loads(res.read().decode("utf-8"))
    except Exception as exc:
        if hasattr(exc, "code"):
            raw = exc.read().decode("utf-8", errors="ignore")
            try:
                return int(exc.code), json.loads(raw)
            except Exception:
                return int(exc.code), {"raw": raw}
        raise


def wait_until(predicate, timeout: float = 4.0, step: float = 0.05) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(step)
    raise AssertionError("Condition not met within timeout")


def run_suite() -> None:
    for port in (5500, 8000):
        with socket.socket() as s:
            s.bind(("127.0.0.1", port))

    with tempfile.TemporaryDirectory() as tmp:
        # Isolate env vars BEFORE importing backend_ai/main.py (protects real .env / production)
        os.environ["ROBOT_MODE"] = "ESP32_HTTP"
        os.environ["ESP32_IP"] = "192.168.4.1"
        os.environ["ECOROVER_FORCE_SYNTHETIC_CAM"] = "0"
        os.environ["WORKER_URL"] = ""
        os.environ["FIREBASE_ID_TOKEN"] = ""
        os.environ["FIREBASE_ID_TOKEN_FILE"] = ""
        os.environ["YOLO_MODEL_PATH"] = str(Path(tmp) / "absent.pt")
        os.environ["OUTBOX_PATH"] = str(Path(tmp) / "out.sqlite3")

        cam1 = FakeSingleClientMjpegCamera(camera_id=1)
        cam2 = FakeSingleClientMjpegCamera(camera_id=2)
        cam1.start()
        cam2.start()
        proxy = LoopbackBrowserProxy({"192.168.4.1": cam1.port, "192.168.4.2": cam2.port})
        proxy.start()

        sys.path.insert(0, str(ROOT / "backend_ai"))
        import main

        orig_configured_video = main.configured_video

        def mapped_video(mode, ip):
            if mode == "ESP32_HTTP":
                if ip == "192.168.4.1":
                    return f"http://127.0.0.1:{cam1.port}/stream"
                if ip == "192.168.4.2":
                    return f"http://127.0.0.1:{cam2.port}/stream"
            return orig_configured_video(mode, ip)

        main.configured_video = mapped_video
        main.camera_stream.stop()
        main.camera_stream = main.CameraStream(mapped_video("ESP32_HTTP", "192.168.4.1"))

        bridge_state = {"fail_stop": False, "stop_count": 0, "move_count": 0}

        async def fake_esp32_api(req: httpx.Request) -> httpx.Response:
            if req.url.path == "/health":
                return httpx.Response(
                    200,
                    json={"protocol": 1, "network": "AP", "epoch": "12345678", "camera": True},
                )
            cmd = req.url.params.get("c", "")
            if cmd == "S":
                bridge_state["stop_count"] += 1
                if bridge_state["fail_stop"]:
                    raise httpx.ReadTimeout("simulated esp32 stop timeout")
            elif cmd in ("F", "B", "L", "R", "V"):
                bridge_state["move_count"] += 1
            replies = {
                "S": "OK:STOP",
                "Q": "DIST:28",
                "T": "LINE:00000",
                "H": "OK:HEARTBEAT",
                "C1": "OK:CAM",
                "F": "OK:MOVE:F",
            }
            return httpx.Response(
                200,
                text=replies.get(cmd, "OK:CAM"),
                headers={
                    "X-Rover-Seq": req.url.params.get("seq", "1"),
                    "X-Rover-Epoch": "abcdef01",
                },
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
                        with urlopen(url, timeout=0.5) as res:
                            assert res.status == 200
                        break
                    except OSError:
                        time.sleep(0.1)
                else:
                    raise RuntimeError("Service failed to start: " + url)

            with sync_playwright() as pw:
                browser = pw.chromium.launch(
                    channel="chrome",
                    headless=True,
                    proxy={"server": f"http://127.0.0.1:{proxy.port}", "bypass": "localhost,127.0.0.1"},
                )
                context = browser.new_context()
                page1 = context.new_page()
                cors_errors: list[str] = []
                page_errors: list[str] = []
                page1.on(
                    "console",
                    lambda m: cors_errors.append(m.text) if (m.type == "error" and "CORS" in m.text) else None,
                )
                page1.on("pageerror", lambda e: page_errors.append(str(e)))

                # --- 1. Connect, verify single origin connection, raw vs AI views, 2nd tab, hidden cleanup ---
                page1.goto("http://localhost:5500/cockpit", wait_until="domcontentloaded")
                page1.wait_for_function("document.querySelector('#roverLink').textContent.includes('ESP32_HTTP')")
                main._last_mjpeg_ts = 0.0
                page1.locator("#connectEspBtn").click()
                page1.wait_for_function("document.querySelector('#espStreamImg').naturalWidth === 640")
                assert main._last_mjpeg_ts == 0.0  # Raw ESP32-CAM view must NOT trigger HYBRID ER-2 preview timer!

                seq1 = main.camera_stream.frame_seq
                esp1 = sample_img(page1, "#espStreamImg")
                assert esp1["src"].startswith("http://127.0.0.1:8000/api/camera/raw")
                # Raw frame top bar is black (0,0,0), proving no AI HUD overlay is baked in
                assert max(esp1["topBar"]) < 25, esp1["topBar"]
                page1.wait_for_timeout(400)
                esp2 = sample_img(page1, "#espStreamImg")
                assert main.camera_stream.frame_seq > seq1
                assert esp1["pixel"] != esp2["pixel"], (esp1, esp2)
                assert esp2["pixel"][2] < 90  # Camera 1 has low B channel (~40)

                # Switch to Backend AI (:8000) -> raw img src cleaned up, AI HUD advances and bumps _last_mjpeg_ts
                page1.locator("[data-source=backend_ai]").click()
                page1.wait_for_function("document.querySelector('#aiStreamImg').naturalWidth === 640")
                assert page1.evaluate("document.querySelector('#espStreamImg').getAttribute('src') || ''") == ""
                ai1 = sample_img(page1, "#aiStreamImg")
                page1.wait_for_timeout(400)
                ai2 = sample_img(page1, "#aiStreamImg")
                assert ai1["pixel"] != ai2["pixel"]
                assert main._last_mjpeg_ts > 0.0

                # Switch to Mock -> BOTH stream img srcs cleared
                page1.locator("[data-source=mock]").click()
                page1.wait_for_timeout(200)
                assert page1.evaluate("document.querySelector('#espStreamImg').getAttribute('src') || ''") == ""
                assert page1.evaluate("document.querySelector('#aiStreamImg').getAttribute('src') || ''") == ""

                # Back to ESP32-CAM + open 2nd tab viewing simultaneously, then close 2nd tab
                page1.locator("[data-source=esp32]").click()
                page1.wait_for_function("document.querySelector('#espStreamImg').naturalWidth === 640")
                page2 = context.new_page()
                page2.goto("http://localhost:5500/cockpit", wait_until="domcontentloaded")
                page2.wait_for_function("document.querySelector('#frameSource').textContent.includes('LIVE')")
                page2.locator("[data-source=esp32]").click()
                page2.wait_for_function("document.querySelector('#espStreamImg').naturalWidth === 640")
                t2_a = sample_img(page2, "#espStreamImg")
                page2.wait_for_timeout(350)
                t2_b = sample_img(page2, "#espStreamImg")
                assert t2_a["pixel"] != t2_b["pixel"]
                page2.locator("[data-source=backend_ai]").click()
                page2.wait_for_function("document.querySelector('#aiStreamImg').naturalWidth === 640")
                page2.close()
                page1.wait_for_timeout(250)

                # Connect again on same IP -> still single origin connection
                page1.locator("#connectEspBtn").click()
                page1.wait_for_function("document.querySelector('#espStreamImg').naturalWidth === 640")
                r1 = sample_img(page1, "#espStreamImg")
                page1.wait_for_timeout(350)
                r2 = sample_img(page1, "#espStreamImg")
                assert r1["pixel"] != r2["pixel"]

                s1 = cam1.stats()
                assert s1["max_concurrent"] == 1, s1
                assert s1["duplicate_attempts"] == 0, s1
                assert s1["rejected_or_waited"] == 0, s1
                assert s1["by_caller"] == {"backend": 1}, s1
                assert proxy.browser_direct_rover_requests == []
                assert cors_errors == [], cors_errors

                # --- 2. Hard stream disconnect -> latched STOP, motion blocked, no synthetic masquerade, manual reconnect ---
                cam1.drop_stream = True
                wait_until(lambda: not main.camera_stream.fresh(), timeout=3.0)
                wait_until(lambda: main.robot_client.latched and main.fsm_controller.phase.value == "EMERGENCY_STOP", timeout=2.5)
                page1.wait_for_function("document.querySelector('#frameSource').textContent.includes('Mất kết nối')")
                assert "SIMULATOR" not in page1.locator("#frameSource").inner_text()
                assert page1.evaluate("document.querySelector('#espStreamImg').getAttribute('src') || ''") == ""
                # Raw endpoint refuses stale/synthetic frame with 503
                raw_code, _ = http_json("http://127.0.0.1:8000/api/camera/raw")
                assert raw_code == 503
                # Motion blocked by safety latch
                _, mv_res = http_json("http://127.0.0.1:8000/api/cmd", method="POST", body={"cmd": "F"})
                assert mv_res["ok"] is False and mv_res["entry"]["reply"] == "ERR:SAFETY"

                # Camera returns -> robot must NOT auto-reconnect or auto-resume
                cam1.drop_stream = False
                page1.wait_for_timeout(600)
                assert main.robot_client.latched is True
                assert main.fsm_controller.running is False

                # Explicit operator Connect legitimately reopens 1 fresh connection (0 duplicate contention)
                page1.locator("#connectEspBtn").click()
                page1.wait_for_function("document.querySelector('#espStreamImg').naturalWidth === 640")
                rec1 = sample_img(page1, "#espStreamImg")
                page1.wait_for_timeout(350)
                rec2 = sample_img(page1, "#espStreamImg")
                assert rec1["pixel"] != rec2["pixel"]
                s_after_drop = cam1.stats()
                assert s_after_drop["duplicate_attempts"] == 0, s_after_drop
                assert s_after_drop["max_concurrent"] == 1, s_after_drop
                assert s_after_drop["legit_opens"] == 2, s_after_drop

                # --- 3. Open TCP stream stalls (stops sending frames) + E-STOP with WS dropped while video stalled ---
                cam1.stalled = True
                wait_until(lambda: not main.camera_stream.fresh(), timeout=2.5)
                wait_until(lambda: main.robot_client.latched and main.fsm_controller.phase.value == "EMERGENCY_STOP", timeout=2.5)
                raw_code_stall, _ = http_json("http://127.0.0.1:8000/api/camera/raw")
                assert raw_code_stall == 503
                _, mv_stall = http_json("http://127.0.0.1:8000/api/cmd", method="POST", body={"cmd": "F"})
                assert mv_stall["ok"] is False

                # Drop WS only (HTTP :8000 stays live) while video is still stalled -> button + Space still E-STOP!
                p_ws = context.new_page()

                def break_ws_only(route):
                    uri = urlsplit(route.request.url)
                    if uri.port == 5500 and uri.path == "/config.js":
                        raw = (WEB_DIR / "config.js").read_text(encoding="utf-8")
                        return route.fulfill(
                            status=200,
                            content_type="application/javascript; charset=utf-8",
                            body=raw + "\nwindow.ECOROVER_CONFIG.BACKEND_AI_WS = 'ws://127.0.0.1:1/ws/telemetry';\n",
                        )
                    return route.continue_()

                p_ws.route("**/*", break_ws_only)
                p_ws.goto("http://localhost:5500/cockpit", wait_until="domcontentloaded")
                p_ws.wait_for_timeout(350)
                assert "warn" in p_ws.locator("#aiBackendStatusPill").get_attribute("class")
                stops_before = bridge_state["stop_count"]
                p_ws.locator(".key-btn[data-cmd=S]").click()
                p_ws.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'ack_hardware'")
                p_ws.keyboard.press("Space")
                p_ws.wait_for_timeout(250)
                assert bridge_state["stop_count"] >= stops_before + 2
                # Bridge STOP fails while video stalled & WS down -> UI warns unconfirmed (never says stopped)
                bridge_state["fail_stop"] = True
                p_ws.locator(".key-btn[data-cmd=S]").click()
                p_ws.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'unconfirmed'")
                assert p_ws.locator("#driveStateBadge").inner_text() == "CHƯA XÁC NHẬN DỪNG!"
                bridge_state["fail_stop"] = False
                p_ws.close()

                # Un-stall camera -> still latched (no auto-resume), manual Connect recovers cleanly
                cam1.stalled = False
                page1.wait_for_timeout(500)
                assert main.robot_client.latched is True
                page1.locator("#connectEspBtn").click()
                page1.wait_for_function("document.querySelector('#espStreamImg').naturalWidth === 640")
                assert cam1.stats()["duplicate_attempts"] == 0

                # --- 4. Switch fake IP (192.168.4.1 -> 192.168.4.2): old IP1 frame never treated as fresh for IP2 ---
                cam2.stalled = True
                page1.locator("#espIpInput").fill("192.168.4.2")
                page1.locator("#connectEspBtn").click()
                wait_until(lambda: not main.camera_stream.fresh(), timeout=5.0)
                wait_until(lambda: not main._connection_lock.locked(), timeout=8.0)
                page1.wait_for_timeout(200)
                assert main.robot_client.connected is False
                assert page1.evaluate("document.querySelector('#espStreamImg').getAttribute('src') || ''") == ""
                assert cam1.stats()["active_clients"] == 0

                # Now make cam2 live -> Connect succeeds, displays cam2 blue signature (B > 170) advancing
                cam2.stalled = False
                page1.locator("#espIpInput").fill("192.168.4.2")
                page1.locator("#connectEspBtn").click()
                page1.wait_for_function("document.querySelector('#espStreamImg').naturalWidth === 640")
                c2_a = sample_img(page1, "#espStreamImg")
                page1.wait_for_timeout(350)
                c2_b = sample_img(page1, "#espStreamImg")
                assert c2_a["pixel"] != c2_b["pixel"]
                assert c2_b["pixel"][2] > 170, c2_b["pixel"]  # Camera 2 blue signature (~220)
                assert cam1.stats()["active_clients"] == 0
                assert cam2.stats()["max_concurrent"] == 1
                assert cam2.stats()["duplicate_attempts"] == 0

                # --- 5. Public page fake origin guard: zero local robot video loads or probes ---
                pub = browser.new_page()
                pub_robot_attempts: list[str] = []
                pub_errors: list[str] = []
                pub.on("pageerror", lambda e: pub_errors.append(str(e)))

                def pub_intercept(route):
                    uri = urlsplit(route.request.url)
                    if (uri.hostname in ("127.0.0.1", "localhost") and uri.port == 8000) or uri.hostname in (
                        "192.168.4.1",
                        "192.168.4.2",
                    ):
                        pub_robot_attempts.append(route.request.url)
                        return route.abort("blockedbyclient")
                    if uri.hostname == "ecoroverai.netlify.app":
                        rel = "/cockpit.html" if uri.path in ("/cockpit", "/cockpit/") else uri.path
                        fp = (WEB_DIR / rel.lstrip("/")).resolve()
                        if fp.is_file() and fp.is_relative_to(WEB_DIR.resolve()):
                            return route.fulfill(
                                status=200,
                                content_type=MIME.get(fp.suffix, "application/octet-stream"),
                                body=fp.read_bytes(),
                            )
                    return route.abort()

                pub.route("**/*", pub_intercept)
                assert pub.goto("https://ecoroverai.netlify.app/cockpit", wait_until="domcontentloaded").status == 200
                pub.wait_for_timeout(200)
                pub.locator("[data-source=esp32]").click()
                pub.locator("[data-source=backend_ai]").click()
                pub.wait_for_timeout(250)
                assert "Trang công khai" in pub.locator("#cloudToast").inner_text()
                pub.evaluate("window.ECOROVER_I18N.setLang('en')")
                pub.locator("[data-source=backend_ai]").click()
                assert "Public pages" in pub.locator("#cloudToast").inner_text()
                assert pub_robot_attempts == [], pub_robot_attempts
                assert pub_errors == [], pub_errors
                pub.close()

                # Direct backend CORS/Origin check for public origin
                for path in ("/api/camera/raw", "/video_feed"):
                    code_pub, _ = http_json(f"http://127.0.0.1:8000{path}", origin="https://ecoroverai.netlify.app")
                    assert code_pub == 403

                assert page_errors == [], page_errors
                browser.close()
        finally:
            server.should_exit = True
            main.camera_stream.stop()
            main.camera_stream.join(2.0)
            web_proc.terminate()
            web_proc.wait(timeout=10)
            proxy.stop()
            cam1.stop()
            cam2.stop()


if __name__ == "__main__":
    run_suite()
    print(
        "PASS: ESP32_HTTP single-owner MJPEG camera sharing (0 duplicates, raw vs AI views, "
        "multi-tab, hard drop & stall safety, E-STOP under stall+WS loss, IP switch, public origin guard)"
    )
