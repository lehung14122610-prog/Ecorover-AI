#include <Arduino.h>
#include <Servo.h>
#include <avr/wdt.h>

// Classic ATmega328P Nano. Servo uses Timer1; both motor enables use Timer0.
const byte EN_L=5, EN_R=6, L1=4, L2=7, R1=8, R2=12;
const byte ECHO=2, TRIG=3, ESTOP=A5, LINE[]={A0,A1,A2,A3,A4};
const byte PWM_DRIVE=155, PWM_CREEP=85;
Servo neck, lift, claw;
char rx[28], action=0;
byte length=0, stage=0;
bool discard=false, driving=false, blocked=true;
unsigned long lastContact, lastDrive, actionAt, actionId, lastPing, lastSample;
volatile unsigned long rise, pulse;
volatile bool echoReady=false;
int distance=-1;

void echoEdge() {
  if (digitalRead(ECHO)) rise=micros();
  else { pulse=micros()-rise; echoReady=true; }
}
void sonar() {
  unsigned long now=millis();
  if (now-lastPing>=65) {
    digitalWrite(TRIG,HIGH); delayMicroseconds(10); digitalWrite(TRIG,LOW);
    lastPing=now;
  }
  noInterrupts();
  bool ready=echoReady;
  unsigned long us=pulse;
  echoReady=false;
  interrupts();
  if (ready) {
    distance=(us>=116 && us<=23200) ? us/58 : -1;
    lastSample=now;
  }
  if (now-lastSample>200) distance=-1;
}
void halt() {
  analogWrite(EN_L,0); analogWrite(EN_R,0);
  digitalWrite(L1,LOW); digitalWrite(L2,LOW); digitalWrite(R1,LOW); digitalWrite(R2,LOW);
  driving=false;
}
bool boundary() {
  for (byte pin:LINE) if (digitalRead(pin)==HIGH) return true;
  return false;
}
void reply(unsigned long id,const char *message) {
  Serial.print(id); Serial.print(' '); Serial.println(message);
}
void cancelAction() {
  if (action) reply(actionId,"ERR:ABORTED");
  action=0;
}
void serviceAction() {
  if (!action || millis()-actionAt<230) return;
  actionAt=millis();
  if (stage==0) { claw.write(action=='G' ? 75 : 20); stage=1; }
  else if (stage==1) { lift.write(action=='G' ? 45 : 60); stage=2; }
  else { reply(actionId,action=='G' ? "DONE:GRAB" : "DONE:DROP"); action=0; }
}
void command(unsigned long id,const char *cmd) {
  lastContact=millis();
  if (!strcmp(cmd,"S")) {
    halt(); cancelAction(); blocked=digitalRead(ESTOP) || boundary();
    reply(id,"OK:STOP"); return;
  }
  if (!strcmp(cmd,"Q")) {
    if (distance<0) reply(id,"ERR:SONAR");
    else { Serial.print(id); Serial.print(F(" DIST:")); Serial.println(distance); }
    return;
  }
  if (!strcmp(cmd,"T")) {
    Serial.print(id); Serial.print(F(" LINE:"));
    for (byte pin:LINE) Serial.print(digitalRead(pin) ? '1':'0');
    Serial.println(); return;
  }
  if (!strcmp(cmd,"H")) { reply(id,blocked ? "ERR:INTERLOCK" : "OK:HEARTBEAT"); return; }
  if (blocked || boundary() || digitalRead(ESTOP)) { reply(id,"ERR:INTERLOCK"); return; }
  if (action) { reply(id,"ERR:BUSY"); return; }
  int angle=-1;
  if (!strcmp(cmd,"C0") || !strcmp(cmd,"1")) angle=20;
  if (!strcmp(cmd,"C1") || !strcmp(cmd,"2")) angle=90;
  if (!strcmp(cmd,"C2") || !strcmp(cmd,"3")) angle=160;
  if (cmd[0]=='P' && cmd[1] && strspn(cmd+1,"0123456789")==strlen(cmd+1)) angle=atoi(cmd+1);
  if (angle>=10 && angle<=170) { neck.write(angle); reply(id,"OK:CAM"); return; }
  if (strlen(cmd)!=1) { reply(id,"ERR:COMMAND"); return; }
  char c=*cmd;
  if (c=='G' || c=='D') {
    halt();
    if (distance<2) { reply(id,"ERR:SONAR"); return; }
    lift.write(10); action=c; actionAt=millis(); actionId=id; stage=0; return;
  }
  if (!strchr("FVBLR",c)) { reply(id,"ERR:COMMAND"); return; }
  if (distance<2 || ((c=='F' || c=='V') && distance<7)) {
    halt(); reply(id,"ERR:DISTANCE"); return;
  }
  halt();
  bool leftForward=(c!='B' && c!='L'), rightForward=(c!='B' && c!='R');
  digitalWrite(L1,leftForward); digitalWrite(L2,!leftForward);
  digitalWrite(R1,rightForward); digitalWrite(R2,!rightForward);
  byte pwm=c=='V' ? PWM_CREEP:PWM_DRIVE;
  analogWrite(EN_L,pwm); analogWrite(EN_R,pwm);
  driving=true; lastDrive=millis();
  Serial.print(id); Serial.print(F(" OK:MOVE:")); Serial.println(c);
}
void setup() {
  MCUSR=0; wdt_disable();
  const byte pins[]={EN_L,EN_R,L1,L2,R1,R2};
  for (byte pin:pins) pinMode(pin,OUTPUT);
  halt();
  pinMode(ESTOP,INPUT_PULLUP);
  for (byte pin:LINE) pinMode(pin,INPUT_PULLUP);
  pinMode(TRIG,OUTPUT); pinMode(ECHO,INPUT);
  attachInterrupt(digitalPinToInterrupt(ECHO),echoEdge,CHANGE);
  neck.attach(9); lift.attach(10); claw.attach(11);
  neck.write(90); lift.write(60); claw.write(20);
  Serial.begin(9600);
  wdt_enable(WDTO_500MS);
}
void loop() {
  wdt_reset(); sonar();
  if (digitalRead(ESTOP) || boundary() || ((driving || action) && distance<2)) {
    halt(); cancelAction(); blocked=true;
  }
  if (driving && (millis()-lastDrive>=500 || distance<7)) halt();
  if (action && millis()-lastContact>500) { cancelAction(); halt(); blocked=true; }
  serviceAction();
  while (Serial.available()) {
    char c=Serial.read();
    if (c=='\r') continue;
    if (c!='\n') {
      if (length<sizeof(rx)-1 && !discard) rx[length++]=c;
      else discard=true;
      continue;
    }
    rx[length]=0;
    char *end;
    unsigned long id=strtoul(rx,&end,10);
    if (!discard && id && end!=rx && *end==' ') command(id,end+1);
    length=0; discard=false;
  }
}
