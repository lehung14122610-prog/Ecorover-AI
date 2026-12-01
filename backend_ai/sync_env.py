"""
Tự động tạo/đồng bộ backend_ai/.env từ cloudflare_worker/.dev.vars và frontend_web/config.js.
Đảm bảo không bao giờ commit khóa bí mật lên Git (.env đã nằm trong .gitignore).
"""
from __future__ import annotations

import os
import re
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
ROOT_DIR = BASE_DIR.parent


def read_gemini_key(env_path: Path) -> str:
    env_key = os.getenv("GEMINI_API_KEY", "").strip()
    if env_key:
        return env_key
    if env_path.exists():
        text = env_path.read_text(encoding="utf-8")
        m = re.search(r'^GEMINI_API_KEY="?([^"\r\n]+)"?$', text, re.MULTILINE)
        if m:
            return m.group(1).strip()
    return ""


def read_ecorover_secret() -> str:
    dev_vars_path = ROOT_DIR / "cloudflare_worker" / ".dev.vars"
    if dev_vars_path.exists():
        text = dev_vars_path.read_text(encoding="utf-8")
        m = re.search(r'^ECOROVER_SECRET="?([a-fA-F0-9]{32})"?$', text, re.MULTILINE)
        if m:
            return m.group(1)
    return ""


def read_cloud_worker_url() -> str:
    cfg_path = ROOT_DIR / "frontend_web" / "config.js"
    if cfg_path.exists():
        text = cfg_path.read_text(encoding="utf-8")
        m = re.search(r"WORKER_URL:\s*['\"]([^'\"]+)['\"]", text)
        if m:
            return m.group(1).strip()
    return "https://ecorover-ai-api.lehung14122610.workers.dev"


def sync_env_file(overwrite: bool = True) -> Path:
    env_path = BASE_DIR / ".env"
    if env_path.exists() and not overwrite:
        return env_path

    gemini_key = read_gemini_key(env_path)
    secret = read_ecorover_secret()
    cloud_worker_url = read_cloud_worker_url()

    lines = [
        "# EcoRover AI — Cấu hình Backend AI (Tự động đồng bộ, KHÔNG COMMIT)",
        f"GEMINI_API_KEY={gemini_key}",
        "AI_PROVIDER=AUTO",
        "DEFAULT_AI_ENGINE=HYBRID",
        "VIDEO_SOURCE=0",
        "ROBOT_MODE=SIMULATOR",
        "ESP32_IP=192.168.43.105",
        "YOLO_MODEL_PATH=models/best.pt",
        "YOLO_IMGSZ=640",
        "YOLO_CONF=0.28",
        "YOLO_IOU=0.45",
        "YOLO_OPENVINO_DEVICE=AUTO",
        "MAX_AI_CALLS_PER_SESSION=40",
        "AI_MIN_INTERVAL_SEC=2.0",
        "HYBRID_ER2_INTERVAL_SEC=10.0",
        "WORKER_URL=http://127.0.0.1:8787",
        f"WORKER_FALLBACK_URL={cloud_worker_url}",
        f"ECOROVER_SECRET={secret}",
        "BACKEND_HOST=0.0.0.0",
        "BACKEND_PORT=8000",
    ]
    env_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"[OK] Đã tạo {env_path} (DEFAULT_AI_ENGINE=HYBRID, YOLO26s OpenVINO 640px AUTO, ECOROVER_SECRET len={len(secret)})")
    return env_path


if __name__ == "__main__":
    sync_env_file(overwrite=True)
