# Classic Nano V3.0 / ATmega328P Wiring & Dual Profiles (`LINE5` / `OPEN_FIELD`)

Arduino Nano V3 (`ATmega328P`, 30.720 B Flash, 2.048 B SRAM) hỗ trợ **hai cấu hình độc lập, tách biệt bằng mã biên dịch và tự khai báo qua lệnh `I`**:

1. **`firmware_nano/firmware_nano.ino`** (`ROVER_PROFILE_OPEN_FIELD = 0`, mặc định — **`LINE5`**): giữ nguyên hoàn toàn 5 mắt dò line `A0..A4` + nút dừng khẩn NC `A5` (tương thích ngược 100% với bản đợt 01–03).
2. **`firmware_nano_open_field/firmware_nano_open_field.ino`** (`ROVER_PROFILE_OPEN_FIELD = 1` — **`OPEN_FIELD`**): cấu hình sân trường không vạch dùng 2 encoder quang `HC-020K` (`A0/A1`) + `GY-521 MPU6050` (`A2/A3` SoftI2C cực thu hở) + kẹp cố định `D11`; chân `A5` để trống hoàn toàn (không trang bị nút E-STOP vật lý NC).

Xem [sơ đồ mạch và bảng đấu dây chi tiết của OPEN_FIELD](../docs/hardware/open-field-wiring.md) để đối chiếu hai nhánh nguồn, mức UART và các cảm biến.

## Sơ đồ kết nối tổng quát

```mermaid
flowchart LR
    Laptop <-->|"Wi-Fi HTTP / MJPEG"| ESP["AI-Thinker ESP32-CAM"]
    ESP -->|"GPIO14 TX → D0 RX"| Nano
    Nano -->|"D1 TX → 1k/2k divider → GPIO13 RX"| ESP
    Nano -->|"D5/D6 PWM + D4/D7/D8/D12"| L298N
    L298N --> Left["2 motor TT trái"]
    L298N --> Right["2 motor TT phải"]
    Nano -->|"D9/D11 (Timer1)"| Servos["Cổ / Kẹp cố định"]
    Sonar["HC-SR04"] <-->|"D3 TRIG / D2 ECHO"| Nano
    Switch["Nút dừng khẩn NC về GND"] -->|"A5 (chỉ LINE5; OPEN_FIELD để trống)"| Nano
    Enc["OPEN_FIELD: 2x HC-020K"] -->|"A0 trái / A1 phải (PCINT1)"| Nano
    IMU["OPEN_FIELD: GY-521 MPU6050"] <-->|"A2 SDA / A3 SCL (Open-Drain)"| Nano
    Line["LINE5: 5 mắt dò line"] -->|"A0..A4 (chỉ LINE5)"| Nano
```

## Bảng chân theo từng cấu hình

| Chân Nano | Dùng chung (cả hai cấu hình) | Cấu hình `LINE5` (`firmware_nano.ino`) | Cấu hình `OPEN_FIELD` (`firmware_nano_open_field.ino`) |
|---|---|---|---|
| `D0 RX` / `D1 TX` | UART 9600 8N1 với ESP32-CAM (`D1` qua cầu phân áp `1k/2k` → `GPIO13`) | Giữ nguyên | Giữ nguyên |
| `D5` / `D6` | `L298N ENA` / `ENB` (Timer0 PWM, tháo jumper, kéo xuống `10 kΩ`) | Giữ nguyên | Giữ nguyên |
| `D4` / `D7` & `D8` / `D12` | `IN1/IN2` (trái) & `IN3/IN4` (phải) | Giữ nguyên | Giữ nguyên |
| `D9` / `D10` / `D11` | `D9`: Cổ camera (`SG90`), `D11`: Kẹp rác (`MG90S`) — Timer1 | `D10`: Servo nâng hạ (`MG90S`) | **`D10`: Trống (đã bỏ cơ cấu nâng hạ)** · **`D11`: Kẹp cố định MG90S** (10° mở / 85° khép, đóng 100 ms / mở 500 ms tự detach, nguồn LM2596 5V riêng chung GND) |
| `D3` / `D2` | `HC-SR04 TRIG` / `ECHO` (`INT0`) | Giữ nguyên | Giữ nguyên |
| `A0` / `A1` | — | Line sensor #1 / #2 (`INPUT_PULLUP`) | **HC-020K trái (`PCINT8`) / phải (`PCINT9`)**, chống dội ≥ 250 µs |
| `A2` / `A3` | — | Line sensor #3 / #4 (`INPUT_PULLUP`) | **SoftI2C cực thu hở `SDA` / `SCL`** tới GY-521 (timeout 150 µs, không đẩy 5 V) |
| `A4` | — | Line sensor #5 (`INPUT_PULLUP`) | Để trống |
| **`A5`** | — | **Nút dừng khẩn NC về GND — hở mạch (`HIGH`) = DỪNG KHẨN** | **Để trống hoàn toàn (không trang bị nút NC vật lý; phanh qua `S`, Cockpit, `Space`, WDT, sonar)** |

## Giao thức Serial ASCII (`9600 8N1`: `<id> <cmd>\n`)

| Lệnh | Phản hồi `LINE5` | Phản hồi `OPEN_FIELD` | Ghi chú |
|---|---|---|---|
| `S` | `OK:STOP` | `OK:STOP` | Dừng PWM, hủy servo, xả khóa |
| `I` | `ID:V2,LINE5,NC:<0\|1>` | `ID:V2,OPEN,NC:NONE,IMU:<0\|1>` | Đọc được ngay cả khi đang khóa; `NC:NONE` báo trung thực không có nút E-STOP A5 |
| `M` | `ERR:PROFILE` | `TEL2:<ms>,<encL>,<encR>,<yawCdeg>,<distCode>,<flagsHex>` | Khung compact < 50 ký tự, không cấp phát động `String`; bit `0x01` luôn `0` |
| `T` | `LINE:00000..11111` | `LINE:NONE` | Không bao giờ giả mạo `LINE:00000` khi không lắp thanh line |
| `Q` | `DIST:2..400` / `ERR:SONAR` | `DIST:2..400` / `SONAR:NO_ECHO` / `ERR:SONAR_NEAR` / `ERR:SONAR_TIMEOUT` | Tách rõ ngoài tầm > 4 m với quá gần (< 2 cm) và lỗi dây |
| `F`/`V`/`B`/`L`/`R`/`Y`/`Z` | `OK:MOVE:<c>` | `OK:MOVE:<c>` | `V`=bò chậm có lực khởi động ngắn (mặc định PWM `160` trong `120 ms` rồi hạ xuống `110`), `Y`/`Z`=quay chậm (`100`), watchdog `500 ms` |
| `V?` / `VK<60..255>` / `VH<60..255>` / `VT<0..250>` | `ERR:COMMAND` | `CREEP:K...,H...,T...` / `OK:CREEP:...` | Đọc / tinh chỉnh runtime lực khởi động (`VK`), tốc độ chậm (`VH`) và thời lượng khởi động (`VT` ms) của lệnh `V` (chỉ khi xe đang dừng) |
| `G`/`D` | `DONE:GRAB` / `DONE:DROP` | `DONE:GRAB` / `DONE:DROP` | `OPEN_FIELD`: kẹp cố định D11 (đóng 85° giữ xung 100 ms / mở 10° giữ xung 500 ms rồi tự detach, lệnh trùng không cấp xung lại). Chỉ xác nhận hoàn tất servo (không có cảm biến giữ vật) |
| `BT1` / `BT0` / `BT?` | `ERR:COMMAND` | `OK:BENCH:ON` / `OK:BENCH:OFF` / `BENCH:...,ESTOP:NONE,...` | Chế độ kiểm tra bàn qua USB Serial Monitor (9600, Newline): khóa cứng động cơ L298N (`ERR:BENCH_LOCK`) |

## Kết quả biên dịch kiểm chứng (`arduino-cli`, `arduino:avr@1.8.8`, chưa nạp)

- `firmware_nano` (`LINE5`, `arduino:avr:nano`): **7.108 B (23%) Flash** · **491 B (23%) SRAM** (còn 1.557 B tự do).
- `firmware_nano_open_field` (`OPEN_FIELD`, `arduino:avr:nano` & `cpu=atmega328old`): **12.416 B (40%) Flash** · **471 B (22%) SRAM** (còn 1.577 B tự do, 0 warning).

## Cách quay lại cấu hình `LINE5` cũ (Rollback)

1. Tháo dây `HC-020K` (`A0/A1`) và `GY-521` (`A2/A3`), cắm lại 5 mắt dò line vào `A0..A4` (giữ nguyên `A5` NC).
2. Nạp lại `firmware_nano/firmware_nano.ino` cho Nano.
3. Trong Cockpit chọn cấu hình `LINE5` (hoặc giữ mặc định `ROVER_PROFILE=LINE5`).

Xem chi tiết quy trình lắp, kiểm tra bàn và hiệu chuẩn thực tế tại [hardware-assembly-calibration-dot05.md](../docs/hardware-assembly-calibration-dot05.md).
