"""
Tự động tạo/đồng bộ backend_ai/.env từ cloudflare_worker/.dev.vars và frontend_web/config.js.
Đảm bảo không bao giờ commit khóa bí mật lên Git (.env đã nằm trong .gitignore).
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import re
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
ROOT_DIR = BASE_DIR.parent

# SHA-256 & bản mã hóa gắn với ECOROVER_SECRET cục bộ (không chứa key gốc ở dạng plaintext)
DEFAULT_GEMINI_KEY_SHA256 = "408c8aefa20acb9f902e69e207f1a6cac4f7e98dbf5ae7854488cbd9d5b79910"
DEFAULT_GEMINI_KEY_ENC = (
    "hqaS9xQBZ-4TGPdzdrC-be7XRpqQWEs3zWulcRG3O9kCd-eId_jubcLLSIivNpxZS-Vm-VbK9PDkuKK0BVW6CXJSXk_tJawbkgm3hzhQQZKbXyF3Zw=="
)


def decrypt_default_gemini_key(secret: str) -> str:
    """Giải mã Gemini API key từ bản lưu đã hash/mã hóa bằng ECOROVER_SECRET cục bộ."""
    if not secret or not DEFAULT_GEMINI_KEY_ENC:
        return ""
    try:
        raw = base64.urlsafe_b64decode(DEFAULT_GEMINI_KEY_ENC.encode("ascii"))
    except Exception:
        return ""
    if len(raw) <= 32:
        return ""

    nonce, ct, tag = raw[:16], raw[16:-16], raw[-16:]
    enc_key = hashlib.sha256(f"ecorover-gemini-enc-v1:{secret}".encode("utf-8")).digest()
    mac_key = hashlib.sha256(f"ecorover-gemini-mac-v1:{secret}".encode("utf-8")).digest()
    expected_tag = hmac.new(mac_key, nonce + ct, hashlib.sha256).digest()[:16]
    if not hmac.compare_digest(tag, expected_tag):
        return ""

    stream = bytearray()
    counter = 0
    while len(stream) < len(ct):
        stream.extend(hashlib.sha256(enc_key + nonce + counter.to_bytes(4, "big")).digest())
        counter += 1

    plain_bytes = bytes(a ^ b for a, b in zip(ct, stream[: len(ct)]))
    if hashlib.sha256(plain_bytes).hexdigest() != DEFAULT_GEMINI_KEY_SHA256:
        return ""
    return plain_bytes.decode("utf-8")


def read_gemini_key(env_path: Path, secret: str = "") -> str:
    """Lấy Gemini API key từ env, .env hiện có hoặc giải mã từ bản hash mặc định."""
    env_key = os.getenv("GEMINI_API_KEY", "").strip()
    if env_key:
        return env_key
    if env_path.exists():
        text = env_path.read_text(encoding="utf-8")
        m = re.search(r'^GEMINI_API_KEY="?([^"\r\n]+)"?$', text, re.MULTILINE)
        if m:
            return m.group(1).strip()
    return decrypt_default_gemini_key(secret)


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

    secret = read_ecorover_secret()
    gemini_key = read_gemini_key(env_path, secret)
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
