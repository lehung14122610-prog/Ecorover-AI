# AI-Thinker ESP32-CAM / OV2640

Compile firmware_esp32cam.ino for esp32:esp32:esp32cam (Espressif Arduino 3.x). UART1 RX GPIO13 / TX GPIO14 connects to the Nano. These pins are shared with microSD; leave the SD interface unused. USB-MB uses UART0 for upload and setup diagnostics. See [Nano wiring](../firmware_nano/README.md) for the level shifter and power supplies.

For STA, create an ignored wifi_local.h with STA_SSID and STA_PASSWORD string macros. Optional AP_PASSWORD must be at least eight characters. Without it a one-boot pairing password appears on USB serial (115200). The bridge waits up to eight seconds for STA and falls back to WPA2 AP, including on later STA loss; read the selected IP on USB. Use an isolated robot LAN. A peer on that LAN can send commands; network access is the control trust boundary.

GET :81/stream supplies MJPEG. GET /health supplies protocol, epoch, network, camera status and capabilities. /cmd and /result use the contract in [integration-contract.md](../docs/integration-contract.md). Pending HTTP results do not imply a Nano ACK. Fetching a result cannot re-run the actuator. A quiet control link expires the bridge epoch after one second even if the last command completed; a fresh STOP handshake is required. Pending commands have a shorter poll timeout. STOP takes priority over a pending grab/drop and invalidates previous motion epochs. Use a single control laptop.

Check actual PSRAM, camera pin variant, UART voltage, STOP/reconnect and video stalls on the target board before powered ground trials.
