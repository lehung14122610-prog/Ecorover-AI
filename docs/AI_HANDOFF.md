# Bàn giao EcoRover AI

Ngày 04/12/2026 · Nhánh `integration/stem-safety` → `main` · Base `d8c8b94` · Bàn giao trước `de5d218` · PR `#1` (`integration/stem-safety` → `main`)

**Commit mã nguồn đã kiểm thử** `633fab019103cbfbd2e270033d2504143ceb2c7f` (`633fab0`). Commit kế tiếp chỉ cập nhật tài liệu bàn giao này trước khi merge PR `#1` vào `main`. Chạy `git rev-parse HEAD` để lấy SHA sau khi merge.
- **URL Website Production (Netlify)**: `https://ecoroverai.netlify.app` (Site ID `3851367a-f261-4dfc-ae82-309e9ec84798`, Deploy ID `6b1266c85a9d4e3d83d50953`, deploy trực tiếp từ `frontend_web/` với `frontend_web/netlify.toml`; hiện là site manual deploy, chưa bật auto-deploy từ nhánh `main`).
- **URL Worker Production (Cloudflare + SQLite Durable Object `AiBudget`)**: `https://ecorover-ai-api.lehung14122610.workers.dev` (Version ID `064f3f6e-9e98-4d7f-aaa3-77e19c24ad20`, `environment: "production"`, 40 Cloudflare Secrets, đã xóa `ECOROVER_SECRET`).
- **URL Worker Staging (Cloudflare + SQLite Durable Object `AiBudget`)**: `https://ecorover-ai-api-staging.lehung14122610.workers.dev` (Version ID `e89769a4-9efa-46fc-aba0-edfbe26d184c`, `environment: "staging"`, 40 Cloudflare Secrets, cách ly dữ liệu tại nhánh RTDB `/staging`).
- **PR GitHub**: https://github.com/lehung14122610-prog/Ecorover-AI/pull/1 (đã kiểm thử đầy đủ và đủ điều kiện merge vào `main` theo xác nhận của chủ dự án).

## Trạng thái các milestone

| Phạm vi | Commit | Kết quả phần mềm & hạ tầng (DONE) |
|---|---|---|
| M1 · Worker và Firebase | `2a03fbd` | Snapshot ER-2 và assistant đi qua Worker. Worker xác minh Firebase ID token, trạng thái tài khoản, quyền hiện tại và project gán cho thành viên. 35 alias trỏ tới Cloudflare Secret. Live streaming tạm tắt. |
| M2 · Kết nối và an toàn | `2d5371c` | ESP32_HTTP chỉ báo kết nối sau kiểm tra camera, health, STOP, sonar và line. Lệnh có số thứ tự, phiên điều khiển và trạng thái ACK. STOP ưu tiên cao nhất. Watchdog phần mềm yêu cầu dừng khi mất dữ liệu. Simulator chạy độc lập. |
| M3 · Firmware | `707d16a` | Nano điều khiển L298N, 3 servo, sonar và 5 mắt line. ESP32-CAM phục vụ MJPEG và chuyển tiếp lệnh qua UART 9600. Cả hai sketch đã biên dịch cho board đích. |
| M4 · Outbox và Windows | `676dcc2` | SQLite lưu sự kiện và ảnh để gửi lại. Worker tạo dữ liệu theo điều kiện để mỗi event_id chỉ tính một lần. Số liệu lịch sử được giữ khi tổng hợp. Launcher tạo môi trường riêng và hỗ trợ tải trọng số đã huấn luyện qua HTTPS với SHA-256. |
| M5 · AI và FSM | `4074405` | ER-2 chạy nền mỗi 10 giây, tối đa một yêu cầu. FSM khóa ngăn sau DONE:GRAB, kiểm tra marker, hình học và sonar trước khi thả. OpenCV nhận diện đúng cả 3 đích trong mô phỏng. |
| M6 · Cockpit và Dashboard | `6e087aa` | Giao diện hiển thị nguồn dữ liệu, ACK, line/sonar, quota, trạng thái AI, vật đang mang, marker, kết quả thả và hàng đợi. SIMULATOR có nhãn riêng và bị loại khỏi tổng vật lý. |
| Kiểm tra tích hợp | `9ae88c7`, `5df26ce`, `90e3230` | Bổ sung kiểm tra thu hồi quyền, giới hạn đồng thời giữa các project, xử lý STOP khi reconnect, hủy phiên điều khiển mất liên lạc, bảo vệ token khi tải model qua redirect và đặt lại ước lượng vị trí sau reconnect. |
| Hoàn thiện môi trường D:, OpenVINO GPU FPS, Quota & HYBRID recovery | `49d1f9d` | Tích hợp `best.pt` (`SHA-256: 8a731615327467f5353a3452228ae59e230ff1741f5ee460b99993d85fe7df13`) + `best_openvino_model/` (`YOLO26s`, `{0: 'bottle', 1: 'can', 2: 'paper'}`, `imgsz=640`) và hoàn thiện `.venv` + `cloudflare_worker/node_modules`. Sửa lỗi `0 FPS` khi warmup Intel Iris Xe GPU (`28.6–36.3 FPS` trên iGPU, `3.8–4.3 FPS` trên CPU, xác nhận CPU fallback). Bỏ giới hạn 3 RPM/user, giữ 5 RPM & 20 RPD/project, 200/mission, 1 in-flight/UID, `Retry-After`, pacing theo quota project và tự phục hồi `HYBRID`. |
| Hạ tầng Staging Worker & đồng bộ cấu hình môi trường | `f8f82cd` | Thêm `[env.staging]` (`ecorover-ai-api-staging` + SQLite `AiBudget`) trong `wrangler.toml`, đồng bộ `WORKER_URL` và `FIREBASE_WEB_CONFIG_FILE` từ `backend_ai/.env` qua `launcher.py` → `dev-server.mjs` → `/config.js` sang toàn bộ frontend kèm nhãn `Worker Staging` và cảnh báo `ENV MISMATCH`. |
| Nghiệm thu ER-2 thật, khóa bảo mật Firebase, cutover Production & Netlify | `633fab0` | Khóa Firebase RTDB production (`{".read": false, ".write": false}`), xóa `/ai_key_pool` cũ, bảo toàn toàn bộ dữ liệu nghiệp vụ. Di trú đúng 35 Gemini keys hiện có (theo chỉ định chủ dự án) sang Cloudflare Secrets (`GEMINI_KEY_01..35`) qua stdin (`wrangler secret bulk`) không in/log/lộ key. Phát hiện và sửa 3 lỗi thực tế trong `cloudflare_worker/src/ai.js` & `backend_ai/worker_client.py`: thêm `thinkingConfig: { thinkingBudget: 0 }` (giảm latency `gemini-robotics-er-2-preview` xuống `2.36s`), đổi `redirect: 'error'` → `'manual'` (tương thích `workerd`), đổi assistant sang `gemini-flash-latest`, tăng timeout Worker/client (`25s`/`30s`). Nghiệm thu ER-2 thật trên Staging, triển khai Production Worker (`064f3f6e-9e98-4d7f-aaa3-77e19c24ad20`) + Production RTDB (`ai_projects` 35 project, `ai_members`), xóa `ECOROVER_SECRET`, và deploy `frontend_web/` lên `https://ecoroverai.netlify.app` (`6b1266c85a9d4e3d83d50953`). |

## Kết quả quản trị hạ tầng & bảo mật (04/12/2026)

- **Khóa lỗ hổng Firebase RTDB Production (0 downtime)**:
  - Áp dụng `cloudflare_worker/database.rules.json` (`{"rules": {".read": false, ".write": false}}`) lên `ecorover-ai-default-rtdb.asia-southeast1.firebasedatabase.app` (`HTTP 200`).
  - Xác nhận toàn bộ truy cập đọc công khai vào `/`, `/ai_key_pool`, `/users` trả **`401 Unauthorized`**.
  - Đã xóa sạch node `/ai_key_pool` cũ và cấu hình chuẩn `/ai_projects` (`GEMINI_KEY_01..35`, `rpm: 5`, `rpd: 20`) + `/ai_members/<admin_uid>` (`alias: GEMINI_KEY_01`, `session: mission-001`).
  - Bảo toàn 100% dữ liệu nghiệp vụ hiện có (`users`, `live_summary`, `mission_sessions` = 2, `admin_audit_logs`).
- **Gemini API Keys & Cloudflare Secrets**:
  - Theo quyết định trực tiếp của chủ dự án (*giữ nguyên, không thu hồi/không tạo lại 35 khóa gốc*), toàn bộ 35 khóa (`31` khóa `AQ.` + `4` khóa `AIza`) được giải mã trong bộ nhớ và đẩy thẳng qua `stdin` bằng `wrangler secret bulk` vào cả Worker Staging và Worker Production (40 Secrets/môi trường: `FIREBASE_*`, `SUPER_ADMIN_EMAIL`, `GEMINI_KEY_01..35`). Không in, ghi log hay commit bất kỳ khóa bí mật nào.
  - Đã xóa biến bí mật cũ `ECOROVER_SECRET` khỏi Worker Production và xác nhận route cũ `/api/ai/keys/lease` trả `404`.
  - Lưu ý quản trị dài hạn: nếu về sau chủ dự án muốn xoay vòng các khóa cũ từng nằm trong lịch sử Git/RTDB công khai trước ngày 04/12/2026, chỉ cần cập nhật lại `GEMINI_KEY_01..35` bằng `wrangler secret bulk` mà không cần sửa mã nguồn.
- **Công cụ CLI đã sẵn sàng trên máy**: `gcloud` (`594.0.1` cài từ nguồn chính thức), Firebase CLI (`15.38.0`), Wrangler (`4.169.0`), Netlify CLI (`logged in`), GitHub CLI (`gh`). Tất cả vận hành trong gói miễn phí Cloudflare, Firebase Spark và Netlify.
- **Cấu hình cục bộ `backend_ai/.env`** (gitignored): trỏ về Production Worker `WORKER_URL=https://ecorover-ai-api.lehung14122610.workers.dev`, `MODEL_SHA256=8a731615327467f5353a3452228ae59e230ff1741f5ee460b99993d85fe7df13`, `ROBOT_MODE=SIMULATOR`.

## Bằng chứng kiểm thử

| Trạng thái | Phép kiểm | Kết quả thực tế (`633fab0`, 04/12/2026) |
|---|---|---|
| PASS | Gọi **Gemini Robotics-ER 2 thật** qua Worker Staging (`https://ecorover-ai-api-staging.lehung14122610.workers.dev`) | `POST /api/ai/er2-snapshot` với Firebase RS256 ID token thật + `GEMINI_KEY_01` → **`HTTP 200` trong `2.36s`**, model `gemini-robotics-er-2-preview`, trả JSON tiếng Việt hợp lệ, Durable Object `AiBudget` tăng đúng bộ đếm RPM/RPD. |
| PASS | E2E SIMULATOR thật với Staging Worker (FastAPI + OpenVINO iGPU + ER-2 thật + Outbox + Chrome) | YOLO26s OpenVINO Intel GPU đạt **`26.7–29.3 FPS`**; `HYBRID` `/api/test-single-frame` gọi ER-2 thật (`HTTP 200`, `quota=4`, `RPM=2`); SQLite outbox đồng bộ drop `SIMULATOR` lên Staging Worker (`/api/live` giữ `total_items: 0`, gắn nhãn `SIMULATOR`); Chrome `/cockpit` hiện `Worker Staging · 4/200 · RPM 2/5 · RPD 4/20 · 12.5s · READY` và `/live` hiển thị thẻ `SIMULATOR`, **0 lỗi trang**. |
| PASS | Worker Production thật (`https://ecorover-ai-api.lehung14122610.workers.dev`) | `/api/health` → `200` (`environment: "production"`, `authenticated-ai-proxy`); `/api/live` → `200` (`sessions=2`, `items=0`); `/api/ai/quota` (JWT thật) → `200` (`0/200`, `RPM 0/5`, `RPD 0/20`); `/api/ai/keys/lease` → `404`; đọc RTDB không xác thực → `401`. |
| PASS | Live Web Production trên Netlify (`https://ecoroverai.netlify.app`, Deploy `6b1266c85a9d4e3d83d50953`) | Chrome headless kiểm thử cả 5 route (`/`, `/cockpit`, `/live`, `/admin`, `/features`): đều trả **`HTTP 200`**, `13/13` yêu cầu CORS sang Production Worker (`/api/health`, `/api/live`) trả **`200`**, `#quotaState` hiển thị đầy đủ, **`0` lỗi trang (`page_errors: []`)**. |
| PASS | Python `pytest` đầy đủ (`backend_ai\.venv`) | **43/43 đạt, 0 skip** (`37.35s`, Python 3.14.6, `ultralytics 8.4.226`, `openvino 2026.5.0`, `opencv-python 5.1.0.95`). |
| PASS | Worker Unit + `workerd` SQLite Durable Object | **2/2 Node test + `budget.runtime.cjs` đạt** (bao gồm kiểm tra hồi quy `redirect: 'manual'`, `thinkingConfig.thinkingBudget === 0`, `maxOutputTokens === 512`, `gemini-flash-latest`, 5 RPM/6th blocked, 20 RPD/21st blocked, 1 in-flight/UID, 2 concurrent/project, 200/mission). |
| PASS | Windows launchers & `tests/browser_smoke.py` | `start_local.bat --smoke` (`0`), `start_ai.bat --smoke` (`0`, nạp OpenVINO `xpu`, `{0: 'bottle', 1: 'can', 2: 'paper'}`), `tests/browser_smoke.py` (`0` — 5 route + mobile + `SIMULATOR` + `DONE:GRAB` + `OK:STOP` + `#quotaState`). |
| PASS | Hiệu năng YOLO26s OpenVINO `imgsz=640` (từ `49d1f9d`, model không đổi) | Intel Iris Xe GPU (`xpu`): **`28.6–36.3 FPS`** sau warmup; CPU: **`3.8–4.3 FPS`**; CPU fallback hoạt động an toàn. |
| PASS | Arduino CLI (chỉ biên dịch, từ `282cae7`, firmware không đổi) | Nano `6.826 B` flash / `473 B` RAM; ESP32-CAM `1.070.403 B` flash / `57.812 B` RAM. Chưa nạp firmware thật. |
| HARDWARE REQUIRED | Nghiệm thu điện, cơ khí, camera và di chuyển trên robot thật | Đang chờ linh kiện về. Phần mềm, cloud Worker, Firebase và web production đã sẵn sàng tích hợp ngay khi có phần cứng. |

## Các bước còn lại (tùy chọn & khi có linh kiện)

1. **Kiểm tra tương tác bằng trình duyệt của bạn (tùy chọn)**:
   - Chạy `.\start_ai.bat` từ `D:\EcoRover-AI`, mở `http://localhost:5500/cockpit` (hoặc truy cập trực tiếp `https://ecoroverai.netlify.app/cockpit`), đăng nhập bằng tài khoản Google `super_admin` (`lehung14122610@gmail.com`). Nếu Firebase Auth báo tên miền chưa được ủy quyền khi đăng nhập trên `ecoroverai.netlify.app`, vào Firebase Console → **Authentication** → **Settings** → **Authorized domains** và đảm bảo có `ecoroverai.netlify.app`, `localhost`, `127.0.0.1`.
2. **Bật Continuous Deployment trên Netlify (tùy chọn)**:
   - Hiện `ecoroverai` đang deploy qua CLI/drop từ `frontend_web/`. Nếu sau này muốn tự deploy mỗi khi push lên `main`, vào Netlify Dashboard → **Project configuration** → **Build & deploy** → liên kết GitHub repo `lehung14122610-prog/Ecorover-AI`, đặt **Base directory** = `frontend_web`, **Publish directory** = `.`, **Production branch** = `main`.
3. **Tích hợp robot thật khi linh kiện được giao**:
   - Kiểm tra phần cứng/nguồn/mạch hạ mức UART, nạp firmware Nano & ESP32-CAM, hiệu chuẩn servo/sonar/line/ArUco `0/1/2`, chuyển `ROBOT_MODE=ESP32_HTTP` trong `backend_ai/.env` và nghiệm thu 3 loại rác (`bottle`, `can`, `paper`).

## Lỗi còn lại và trạng thái sẵn sàng

- **Lỗi phần mềm & hạ tầng**: **0 FAIL, 0 SKIP** trên toàn bộ hệ thống (Cloudflare Production + Staging, Firebase RTDB khóa kín, Netlify live, FastAPI + OpenVINO iGPU, `43/43 pytest`, `2/2` Worker unit + `workerd` DO, `start_local.bat`, `start_ai.bat`, `browser_smoke.py`).
- **Cảnh báo nhỏ không gây lỗi**: `pytest-asyncio` `asyncio_default_fixture_loop_scope`, `StarletteDeprecationWarning` (`httpx2`), và cảnh báo `allow-scripts` của npm đối với `esbuild`/`workerd`.
- **Trạng thái sẵn sàng tích hợp robot thật**: **SẴN SÀNG 100%** cả cục bộ lẫn đám mây (`https://ecoroverai.netlify.app` ↔ `https://ecorover-ai-api.lehung14122610.workers.dev` ↔ Firebase `ecorover-ai` khóa kín ↔ `D:\EcoRover-AI` YOLO26s OpenVINO 640px 3 nhãn). Chỉ còn chờ phần cứng thật để đấu nối, nạp firmware và nghiệm thu vật lý.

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

58 đường dẫn trong `git diff --name-status d8c8b94..633fab0`. A là thêm, M là sửa, D là xóa. Commit tài liệu cuối cập nhật tệp `docs/AI_HANDOFF.md` đã có trong danh sách.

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
