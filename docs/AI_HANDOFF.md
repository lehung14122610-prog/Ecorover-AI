# Bàn giao EcoRover AI

Ngày 03/12/2026 · Nhánh `integration/stem-safety` · Base `d8c8b94` · Bàn giao trước `282cae7`

**Commit mã nguồn đã kiểm thử** `49d1f9dcdc11565b110c302055d5db45e8a0bbd2` (`49d1f9d`). Commit kế tiếp chỉ cập nhật tài liệu bàn giao này. Chạy `git rev-parse HEAD` để lấy SHA bao gồm bản bàn giao. Nhánh `integration/stem-safety` tại `D:\EcoRover-AI` đã sẵn sàng đồng bộ lên GitHub (`origin/integration/stem-safety`); không push trực tiếp vào `main`.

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
| Hoàn thiện môi trường D:, OpenVINO GPU FPS, Quota & HYBRID recovery | `49d1f9d` | Tích hợp trọng số `best.pt` (`SHA-256: 8a731615327467f5353a3452228ae59e230ff1741f5ee460b99993d85fe7df13`) + OpenVINO cache (`YOLO26s`, 3 nhãn `{0: 'bottle', 1: 'can', 2: 'paper'}`, `imgsz=640`) và hoàn thiện `.venv` + `cloudflare_worker/node_modules`. Sửa lỗi `yolo_fps = 0.0` sau lần warmup biên dịch Intel Iris Xe GPU đầu tiên (đo thực tế 28.6–32.1 FPS trên iGPU và 3.8–4.3 FPS trên CPU; xác nhận GPU→CPU fallback). Loại bỏ giới hạn cứng 3 RPM/người dùng (`userMinute.length >= 3`) trong Worker, giữ 5 RPM và 20 RPD theo từng Google Cloud project, 200 lượt/mission, tối đa 1 yêu cầu đang xử lý/người dùng và 2 đồng thời/project; trả `Retry-After` + bộ đếm RPM/RPD thực tế; giữ chu kỳ kiểm tra ER-2 10 giây, điều chỉnh nhịp gửi theo quota project (`12.5s` cho 5 RPM) và tự phục hồi `HYBRID` khi `Retry-After` hết và quota cho phép; cập nhật telemetry và giao diện quota Cockpit. |

**IN PROGRESS** — Không còn thay đổi mã nguồn đang làm dở. Môi trường phần mềm trên `D:\EcoRover-AI` đã sẵn sàng tích hợp robot thật. **TODO** — Chủ nhóm xoay vòng credential cũ và cấp cấu hình staging Cloudflare/Firebase, sau đó nhóm phần cứng nghiệm thu khi linh kiện về.

## Quyết định và hợp đồng tích hợp

- Worker chọn model và project. Mỗi lượt gọi upstream được đặt chỗ nguyên tử trong Durable Object (`AiBudget`). Các tài khoản chung mission ID dùng chung trần 200 lượt/mission. Giới hạn cứng 3 RPM/người dùng (`userMinute.length >= 3`) đã được loại bỏ để 1 thành viên có thể dùng đủ hạn mức project; mỗi Google Cloud project giữ tối đa 5 RPM (cửa sổ trượt 60s), 20 RPD theo ngày giờ Thái Bình Dương (`America/Los_Angeles`) và 2 yêu cầu song song; mỗi UID giữ tối đa 1 yêu cầu đang xử lý xuyên project. Chủ nhóm hạ `rpm`/`rpd` trong `ai_projects` nếu quota thực tế thấp hơn; mọi project phải tuân thủ quota và chính sách của Google. Worker trả header `Retry-After` và bộ đếm `project_rpm_*` / `project_rpd_*` / `next_slot_in_sec` / `limit_reason`. Backend giữ chu kỳ kiểm tra ER-2 10 giây, điều chỉnh nhịp gửi thực tế theo `project_rpm_limit` (`max(10s, 60/rpm + 0.5s)` → `12.5s` cho 5 RPM) và `next_slot_in_sec`, tạm chuyển `OFFLINE_YOLO` khi dính `429`/lỗi mạng/hết RPD, tôn trọng `Retry-After` và tự phục hồi `HYBRID` khi hết hồi chiêu và quota cho phép (không tự phục hồi nếu đạt trần 200/mission, hết RPD ngày hoặc người vận hành chủ động chọn `OFFLINE_YOLO`). RTDB chỉ giữ metadata quản trị AI và audit, cùng dữ liệu nghiệp vụ của robot. [Cấu hình Worker và phân quyền](worker-provisioning.md)
- ACK từ Nano xác nhận lệnh qua ESP32. Phiên điều khiển hết hạn sau một giây im lặng và watchdog Nano giới hạn mỗi lệnh chạy bánh khoảng 500 ms theo firmware. Di chuyển thật cần frame mới và cảm biến hợp lệ. DONE của servo xác nhận đã chạy hết chuỗi điều khiển theo thời gian. Bộ kẹp hiện thiếu cảm biến xác nhận vật còn trong hàm. [Giao thức truyền lệnh](integration-contract.md)
- Mã ArUco DICT_4X4_50 là 0 cho chai nhựa, 1 cho lon nhôm, 2 cho giấy. Xe bắt đầu tại trạm. Ước lượng vị trí theo thời gian chạy có sai số lớn vì thiếu encoder. Reconnect hủy ước lượng cũ. Một lần thả xác nhận ở trạm đặt lại gốc. Tìm kiếm có giới hạn thời gian.
- Sau DONE:DROP, backend ghi UUID và JPEG vào SQLite. Gửi lại cùng UUID giữ nguyên điểm. Worker tổng hợp dữ liệu lịch sử và các sự kiện thật. Chi phí đọc metadata hiện tăng theo số sự kiện. LAN robot là ranh giới điều khiển của HTTP bridge, nên buổi chạy thật dùng mạng robot riêng với một laptop điều khiển.

## Bằng chứng kiểm thử

| Trạng thái | Phép kiểm | Kết quả thực tế (`49d1f9d`, 03/12/2026) |
|---|---|---|
| PASS | Python `pytest` đầy đủ trên `D:\EcoRover-AI\backend_ai\.venv` | **42/42 đạt, 0 skip** (`24.64s`, Python 3.14.6, `ultralytics 8.4.226`, `openvino 2026.5.0`, `opencv-python 5.1.0.95`). Bao gồm bài suy luận YOLO26s/OpenVINO 640px thật (trước đây skip), warmup GPU không còn 0 FPS, đo FPS CPU, GPU→CPU fallback, pacing theo project RPM, tôn trọng `Retry-After`, tự phục hồi `HYBRID`, chặn phục hồi khi hết 20 RPD hoặc chọn `OFFLINE_YOLO`, cùng toàn bộ 38 bài hồi quy an toàn/FSM/transport/outbox. |
| PASS | Đo hiệu năng YOLO26s OpenVINO `imgsz=640` (3 lớp `bottle`/`can`/`paper`) trên Intel Iris Xe | **Intel Iris Xe GPU (`GPU.0` qua `xpu`)**: thời gian biên dịch nguội `5.5s–25.7s` được tách khỏi phép đo FPS; ngay sau `warmup()` đạt **28.6 FPS** (`31.9 ms`), trung bình 10 khung hình đạt **32.1 FPS** (`31.2 ms/khung`, EMA `32.0 FPS`). **OpenVINO CPU**: sau `warmup()` đạt **3.8 FPS**, trung bình 10 khung hình đạt **4.3 FPS** (`233.5 ms/khung`). **GPU→CPU fallback**: chuyển tự động về `OpenVINO CPU Fallback (640px)` an toàn khi giả lập lỗi driver OpenCL. |
| PASS | Node Worker (`collections.test.mjs`, `proxy.test.mjs`) | **2/2 đạt** (`367 ms`). Xác minh JWT/thu hồi quyền/RBAC, không lộ secret, cùng 1 người dùng gọi thành công **5 lượt trong 60s**, lượt thứ **6** bị chặn `429` (`limit_reason: project_rpm` + `Retry-After`), giới hạn **20 RPD** chặn lượt thứ 21 (`limit_reason: project_rpd` + `Retry-After`), tối đa **1 yêu cầu đang xử lý/người dùng** (`user_in_flight`), trần **200/mission**, truyền tiếp `Retry-After` từ upstream 429 và `/api/ai/quota` trả đủ bộ đếm project. |
| PASS | `workerd` và Durable Object SQLite cục bộ (`budget.runtime.cjs`) | **Đạt** trên Miniflare/Wrangler cục bộ. Cùng 1 người dùng đạt 5/5 lượt trong 60s, lượt thứ 6 trả `429` (`project_rpm` + `Retry-After`); 4 đợt x 5 lượt = 20 lượt/ngày đạt và lượt thứ 21 bị chặn `429` (`project_rpd` + `Retry-After`); tối đa 1 yêu cầu in-flight/UID xuyên project; tối đa 2 yêu cầu song song/project; khi 199/200 dưới 20 yêu cầu đồng thời chỉ nhận 1 và kết thúc ở 200. |
| PASS | Trình duyệt Chrome headless SIMULATOR (`tests/browser_smoke.py` + kiểm tra model thật) | **Đạt**. 5 route (`/`, `/features`, `/admin`, `/live`, `/cockpit`) + viewport điện thoại (`390x844`), 0 lỗi trang. Đọc được `SIMULATOR`, `DONE:GRAB`, `OK:STOP`, `syncQueue=0`, quota chưa biết `—/200`, `quotaState=—`, nút Live bị khóa. Kiểm tra riêng với model thật `best.pt` + OpenVINO iGPU trên Cockpit hiển thị `🟢 best_openvino_model: 26.2 FPS (OpenVINO Intel GPU (Intel(R) Iris(R) Xe Graphics (iGPU)) (640px))` và soi thử 1 khung hình `[OFFLINE_YOLO]` thành công. |
| PASS | Windows launcher (`start_local.bat --smoke`, `start_ai.bat --smoke`) | **Đạt** (cả hai thoát mã `0`). `start_local.bat --smoke` kiểm tra đủ 5 route `:5500`. `start_ai.bat --smoke` kiểm tra `.env`, xác thực `MODEL_SHA256` của `backend_ai/models/best.pt`, nạp OpenVINO `best_openvino_model` trên `xpu` với `{0: 'bottle', 1: 'can', 2: 'paper'}`, kiểm tra `/api/status` `:8000` và 5 route `:5500`. `git status` sạch, không chứa file nhạy cảm hay artifact bỏ qua. |
| PASS | Arduino CLI, chỉ biên dịch (từ bàn giao `282cae7`, firmware không đổi) | `arduino:avr:nano` dùng 6.826 byte flash và 473 byte RAM tĩnh. `esp32:esp32:esp32cam` với core 3.3.5 dùng 1.070.403 byte flash và 57.812 byte RAM tĩnh. Không nạp firmware thật. |
| NOT RUN | Firebase/Google/Cloudflare staging thực tế | Chưa deploy production và chưa có thông số staging được cấp quyền; chưa gọi API production hay ghi dữ liệu production. |
| HARDWARE REQUIRED | Nghiệm thu điện, cơ khí, camera và di chuyển trên robot thật | Đang chờ giao linh kiện. Cần đo thời gian dừng, hiệu chuẩn sonar/line, PWM và servo, kiểm tra UART khi có tải, thử ánh sáng/góc nhìn marker và xác nhận vật rơi vào đúng ngăn. |

## Lỗi còn lại và lưu ý kỹ thuật

- **Không có lỗi test phần mềm (0 FAIL, 0 SKIP)** sau kiểm tra toàn diện ở `49d1f9d`.
- **Cảnh báo không gây lỗi cần lưu ý**:
  1. `pytest` xuất 2 cảnh báo deprecation của thư viện bên thứ ba (`pytest-asyncio` `asyncio_default_fixture_loop_scope` chưa đặt trong `pyproject.toml`/`pytest.ini`, và `StarletteDeprecationWarning` nhắc dùng `httpx2` với `TestClient` ở bản Starlette mới) — không ảnh hưởng runtime.
  2. `npm ci` trong `cloudflare_worker` hiện cảnh báo `allow-scripts` của npm mới đối với `esbuild` và `workerd` (tuy nhiên `node cloudflare_worker/tests/budget.runtime.cjs` vẫn chạy bình thường trên Miniflare/workerd).
  3. **Bảo mật lịch sử cũ**: Các file nhạy cảm cục bộ (`ecorover-ai-firebase-adminsdk-*.json`, `backend_ai/.env`, `Rules.md`, trọng số `.pt`/OpenVINO) đều nằm trong `.gitignore` và không có trong commit nhánh `integration/stem-safety`. Tuy nhiên, credential Gemini cũ trong lịch sử gốc `d8c8b94:backend_ai/sync_env.py:19` và đầu ra cũ của `71ed47a:cloudflare_worker/scripts/setup-firebase.mjs:95` vẫn cần chủ nhóm thu hồi/xoay vòng trước khi mở staging/production.
  4. **Chưa có phần cứng & staging**: Các phép đo FPS/nhận diện với vật thật qua ESP32-CAM và kiểm thử quota với Cloudflare Worker + Google Cloud project thật chỉ thực hiện được khi có cấu hình staging và bộ linh kiện robot.

Để tái chạy toàn bộ kiểm thử từ thư mục gốc `D:\EcoRover-AI`:

```powershell
backend_ai\.venv\Scripts\python.exe -m pytest -q backend_ai/tests
node --test cloudflare_worker/tests/collections.test.mjs cloudflare_worker/tests/proxy.test.mjs
node cloudflare_worker/tests/budget.runtime.cjs
backend_ai\.venv\Scripts\python.exe tests/browser_smoke.py
.\start_local.bat --smoke
.\start_ai.bat --smoke
arduino-cli compile --fqbn arduino:avr:nano firmware_nano
arduino-cli compile --fqbn esp32:esp32:esp32cam firmware_esp32cam
```

## Việc tiếp theo và tiêu chí nghiệm thu

1. **Chủ nhóm, trước khi bật cloud/staging.** Thu hồi credential Gemini cũ trong `d8c8b94:backend_ai/sync_env.py:19` và kiểm tra các khóa từng phân phối qua cơ chế cũ (`ai_key_pool`, terminal/CI/Worker logs). Áp dụng `cloudflare_worker/database.rules.json` (mặc định từ chối đọc/ghi gốc) và cấp quyền tối thiểu cho service identity. Xoay vòng mọi secret bị lộ trước khi gán lại.
2. **Quản trị staging (Cloudflare + Firebase).** Gán tối đa 35 alias Secret (`GEMINI_KEY_01..35`) theo từng Google Cloud project tuân thủ quota & chính sách của Google. Cấu hình `ai_projects/<alias>` (mặc định `rpm=5`, `rpd=20`, hạ thấp nếu quota thực tế thấp hơn) và `ai_members/<uid>` (`enabled`, `alias`, `session`, `valid_after`). Sau khi cấu hình `WORKER_URL` trong `backend_ai/.env` (staging), kiểm thử thực tế: đăng nhập Google trên Cockpit, gọi 5 lượt ER-2 liên tiếp trong 60s thành công, lượt thứ 6 trả `429` kèm `Retry-After` -> backend tạm chuyển `OFFLINE_YOLO` -> tự phục hồi `HYBRID` sau `Retry-After`, kiểm tra chạm `20 RPD` không gửi thêm yêu cầu và thu hồi quyền giữa phiên bị từ chối ngay.
3. **Nhóm phần cứng (khi linh kiện được giao).** Kiểm tra nguồn/pin/mạch hạ mức UART 5V↔3.3V trước khi cấp điện. Nạp firmware `firmware_nano` và `firmware_esp32cam` trên bàn thử (chỉ sau khi kiểm tra đấu dây). Kê bánh, đo ENA/ENB lúc boot, kiểm tra `STOP` khi servo đang chạy, watchdog 500 ms khi rút Wi-Fi và mất tín hiệu line/sonar. Hiệu chuẩn servo, vận tốc, góc gắn camera, marker ArUco ID `0/1/2` và cự ly `2–30 cm`.
4. **Tích hợp robot thật trên `D:\EcoRover-AI`.** Đổi `ROBOT_MODE=ESP32_HTTP`, chọn `ROBOT_NETWORK=AP` (hoặc `STA` + `ESP32_STA_IP`) trong `backend_ai/.env`, khởi động `start_ai.bat`, bấm Kết nối trên Cockpit, chạy lần lượt `bottle` (ID 0), `can` (ID 1), `paper` (ID 2) và đối chiếu vật thực, ảnh nén, `DONE:DROP`, `event_id` duy nhất và số liệu `/live`. Ghi lại kết quả nghiệm thu vào bảng trên trước khi mở PR merge `integration/stem-safety` vào `main`.

## Danh sách file của nhánh tích hợp

56 đường dẫn trong `git diff --name-status d8c8b94..49d1f9d`. A là thêm, M là sửa, D là xóa. Commit tài liệu cuối cập nhật tệp `docs/AI_HANDOFF.md` đã có trong danh sách.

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
M	frontend_web/dev-server.mjs
M	frontend_web/i18n.js
M	frontend_web/live.html
M	frontend_web/live.js
M	frontend_web/styles.css
A	launcher.py
M	start_ai.bat
M	start_local.bat
A	tests/browser_smoke.py
```
