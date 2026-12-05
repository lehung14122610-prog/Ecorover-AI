"""Offline browser regression suite for Cockpit emergency stop under WebSocket loss."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit
from urllib.request import urlopen

import httpx
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend_ai"))
from robot_client import RobotClient

WEB_DIR = ROOT / "frontend_web"
MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
}


class FakeRoverBackend:
    """Controllable local fake backend using real RobotClient(ESP32_HTTP / SIMULATOR)."""

    def __init__(self) -> None:
        self.ws_allow = True
        self.hold_action_sec = 0.0
        self.estop_plan: list[dict] = []
        self.counts = {"http_estop": 0, "http_cmd": [], "esp_cmds": [], "auto_hunt": 0, "connect": 0}
        self.mode = "ESP32_HTTP"
        self.running = False
        self.phase = "IDLE"
        self.robot = self._make_robot("ESP32_HTTP")
        self.app = self._build_app()

    def _make_robot(self, mode: str) -> RobotClient:
        if mode == "SIMULATOR":
            r = RobotClient("SIMULATOR")
            r.latched = False
            r.drive_state = "F"
            return r

        async def esp_transport(req: httpx.Request) -> httpx.Response:
            cmd = req.url.params.get("c", "")
            self.counts["esp_cmds"].append(cmd)
            if cmd in ("G", "D") and self.hold_action_sec > 0:
                await asyncio.sleep(self.hold_action_sec)
            replies = {
                "S": "OK:STOP",
                "F": "OK:MOVE:F",
                "B": "OK:MOVE:B",
                "L": "OK:MOVE:L",
                "R": "OK:MOVE:R",
                "G": "DONE:GRAB",
                "D": "DONE:DROP",
                "Q": "DIST:28",
                "T": "LINE:00000",
                "H": "OK:HEARTBEAT",
            }
            return httpx.Response(
                200,
                text=replies.get(cmd, "OK:CAM"),
                headers={
                    "X-Rover-Seq": req.url.params.get("seq", "1"),
                    "X-Rover-Epoch": "abcdef01",
                },
            )

        r = RobotClient("ESP32_HTTP", esp32_ip="192.168.4.1", transport=httpx.MockTransport(esp_transport))
        r.camera_ready = lambda: True
        r.connected = True
        r.latched = False
        r.drive_state = "F"
        r.line = "00000"
        r.distance_cm = 28.0
        r.line_ts = r.distance_ts = r.last_ack_at = time.monotonic()
        r.epoch = "12345678"
        return r

    def reset(self, *, mode: str = "ESP32_HTTP", ws_allow: bool = True, hold_action_sec: float = 0.0) -> None:
        self.mode = mode
        self.ws_allow = ws_allow
        self.hold_action_sec = hold_action_sec
        self.estop_plan = []
        self.running = False
        self.phase = "IDLE"
        self.counts = {"http_estop": 0, "http_cmd": [], "esp_cmds": [], "auto_hunt": 0, "connect": 0}
        self.robot = self._make_robot(mode)

    def payload(self) -> dict:
        return {
            "ok": True,
            "robot": self.robot.get_state(),
            "fsm": {
                "running": self.running,
                "active_engine": "OFFLINE_YOLO",
                "phase": self.phase,
                "live_session": {"active": False, "status": "IDLE"},
            },
            "ai_quota": {"calls_used": None, "max_calls": 200, "status": "UNKNOWN"},
            "camera": {
                "source": "http://192.168.4.1:81/stream" if self.mode == "ESP32_HTTP" else "0",
                "fresh": True,
                "using_synthetic": self.mode != "ESP32_HTTP",
            },
            "local_vision": {"yolo_status": "READY", "yolo_fps": 30.0, "device": "CPU"},
            "ai_events": [],
            "sync_queue": 0,
        }

    def _build_app(self) -> FastAPI:
        app = FastAPI()
        app.add_middleware(
            CORSMiddleware,
            allow_origins=["http://localhost:5500", "http://127.0.0.1:5500"],
            allow_methods=["*"],
            allow_headers=["*"],
        )

        @app.get("/api/status")
        async def api_status():
            return self.payload()

        @app.post("/api/cmd")
        async def api_cmd(body: dict):
            cmd = str(body.get("cmd", "")).strip().upper()
            self.counts["http_cmd"].append(cmd)
            if cmd == "S":
                entry = await self.robot.emergency_stop()
                return {
                    "ok": entry["ok"],
                    "mode": self.robot.mode,
                    "entry": entry,
                    "robot": self.robot.get_state(),
                }
            entry = await self.robot.send_command(cmd)
            return {"ok": entry["ok"], "entry": entry, "robot": self.robot.get_state()}

        @app.post("/api/auto-hunt")
        async def api_auto_hunt(body: dict):
            self.counts["auto_hunt"] += 1
            self.running = bool(body.get("enable"))
            return {"ok": True, "fsm": self.payload()["fsm"]}

        @app.post("/api/robot/connect")
        async def api_connect(_body: dict):
            self.counts["connect"] += 1
            return {"ok": True, "robot": self.robot.get_state()}

        @app.post("/api/emergency-stop")
        async def api_estop():
            self.counts["http_estop"] += 1
            step = self.estop_plan.pop(0) if self.estop_plan else None
            if step:
                if step.get("delay"):
                    await asyncio.sleep(float(step["delay"]))
                if step.get("status", 200) != 200:
                    return JSONResponse(step.get("body", {"ok": False}), status_code=int(step["status"]))
                if "body" in step:
                    return step["body"]
            self.running = False
            self.phase = "EMERGENCY_STOP"
            entry = await self.robot.emergency_stop()
            return {
                "ok": entry["ok"],
                "phase": self.phase,
                "running": False,
                "mode": self.robot.mode,
                "robot_reply": entry["reply"],
                "entry": entry,
                "robot": self.robot.get_state(),
                "timestamp": time.time(),
            }

        @app.websocket("/ws/telemetry")
        async def ws_telemetry(ws: WebSocket):
            if not self.ws_allow:
                await ws.close(code=1013)
                return
            await ws.accept()
            try:
                while self.ws_allow:
                    await ws.send_json(self.payload())
                    await asyncio.sleep(0.1)
                await ws.close(code=1011)
            except (WebSocketDisconnect, Exception):
                pass

        return app


def run_suite() -> None:
    for port in (5500, 8000):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", port))

    backend = FakeRoverBackend()
    web_env = {**os.environ, "WORKER_URL": "", "FIREBASE_WEB_CONFIG_FILE": ""}
    web_proc = subprocess.Popen(
        ["node", "dev-server.mjs"],
        cwd=WEB_DIR,
        env=web_env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    server = uvicorn.Server(uvicorn.Config(backend.app, host="127.0.0.1", port=8000, log_level="warning"))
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
            browser = pw.chromium.launch(channel="chrome", headless=True)

            def open_local_page(*, estop_timeout_ms: int | None = None, abort_estop: bool = False):
                page = browser.new_page()
                errors: list[str] = []
                page.on("pageerror", lambda exc: errors.append(str(exc)))

                def intercept(route):
                    uri = urlsplit(route.request.url)
                    if uri.hostname in ("127.0.0.1", "localhost") and uri.port in (5500, 8000):
                        if abort_estop and uri.port == 8000 and uri.path == "/api/emergency-stop":
                            return route.abort("connectionrefused")
                        if estop_timeout_ms is not None and uri.port == 5500 and uri.path == "/config.js":
                            raw = (WEB_DIR / "config.js").read_text(encoding="utf-8")
                            return route.fulfill(
                                status=200,
                                content_type="application/javascript; charset=utf-8",
                                body=raw + f"\nwindow.ECOROVER_CONFIG.ESTOP_TIMEOUT_MS = {estop_timeout_ms};\n",
                            )
                        return route.continue_()
                    return route.abort()

                page.route("**/*", intercept)
                assert page.goto("http://localhost:5500/cockpit", wait_until="domcontentloaded").status == 200
                return page, errors

            # 1. Never received telemetry (WS blocked from start), default mock tab -> button + Space reach ESP32_HTTP
            backend.reset(mode="ESP32_HTTP", ws_allow=False)
            p, errs = open_local_page()
            p.wait_for_timeout(300)
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'ack_hardware'")
            banner_vi = p.locator("#estopStatusBanner").inner_text()
            assert "ESP32_HTTP" in banner_vi and "không đo được bánh xe" in banner_vi
            assert p.locator("#driveStateBadge").inner_text() == "ĐÃ NHẬN ACK PHANH (S)"
            # Verify bilingual EN switch
            p.evaluate("window.ECOROVER_I18N.setLang('en')")
            assert "cannot verify physical wheel stop" in p.locator("#estopStatusBanner").inner_text()
            assert p.locator("#driveStateBadge").inner_text() == "STOP ACK RECEIVED (S)"
            p.evaluate("window.ECOROVER_I18N.setLang('vi')")
            # Space also fires immediately
            p.keyboard.press("Space")
            p.wait_for_timeout(200)
            assert backend.counts["http_estop"] == 2
            assert backend.counts["esp_cmds"].count("S") == 2
            assert not errs, errs
            p.close()

            # 2. Connected once to ESP32_HTTP, viewing mock tab, WS drops -> F stays mock-only, S & Space hit backend
            backend.reset(mode="ESP32_HTTP", ws_allow=True)
            p, errs = open_local_page()
            p.wait_for_function("document.querySelector('#roverLink').textContent.includes('ESP32_HTTP')")
            backend.ws_allow = False
            p.wait_for_function("document.querySelector('#aiBackendStatusPill').className.includes('warn')")
            p.locator(".key-btn[data-cmd=F]").click()
            p.wait_for_timeout(150)
            assert backend.counts["http_cmd"] == []  # Mock canvas drive never posts /api/cmd
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'ack_hardware'")
            p.keyboard.press("Space")
            p.wait_for_timeout(200)
            assert backend.counts["http_estop"] == 2
            assert backend.counts["esp_cmds"].count("S") == 2
            assert not errs, errs
            p.close()

            # 3. Mid grab (G) and mid drop (D) + pending sliderTimer when WS drops -> preempted & slider cancelled
            for action_cmd, trigger_kind in (("G", "button"), ("D", "space")):
                backend.reset(mode="ESP32_HTTP", ws_allow=True, hold_action_sec=0.55)
                p, errs = open_local_page()
                p.wait_for_function("document.querySelector('#roverLink').textContent.includes('ESP32_HTTP')")
                p.locator("[data-source=backend_ai]").click()
                p.wait_for_timeout(150)
                p.locator(f".key-btn[data-cmd={action_cmd}]").click()
                p.wait_for_timeout(120)
                backend.ws_allow = False
                p.wait_for_function("document.querySelector('#aiBackendStatusPill').className.includes('warn')")
                # Arm 90ms sliderTimer then immediately slam E-STOP before 90ms elapses
                p.evaluate(
                    "const s=document.getElementById('camAngleSlider'); s.value='125'; s.dispatchEvent(new Event('input'));"
                )
                if trigger_kind == "button":
                    p.locator(".key-btn[data-cmd=S]").click()
                else:
                    p.keyboard.press("Space")
                p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'ack_hardware'")
                p.wait_for_timeout(650)
                assert backend.counts["http_estop"] == 1
                assert backend.counts["http_cmd"] == [action_cmd], backend.counts["http_cmd"]
                assert backend.counts["esp_cmds"] == [action_cmd, "S"], backend.counts["esp_cmds"]
                assert "P125" not in p.locator("#uartLogBox").inner_text()
                assert p.locator("#estopStatusBanner").get_attribute("data-estop-state") == "ack_hardware"
                assert not errs, errs
                p.close()

            # 4. Previously connected ESP32_HTTP (backend_ai tab), WS drops -> motion blocked, E-STOP succeeds
            backend.reset(mode="ESP32_HTTP", ws_allow=True)
            p, errs = open_local_page()
            p.wait_for_function("document.querySelector('#roverLink').textContent.includes('ESP32_HTTP')")
            p.locator("[data-source=backend_ai]").click()
            p.wait_for_timeout(150)
            backend.ws_allow = False
            p.wait_for_function("document.querySelector('#aiBackendStatusPill').className.includes('warn')")
            assert p.locator("#driveStateBadge").inner_text() == "CHƯA RÕ TRẠNG THÁI"
            for mv in ("F", "B", "L", "R", "G", "D"):
                p.locator(f".key-btn[data-cmd={mv}]").click()
            p.wait_for_timeout(150)
            assert backend.counts["http_cmd"] == []  # Motion strictly blocked while WS status lost
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'ack_hardware'")
            p.keyboard.press("Space")
            p.wait_for_timeout(200)
            assert backend.counts["http_estop"] == 2
            assert backend.counts["esp_cmds"] == ["S", "S"]
            assert not errs, errs
            p.close()

            # 5. Four states: sending, ack_hardware, simulator_only, and all unconfirmed failure causes
            # 5a: Sending -> ack_hardware
            backend.reset(mode="ESP32_HTTP", ws_allow=False)
            backend.estop_plan = [{"delay": 0.35}]
            p, errs = open_local_page()
            p.wait_for_timeout(200)
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'sending'")
            assert p.locator("#driveStateBadge").inner_text() == "ĐANG GỬI PHANH..."
            assert "sending" in p.locator("#commandState").inner_text()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'ack_hardware'")
            assert not errs, errs
            p.close()

            # 5b: Simulator-only stop
            backend.reset(mode="SIMULATOR", ws_allow=False)
            p, errs = open_local_page()
            p.wait_for_timeout(200)
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'simulator_only'")
            assert p.locator("#driveStateBadge").inner_text() == "CHỈ DỪNG MÔ PHỎNG (S)"
            assert "SIMULATOR" in p.locator("#estopStatusBanner").inner_text()
            assert "OK:STOP" in p.locator("#uartLogBox").inner_text()
            assert not errs, errs
            p.close()

            # 5c: Unconfirmed — timeout, HTTP 500, wrong reply, failed reply, unknown source
            backend.reset(mode="ESP32_HTTP", ws_allow=False)
            backend.estop_plan = [
                {"delay": 0.5},  # triggers 180ms frontend timeout
                {"status": 500, "body": {"ok": False, "detail": "boom"}},
                {"status": 200, "body": {"ok": True, "mode": "ESP32_HTTP", "robot_reply": "DONE:GRAB"}},
                {"status": 200, "body": {"ok": False, "mode": "ESP32_HTTP", "robot_reply": "ERR:LINK"}},
                {"status": 200, "body": {"ok": True, "robot_reply": "OK:STOP"}},  # unknown source!
            ]
            p, errs = open_local_page(estop_timeout_ms=180)
            p.wait_for_timeout(200)
            for expected_fragment in ("hết thời gian chờ HTTP", "HTTP 500", "DONE:GRAB", "ERR:LINK", "chưa biết nguồn xác nhận"):
                p.locator(".key-btn[data-cmd=S]").click()
                p.wait_for_function(
                    f"document.querySelector('#estopStatusBanner').dataset.estopState === 'unconfirmed' "
                    f"&& document.querySelector('#estopStatusBanner').textContent.includes({expected_fragment!r})"
                )
                txt = p.locator("#estopStatusBanner").inner_text()
                assert "dừng vật lý" in txt or "ngắt nguồn vật lý" in txt
                assert p.locator("#driveStateBadge").inner_text() == "CHƯA XÁC NHẬN DỪNG!"
                p.wait_for_timeout(380 if expected_fragment == "hết thời gian chờ HTTP" else 80)
            # Check EN wording on unconfirmed warning
            p.evaluate("window.ECOROVER_I18N.setLang('en')")
            assert "physical kill switch" in p.locator("#estopStatusBanner").inner_text()
            assert p.locator("#driveStateBadge").inner_text() == "STOP UNCONFIRMED!"
            p.evaluate("window.ECOROVER_I18N.setLang('vi')")
            assert not errs, errs
            p.close()

            # 5d: Unconfirmed — HTTP connection refused / unreachable
            backend.reset(mode="ESP32_HTTP", ws_allow=False)
            p, errs = open_local_page(abort_estop=True)
            p.wait_for_timeout(200)
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'unconfirmed'")
            assert "Backend :8000" in p.locator("#estopStatusBanner").inner_text()
            assert p.locator("#driveStateBadge").inner_text() == "CHƯA XÁC NHẬN DỪNG!"
            assert not errs, errs
            p.close()

            # 6. Repeated clicks & out-of-order late responses
            # 6a: Slow failure (click 1) followed by fast valid ACK (click 2) -> stays ack_hardware
            backend.reset(mode="ESP32_HTTP", ws_allow=False)
            backend.estop_plan = [
                {"delay": 0.45, "status": 500, "body": {"ok": False}},
                {"delay": 0.05},  # normal ESP32_HTTP OK:STOP
            ]
            p, errs = open_local_page()
            p.wait_for_timeout(200)
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_timeout(70)
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'ack_hardware'")
            p.wait_for_timeout(550)
            assert p.locator("#estopStatusBanner").get_attribute("data-estop-state") == "ack_hardware"
            assert backend.counts["http_estop"] == 2
            assert not errs, errs
            p.close()

            # 6b: Slow valid ACK (click 1) followed by fast HTTP 500 (click 2) -> stays unconfirmed
            backend.reset(mode="ESP32_HTTP", ws_allow=False)
            backend.estop_plan = [
                {"delay": 0.45},
                {"delay": 0.05, "status": 500, "body": {"ok": False}},
            ]
            p, errs = open_local_page()
            p.wait_for_timeout(200)
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_timeout(70)
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'unconfirmed'")
            p.wait_for_timeout(550)
            assert p.locator("#estopStatusBanner").get_attribute("data-estop-state") == "unconfirmed"
            assert not errs, errs
            p.close()

            # 7. WebSocket reconnect after E-STOP does NOT auto-resume movement/autonomy and preserves unconfirmed/UNKNOWN
            backend.reset(mode="ESP32_HTTP", ws_allow=True)
            p, errs = open_local_page()
            p.wait_for_function("document.querySelector('#roverLink').textContent.includes('ESP32_HTTP')")
            p.locator("[data-source=backend_ai]").click()
            p.wait_for_timeout(150)
            backend.ws_allow = False
            p.wait_for_function("document.querySelector('#aiBackendStatusPill').className.includes('warn')")
            backend.robot.drive_state = "UNKNOWN"
            backend.robot.latched = True
            backend.estop_plan = [{"status": 200, "body": {"ok": False, "mode": "ESP32_HTTP", "robot_reply": "ERR:LINK"}}]
            p.locator(".key-btn[data-cmd=S]").click()
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'unconfirmed'")
            # Re-enable WS and wait for automatic reconnect (4s reconnect timer -> wait up to 6s)
            backend.ws_allow = True
            p.wait_for_function(
                "!document.querySelector('#aiBackendStatusPill').className.includes('warn')",
                timeout=7000,
            )
            p.wait_for_timeout(350)
            assert backend.counts["http_cmd"] == []
            assert backend.counts["auto_hunt"] == 0
            assert not backend.running
            assert p.locator("#estopStatusBanner").get_attribute("data-estop-state") == "unconfirmed"
            assert p.locator("#driveStateBadge").inner_text() == "CHƯA XÁC NHẬN DỪNG!"
            assert not errs, errs
            p.close()

            # 7b. Even without prior E-STOP click, drive_state=UNKNOWN renders CHƯA RÕ TRẠNG THÁI (never ĐANG DỪNG)
            backend.reset(mode="ESP32_HTTP", ws_allow=True)
            backend.robot.drive_state = "UNKNOWN"
            backend.robot.latched = True
            p, errs = open_local_page()
            p.wait_for_function("document.querySelector('#roverLink').textContent.includes('ESP32_HTTP')")
            p.locator("[data-source=backend_ai]").click()
            p.wait_for_timeout(250)
            assert p.locator("#driveStateBadge").inner_text() == "CHƯA RÕ TRẠNG THÁI"
            p.evaluate("window.ECOROVER_I18N.setLang('en')")
            assert p.locator("#driveStateBadge").inner_text() == "STATE UNKNOWN"
            p.evaluate("window.ECOROVER_I18N.setLang('vi')")
            assert not errs, errs
            p.close()

            # 8. Text input preserves Space typing, while range slider still allows Space E-STOP
            backend.reset(mode="ESP32_HTTP", ws_allow=False)
            p, errs = open_local_page()
            p.wait_for_timeout(200)
            for sel in ("#aiPromptInput", "#sessionTitleInput", "#espIpInput"):
                p.locator(sel).click()
                p.keyboard.type("a b c")
                assert p.locator(sel).input_value() == "a b c"
            assert backend.counts["http_estop"] == 0
            p.locator("#camAngleSlider").focus()
            p.keyboard.press("Space")
            p.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'ack_hardware'")
            assert backend.counts["http_estop"] == 1
            assert not errs, errs
            p.close()

            # 9. Public (non-localhost) hosted page CANNOT control local rover; preserves mock canvas & cloud RBAC
            backend.reset(mode="ESP32_HTTP", ws_allow=True)
            pub = browser.new_page()
            pub_errors: list[str] = []
            pub_local_attempts: list[str] = []
            pub.on("pageerror", lambda exc: pub_errors.append(str(exc)))

            def public_intercept(route):
                uri = urlsplit(route.request.url)
                if uri.hostname in ("127.0.0.1", "localhost"):
                    pub_local_attempts.append(route.request.url)
                    return route.abort("blockedbyclient")
                if uri.hostname == "ecoroverai.netlify.app":
                    rel = "/cockpit.html" if uri.path in ("/cockpit", "/cockpit/") else uri.path
                    fpath = (WEB_DIR / rel.lstrip("/")).resolve()
                    if fpath.is_file() and fpath.is_relative_to(WEB_DIR.resolve()):
                        return route.fulfill(
                            status=200,
                            content_type=MIME.get(fpath.suffix, "application/octet-stream"),
                            body=fpath.read_bytes(),
                        )
                return route.abort()

            pub.route("**/*", public_intercept)
            assert pub.goto("https://ecoroverai.netlify.app/cockpit", wait_until="domcontentloaded").status == 200
            pub.wait_for_timeout(300)
            # Mock canvas E-STOP on public page stays simulator-only and never hits 127.0.0.1
            pub.locator(".key-btn[data-cmd=S]").click()
            pub.wait_for_function("document.querySelector('#estopStatusBanner').dataset.estopState === 'simulator_only'")
            assert "trang công khai" in pub.locator("#estopStatusBanner").inner_text()
            # Non-mock tab controls + connect + auto-hunt blocked on public page
            pub.locator("[data-source=backend_ai]").click()
            pub.locator(".key-btn[data-cmd=F]").click()
            pub.locator(".key-btn[data-cmd=S]").click()
            pub.locator("#connectEspBtn").click()
            pub.locator("#toggleAutoHuntBtn").click()
            pub.wait_for_timeout(250)
            # Cloud RBAC still rejects unauthenticated session creation
            pub.locator("#newSessionBtn").click()
            pub.wait_for_timeout(150)
            assert "được cấp quyền" in pub.locator("#cloudToast").inner_text()
            # Zero robot-backend (:8000) control/WS requests allowed from a public page
            control_attempts = [
                u for u in pub_local_attempts if ":8000" in u and ("/api/" in u or "/ws/" in u)
            ]
            assert control_attempts == [], control_attempts
            assert backend.counts["http_estop"] == 0
            assert backend.counts["http_cmd"] == []
            assert backend.counts["connect"] == 0
            assert backend.counts["auto_hunt"] == 0
            assert not pub_errors, pub_errors
            pub.close()

            browser.close()
    finally:
        server.should_exit = True
        web_proc.terminate()
        web_proc.wait(timeout=10)


if __name__ == "__main__":
    run_suite()
    print(
        "PASS: cockpit emergency stop (WS loss, mock/ESP32_HTTP, grab/drop/slider preemption, "
        "4 confirmation states, VI/EN, late/repeat responses, reconnect, text inputs, public-page guard)"
    )
