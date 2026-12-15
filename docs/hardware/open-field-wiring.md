# Sơ đồ mạch điện EcoRover AI

Cấu hình `OPEN_FIELD` dùng Arduino Nano V3 ATmega328P, ESP32-CAM với camera OV3660, driver L298N, bốn động cơ DC, HC-SR04, hai encoder HC-020K, GY-521 MPU6050 và hai servo. Bảng chân bám theo [mã Nano OPEN_FIELD](../../firmware_nano_open_field/firmware_nano_open_field.ino#L32-L36) và [UART trong mã ESP32-CAM](../../firmware_esp32cam/firmware_esp32cam.ino#L214). Số đo trên bàn được ghi ngày 15/12/2026.

## 1. Mạch nguồn

![Mạch nguồn với hai hộp pin, hai LM2596 và các nhánh tải](open-field-power.svg)

| Điểm đấu | Kết nối | Trạng thái |
| --- | --- | --- |
| Hộp pin A → `IN+` / `IN−` của hai LM2596 | Dương cấp tới `IN+` của từng buck sau bảo vệ. Âm về GND chung. Hai buck cùng đầu vào theo bố trí thử đã ghi. | Đo tại đầu vào buck cũ: **8,0 V**. |
| LM2596 cũ `OUT+` → `+5V_NANO` | Cấp trực tiếp vào chân **5V** của Nano, VCC của HC-SR04 và VCC của hai HC-020K loại 5 V. | Đo **4,9 V**. Nano và hai encoder đã sáng đèn. Đèn sáng chỉ xác nhận có nguồn. |
| LM2596 mới `OUT+` → `+5V_CAM` | Cấp trực tiếp vào chân **5V** của ESP32-CAM. Cáp OV3660 cắm đúng chiều vào giắc camera trên bo. | Đo **5,0 V**. ESP32 đã báo `camera: true`, `camera_model: OV3660` trong một lần thử. |
| Nguồn hai servo | Dây nguồn servo nối thẳng về cọc nguồn và GND. Thử nhánh từ buck cũ riêng với tải, chỉ ghép vào đường Nano khi còn đủ dòng và điện áp giữ ổn định. Nếu điện áp sụt hoặc Nano reset, dùng nguồn 5 V riêng đủ dòng, chung GND. | Cần đo khi cả SG90 và MG90S chuyển động. |
| Hộp pin B → motor | Bố trí đề xuất: dương qua bảo vệ quá dòng và công tắc ngắt tải DC tới `VS/VM` của L298N sau khi xác nhận điện áp động cơ, pin và driver. | Chưa xác nhận nhánh `VM` cuối cùng trên xe. |
| GND chung | Nối âm hai hộp pin, `IN−/OUT−` của hai LM2596 loại chung âm, GND Nano, ESP32-CAM, L298N, cảm biến và servo. Dây hồi motor và servo về điểm GND riêng của nhánh tải trước khi gặp GND chung. | GND là mốc chung cho UART và các tín hiệu. |

Giữ `+5V_NANO` và `+5V_CAM` độc lập. Nối các dây nguồn tải bằng cọc hoặc đầu nối đủ dòng. Tránh đưa dòng servo/motor qua breadboard, chân 5V của Nano, USB hoặc cọc 5V của L298N. Tắt nguồn và rút USB trước khi đổi dây hoặc đo thông mạch. Khi đổi sang cấp điện qua USB hay đế MB, tách nguồn 5 V ngoài và các đường tín hiệu có thể cấp điện ngược cho bo đang tắt.

Kiểm tra điện áp và cực tính pin theo nhãn thực tế. LM2596 là mạch hạ áp và cần điện áp đầu vào đủ dư để giữ đầu ra 5 V. Chọn cầu chì, dây, công tắc DC và điều kiện tải theo định mức linh kiện thực tế, kể cả dòng khởi động và nhiệt độ module. [Datasheet LM2596](https://www.ti.com/lit/ds/symlink/lm2596.pdf)

## 2. Mạch tín hiệu và bảng dây

![Mạch tín hiệu Nano OPEN_FIELD và mạng điện trở UART](open-field-signals.svg)

| Nano | Đầu bên kia | Dây tín hiệu và cấp nguồn |
| --- | --- | --- |
| `D0 / RX` | ESP32-CAM `GPIO14 / TX` | Nhận từ nút **B13** trong mạch thử bên dưới. |
| `D1 / TX` | ESP32-CAM `GPIO13 / RX` | Qua cầu phân áp **1 kΩ / 2 kΩ**. Lấy tín hiệu tại nút **C4**. |
| `D2` | HC-SR04 `ECHO` | Cảm biến → Nano. Cấp VCC 5 V và GND cho HC-SR04. |
| `D3` | HC-SR04 `TRIG` | Nano → cảm biến. |
| `D4` | L298N `IN1` | Chiều kênh A (bên trái). |
| `D5` | L298N `ENA` | PWM kênh A. Tháo jumper ENA, thêm **10 kΩ từ ENA về GND**. |
| `D6` | L298N `ENB` | PWM kênh B. Tháo jumper ENB, thêm **10 kΩ từ ENB về GND**. |
| `D7` | L298N `IN2` | Chiều kênh A. |
| `D8` | L298N `IN3` | Chiều kênh B (bên phải). |
| `D9` | Tín hiệu servo SG90 | Xoay cổ camera. Nguồn và GND lấy ở nhánh servo. |
| `D11` | Tín hiệu servo MG90S | Ngàm kẹp cố định. Nguồn và GND lấy ở nhánh servo. |
| `D12` | L298N `IN4` | Chiều kênh B. |
| `A0` | Encoder sau **trái** `OUT` | Một kênh xung, Nano bật `INPUT_PULLUP`. Cấp nguồn theo nhãn module, dùng đầu ra số. |
| `A1` | Encoder sau **phải** `OUT` | Giống encoder trái. |
| `A2` | GY-521 `SDA` | SoftI2C open-drain, kéo lên đường logic 3,3 V. |
| `A3` | GY-521 `SCL` | SoftI2C open-drain, kéo lên đường logic 3,3 V. |
| `D10`, `D13`, `A4`, `A5` | Để trống | `D10` không gắn servo nâng. `A5` không gắn nút NC trên cấu hình này. |

**GY-521.** Cấp VCC theo đúng phiên bản breakout. Nếu bo có ổn áp và ghi hỗ trợ 5 V ở `VCC`, vẫn kiểm tra mức nghỉ của `SDA/SCL` khoảng **3,3 V** so với GND. Nếu module chỉ hỗ trợ 3,3 V, cấp nguồn 3,3 V phù hợp. Chỉ thêm điện trở kéo lên về logic 3,3 V khi bo chưa có, ví dụ **4,7 kΩ mỗi đường** cho dây ngắn khi mức logic và dạng xung phù hợp. Xác định trạng thái `AD0` theo module: thấp cho `0x68`, cao theo mức logic của module cho `0x69`. Mã Nano thử cả hai địa chỉ. `INT`, `XDA` và `XCL` để trống.

**Lắp cảm biến.** HC-SR04 gá phía trên ngàm, hướng thẳng ra trước. Kiểm tra khoảng cách cả khi ngàm mở, đóng và đang giữ vật để phát hiện ngàm hoặc vật che vùng đo. Khi thử encoder, quay từng bánh sau và kiểm tra riêng số đếm trái/phải. [Datasheet HC-SR04](https://cdn.sparkfun.com/datasheets/Sensors/Proximity/HCSR04.pdf)

### UART trên breadboard

Dùng **5 điện trở 1 kΩ** nếu cần dựng lại đúng mạng điện trở đã thử. Các lỗ chữ **A–E cùng số** dưới đây là cùng nút trên một nửa breadboard tiêu chuẩn. Đo thông mạch trước khi cấp nguồn.

| Linh kiện hoặc dây | Hai đầu nối |
| --- | --- |
| R1 | A1 → A4 |
| R2 | B4 → B7 |
| R3 | A7 → A10 |
| R4 | C13 → C16 |
| R5 | D16 → D10 |
| Nano `D1 / TX` | B1 |
| Nano `D0 / RX` | A13 |
| ESP32-CAM `GPIO13 / RX` | C4 |
| ESP32-CAM `GPIO14 / TX` | B13 |
| GND chung | B10 và C10, cùng nút hàng 10 |

- **Nano → ESP32:** R1 nối từ TX Nano đến C4. R2 và R3 nối tiếp từ C4 xuống GND. Với TX ở 5 V, cầu phân áp cho mức cao danh định khoảng **3,33 V**. Đo thử C4 được **3,1 V**.
- **ESP32 → Nano:** `GPIO14` và `D0` cùng nối nút B13, đo thử **3,2 V**. R4 và R5 là nhánh thử kéo tải xuống GND. Nút giữa C16 đo **1,6 V** và không nối vào `D0`. Đo ở trạng thái UART nghỉ để đối chiếu các số này.
- Hai bo dùng **9600 baud, 8N1**. Tháo hai dây UART khi nạp Nano hoặc thử qua USB Serial Monitor. Để khe microSD trống vì `GPIO13/14` đang dùng cho UART. [Datasheet ESP32](https://documentation.espressif.com/ESP32_datasheet_en.pdf#page=52) · [Arduino Nano](https://docs.arduino.cc/hardware/nano/)

## 3. L298N và bốn động cơ

| Cọc trên L298N | Đấu dây |
| --- | --- |
| `OUT1`, `OUT2` | Hai motor bên trái mắc song song, mỗi motor có một dây vào `OUT1` và một dây vào `OUT2`. |
| `OUT3`, `OUT4` | Hai motor bên phải mắc song song, mỗi motor có một dây vào `OUT3` và một dây vào `OUT4`. |
| `VS` / `VM` / `+12V` | Nguồn công suất theo điện áp thực của động cơ và module. `+12V` là nhãn cọc thường gặp. |
| `GND` | GND chung. |
| `5V` và jumper `5V-EN` / `5V REG` | Xác định trên module thật. Nếu dùng ổn áp trên module và `VM` nằm trong dải cho phép, để cọc `5V` trống. Chỉ cấp 5 V ngoài khi tài liệu hoặc phép kiểm tra của đúng module xác nhận jumper đã tách ổn áp và cọc `5V` là đầu vào logic. |

**Điểm dừng trước khi cấp lại L298N.** Lần thử trên bàn ghi `5V ≈ 5,0 V` và `VM ≈ 4,1 V` trong phép đo với **1 kΩ**, khi đang chẩn đoán hồi áp. Driver đã được tách khỏi mạch thử. Giữ L298N tách nguồn và các dây điều khiển cho đến khi kiểm tra lại đúng jumper, đường 5 V và `VM`, sau đó thử driver riêng bằng nguồn giới hạn dòng. Trước khi ghép motor, đối chiếu tổng dòng khởi động/kẹt trục của **hai motor trên mỗi kênh**, khả năng tản nhiệt của module và độ sụt áp. [Datasheet L298](https://www.st.com/resource/en/datasheet/l298.pdf)

## 4. Kiểm tra theo thứ tự

1. **Tháo tải.** Kiểm tra thông mạch GND, cực tính tại từng đầu cắm và việc tách hai đường dương 5 V. Đo từng LM2596 trước rồi đo ngay ở chân tải khi có điện.
2. **Thử riêng Nano và cảm biến.** Để nhánh motor ngắt, rút UART khi dùng USB. Gửi `1 I` trên Nano Serial Monitor ở `9600` và chọn Newline. Firmware đúng trả `ID:V2,OPEN,NC:NONE,IMU:<0|1>`. Gửi `2 Q` với vật phẳng phía trước để kiểm tra sonar. Quay từng encoder và kiểm tra hai bộ đếm ở lệnh `M`; kiểm tra IMU có `IMU:1` sau khi nhận diện.
3. **Ghép ESP32-CAM.** Rút USB và ngắt nguồn trước khi nối UART. Đo mức nghỉ tại C4/B13, kiểm tra `/health` và phản hồi thật từ Nano. Camera có hình chỉ xác nhận nhánh camera, còn hoạt động UART cần một phản hồi Nano.
4. **Thử servo và motor.** Kê chắc xe để bánh rời mặt đất. Có thể gửi `3 BT1` để khóa điều khiển bánh khi đang thử servo, vẫn ưu tiên giữ ngắt nguồn motor. Sau khi xác minh L298N và nguồn tải, thử từng kênh rồi mới thử cả hai. Chỉ đảo dây riêng của motor chạy ngược khi đã cắt nguồn. Kiểm tra chức năng dừng bằng lệnh `S` trên giá kê trước khi chạy dưới đất. Trong cấu hình này, `S` là dừng bằng firmware. Đường ngắt nguồn motor vẫn là công tắc DC trong sơ đồ.
