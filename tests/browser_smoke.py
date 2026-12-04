"""Optional offline UI regression. Run with backend deps, Playwright and Chrome installed."""

import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import urlopen

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
BASE = "http://localhost:5500"


def check():
    for port in (5500, 8000):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", port))
    with tempfile.TemporaryDirectory() as tmp:
        env = {
            **os.environ,
            "ECOROVER_FORCE_SYNTHETIC_CAM": "1",
            "ROBOT_MODE": "SIMULATOR",
            "WORKER_URL": "",
            "FIREBASE_ID_TOKEN": "",
            "FIREBASE_ID_TOKEN_FILE": "",
            "YOLO_MODEL_PATH": str(Path(tmp) / "absent.pt"),
            "OUTBOX_PATH": str(Path(tmp) / "out.sqlite3"),
        }
        processes = []
        try:
            for cmd, cwd in [
                (["node", "dev-server.mjs"], "frontend_web"),
                (
                    [sys.executable, "-m", "uvicorn", "main:app", "--port", "8000"],
                    "backend_ai",
                ),
            ]:
                processes.append(
                    subprocess.Popen(
                        cmd,
                        cwd=ROOT / cwd,
                        env=env,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                )
            for url in (BASE + "/cockpit", "http://127.0.0.1:8000/api/status"):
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
                page = browser.new_page()
                errors = []
                page.on("pageerror", lambda exc: errors.append(str(exc)))

                def intercept(route):
                    uri = urlsplit(route.request.url)
                    if uri.hostname in ("127.0.0.1", "localhost") and uri.port in (
                        8000,
                        5500,
                    ):
                        return route.continue_()
                    if uri.port == 8787 and uri.hostname in ("localhost", "127.0.0.1"):
                        return route.fulfill(
                            json={
                                "ok": True,
                                "summary": {},
                                "recent_logs": [],
                                "features": ["google-auth-jwt"],
                            },
                            headers={"Access-Control-Allow-Origin": "*"},
                        )
                    return route.abort()

                page.route("**/*", intercept)
                for route in ("/", "/features", "/admin", "/live", "/cockpit"):
                    assert page.goto(BASE + route).status == 200
                    assert page.locator("body").is_visible()
                page.wait_for_function(
                    "document.querySelector('#roverLink').textContent.includes('SIMULATOR')"
                )
                assert page.locator("#toggleLiveSessionBtn").is_disabled()
                assert page.locator("#syncQueue").inner_text() == "0"
                assert "—" in page.locator("#aiQuotaBadge").inner_text()
                assert page.locator("#quotaState").inner_text() == "—"
                page.locator("[data-source=backend_ai]").click()
                page.locator(".key-btn[data-cmd=G]").click()
                page.wait_for_function(
                    "document.querySelector('#uartLogBox').textContent.includes('DONE:GRAB')"
                )
                page.locator(".key-btn[data-cmd=S]").click()
                page.wait_for_function(
                    "document.querySelector('#uartLogBox').textContent.includes('OK:STOP')"
                )
                page.set_viewport_size({"width": 390, "height": 844})
                assert page.locator("#lineState").is_visible()
                assert not errors, errors
                browser.close()
        finally:
            for proc in processes:
                proc.terminate()
            for proc in processes:
                proc.wait(timeout=15)


if __name__ == "__main__":
    check()
    print(
        "PASS: five routes, telemetry, unknown quota, simulator UART and emergency STOP"
    )
