# Bàn giao EcoRover AI

Ngày 03/12/2026 · Nhánh cục bộ `integration/stem-safety` · Base `d8c8b94`

**Commit mã nguồn đã kiểm thử** `90e323077ccaffe26dc53dcba2df17cf97a5fae6`. Commit kế tiếp chỉ cập nhật tài liệu. Chạy `git rev-parse HEAD` để lấy SHA bao gồm bản bàn giao. Nhánh nằm tại `D:\EcoRover-AI` và chưa được push.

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

**IN PROGRESS** — Không còn thay đổi mã nguồn đang làm dở. **TODO** — Chủ nhóm cấp model và cấu hình staging, sau đó nhóm phần cứng nghiệm thu trên robot. Chưa có xác nhận reset hạn mức để chuyển quyền thực thi sang Antigravity.

## Quyết định và hợp đồng tích hợp

- Worker chọn model và project. Mỗi lượt gọi upstream được đặt chỗ nguyên tử trong Durable Object. Các tài khoản chung mission ID dùng chung trần 200. Mặc định mỗi UID có 3 lượt/phút và 1 yêu cầu đang chạy, mỗi project có 5 lượt/phút, 20 lượt/ngày theo giờ Thái Bình Dương và 2 yêu cầu đang chạy. Chủ nhóm hạ các mức project theo quota được cấp. Lỗi 429 đưa project vào cooldown và backend chuyển sang OFFLINE_YOLO. RTDB chỉ giữ metadata quản trị AI và audit, cùng dữ liệu nghiệp vụ của robot. [Cấu hình Worker và phân quyền](worker-provisioning.md)
- ACK từ Nano xác nhận lệnh qua ESP32. Phiên điều khiển hết hạn sau một giây im lặng và watchdog Nano giới hạn mỗi lệnh chạy bánh khoảng 500 ms theo firmware. Di chuyển thật cần frame mới và cảm biến hợp lệ. DONE của servo xác nhận đã chạy hết chuỗi điều khiển theo thời gian. Bộ kẹp hiện thiếu cảm biến xác nhận vật còn trong hàm. [Giao thức truyền lệnh](integration-contract.md)
- Mã ArUco DICT_4X4_50 là 0 cho chai nhựa, 1 cho lon nhôm, 2 cho giấy. Xe bắt đầu tại trạm. Ước lượng vị trí theo thời gian chạy có sai số lớn vì thiếu encoder. Reconnect hủy ước lượng cũ. Một lần thả xác nhận ở trạm đặt lại gốc. Tìm kiếm có giới hạn thời gian.
- Sau DONE:DROP, backend ghi UUID và JPEG vào SQLite. Gửi lại cùng UUID giữ nguyên điểm. Worker tổng hợp dữ liệu lịch sử và các sự kiện thật. Chi phí đọc metadata hiện tăng theo số sự kiện. LAN robot là ranh giới điều khiển của HTTP bridge, nên buổi chạy thật dùng mạng robot riêng với một laptop điều khiển.

## Bằng chứng kiểm thử

| Trạng thái | Phép kiểm | Kết quả thực tế |
|---|---|---|
| PASS | Python trên clone sạch | 38 đạt. Bao gồm mất camera/sonar/Wi-Fi, ACK sai/rỗng/timeout, STOP và reconnect, ER-2 lỗi 429/hết lượt/mất mạng, giới hạn vòng tìm, sai marker, kẹp/thả thất bại, 3 chu kỳ phân loại và outbox bị mất phản hồi sau khi ghi. |
| NOT RUN | 1 bài suy luận YOLO/OpenVINO bằng trọng số đội | Pytest skip vì thiếu `backend_ai/models/best.pt`. Các bài logic lọc, theo dõi và FSM đã chạy. Chưa đo FPS trên Iris Xe. |
| PASS | Node Worker | 2 bài tích hợp đạt với JWT được ký bằng khóa test, mock Firebase/Gemini và dữ liệu giả. Kiểm tra từ chối truy cập, request hợp lệ, phản hồi không lộ khóa và ghi sự kiện trùng. |
| PASS | workerd và Durable Object SQLite cục bộ | Khi đã dùng 199 lượt, 20 yêu cầu đồng thời chỉ được nhận 1 và bộ đếm kết thúc ở 200. Đạt cả các bài giới hạn theo UID, project, ngày và số yêu cầu đang chạy. |
| PASS | Chrome headless trên clone sạch, FastAPI và WebSocket cục bộ | Home, Features, Cockpit, Live, Admin và kích thước màn hình điện thoại. Đọc được DONE:GRAB và OK:STOP trong simulator, quota chưa biết và nút Live bị khóa. Lượt đầu Chrome đóng trước khi tải trang. Chạy lại từ tiến trình bỏ biến môi trường Chrome/Electron kế thừa đã đạt. |
| PASS | Windows, clone sạch | `start_local.bat --smoke` kiểm tra được 5 route. `start_ai.bat --smoke` tạo venv và .env rồi thoát mã 1 đúng dự kiến với thông báo cần MODEL_SHA256. Git status vẫn sạch. Bộ test backend và Chrome trên clone dùng dependencies kiểm thử đã cài trên máy. |
| PASS | Arduino CLI, chỉ biên dịch | `arduino:avr:nano` dùng 6.826 byte flash và 473 byte RAM tĩnh. `esp32:esp32:esp32cam` với core 3.3.5 dùng 1.070.403 byte flash và 57.812 byte RAM tĩnh. |
| NOT RUN | Firebase/Google/Cloudflare staging, khởi động đầy đủ với model thật | Thiếu cấu hình staging được cấp quyền và bộ trọng số đội. Chưa gọi API production, ghi dữ liệu production hoặc nạp firmware. |
| HARDWARE REQUIRED | Nghiệm thu điện, cơ khí, camera và di chuyển | Cần đo thời gian dừng, hiệu chuẩn sonar/line, PWM và servo, kiểm tra UART khi có tải, thử ánh sáng/góc nhìn marker và xác nhận vật rơi vào đúng ngăn. |

Không có bài test phần mềm nào còn FAIL sau lượt kiểm tra lại. Để tái chạy từ thư mục gốc, dùng venv có dependencies backend, pytest và Playwright, Chrome đã cài, cùng Node có Miniflare của Wrangler cho bài workerd. Khi chạy từ ứng dụng Electron, dùng cửa sổ PowerShell mới nếu Chrome thoát trước khi mở trang.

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

1. **Chủ nhóm, trước khi bật cloud.** Thu hồi credential Gemini cũ trong `d8c8b94:backend_ai/sync_env.py:19` và kiểm tra các khóa từng được phân phối qua cơ chế cũ. `71ed47a:cloudflare_worker/scripts/setup-firebase.mjs:95` từng in secret quản trị. Script cũ cũng từng ghi rules đọc công khai ở gốc. Kiểm tra terminal/CI/Worker logs và RTDB cũ, thay secret bị ảnh hưởng, áp dụng rules mặc định từ chối và cấp đủ quyền tối thiểu cho service identity. Lần rà soát chỉ bao phủ repo, lịch sử Git và reflog cục bộ. Log cloud/CI chưa được cung cấp. Firebase web identifier ở `frontend_web/config.js` là cấu hình client công khai. Lịch sử Git được giữ nguyên.
2. **Chủ model, sau đó người kiểm thử.** Cấp file best.pt của đội hoặc URL HTTPS được phép truy cập, cùng SHA-256 từ chủ model. Đặt MODEL_SHA256 và MODEL_URL khi cần tải. Token tải tạm thời được truyền qua môi trường tiến trình. Chạy `start_ai.bat --smoke` và bài pytest đang skip, xác minh nhận diện ba lớp với OpenVINO trên EliteBook, ghi FPS GPU/CPU khi bật và tắt ER-2. [Onboarding backend](../backend_ai/README.md)
3. **Quản trị staging.** Gán 35 alias Secret qua dashboard hoặc prompt ẩn, cấu hình UID → project/mission và áp limits phù hợp quota thật. Kiểm tra tài khoản hợp lệ, gỡ quyền giữa phiên, tình huống hết quota và replay cùng event_id với dữ liệu thử nghiệm. Cần thấy tài khoản bị thu hồi bị từ chối, OFFLINE_YOLO tiếp tục xử lý và điểm chỉ tăng một lần.
4. **Nhóm phần cứng.** Kiểm tra nguồn/pin/UART hạ mức trước khi cấp điện. Kê bánh, đo ENA/ENB lúc boot, STOP khi servo đang chạy, watchdog khi rút Wi-Fi và mất tín hiệu line/sonar. Hiệu chuẩn servo, vận tốc, marker và cự ly. Sau đó chạy từng loại rác tại sân thử và đối chiếu vật thực, ảnh, DONE:DROP, event_id và điểm. [Sơ đồ và kiểm tra Nano](../firmware_nano/README.md) · [Thiết lập ESP32-CAM](../firmware_esp32cam/README.md)
5. **Antigravity, sau khi người dùng xác nhận reset.** Mở nhánh tích hợp trên máy này, đối chiếu SHA bằng `git rev-parse HEAD`, tiếp nhận các đầu vào trên rồi chạy các phép nghiệm thu còn lại. Ghi kết quả staging và phần cứng vào bảng kèm ngày, cấu hình và SHA. Nếu thay giao thức, cập nhật cả tài liệu hợp đồng.

## Danh sách file của nhánh tích hợp

56 đường dẫn trong `git diff --name-status d8c8b94..90e3230`. A là thêm, M là sửa, D là xóa. Commit tài liệu cuối cập nhật hai tệp đã có trong danh sách.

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
