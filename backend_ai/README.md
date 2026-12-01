# Backend AI — EcoRover AI (Chặng 2: Gemini Robotics-ER 2 & Tự Hành 5 Pha)

Máy chủ Python **FastAPI (cổng `8000`)** điều khiển thị giác máy tính và chu trình tự hành 5 pha cho xe EcoRover AI:

- **`robot_client.py`**: Chuẩn hóa tập lệnh UART (`F, B, L, R, S, G, D, Q, C0, C1, C2, P<10..170>`), hỗ trợ chế độ giả lập `SIMULATOR` (`OK:CAM`, `DONE:GRAB`, `DONE:DROP`) và `ESP32_HTTP` (`GET http://<ESP32_IP>/cmd?c=...`).
- **`gemini_er2.py`**: Sử dụng SDK `google-genai`, tự nhận diện tiền tố khóa (`AQ.` → Vertex AI, `AIza` → AI Studio), chế độ `ER2_SNAPSHOT` (`gemini-robotics-er-2-preview`, `thinking_level="MEDIUM"`, ép trả JSON + rate-limit + chặn trần lượt gọi) và chuẩn bị sẵn `ER2_LIVE` (`gemini-robotics-er-2-streaming-preview`).
- **`vision_local.py` & `generate_aruco.py`**: Dự phòng ngoại tuyến `OFFLINE_YOLO` (`yolov8n.pt`, tự động bật CUDA nếu khả dụng, lọc `bottle`/`cup` `conf >= 0.65`) kết hợp OpenCV ArUco (`DICT_4X4_50`, `ID=0`, sinh ảnh in `assets/aruco_zone_id0.png` 600×600px).
- **`autonomous_fsm.py` & `cloud_sync.py`**: Chu trình 5 pha (`PAN_SCAN_TRASH` → `ALIGN_BODY_TO_CAM` → `APPROACH_AND_GRAB` vùng 35%–65% / `ymax>=0.82` → `PAN_FIND_ZONE` → `RETURN_AND_DROP`), nén ảnh bằng chứng JPEG `320×240` (`< 45KB`) đẩy lên Cloudflare Worker và hỗ trợ `emergency_stop()`.
- **`main.py`**: Cung cấp `GET /api/status`, `GET /video_feed` (MJPEG + HUD), `WS /ws/telemetry`, `POST /api/cmd`, `/api/auto-hunt`, `/api/prompt`, `/api/emergency-stop`, `/api/test-single-frame`.
