"""Windows member launcher; foreground coordinator owns its child processes."""

import argparse
from contextlib import ExitStack
from pathlib import Path
import os
import shutil
import subprocess
import sys
import time
from urllib.request import urlopen
import webbrowser

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend_ai"


def healthy(url):
    try:
        with urlopen(url, timeout=0.5) as response:
            return response.status == 200
    except OSError:
        return False


def start(stack, cmd, cwd, url):
    if healthy(url):
        return
    proc = subprocess.Popen(cmd, cwd=cwd)

    def shutdown():
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=10)

    stack.callback(shutdown)
    for _ in range(100):
        if proc.poll() is not None:
            break
        if healthy(url):
            return
        time.sleep(0.2)
    raise SystemExit("Service failed health check: " + url)


def main():
    args = argparse.ArgumentParser()
    args.add_argument("mode", choices=["ai", "web"])
    args.add_argument("--smoke", action="store_true", help="verify routes and exit")
    opts = args.parse_args()
    node = shutil.which("node")
    if not node:
        raise SystemExit("Install Node.js to serve the cockpit")
    with ExitStack() as stack:
        if opts.mode == "ai":
            if sys.version_info < (3, 11):
                raise SystemExit("Python 3.11+ required")
            python = (
                BACKEND
                / ".venv"
                / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
            )
            if not python.exists():
                subprocess.run(
                    [sys.executable, "-m", "venv", str(BACKEND / ".venv")], check=True
                )
            subprocess.run([python, BACKEND / "sync_env.py"], check=True)
            if subprocess.run(
                [python, "-c", "import dotenv"], capture_output=True
            ).returncode:
                subprocess.run(
                    [python, "-m", "pip", "install", "python-dotenv>=1.0.1"], check=True
                )
            subprocess.run([python, BACKEND / "fetch_model.py"], check=True)
            imports = "import fastapi, uvicorn, cv2, numpy, dotenv, httpx, ultralytics, openvino"
            if subprocess.run([python, "-c", imports], capture_output=True).returncode:
                subprocess.run(
                    [
                        python,
                        "-m",
                        "pip",
                        "install",
                        "-r",
                        BACKEND / "requirements.txt",
                    ],
                    check=True,
                )
            start(
                stack, [python, "main.py"], BACKEND, "http://127.0.0.1:8000/api/status"
            )
        start(
            stack,
            [node, "dev-server.mjs"],
            ROOT / "frontend_web",
            "http://localhost:5500/cockpit",
        )
        for route in ("/", "/cockpit", "/admin", "/live", "/features"):
            if not healthy("http://localhost:5500" + route):
                raise SystemExit("Missing route " + route)
        print("EcoRover ready at http://localhost:5500/cockpit", flush=True)
        if not opts.smoke:
            webbrowser.open("http://localhost:5500/cockpit")
            try:
                while True:
                    time.sleep(1)
            except KeyboardInterrupt:
                pass


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        raise SystemExit(exc.returncode) from None
