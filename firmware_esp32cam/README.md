# AI-Thinker ESP32-CAM / OV2640 & OV3660 (EcoRover CAM v2)

## Verified Build & Flash Settings

- **Board**: `AI Thinker ESP32-CAM` (`esp32:esp32:esp32cam`)
- **ESP32 Arduino Core**: verified with `esp32:esp32` **`4.0.0`** (compatible with Espressif Arduino 3.x/4.x)
- **Flash settings (confirmed booting)**: **Flash Mode `DIO`**, **Flash Frequency `40 MHz`**, `CPUFreq=240`, `PartitionScheme=huge_app`
  - FQBN: `esp32:esp32:esp32cam:UploadSpeed=115200,CPUFreq=240,FlashFreq=40,FlashMode=dio,PartitionScheme=huge_app,DebugLevel=none,EraseFlash=none`
- **Serial USB**: `115200` baud (upload and USB boot diagnostics)
- **UART to Arduino Nano**: `9600` baud (`Serial1`: RX GPIO13 / TX GPIO14; shared with microSD, leave SD unused). See [Nano wiring](../firmware_nano/README.md) for the level shifter and power supplies.
- **Current hardware bench status**: Wi-Fi AP (`EcoRover`, `192.168.4.1`) confirmed booting to `SETUP_END NETWORK=AP`. Camera sensor (OV2640/OV3660), `/health` from laptop, Nano UART bridge, and physical emergency stop are pending hardware assembly and bench test.

## Wi-Fi & Security

For STA, create an ignored `wifi_local.h` with `STA_SSID` and `STA_PASSWORD` string macros. Optional `AP_PASSWORD` must be 8–63 characters. Without it a one-boot pairing password appears on USB serial (`115200`). The bridge waits up to eight seconds for STA and falls back to WPA2 AP, including on later STA loss; read the selected IP on USB (`AP_IP=...` / `STA_IP=...`). Use an isolated robot LAN. A peer on that LAN can send commands; network access is the control trust boundary.

## HTTP & UART Protocol

GET `:81/stream` supplies MJPEG. GET `/health` supplies `protocol`, `epoch`, `network`, `camera` status and `capabilities`. `/cmd` and `/result` use the contract in [integration-contract.md](../docs/integration-contract.md). Pending HTTP results do not imply a Nano ACK. Fetching a result cannot re-run the actuator. A quiet control link expires the bridge epoch after one second even if the last command completed; a fresh `STOP` handshake is required. Pending commands have a shorter poll timeout. `STOP` takes priority over a pending grab/drop and invalidates previous motion epochs. Use a single control laptop.

Check actual PSRAM, camera sensor/pin variant, UART voltage, STOP/reconnect and video stalls on the target board before powered ground trials.
