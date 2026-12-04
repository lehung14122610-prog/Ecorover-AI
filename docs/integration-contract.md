# EcoRover integration contract

Gemini traffic terminates at the Worker. Each verified team member uses a server-assigned project, rate budget (5 RPM and 20 RPD per Google Cloud project, 200 calls/mission, max 1 in-flight request per user, max 2 concurrent per project) and session. The Worker returns `Retry-After` and project RPM/RPD counters; the backend keeps the 10-second ER-2 check cycle, adjusts request dispatch timing to the project's actual RPM/slot availability, drops to `OFFLINE_YOLO` during cooldown or quota exhaustion, and automatically recovers `HYBRID` when `Retry-After` expires and quota allows. Live streaming requires a separately supported proxy. Robot telemetry and autonomy must distinguish simulation, actual ACKs and unknown sensor state. Physical collection events originate after a validated drop. Hardware verification is separate from software regression tests.

See [Worker configuration and HTTP contract](worker-provisioning.md). The legacy lease and admin key mutation routes have been removed.

ESP32_HTTP gets its address from robot_config.py (AP/STA profile, optional ESP32_IP or explicit Cockpit Connect). ESP camera stream is always on that rover at :81/stream. POST /api/robot/connect requires fresh video, health protocol=1, real STOP, distance and five clear line bits. Hardware motion requires fresh frames and sensors. Change ROBOT_MODE and restart to switch simulator/hardware. Emergency stop latches hardware until explicit reconnect.

Bridge /cmd accepts c, seq, epoch. GET /health returns protocol, network, epoch. /cmd or /result returns 202 while the correlated Nano reply is pending; final HTTP 200 contains the exact reply and X-Rover-Seq / X-Rover-Epoch. STOP preempts, changes epoch and invalidates queued movement. Firmware must reject out-of-order requests and discard late UART replies. V = slow forward, H = heartbeat, T = LINE:00000..11111, Q = DIST:2..400. Sensor failure is ERR, never zero.

Nano and ESP firmware implement protocol v1. See [Nano pin map](../firmware_nano/README.md) and [ESP bridge](../firmware_esp32cam/README.md).

Collection delivery: DONE:DROP creates one UUID and JPEG in local SQLite. A single delivery task retries with capped exponential backoff. Worker /api/logs uses Firebase conditional creation for the content-addressed image followed by immutable event metadata. Statistics combine existing summaries and unique physical events. The simulator is labelled and excluded from physical totals. Live uses the Worker projection.

Begin the first run at the station. Reconnect invalidates the dead-reckoning home estimate; station/marker search remains bounded until a confirmed drop reanchors the origin. Dead reckoning integrates estimated speeds only for the acknowledged motor watchdog interval. It has large error without encoders; it only guides a bounded return. At medium range, markers 0–2 identify the station cluster. At close range, drop requires the locked ID (bottle 0, can 1, paper 2), central image bin, marker size/foreshortening/roll checks, sonar 2–30 cm, clear line inputs and a centered camera. Search stops at 60 s outbound or 45 s returning. Calibrate thresholds, speed/turn estimates and mounting angle with the actual robot.

Cockpit consumes /ws/telemetry. Unknown quota and stale sensor values display explicitly. Only the separate mock canvas simulates locally. The Live gallery tags simulated evidence.

The Worker checks Firebase account disabled/validSince, current role and membership before admission. Concurrent reconnect and emergency STOP invalidate the reconnect intent. A demo reset keeps confirmed physical event IDs and their evidence; deleted simulator events keep tombstones against later retries.

An idle bridge control epoch expires after one second. Late commands then fail even when the laptop STOP packet was lost during Wi-Fi disconnection. The Nano drive watchdog remains independent at about 500 ms.
