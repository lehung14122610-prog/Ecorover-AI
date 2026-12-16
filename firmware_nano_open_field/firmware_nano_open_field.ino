#include <Arduino.h>
#include <Servo.h>
#include <avr/wdt.h>

// ============================================================================
// EcoRover AI — Firmware Arduino Nano V3 (ATmega328P) chính thức: OPEN_FIELD
// ----------------------------------------------------------------------------
// Một firmware duy nhất điều khiển đồng thời:
//   - Động cơ L298N: D5/D6 (ENA/ENB PWM Timer0), D4/D7 (IN1/IN2), D8/D12 (IN3/IN4)
//   - Kẹp rác cố định MG90S: D11 (nguồn LM2596 5V riêng, chung GND Nano),
//     Servo.h mặc định, giới hạn tuyệt đối 10..85 độ (MỞ=10°, KHÉP=85°),
//     ghi góc đích trực tiếp trước attach, tự detach sau 100 ms (0.1 s) khi đóng (G)
//     và 500 ms khi mở (D) bằng millis(),
//     không tự chuyển động khi khởi động, lệnh trùng không gia hạn xung.
//   - ĐÃ BỎ servo nâng hạ D10 và mọi trạng thái chờ nâng hạ (D10 để trống).
//   - Cổ camera SG90: D9 (Timer1, Servo.h, C0=20° / C1=90° / C2=160° / P10..P170).
//   - Siêu âm HC-SR04: TRIG D3, ECHO D2 (INT0), đo không chặn, lọc timeout/dữ liệu cũ.
//   - 2 encoder quang HC-020K: A0 trái (PCINT8) / A1 phải (PCINT9).
//   - IMU GY-521 MPU6050: A2 (SDA) / A3 (SCL) SoftI2C cực thu hở (open-drain, không đẩy 5V).
//   - Chân A5 ĐỂ TRỐNG HOÀN TOÀN (xe thực tế không trang bị nút E-STOP thường đóng vật lý).
//   - Phanh khẩn vẫn đảm bảo qua lệnh S, nút Cockpit, phím Space, watchdog 500 ms,
//     chống va chạm siêu âm HC-SR04 và chế độ kiểm tra bàn BT1.
//   - Không phụ thuộc cảm biến dò line (`T` -> `LINE:NONE`).
//   - Hỗ trợ kiểm thử trực tiếp qua USB Serial Monitor (9600 baud, Newline) kể cả
//     khi chưa gắn ESP32/encoder/IMU, kèm chế độ kiểm tra trên bàn `BT1`/`BT0`/`BT?`
//     khóa hoàn toàn động cơ di chuyển.
// ============================================================================
#ifndef ROVER_PROFILE_OPEN_FIELD
#define ROVER_PROFILE_OPEN_FIELD 1
#endif

// Chân phần cứng ATmega328P Nano (không xung đột Timer/Interrupt; D10 & A5 để trống)
const byte EN_L = 5, EN_R = 6, L1 = 4, L2 = 7, R1 = 8, R2 = 12;
const byte ECHO = 2, TRIG = 3;
const byte PIN_NECK = 9;
const byte PIN_CLAW = 11;  // D10 để trống (đã loại bỏ cơ cấu nâng hạ)

// Tốc độ PWM cầu H L298N (Timer0) — có thể tinh chỉnh mặc định tại đây hoặc qua lệnh VK/VH/VT
const byte PWM_DRIVE = 155;
const byte PWM_TURN_SLOW = 100;

// Tham số bò chậm (lệnh V): cấp lực khởi động ngắn 100–150 ms để vượt ma sát tĩnh rồi hạ về tốc độ chậm
const byte DEFAULT_CREEP_KICK_PWM = 160;           // Lực khởi động (PWM 60..255)
const byte DEFAULT_CREEP_HOLD_PWM = 110;           // Tốc độ duy trì bò chậm sau pha khởi động (PWM 60..255)
const unsigned long DEFAULT_CREEP_KICK_MS = 120UL; // Thời lượng lực khởi động ngắn (ms, khuyến nghị 100–150 ms)
const byte CREEP_PWM_MIN = 60;
const byte CREEP_PWM_MAX = 255;
const unsigned long CREEP_KICK_MS_MAX = 250UL;     // Luôn nhỏ hơn DRIVE_WATCHDOG_MS (500 ms)

// Thông số kẹp rác MG90S đã hiệu chỉnh thực tế trên phần cứng (KHÔNG TỰ THAY ĐỔI)
const uint8_t CLAW_OPEN_DEG = 10;
const uint8_t CLAW_CLOSE_DEG = 85;
const unsigned long CLAW_CLOSE_PULSE_MS = 100UL;  // 0.1 s khi đóng (G) để ngắt xung nhanh tránh kẹt càng
const unsigned long CLAW_OPEN_PULSE_MS = 500UL;   // 0.5 s khi mở (D)

// Tham số an toàn, watchdog & siêu âm HC-SR04 không chặn
const unsigned long DRIVE_WATCHDOG_MS = 500UL;
const unsigned long ACTION_CONTACT_TIMEOUT_MS = 750UL;
const unsigned long SONAR_PING_INTERVAL_MS = 65UL;
const unsigned long SONAR_STALE_MS = 250UL;
const unsigned long SONAR_ECHO_STUCK_US = 45000UL;
const unsigned long SONAR_GLITCH_MIN_US = 25UL;
const unsigned long SONAR_TOO_NEAR_US = 116UL;    // < 2 cm
const unsigned long SONAR_MAX_VALID_US = 23200UL; // 400 cm
const int SONAR_STOP_FRONT_CM = 7;

enum ClawPos : uint8_t {
  CLAW_UNKNOWN = 0,
  CLAW_OPEN = 1,
  CLAW_CLOSED = 2
};

// Trạng thái sonar phân biệt rõ lỗi dây/quá hạn (TIMEOUT), quá gần (<2 cm) và ngoài tầm (>4 m NO_ECHO)
enum SonarState : uint8_t {
  SONAR_TIMEOUT = 0,
  SONAR_OK = 1,
  SONAR_NO_ECHO = 2,
  SONAR_TOO_NEAR = 3
};

// Cờ bit trong gói TEL2 (khớp tuyệt đối localization_ekf.py; bit 0x01 luôn = 0 vì không có E-STOP A5)
const uint8_t FLAG_BLOCKED_LATCH = 0x02;
const uint8_t FLAG_IMU_OK = 0x04;
const uint8_t FLAG_IMU_CAL_DONE = 0x08;
const uint8_t FLAG_PROFILE_OPEN_FIELD = 0x10;
const uint8_t FLAG_ENC_UNCOMMANDED = 0x20;
const uint8_t FLAG_LEFT_REV = 0x40;
const uint8_t FLAG_RIGHT_REV = 0x80;

Servo neck, claw;
ClawPos clawPos = CLAW_UNKNOWN;

char rx[28];
char action = 0, lastDriveCmd = 'S';
byte length = 0;
bool discard = false, driving = false, blocked = true, benchMode = false;
bool leftRev = false, rightRev = false;
byte creepKickPwm = DEFAULT_CREEP_KICK_PWM;
byte creepHoldPwm = DEFAULT_CREEP_HOLD_PWM;
unsigned long creepKickMs = DEFAULT_CREEP_KICK_MS;
bool driveKickActive = false;
unsigned long driveKickAt = 0;
byte driveHoldPwm = 0;
unsigned long lastContact = 0, lastDrive = 0, actionAt = 0, actionId = 0;
unsigned long lastPing = 0, lastSample = 0;
bool sonarPingedOnce = false, sonarHasSample = false;

volatile unsigned long rise = 0, pulse = 0;
volatile bool echoReady = false, echoRiseSeen = false, sonarArmed = false;

SonarState sonarState = SONAR_TIMEOUT;
int distance = -1;

// ---- Encoder quang HC-020K 1 kênh mỗi bên (A0=PC0/PCINT8, A1=PC1/PCINT9) ----
volatile uint32_t encLeft = 0, encRight = 0;
volatile uint32_t lastEdgeUsL = 0, lastEdgeUsR = 0;
volatile uint8_t prevEncMask = 0;
uint32_t stopEncL = 0, stopEncR = 0;
unsigned long lastStopMs = 0;
bool encUncommanded = false;

ISR(PCINT1_vect) {
  uint8_t cur = PINC & 0x03;
  uint8_t chg = cur ^ prevEncMask;
  prevEncMask = cur;
  if (!chg) return;
  uint32_t nowUs = micros();
  if ((chg & 0x01) && (uint32_t)(nowUs - lastEdgeUsL) >= 250UL) {
    encLeft++;
    lastEdgeUsL = nowUs;
  }
  if ((chg & 0x02) && (uint32_t)(nowUs - lastEdgeUsR) >= 250UL) {
    encRight++;
    lastEdgeUsR = nowUs;
  }
}

// ---- SoftI2C cực thu hở (open-drain) trên A2=PC2 (SDA) & A3=PC3 (SCL) ----
// TUYỆT ĐỐI không đẩy mức HIGH 5V ra chân MPU6050: chỉ kéo LOW bằng DDRC và thả nổi (Hi-Z)
// để điện trở kéo lên 3.3V trên mạch GY-521 kéo mức HIGH an toàn (ATmega328P VIH=3.0V < 3.3V).
#define I2C_SDA_BIT _BV(2)
#define I2C_SCL_BIT _BV(3)

static inline void sdaLow() { PORTC &= ~I2C_SDA_BIT; DDRC |= I2C_SDA_BIT; }
static inline void sdaRel() { DDRC &= ~I2C_SDA_BIT; PORTC &= ~I2C_SDA_BIT; }
static inline bool sdaRead() { return (PINC & I2C_SDA_BIT) != 0; }
static inline void sclLow() { PORTC &= ~I2C_SCL_BIT; DDRC |= I2C_SCL_BIT; }
static inline bool sclRel() {
  DDRC &= ~I2C_SCL_BIT;
  PORTC &= ~I2C_SCL_BIT;
  uint16_t guard = 150;
  while (!(PINC & I2C_SCL_BIT) && guard--) {
    delayMicroseconds(1);
  }
  return (PINC & I2C_SCL_BIT) != 0;
}

bool i2cStart() {
  sdaRel();
  delayMicroseconds(4);
  if (!sclRel()) return false;
  delayMicroseconds(4);
  sdaLow();
  delayMicroseconds(4);
  sclLow();
  delayMicroseconds(4);
  return true;
}

void i2cStop() {
  sdaLow();
  delayMicroseconds(4);
  sclRel();
  delayMicroseconds(4);
  sdaRel();
  delayMicroseconds(4);
}

bool i2cWriteByte(uint8_t data) {
  for (uint8_t i = 0; i < 8; i++) {
    if (data & 0x80) sdaRel();
    else sdaLow();
    delayMicroseconds(3);
    if (!sclRel()) return false;
    delayMicroseconds(4);
    sclLow();
    delayMicroseconds(3);
    data <<= 1;
  }
  sdaRel();
  delayMicroseconds(3);
  if (!sclRel()) return false;
  delayMicroseconds(4);
  bool ack = !sdaRead();
  sclLow();
  delayMicroseconds(3);
  return ack;
}

bool i2cReadByte(bool sendAck, uint8_t &out) {
  sdaRel();
  uint8_t v = 0;
  for (uint8_t i = 0; i < 8; i++) {
    delayMicroseconds(3);
    if (!sclRel()) return false;
    delayMicroseconds(4);
    v = (uint8_t)((v << 1) | (sdaRead() ? 1 : 0));
    sclLow();
    delayMicroseconds(3);
  }
  if (sendAck) sdaLow();
  else sdaRel();
  delayMicroseconds(3);
  if (!sclRel()) return false;
  delayMicroseconds(4);
  sclLow();
  sdaRel();
  delayMicroseconds(3);
  out = v;
  return true;
}

void i2cBusRecover() {
  PORTC &= ~(I2C_SDA_BIT | I2C_SCL_BIT);
  sdaRel();
  for (uint8_t i = 0; i < 9; i++) {
    if (sdaRead()) break;
    sclLow();
    delayMicroseconds(5);
    if (!sclRel()) break;
    delayMicroseconds(5);
  }
  i2cStop();
}

bool mpuWriteReg(uint8_t addr, uint8_t reg, uint8_t val) {
  if (!i2cStart()) { i2cStop(); return false; }
  bool ok = i2cWriteByte((uint8_t)(addr << 1)) && i2cWriteByte(reg) && i2cWriteByte(val);
  i2cStop();
  return ok;
}

bool mpuReadRegs(uint8_t addr, uint8_t reg, uint8_t *buf, uint8_t count) {
  if (!i2cStart()) { i2cStop(); return false; }
  if (!i2cWriteByte((uint8_t)(addr << 1)) || !i2cWriteByte(reg)) { i2cStop(); return false; }
  if (!i2cStart()) { i2cStop(); return false; }
  if (!i2cWriteByte((uint8_t)((addr << 1) | 1))) { i2cStop(); return false; }
  for (uint8_t i = 0; i < count; i++) {
    if (!i2cReadByte(i + 1 < count, buf[i])) { i2cStop(); return false; }
  }
  i2cStop();
  return true;
}

uint8_t imuAddr = 0;
bool imuOk = false, imuCalDone = false;
uint8_t imuErrStreak = 0;
unsigned long lastImuMs = 0, lastImuRetryMs = 0;
int32_t yawCdeg = 0;
float yawFracCdeg = 0.0f, gyroBiasRaw = 0.0f;
int32_t biasSum = 0;
int16_t biasMin = 32767, biasMax = -32768;
uint8_t biasCount = 0;

bool validWhoAmI(uint8_t w) {
  return w == 0x68 || w == 0x69 || w == 0x70 || w == 0x71 || w == 0x72 || w == 0x73 || w == 0x98;
}

bool mpuInit() {
  i2cBusRecover();
  const uint8_t addrs[2] = {0x68, 0x69};
  for (uint8_t a : addrs) {
    uint8_t who = 0;
    if (mpuReadRegs(a, 0x75, &who, 1) && validWhoAmI(who)) {
      if (mpuWriteReg(a, 0x6B, 0x01) &&  // Thức dậy, nguồn xung PLL trục X
          mpuWriteReg(a, 0x19, 0x09) &&  // SMPLRT_DIV -> 100 Hz
          mpuWriteReg(a, 0x1A, 0x03) &&  // DLPF ~44 Hz lọc rung động cơ TT
          mpuWriteReg(a, 0x1B, 0x08)) {  // Gyro ±500 dps (65.5 LSB / deg/s)
        imuAddr = a;
        imuOk = true;
        imuErrStreak = 0;
        lastImuMs = millis();
        return true;
      }
    }
  }
  imuOk = false;
  return false;
}

void serviceImu() {
  unsigned long now = millis();
  if (!imuOk) {
    if (!driving && !action && (now - lastImuRetryMs >= 1000UL)) {
      lastImuRetryMs = now;
      mpuInit();
    }
    return;
  }

  unsigned long period = imuCalDone ? 20UL : 10UL;
  if (now - lastImuMs < period) return;
  unsigned long dtMs = now - lastImuMs;
  if (dtMs > 100UL) dtMs = 100UL;
  lastImuMs = now;

  uint8_t raw[2];
  if (!mpuReadRegs(imuAddr, 0x47, raw, 2)) {
    if (++imuErrStreak >= 3) imuOk = false;
    return;
  }
  imuErrStreak = 0;
  int16_t gzRaw = (int16_t)((raw[0] << 8) | raw[1]);

  if (!imuCalDone) {
    if (driving) {
      biasCount = 0; biasSum = 0; biasMin = 32767; biasMax = -32768;
      return;
    }
    biasSum += gzRaw;
    if (gzRaw < biasMin) biasMin = gzRaw;
    if (gzRaw > biasMax) biasMax = gzRaw;
    if (++biasCount >= 64) {
      if ((int32_t)biasMax - (int32_t)biasMin <= 655L) {
        gyroBiasRaw = (float)biasSum / 64.0f;
        imuCalDone = true;
      } else {
        // Xe bị rung/xê dịch trong lúc tare tĩnh -> đo lại sạch
        biasCount = 0; biasSum = 0; biasMin = 32767; biasMax = -32768;
      }
    }
    return;
  }

  // ±500 dps => 65.5 LSB/(deg/s) => centideg = (gzRaw - bias) * dtMs / 655.0
  float dCdeg = ((float)gzRaw - gyroBiasRaw) * ((float)dtMs / 655.0f);
  yawFracCdeg += dCdeg;
  int32_t step = (int32_t)yawFracCdeg;
  if (step != 0) {
    yawCdeg += step;
    yawFracCdeg -= (float)step;
    if (yawCdeg > 99999999L) yawCdeg = 99999999L;
    else if (yawCdeg < -99999999L) yawCdeg = -99999999L;
  }
}

void snapshotEncoders(uint32_t &lOut, uint32_t &rOut) {
  noInterrupts();
  lOut = encLeft;
  rOut = encRight;
  interrupts();
}

void serviceEncoderIdleCheck() {
  if (driving) return;
  if (millis() - lastStopMs <= 250UL) {
    snapshotEncoders(stopEncL, stopEncR);
    return;
  }
  uint32_t l, r;
  snapshotEncoders(l, r);
  if (l != stopEncL || r != stopEncR) {
    encUncommanded = true;
  }
}

// ---- Cảm biến siêu âm HC-SR04 (TRIG D3, ECHO D2 / INT0) không chặn ----
void echoEdge() {
  if (PIND & _BV(PD2)) {
    if (sonarArmed && !echoRiseSeen) {
      rise = micros();
      echoRiseSeen = true;
    }
  } else if (echoRiseSeen) {
    pulse = micros() - rise;
    echoReady = true;
    echoRiseSeen = false;
    sonarArmed = false;
  }
}

void sonar() {
  unsigned long now = millis();

  // 1) Tiêu thụ mẫu echo vừa đo xong trước khi phát xung TRIG mới
  noInterrupts();
  bool ready = echoReady;
  unsigned long us = pulse;
  echoReady = false;
  interrupts();

  if (ready && us >= SONAR_GLITCH_MIN_US) {
    if (us < SONAR_TOO_NEAR_US) {
      sonarState = SONAR_TOO_NEAR;
      distance = -3;
    } else if (us <= SONAR_MAX_VALID_US) {
      sonarState = SONAR_OK;
      distance = (int)(us / 58UL);
    } else {
      sonarState = SONAR_NO_ECHO;
      distance = -2;
    }
    lastSample = now;
    sonarHasSample = true;
  }

  // 2) Loại bỏ dữ liệu cũ quá hạn (timeout dây/cảm biến)
  if (!sonarHasSample || (now - lastSample > SONAR_STALE_MS)) {
    sonarState = SONAR_TIMEOUT;
    distance = -1;
  }

  // 3) Phát xung TRIG 10 us theo chu kỳ 65 ms (không dùng delay chặn)
  if (!sonarPingedOnce || (now - lastPing >= SONAR_PING_INTERVAL_MS)) {
    bool waitingEcho = false;
    unsigned long riseCopy = 0;
    noInterrupts();
    waitingEcho = echoRiseSeen;
    riseCopy = rise;
    interrupts();
    bool echoPinHigh = (PIND & _BV(PD2)) != 0;
    bool echoTimedOut = waitingEcho && ((uint32_t)(micros() - riseCopy) > SONAR_ECHO_STUCK_US);
    bool readyToPing = (!waitingEcho && !echoPinHigh) || echoTimedOut || (now - lastPing >= 120UL);
    if (readyToPing) {
      noInterrupts();
      echoRiseSeen = false;
      echoReady = false;
      sonarArmed = true;
      interrupts();
      digitalWrite(TRIG, HIGH);
      delayMicroseconds(10);
      digitalWrite(TRIG, LOW);
      lastPing = now;
      sonarPingedOnce = true;
    }
  }
}

// ---- Điều khiển dừng động cơ & kẹp rác MG90S D11 ----
void halt() {
  analogWrite(EN_L, 0);
  analogWrite(EN_R, 0);
  digitalWrite(L1, LOW);
  digitalWrite(L2, LOW);
  digitalWrite(R1, LOW);
  digitalWrite(R2, LOW);
  driveKickActive = false;
  driveHoldPwm = 0;
  if (driving) {
    driving = false;
    lastDriveCmd = 'S';
    lastStopMs = millis();
    snapshotEncoders(stopEncL, stopEncR);
  }
}

uint8_t clampClawAngle(int deg) {
  if (deg < (int)CLAW_OPEN_DEG) return CLAW_OPEN_DEG;
  if (deg > (int)CLAW_CLOSE_DEG) return CLAW_CLOSE_DEG;
  return (uint8_t)deg;
}

void detachClawClean() {
  if (claw.attached()) {
    noInterrupts();
    claw.detach();
    digitalWrite(PIN_CLAW, LOW);
    interrupts();
  } else {
    digitalWrite(PIN_CLAW, LOW);
  }
  pinMode(PIN_CLAW, OUTPUT);
}

void beginClawPulse(uint8_t targetDeg) {
  uint8_t safeDeg = clampClawAngle((int)targetDeg);
  // Ghi góc đích trước khi attach để tránh phát xung mặc định 90° lúc attach
  claw.write(safeDeg);
  if (!claw.attached()) {
    claw.attach(PIN_CLAW);
  }
}

void replyF(unsigned long id, const __FlashStringHelper *message) {
  Serial.print(id);
  Serial.print(' ');
  Serial.println(message);
}

void printHexByte(uint8_t b) {
  static const char HEXC[] = "0123456789ABCDEF";
  Serial.print(HEXC[(b >> 4) & 0x0F]);
  Serial.print(HEXC[b & 0x0F]);
}

void cancelAction() {
  detachClawClean();
  if (action) {
    clawPos = CLAW_UNKNOWN;  // Hủy giữa chừng -> không xác nhận góc đích
    unsigned long abortedId = actionId;
    action = 0;
    actionId = 0;
    replyF(abortedId, F("ERR:ABORTED"));
  }
}

void serviceAction() {
  if (!action) return;
  unsigned long pulseMs = (action == 'G') ? CLAW_CLOSE_PULSE_MS : CLAW_OPEN_PULSE_MS;
  if (millis() - actionAt < pulseMs) return;
  detachClawClean();
  char doneAct = action;
  unsigned long doneId = actionId;
  action = 0;
  actionId = 0;
  clawPos = (doneAct == 'G') ? CLAW_CLOSED : CLAW_OPEN;
  // DONE:GRAB / DONE:DROP chỉ xác nhận hoàn tất điều khiển servo MG90S (100 ms đóng / 500 ms mở + detach),
  // KHÔNG tự khẳng định đã gắp trúng vật rác (không có cảm biến lực/công tắc hành trình).
  replyF(doneId, doneAct == 'G' ? F("DONE:GRAB") : F("DONE:DROP"));
}

int currentSonarCode() {
  if (sonarState == SONAR_OK) return distance;
  if (sonarState == SONAR_NO_ECHO) return -2;
  if (sonarState == SONAR_TOO_NEAR) return -3;
  return -1;
}

bool parseUInt(const char *s, unsigned long &out) {
  if (!s || !*s) return false;
  for (const char *p = s; *p; p++) {
    if (*p < '0' || *p > '9') return false;
  }
  out = strtoul(s, nullptr, 10);
  return true;
}

void replyCreepConfig(unsigned long id, bool isOk) {
  Serial.print(id);
  Serial.print(isOk ? F(" OK:CREEP:K") : F(" CREEP:K"));
  Serial.print(creepKickPwm);
  Serial.print(F(",H"));
  Serial.print(creepHoldPwm);
  Serial.print(F(",T"));
  Serial.println(creepKickMs);
}

void command(unsigned long id, const char *cmd) {
  lastContact = millis();

  // 1) Lệnh phanh khẩn / giải khóa: luôn được xử lý ngay lập tức, kể cả khi kẹp đang chạy
  if (!strcmp(cmd, "S")) {
    halt();
    cancelAction();
    blocked = false;
    encUncommanded = false;
    lastStopMs = millis();
    snapshotEncoders(stopEncL, stopEncR);
    replyF(id, F("OK:STOP"));
    return;
  }

  // 2) Chế độ kiểm tra trên bàn qua USB Serial Monitor (khóa cứng động cơ, A5 để trống)
  if (!strcmp(cmd, "BT1")) {
    halt();
    cancelAction();
    benchMode = true;
    blocked = false;
    encUncommanded = false;
    lastStopMs = millis();
    snapshotEncoders(stopEncL, stopEncR);
    replyF(id, F("OK:BENCH:ON"));
    return;
  }
  if (!strcmp(cmd, "BT0")) {
    halt();
    cancelAction();
    benchMode = false;
    blocked = true;  // Thoát chế độ bàn bắt buộc khóa an toàn cho tới khi gửi S rõ ràng
    replyF(id, F("OK:BENCH:OFF"));
    return;
  }
  if (!strcmp(cmd, "BT?")) {
    Serial.print(id);
    Serial.print(F(" BENCH:"));
    Serial.print(benchMode ? '1' : '0');
    Serial.print(F(",CLAW:"));
    if (action) Serial.print(F("BUSY"));
    else if (clawPos == CLAW_OPEN) Serial.print(F("OPEN"));
    else if (clawPos == CLAW_CLOSED) Serial.print(F("CLOSED"));
    else Serial.print(F("UNK"));
    Serial.print(F(",ESTOP:NONE,BLK:"));
    Serial.print(blocked ? '1' : '0');
    Serial.print(F(",DIST:"));
    Serial.println(currentSonarCode());
    return;
  }
  // Tinh chỉnh thông số bò chậm V (lực khởi động VK, tốc độ chậm VH, thời gian khởi động VT) & đọc cấu hình V?
  if (!strcmp(cmd, "V?")) {
    replyCreepConfig(id, false);
    return;
  }
  if (cmd[0] == 'V' && (cmd[1] == 'K' || cmd[1] == 'H' || cmd[1] == 'T')) {
    if (driving || action) {
      replyF(id, F("ERR:BUSY"));
      return;
    }
    unsigned long val = 0;
    if (!parseUInt(cmd + 2, val)) {
      replyF(id, F("ERR:COMMAND"));
      return;
    }
    if (cmd[1] == 'K' || cmd[1] == 'H') {
      if (val < (unsigned long)CREEP_PWM_MIN || val > (unsigned long)CREEP_PWM_MAX) {
        replyF(id, F("ERR:RANGE"));
        return;
      }
      if (cmd[1] == 'K') creepKickPwm = (byte)val;
      else creepHoldPwm = (byte)val;
    } else {
      if (val > CREEP_KICK_MS_MAX) {
        replyF(id, F("ERR:RANGE"));
        return;
      }
      creepKickMs = val;
    }
    replyCreepConfig(id, true);
    return;
  }

  // 3) Các lệnh đọc cảm biến & chẩn đoán: hoạt động ngay cả khi xe đang khóa hoặc kẹp đang chạy
  if (!strcmp(cmd, "I")) {
    Serial.print(id);
    Serial.print(F(" ID:V2,OPEN,NC:NONE,IMU:"));
    Serial.println(imuOk ? '1' : '0');
    return;
  }
  if (!strcmp(cmd, "M")) {
    uint32_t eL = 0, eR = 0;
    snapshotEncoders(eL, eR);
    uint8_t flags = FLAG_PROFILE_OPEN_FIELD;
    if (blocked) flags |= FLAG_BLOCKED_LATCH;
    if (imuOk) flags |= FLAG_IMU_OK;
    if (imuCalDone) flags |= FLAG_IMU_CAL_DONE;
    if (encUncommanded) flags |= FLAG_ENC_UNCOMMANDED;
    if (leftRev) flags |= FLAG_LEFT_REV;
    if (rightRev) flags |= FLAG_RIGHT_REV;
    Serial.print(id);
    Serial.print(F(" TEL2:"));
    Serial.print((unsigned long)(millis() % 100000000UL));
    Serial.print(',');
    Serial.print((unsigned long)(eL % 10000000UL));
    Serial.print(',');
    Serial.print((unsigned long)(eR % 10000000UL));
    Serial.print(',');
    Serial.print(yawCdeg);
    Serial.print(',');
    Serial.print(currentSonarCode());
    Serial.print(',');
    printHexByte(flags);
    Serial.println();
    return;
  }
  if (!strcmp(cmd, "Q")) {
    if (sonarState == SONAR_OK) {
      Serial.print(id);
      Serial.print(F(" DIST:"));
      Serial.println(distance);
    } else if (sonarState == SONAR_NO_ECHO) {
      replyF(id, F("SONAR:NO_ECHO"));
    } else if (sonarState == SONAR_TOO_NEAR) {
      replyF(id, F("ERR:SONAR_NEAR"));
    } else {
      replyF(id, F("ERR:SONAR_TIMEOUT"));
    }
    return;
  }
  if (!strcmp(cmd, "T")) {
    replyF(id, F("LINE:NONE"));
    return;
  }
  if (!strcmp(cmd, "H")) {
    replyF(id, blocked ? F("ERR:INTERLOCK") : F("OK:HEARTBEAT"));
    return;
  }

  // 4) Cổng khóa liên động khởi động / lỗi & bận kẹp
  if (blocked) {
    replyF(id, F("ERR:INTERLOCK"));
    return;
  }
  if (action) {
    // Không bao giờ gia hạn bộ đếm 500 ms khi lệnh trùng/lệnh khác tới lúc kẹp đang cấp xung
    replyF(id, F("ERR:BUSY"));
    return;
  }

  // 5) Cổ camera SG90 (D9)
  int angle = -1;
  if (!strcmp(cmd, "C0") || !strcmp(cmd, "1")) angle = 20;
  if (!strcmp(cmd, "C1") || !strcmp(cmd, "2")) angle = 90;
  if (!strcmp(cmd, "C2") || !strcmp(cmd, "3")) angle = 160;
  if (cmd[0] == 'P' && cmd[1] && strspn(cmd + 1, "0123456789") == strlen(cmd + 1)) {
    angle = atoi(cmd + 1);
  }
  if (angle >= 10 && angle <= 170) {
    neck.write(angle);
    replyF(id, F("OK:CAM"));
    return;
  }
  if (strlen(cmd) != 1) {
    replyF(id, F("ERR:COMMAND"));
    return;
  }

  char c = *cmd;

  // 6) Kẹp rác cố định MG90S (D11): G=khép 85°, D=mở 10°, 1 nhịp thẳng 500 ms rồi tự detach
  if (c == 'G' || c == 'D') {
    halt();
    // Ở chế độ thường, giữ kiểm tra đứt dây/timeout HC-SR04.
    // Không chặn kẹp đứng yên khi SONAR_TOO_NEAR vì càng kẹp hoặc vật rác có thể che sát <2 cm.
    // Ở chế độ bàn (benchMode), động cơ di chuyển đã khóa cứng nên cho phép thử kẹp độc lập.
    if (!benchMode && sonarState == SONAR_TIMEOUT) {
      replyF(id, F("ERR:SONAR_TIMEOUT"));
      return;
    }
    // Lệnh trùng cùng trạng thái đích đã hoàn tất: không attach lại, không gia hạn xung
    if ((c == 'G' && clawPos == CLAW_CLOSED) || (c == 'D' && clawPos == CLAW_OPEN)) {
      replyF(id, c == 'G' ? F("DONE:GRAB") : F("DONE:DROP"));
      return;
    }
    beginClawPulse(c == 'G' ? CLAW_CLOSE_DEG : CLAW_OPEN_DEG);
    action = c;
    actionAt = millis();
    actionId = id;
    return;
  }

  // 7) Lệnh di chuyển L298N
  if (!strchr("FVBLRYZ", c)) {
    replyF(id, F("ERR:COMMAND"));
    return;
  }
  if (benchMode) {
    halt();
    replyF(id, F("ERR:BENCH_LOCK"));
    return;
  }

  // Bảo vệ chống va chạm bằng HC-SR04 (KHÔNG tắt bảo vệ tiến khi kẹp đóng):
  // - SONAR_TIMEOUT: chặn toàn bộ di chuyển (lỗi dây/mất xung).
  // - SONAR_TOO_NEAR (<2 cm): chặn tiến & xoay tại chỗ (F/V/L/R/Y/Z), chỉ cho phép lùi thoát (B).
  // - SONAR_OK < 7 cm: chặn tiến (F/V); vẫn cho xoay hoặc lùi thoát an toàn.
  if (sonarState == SONAR_TIMEOUT) {
    halt();
    replyF(id, F("ERR:SONAR_TIMEOUT"));
    return;
  }
  if (sonarState == SONAR_TOO_NEAR && c != 'B') {
    halt();
    replyF(id, F("ERR:SONAR_NEAR"));
    return;
  }
  if (sonarState == SONAR_OK && (c == 'F' || c == 'V') && distance < SONAR_STOP_FRONT_CM) {
    halt();
    replyF(id, F("ERR:DISTANCE"));
    return;
  }

  bool continuingForwardCreep = (c == 'V' && driving && lastDriveCmd == 'V');
  bool alreadyForwardFast = (c == 'V' && driving && lastDriveCmd == 'F');
  unsigned long now = millis();

  if (continuingForwardCreep) {
    // Đang bò chậm V liên tục: gia hạn watchdog mượt, không cắt dừng về 0 làm khựng bánh
    if (!driveKickActive) {
      analogWrite(EN_L, creepHoldPwm);
      analogWrite(EN_R, creepHoldPwm);
    }
    driveHoldPwm = creepHoldPwm;
    lastDrive = now;
    encUncommanded = false;
  } else {
    if (!alreadyForwardFast) {
      halt();
    }
    bool leftForward = (c != 'B' && c != 'L' && c != 'Y');
    bool rightForward = (c != 'B' && c != 'R' && c != 'Z');
    leftRev = !leftForward;
    rightRev = !rightForward;
    digitalWrite(L1, leftForward ? HIGH : LOW);
    digitalWrite(L2, leftForward ? LOW : HIGH);
    digitalWrite(R1, rightForward ? HIGH : LOW);
    digitalWrite(R2, rightForward ? LOW : HIGH);

    byte initialPwm = PWM_DRIVE;
    if (c == 'V') {
      if (!alreadyForwardFast && creepKickMs > 0UL && creepKickPwm > creepHoldPwm) {
        initialPwm = creepKickPwm;
        driveKickActive = true;
        driveKickAt = now;
        driveHoldPwm = creepHoldPwm;
      } else {
        initialPwm = creepHoldPwm;
        driveKickActive = false;
        driveHoldPwm = creepHoldPwm;
      }
    } else {
      initialPwm = (c == 'Y' || c == 'Z') ? PWM_TURN_SLOW : PWM_DRIVE;
      driveKickActive = false;
      driveHoldPwm = initialPwm;
    }
    analogWrite(EN_L, initialPwm);
    analogWrite(EN_R, initialPwm);
    driving = true;
    lastDriveCmd = c;
    lastDrive = now;
    encUncommanded = false;
  }
  Serial.print(id);
  Serial.print(F(" OK:MOVE:"));
  Serial.println(c);
}

void setup() {
  MCUSR = 0;
  wdt_disable();

  const byte pins[] = {EN_L, EN_R, L1, L2, R1, R2};
  for (byte pin : pins) pinMode(pin, OUTPUT);
  halt();

  // Kẹp rác MG90S D11: tuyệt đối KHÔNG attach và KHÔNG phát xung khi khởi động
  digitalWrite(PIN_CLAW, LOW);
  pinMode(PIN_CLAW, OUTPUT);
  clawPos = CLAW_UNKNOWN;

  // Chân A5 để trống hoàn toàn (không cấu hình pinMode/không đọc E-STOP vật lý)
  pinMode(A0, INPUT_PULLUP);
  pinMode(A1, INPUT_PULLUP);
  prevEncMask = PINC & 0x03;
  PCMSK1 = _BV(PCINT8) | _BV(PCINT9);  // CHỈ bật ngắt A0/A1; không ảnh hưởng A2/A3/A5
  PCIFR = _BV(PCIF1);
  PCICR |= _BV(PCIE1);

  // Khởi tạo SoftI2C cực thu hở A2/A3 và MPU6050 không khóa vòng lặp
  PORTC &= ~(I2C_SDA_BIT | I2C_SCL_BIT);
  DDRC &= ~(I2C_SDA_BIT | I2C_SCL_BIT);
  mpuInit();
  lastStopMs = millis();

  digitalWrite(TRIG, LOW);
  pinMode(TRIG, OUTPUT);
  pinMode(ECHO, INPUT);
  attachInterrupt(digitalPinToInterrupt(ECHO), echoEdge, CHANGE);

  // Cổ camera SG90 D9: ghi góc trung tâm 90° trước khi attach
  neck.write(90);
  neck.attach(PIN_NECK);

  Serial.begin(9600);
  wdt_enable(WDTO_500MS);
}

void loop() {
  wdt_reset();
  sonar();
  serviceImu();
  serviceEncoderIdleCheck();

  // 1) An toàn chống va chạm & watchdog khi đang chạy động cơ di chuyển (A5 để trống; dùng phanh S/Space/WDT/Sonar)
  if (driving) {
    bool driveSonarFault = (sonarState == SONAR_TIMEOUT) ||
                           (sonarState == SONAR_TOO_NEAR && lastDriveCmd != 'B');
    bool frontObstacle = (sonarState == SONAR_OK && distance < SONAR_STOP_FRONT_CM &&
                          (lastDriveCmd == 'F' || lastDriveCmd == 'V'));
    if (benchMode || driveSonarFault) {
      halt();
      blocked = true;
    } else if (millis() - lastDrive >= DRIVE_WATCHDOG_MS || frontObstacle) {
      halt();
    } else if (driveKickActive && (millis() - driveKickAt >= creepKickMs)) {
      analogWrite(EN_L, driveHoldPwm);
      analogWrite(EN_R, driveHoldPwm);
      driveKickActive = false;
    }
  }

  // 2) Hoàn tất nhịp cấp xung kẹp (100 ms đóng / 500 ms mở) không chặn và tự detach ngay khi đủ thời gian
  serviceAction();

  // 3) Bảo vệ mất liên lạc trong chế độ vận hành thường nếu kẹp còn treo quá hạn liên lạc
  if (!benchMode && action && (millis() - lastContact > ACTION_CONTACT_TIMEOUT_MS)) {
    cancelAction();
    halt();
    blocked = true;
  }

  // 4) Xử lý khung lệnh UART 9600 ASCII: "<id> <cmd>\n"
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c != '\n') {
      if (length < sizeof(rx) - 1 && !discard) rx[length++] = c;
      else discard = true;
      continue;
    }
    rx[length] = 0;
    char *end = nullptr;
    unsigned long id = strtoul(rx, &end, 10);
    if (!discard && id && end != rx && *end == ' ') command(id, end + 1);
    length = 0;
    discard = false;
  }
}
