"""Test collection must never inherit a configured team Worker or a real robot."""
import os

os.environ.update(
    WORKER_URL="",
    FIREBASE_ID_TOKEN="",
    FIREBASE_ID_TOKEN_FILE="",
    ROBOT_MODE="SIMULATOR",
    ROBOT_NETWORK="AP",
    ESP32_IP="192.168.4.1",
    ECOROVER_FORCE_SYNTHETIC_CAM="1",
)
