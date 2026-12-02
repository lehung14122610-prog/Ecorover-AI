# Classic Nano V3.0 / ATmega328P wiring

```mermaid
flowchart LR
    Laptop <-->|"Wi-Fi HTTP / MJPEG"| ESP["AI-Thinker ESP32-CAM"]
    ESP -->|"GPIO14 TX → D0 RX"| Nano
    Nano -->|"D1 TX → 1k/2k divider → GPIO13 RX"| ESP
    Nano -->|"D5/D6 PWM and four direction pins"| L298N
    L298N --> Left["Two left DC motors"]
    L298N --> Right["Two right DC motors"]
    Nano -->|"D9/D10/D11 signals"| Servos["Neck, arm and claw"]
    Sonar["HC-SR04"] <-->|"D3 trigger / D2 echo"| Nano
    Line["Five digital line outputs"] -->|"A0…A4"| Nano
    Switch["Normally closed emergency switch"] -->|"A5"| Nano
```

| Nano | Connection |
|---|---|
| D0 RX | ESP32 GPIO14 TX (3.3 V), common ground |
| D1 TX | 1 kΩ to divider junction → ESP GPIO13 RX, 2 kΩ from junction to ground (5 V → about 3.3 V) |
| D5 / D6 | L298N ENA / ENB. Remove enable jumpers. Fit 10 kΩ pulldowns so both bridges stay off through MCU reset. |
| D4 / D7 | IN1 / IN2, left wheel pair in parallel |
| D8 / D12 | IN3 / IN4, right wheel pair in parallel |
| D9 / D10 / D11 | Neck / lift / claw servo signal |
| D3 / D2 | HC-SR04 TRIG / ECHO (5 V Nano domain) |
| A0…A4 | Five digital line outputs, left to right. HIGH = boundary or disconnected, clear floor = LOW. |
| A5 | Normally closed stop switch to ground. Open circuit trips the interlock. |

Use a motor supply matched to the motors, a separate regulated servo supply sized for the three stall currents and an appropriately rated regulator for logic/camera. Tie grounds at the supply reference. USB, the Nano regulator and the L298N regulator must not source motor/servo current. Verify combined stall current per bridge and heatsinking against the actual motor/driver ratings. Provide a physical power disconnect for actuators. Disconnect the Nano UART from the USB serial adapter during programming/operation if drivers contend. Do not connect the Nano's 5 V TX directly to the ESP32. Timer1 belongs to Servo; ENA and ENB use Timer0 PWM pins. A6/A7 are analog-only and unused.

At boot motors are disabled. A fresh STOP clears the firmware latch only when line and emergency inputs are clear. G/D sequence lift and claw in three nonblocking stages. DONE means the scheduled servo travel completed; this assembly has no grip switch. Each drive command permits at most 500 ms of motion. Sensor queries and heartbeat do not renew motor PWM. The ATmega hardware watchdog also resets a stalled loop; verify bootloader watchdog support. Cable loss during a manipulator command times it out. UART framing is ASCII decimal request ID, one space, command or reply, newline, 9600 8N1.

**Bench acceptance (hardware required)** Lift wheels; measure enable-low through power-on/reset, watchdog interval at the bridge, stop latency during servo travel and blocked sonar, then line and unplugged-sensor polarity for all five inputs. Tune wheel direction, slow PWM, sonar clearance, jaw/lift angles and travel times under load. Verify clearance and grip mechanically before floor trials. Pin map assumes the shield exposes the listed pins without peripherals sharing them.
