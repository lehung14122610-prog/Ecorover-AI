# Bàn giao EcoRover AI

Ngày 03/12/2026 · Nhánh `integration/stem-safety` · Base `d8c8b94` · Bàn giao trước `a03c67a` · PR `#1` (`integration/stem-safety` → `main`)

**Commit mã nguồn đã kiểm thử** `f8f82cd97d863194321cd0ab342b75ad624337f8` (`f8f82cd`). Commit kế tiếp chỉ cập nhật tài liệu bàn giao này. Chạy `git rev-parse HEAD` để lấy SHA bao gồm bản bàn giao.
- **URL Worker Staging (đã triển khai, gói miễn phí Cloudflare + SQLite Durable Object `AiBudget`)**: `https://ecorover-ai-api-staging.lehung14122610.workers.dev` (Version ID `ff0a5c03-ab3c-41a1-88db-b922076ce9f2`).
- **URL Worker Production (giữ nguyên, chưa đụng tới)**: `https://ecorover-ai-api.lehung14122610.workers.dev` (đang chạy bản `main` cũ `ai-key-rotation-vault`).
- **PR GitHub**: https://github.com/lehung14122610-prog/Ecorover-AI/pull/1 (đang OPEN, chưa merge vào `main` vì chờ chủ dự án hoàn tất gắn secret staging + kiểm thử ER-2 thật + xác nhận phối hợp cutover production).

## Trạng thái các milestone

| Phạm vi | Commit | Kết quả phần mềm (DONE) |
|---|---|---|
| M1 · Worker và Firebase | `2a03fbd` | Snapshot ER-2 và assistant đi qua Worker. Worker xác minh Firebase ID token, trạng thái tài khoản, quyền hiện tại và project gán cho thành viên. 35 alias trỏ tới Cloudflare Secret. Live streaming tạm tắt. |
| M2 · Kết nối và an toàn | `2d5371c` | ESP32_HTTP chỉ báo kết nối sau kiểm tra camera, health, STOP, sonar và line. Lệnh có số thứ tự, phiên điều khiển và trạng thái ACK. STOP ưu tiên cao nhất. Watchdog phần mềm yêu cầu dừng khi mất dữ liệu. Simulator chạy độc lập. |
| M3 · Firmware | `707d16a` | Nano điều khiển L298N, 3 servo, sonar và 5 mắt line. ESP32-CAM phục vụ MJPEG và chuyển tiếp lệnh qua UART 9600. Cả hai sketch đã biên dịch cho board đích. |
| M4 · Outbox và Windows | `676dcc2` | SQLite lưu sự kiện và ảnh để gửi lại. Worker tạo dữ liệu theo điều kiện để mỗi event_id chỉ tính một lần. Số liệu lịch sử được giữ khi tổng hợp. Launcher tạo môi trường riêng và hỗ trợ tải trọng số đã huấn luyện qua HTTPS với SHA-256. |
| M5 · AI và FSM | `4074405` | ER-2 chạy nền mỗi 10 giây, tối đa một yêu cầu. FSM khóa ngăn sau DONE:GRAB, kiểm tra marker, hình học và sonar trước khi thả. OpenCV nhận diện đúng cả 3 đích trong mô phỏng. |
| M6 · Cockpit và Dashboard | `6e087aa` | Giao diện hiển thị nguồn dữ liệu, ACK, line/sonar, quota, trạng thái AI, vật đang mang, marker, kết quả thả và hàng đợi. SIMULATOR có nhãn riêng và bị loại khỏi tổng vật lý. |
| Kiểm tra tích hợp | `9ae88c7`, `5df26ce`, `90e3230` | Bổ sung kiểm tra thu hồi quyền, giới hạn đồng thời giữa các project, xử lý STOP khi reconnect, hủy phiên điều khiển mất liên lạc, bảo vệ token khi tải model qua redirect và đặt lại ước lượng vị trí sau reconnect. |
| Hoàn thiện môi trường D:, OpenVINO GPU FPS, Quota & HYBRID recovery | `49d1f9d` | Tích hợp `best.pt` (`SHA-256: 8a731615327467f5353a3452228ae59e230ff1741f5ee460b99993d85fe7df13`) + `best_openvino_model/` (`YOLO26s`, `{0: 'bottle', 1: 'can', 2: 'paper'}`, `imgsz=640`) và hoàn thiện `.venv` + `cloudflare_worker/node_modules`. Sửa lỗi `0 FPS` khi warmup Intel Iris Xe GPU (28.6–36.3 FPS trên iGPU, 3.8–4.3 FPS trên CPU, xác nhận CPU fallback). Bỏ giới hạn 3 RPM/user, giữ 5 RPM & 20 RPD/project, 200/mission, 1 in-flight/UID, `Retry-After`, pacing theo quota project và tự phục hồi `HYBRID`. |
| Hạ tầng Staging Worker & đồng bộ cấu hình môi trường | `f8f82cd` | Rà soát toàn diện Cloudflare, Firebase RTDB, Git history, GitHub & Netlify. Thêm `[env.staging]` (`ecorover-ai-api-staging` + SQLite `AiBudget`) trong `wrangler.toml`, triển khai Worker staging thật lên Cloudflare (gói miễn phí) và xác minh `/api/health`, CORS `Retry-After` và fail-closed `401`/`404`. Đồng bộ `WORKER_URL` và tùy chọn `FIREBASE_WEB_CONFIG_FILE` từ `backend_ai/.env` qua `launcher.py` → `dev-server.mjs` → `/config.js` sang toàn bộ frontend (`auth.js`, `cockpit.js`, `live.js`, `home.js`) kèm nhãn `Worker Staging` và cảnh báo `ENV MISMATCH`. Cập nhật hướng dẫn bảo mật, xoay vòng khóa cũ và cutover production trong [worker-provisioning.md](worker-provisioning.md). |

## Kết quả rà soát hạ tầng & bảo mật (03/12/2026)

- **Cloudflare Workers**: Đã đăng nhập `wrangler 4.169.0` (tài khoản `lehung14122610@gmail.com`). Worker production `ecorover-ai-api` đang chạy bản `main` cũ (giữ nguyên, không đụng tới). Worker staging `ecorover-ai-api-staging` đã triển khai thành công với SQLite Durable Object `AiBudget` trên gói miễn phí, chưa gắn secret Firebase/Gemini (cần chủ dự án nhập trực tiếp qua prompt ẩn).
- **Firebase `ecorover-ai` (Production — bảo toàn 100%, chưa chỉnh sửa)**:
  - Service account có đủ quyền RTDB và `Identity Toolkit` (`accounts:lookup` trả `200`, có `validSince` và `disabled`).
  - RTDB hiện có `users` (1 `super_admin`), `mission_sessions` (2), `live_summary` (`total_items: 0`, `total_sessions: 2`), `admin_audit_logs`, và **`ai_key_pool` (35 bản ghi mã hóa AES)**. Chưa có `ai_projects` / `ai_members`.
  - **CẢNH BÁO BẢO MẬT NGHIÊM TRỌNG**: Rules RTDB production hiện đang là `{"rules": {".read": true, ".write": false}}`, khiến `/ai_key_pool`, `/users` và `/admin_audit_logs` đọc công khai không cần xác thực (`HTTP 200`). Kết hợp với `ECOROVER_SECRET` từng xuất hiện trong lịch sử Git công khai (`71ed47a:cloudflare_worker/scripts/test-e2e.mjs:78`, `71ed47a:cloudflare_worker/scripts/setup-firebase.mjs:95`) và khóa mã hóa trong `d8c8b94:backend_ai/sync_env.py:18-21`, toàn bộ khóa cũ trong `ai_key_pool` và `sync_env.py` cần được **thu hồi/xoay vòng** trên Google Cloud Console.
- **GitHub & Netlify**:
  - Repo `lehung14122610-prog/Ecorover-AI` là **public**, nhánh `main` chưa bật branch protection, PR `#1` đang mở.
  - Không phát hiện GitHub webhook, GitHub Deployment hay GitHub Actions workflow nào gắn tự động deploy Netlify trên `main`; URL cũ trong lịch sử (`https://ecorover-ai-stem.netlify.app`) trả `404`. Tuy nhiên nếu chủ dự án gắn Netlify qua GitHub App dưới tên miền khác, cần kiểm tra trên Netlify Dashboard trước khi merge PR `#1` vào `main`.

## Bằng chứng kiểm thử

| Trạng thái | Phép kiểm | Kết quả thực tế (`f8f82cd`, 03/12/2026) |
|---|---|---|
| PASS | Python `pytest` đầy đủ (`backend_ai\.venv`) | **43/43 đạt, 0 skip** (`12.30s`, Python 3.14.6, `ultralytics 8.4.226`, `openvino 2026.5.0`, `opencv-python 5.1.0.95`). Bao gồm YOLO26s/OpenVINO 640px GPU+CPU thật, warmup FPS, CPU fallback, `Retry-After`, pacing project RPM, tự phục hồi `HYBRID`, chặn phục hồi khi hết 20 RPD, và `launcher.read_frontend_sync_env` chỉ chuyển biến không mật. |
| PASS | Đo hiệu năng YOLO26s OpenVINO `imgsz=640` (3 lớp `bottle`/`can`/`paper`) | **Intel Iris Xe GPU (`xpu` → `GPU.0`)**: sau `warmup()` đạt **28.6–36.3 FPS** (`31.2 ms/khung` trung bình 10 khung; thời gian biên dịch nguội `5.5s–25.7s` không làm `yolo_fps = 0`). **CPU**: `3.8–4.3 FPS` (`233.5 ms/khung`). **GPU→CPU fallback**: chuyển tự động an toàn. |
| PASS | Worker Unit + `workerd` SQLite Durable Object | **2/2 Node test + `budget.runtime.cjs` đạt**. Xác minh 1 người dùng gọi 5/5 lượt trong 60s, lượt 6 bị chặn `429` (`project_rpm` + `Retry-After`), 20 RPD chặn lượt 21 (`project_rpd`), tối đa 1 in-flight/UID, 2 song song/project, trần 200/mission, `/api/health` trả `environment: "staging"`. |
| PASS | Worker Staging thật trên Cloudflare (`https://ecorover-ai-api-staging.lehung14122610.workers.dev`) | `/api/health` → `200` (`environment: "staging"`, `authenticated-ai-proxy`); `OPTIONS` từ `http://localhost:5500` → `204` (`Access-Control-Expose-Headers: Retry-After`); origin lạ → `403`; `/api/ai/quota`, `/api/ai/er2-snapshot` (với `x-ecorover-secret`), `/api/logs`, `/api/admin/overview` không JWT → `401`; route cũ `/api/ai/keys/lease` → `404`. Worker production xác nhận không đổi. |
| PASS | Kiểm thử toàn luồng E2E SIMULATOR (Real Worker + SQLite DO + FastAPI + OpenVINO iGPU + `dev-server.mjs` + Chrome) | **8/8 chặng đạt**: (1) User `role=user` bị từ chối `403`; (2) `dev-server.mjs` đồng bộ `WORKER_URL` vào `/config.js`; (3) Operator `/api/member-session` bật `HYBRID` & đồng bộ quota `0/200`; (4) OpenVINO iGPU chạy thật đạt **36.3 FPS**; (5) 5/5 lượt HYBRID ER-2 đạt, backend tự pacing, lượt 6 bị Worker chặn `429` kèm `Retry-After=60s`; (6) Ngắt mạng → SIMULATOR drop lưu SQLite outbox (`<45KB`) → có mạng lại tự gửi lên Worker, replay trùng `event_id` không cộng đôi, SIMULATOR bị loại khỏi tổng vật lý; (7) Chrome `/cockpit` hiển thị `5/200 · RPM 5/5 · RPD 5/20 · 12.5s · Slot 55s` và `/live` hiển thị thẻ `SIMULATOR` với `liveTotalItems=1`, 0 lỗi trang; (8) Chrome `/cockpit` nối trực tiếp Worker staging thật hiển thị nhãn `Worker Staging`. |
| PASS | Windows launchers & `tests/browser_smoke.py` | `start_local.bat --smoke` (`0`), `start_ai.bat --smoke` (`0`, xác thực `MODEL_SHA256` & nạp OpenVINO `xpu`), `tests/browser_smoke.py` (`0` — 5 route + mobile + `SIMULATOR` + `DONE:GRAB` + `OK:STOP` + `#quotaState`). |
| PASS | Arduino CLI (chỉ biên dịch, từ `282cae7`, firmware không đổi) | Nano `6.826 B` flash / `473 B` RAM; ESP32-CAM `1.070.403 B` flash / `57.812 B` RAM. Chưa nạp firmware thật. |
| OWNER ACTION REQUIRED | Gọi Gemini Robotics-ER 2 thật trên Worker Staging + đăng nhập Google tương tác | Cần chủ dự án tạo Firebase staging riêng (hoặc xác nhận cách ly), nhập Cloudflare Secrets staging qua prompt ẩn (`FIREBASE_*`, `SUPER_ADMIN_EMAIL`, `GEMINI_KEY_01` từ Google Cloud project sạch) rồi đăng nhập Google trên Cockpit để gọi 1 lượt ER-2 thật. |
| HARDWARE REQUIRED | Nghiệm thu điện, cơ khí, camera và di chuyển trên robot thật | Đang chờ linh kiện về. Môi trường phần mềm tại `D:\EcoRover-AI` đã sẵn sàng tích hợp robot thật ngay khi có phần cứng. |

## Các bước chủ dự án cần thực hiện tiếp

1. **Thu hồi & xoay vòng khóa cũ (Ưu tiên cao nhất trước khi mở cloud)**
   - Vào Google Cloud Console thu hồi Gemini key cũ từng lưu trong `d8c8b94:backend_ai/sync_env.py` và xoay vòng toàn bộ 35 khóa từng nằm trong RTDB `ai_key_pool` (vì RTDB đang `.read: true`).
2. **Hoàn tất cấu hình Staging (không gửi giá trị secret vào khung chat AI)**
   - Tạo project Firebase miễn phí riêng (ví dụ `ecorover-ai-staging`), bật Google Auth (thêm `localhost`, `127.0.0.1` vào Authorized Domains), tạo Realtime Database và áp dụng `cloudflare_worker/database.rules.json` (`.read: false, .write: false`).
   - Mở PowerShell cục bộ và nạp secret staging bằng prompt ẩn theo [worker-provisioning.md](worker-provisioning.md) (`npx wrangler secret put --env staging FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_URL`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `SUPER_ADMIN_EMAIL`, `GEMINI_KEY_01`... tối đa `GEMINI_KEY_35`, mỗi key thuộc 1 Google Cloud project riêng tuân thủ quota/chính sách Google).
   - Cấp `ai_projects/GEMINI_KEY_01` (`enabled: true`, `project_id`, `rpm: 5`, `rpd: 20`) và `ai_members/<uid>` (`enabled: true`, `alias: "GEMINI_KEY_01"`, `session: "staging-mission-001"`, `valid_after: 0`) trên RTDB staging.
   - Đặt `WORKER_URL=https://ecorover-ai-api-staging.lehung14122610.workers.dev` và `FIREBASE_WEB_CONFIG_FILE=<đường dẫn ngoài repo tới web config staging>` trong `backend_ai/.env`, chạy `start_ai.bat`, đăng nhập Google thử nghiệm trên `http://localhost:5500/cockpit` và bấm **Soi thử 1 khung hình** (`HYBRID`) để xác nhận 1 lượt gọi Gemini Robotics-ER 2 thật.
3. **Kiểm tra Netlify & Phối hợp triển khai Production trước khi merge PR `#1`**
   - Xác nhận trên Netlify Dashboard xem site frontend hiện đang trỏ tới repo/nhánh `main` dưới URL nào và có bật auto-deploy hay không.
   - Chỉ sau khi nghiệm thu staging ER-2 thật thành công và chủ dự án xác nhận cutover production: nạp secret mới cho `ecorover-ai-api` (bỏ `ECOROVER_SECRET`, thêm `SUPER_ADMIN_EMAIL` và `GEMINI_KEY_01..35`), cấp `ai_projects`/`ai_members` production, chạy `npm run deploy` cho Worker production, khóa RTDB production bằng `database.rules.json` + xóa `ai_key_pool`, sau đó mới merge PR `#1` (`integration/stem-safety` → `main`) và xác nhận Netlify cập nhật đồng bộ.
4. **Tích hợp robot thật khi linh kiện được giao**
   - Kiểm tra phần cứng/nguồn/hạ mức UART, nạp firmware Nano & ESP32-CAM, hiệu chuẩn servo/sonar/line/ArUco `0/1/2`, chuyển `ROBOT_MODE=ESP32_HTTP` trong `backend_ai/.env` và nghiệm thu 3 loại rác (`bottle`, `can`, `paper`).

## Lỗi còn lại và trạng thái sẵn sàng

- **Lỗi phần mềm**: **0 FAIL, 0 SKIP** trên toàn bộ bộ kiểm thử tự động (`43/43 pytest`, `2/2` Worker unit, `workerd` SQLite DO, `8/8` E2E SIMULATOR, `start_local.bat`, `start_ai.bat`, `browser_smoke.py`).
- **Tồn đọng cần chủ dự án xử lý**:
  1. RTDB production hiện vẫn để `.read: true` với 35 khóa cũ trong `ai_key_pool` (chưa khóa tự động vì yêu cầu bảo toàn production và báo chủ dự án trước thay đổi production).
  2. Chưa chạy lượt gọi Gemini ER-2 thật qua staging vì staging Worker chưa có secret Firebase staging & `GEMINI_KEY_01` (phải nhập trực tiếp từ chủ dự án).
  3. Chưa xác nhận URL/cấu hình auto-deploy Netlify thực tế (không có webhook/check-run trên GitHub và URL `ecorover-ai-stem.netlify.app` trả `404`).
  4. Cảnh báo nhỏ không gây lỗi: `pytest-asyncio` `asyncio_default_fixture_loop_scope`, `StarletteDeprecationWarning` (`httpx2`), và cảnh báo `allow-scripts` của npm đối với `esbuild`/`workerd`.
- **Trạng thái sẵn sàng tích hợp robot thật**: **PHẦN MỀM SẴN SÀNG 100%** tại `D:\EcoRover-AI` (YOLO26s OpenVINO 640px 3 nhãn đạt ~32–36 FPS trên Intel Iris Xe, CPU fallback ổn định, FSM 5 pha + an toàn STOP + outbox SQLite + Worker staging đã live). Chỉ còn hoàn tất nạp secret staging để gọi ER-2 thật và chờ linh kiện phần cứng.

Để tái chạy toàn bộ kiểm thử từ thư mục gốc `D:\EcoRover-AI`:

```powershell
backend_ai\.venv\Scripts\python.exe -m pytest -q backend_ai/tests
node --test cloudflare_worker/tests/collections.test.mjs cloudflare_worker/tests/proxy.test.mjs
node cloudflare_worker/tests/budget.runtime.cjs
backend_ai\.venv\Scripts\python.exe tests/browser_smoke.py
.\start_local.bat --smoke
.\start_ai.bat --smoke
```

## Danh sách file của nhánh tích hợp

58 đường dẫn trong `git diff --name-status d8c8b94..f8f82cd`. A là thêm, M là sửa, D là xóa. Commit tài liệu cuối cập nhật tệp `docs/AI_HANDOFF.md` đã có trong danh sách.

```text
M	.gitignore
A	backend_ai/.env.example
M	backend_ai/README.md
A	backend_ai/assets/aruco_zone_id1.png
A	backend_ai/assets/aruco_zone_id2.png
M	backend_ai/autonomous_fsm.py
M	backend_ai/cloud_sync.py
A	backend_ai/fetch_model.py
M	backend_ai/gemini_er2.py
M	backend_ai/generate_aruco.py
M	backend_ai/main.py
M	backend_ai/requirements.txt
M	backend_ai/robot_client.py
A	backend_ai/robot_config.py
M	backend_ai/sync_env.py
A	backend_ai/tests/conftest.py
M	backend_ai/tests/test_backend_ai.py
A	backend_ai/tests/test_outbox.py
A	backend_ai/tests/test_recovery.py
A	backend_ai/tests/test_sorting.py
A	backend_ai/tests/test_transport.py
M	backend_ai/vision_local.py
A	backend_ai/worker_client.py
A	cloudflare_worker/.dev.vars.example
A	cloudflare_worker/database.rules.json
M	cloudflare_worker/package.json
D	cloudflare_worker/scripts/setup-firebase.mjs
D	cloudflare_worker/scripts/test-e2e.mjs
A	cloudflare_worker/src/ai.js
A	cloudflare_worker/src/collections.js
M	cloudflare_worker/src/index.js
A	cloudflare_worker/tests/budget.runtime.cjs
A	cloudflare_worker/tests/collections.test.mjs
A	cloudflare_worker/tests/proxy.test.mjs
M	cloudflare_worker/wrangler.toml
A	docs/AI_HANDOFF.md
A	docs/integration-contract.md
A	docs/worker-provisioning.md
M	firmware_esp32cam/README.md
A	firmware_esp32cam/firmware_esp32cam.ino
M	firmware_nano/README.md
A	firmware_nano/firmware_nano.ino
M	frontend_web/admin.html
M	frontend_web/admin.js
M	frontend_web/auth.js
M	frontend_web/cockpit.html
M	frontend_web/cockpit.js
M	frontend_web/config.js
M	frontend_web/dev-server.mjs
M	frontend_web/home.js
M	frontend_web/i18n.js
M	frontend_web/live.html
M	frontend_web/live.js
M	frontend_web/styles.css
A	launcher.py
M	start_ai.bat
M	start_local.bat
A	tests/browser_smoke.py
```
