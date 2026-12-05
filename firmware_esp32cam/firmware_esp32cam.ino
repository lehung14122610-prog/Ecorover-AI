#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <esp_camera.h>
#include <esp_http_server.h>
#include <esp_err.h>
#include <esp_random.h>
#if __has_include("wifi_local.h")
#include "wifi_local.h"
#endif
#ifndef STA_SSID
#define STA_SSID ""
#define STA_PASSWORD ""
#endif

WebServer api(80);
HardwareSerial &nano = Serial1;
String epoch, ack, uartLine, networkMode;
uint32_t seq=0, wireId=0, sentAt=0, lastPoll=0, heartbeatAt=0;
bool pending=false, uartOverflow=false, cameraReady=false, sessionOpen=false;
httpd_handle_t streamer=nullptr;
String nextEpoch() {
  char buf[9]; snprintf(buf,sizeof(buf),"%08lx",(unsigned long)esp_random()); return String(buf);
}
void invalidate() {
  epoch=nextEpoch(); seq=0; pending=false; sessionOpen=false; ack="";
  nano.print("4294967294 S\n");
}
void replyHttp(int code,const String &body) {
  api.sendHeader("Cache-Control","no-store");
  api.sendHeader("X-Rover-Seq",String(seq));
  api.sendHeader("X-Rover-Epoch",epoch);
  api.send(code,"text/plain",body);
}
bool validCmd(const String &c) {
  if (c.length()==1 && strchr("FVBLRSGDQTH123",c[0])) return true;
  if (c=="C0" || c=="C1" || c=="C2") return true;
  if (c[0]!='P' || c.length()<3 || c.length()>4) return false;
  for (size_t i=1;i<c.length();i++) if (!isDigit(c[i])) return false;
  int angle=c.substring(1).toInt(); return angle>=10 && angle<=170;
}
bool localRequest() {
  // The laptop backend is the only browser-facing control surface.
  return !api.hasHeader("Origin") && (!api.hasHeader("Sec-Fetch-Site") || api.header("Sec-Fetch-Site")=="none");
}
void handleCmd() {
  String c=api.arg("c"), idText=api.arg("seq");
  if (!localRequest()) { replyHttp(403,"ERR:ORIGIN"); return; }
  if (!idText.length() || idText.length()>9 || !validCmd(c)) { replyHttp(400,"ERR:COMMAND"); return; }
  for (size_t i=0;i<idText.length();i++) if (!isDigit(idText[i])) {replyHttp(400,"ERR:SEQ"); return;}
  uint32_t id=idText.toInt();
  if (!id || (c!="S" && (!sessionOpen || api.arg("epoch")!=epoch || id<=seq))) { replyHttp(409,"ERR:STALE"); return; }
  if (pending && c!="S") { replyHttp(409,"ERR:BUSY"); return; }
  if (c=="S") { epoch=nextEpoch(); sessionOpen=true; }
  seq=id;
  // Separate wire sequence prevents a late reply from matching a new laptop session.
  if (++wireId>=4000000000UL) wireId=1;
  nano.printf("%lu %s\n",(unsigned long)wireId,c.c_str());
  sentAt=lastPoll=millis(); pending=true; ack="";
  replyHttp(202,"PENDING");
}
void result() {
  if (api.arg("epoch")!=epoch || api.arg("seq")!=String(seq)) { replyHttp(409,"ERR:STALE"); return; }
  if (pending) lastPoll=millis();
  replyHttp(pending ? 202 : 200,pending ? "PENDING":ack);
}
void serviceUart() {
  while (nano.available()) {
    char c=nano.read();
    if (c=='\r') continue;
    if (c!='\n') {
      if (uartLine.length()<64) uartLine+=c; else uartOverflow=true;
      continue;
    }
    int split=uartLine.indexOf(' ');
    if (!uartOverflow && pending && split>0 && uartLine.substring(0,split)==String(wireId)) {
      ack=uartLine.substring(split+1); pending=false;
    }
    uartLine=""; uartOverflow=false;
  }
  if ((sessionOpen && millis()-lastPoll>1000) ||
      (pending && (millis()-sentAt>1800 || millis()-lastPoll>450))) {
    invalidate(); return;
  }
  if (pending && millis()-heartbeatAt>200) {
    nano.print("4294967295 H\n"); heartbeatAt=millis();
  }
}

esp_err_t streamFrames(httpd_req_t *r) {
  httpd_resp_set_type(r,"multipart/x-mixed-replace; boundary=frame");
  while (true) {
    camera_fb_t *fb=esp_camera_fb_get();
    if (!fb) return ESP_FAIL;
    char header[96];
    int n=snprintf(header,sizeof(header),"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: %u\r\n\r\n",(unsigned)fb->len);
    esp_err_t err=httpd_resp_send_chunk(r,header,n);
    if (err==ESP_OK) err=httpd_resp_send_chunk(r,(const char*)fb->buf,fb->len);
    esp_camera_fb_return(fb);
    if (err!=ESP_OK || httpd_resp_send_chunk(r,"\r\n",2)!=ESP_OK) return ESP_FAIL;
    vTaskDelay(1);
  }
}
void reportCamera() {
  sensor_t *sensor = esp_camera_sensor_get();
  if (sensor) {
    const char *model = "OTHER";
    if (sensor->id.PID == OV2640_PID) model = "OV2640";
    if (sensor->id.PID == OV3660_PID) model = "OV3660";
    Serial.printf("CAMERA=%s PID=0x%04X\n", model, (unsigned)sensor->id.PID);
  } else {
    Serial.println("CAMERA=UNKNOWN (sensor ID unavailable)");
  }

  // Return the test buffer before starting the normal MJPEG server.
  camera_fb_t *frame = esp_camera_fb_get();
  if (frame) {
    Serial.printf("FRAME=%ux%u BYTES=%u\n", (unsigned)frame->width,
                  (unsigned)frame->height, (unsigned)frame->len);
    esp_camera_fb_return(frame);
  } else {
    Serial.println("FRAME=UNAVAILABLE");
  }
}
void startCamera() {
  camera_config_t c={};
  c.pin_pwdn=32; c.pin_reset=-1; c.pin_xclk=0; c.pin_sccb_sda=26; c.pin_sccb_scl=27;
  c.pin_d7=35; c.pin_d6=34; c.pin_d5=39; c.pin_d4=36;
  c.pin_d3=21; c.pin_d2=19; c.pin_d1=18; c.pin_d0=5;
  c.pin_vsync=25; c.pin_href=23; c.pin_pclk=22;
  c.xclk_freq_hz=20000000; c.ledc_timer=LEDC_TIMER_0; c.ledc_channel=LEDC_CHANNEL_0;
  c.pixel_format=PIXFORMAT_JPEG; c.frame_size=psramFound()?FRAMESIZE_VGA:FRAMESIZE_QVGA;
  c.jpeg_quality=13; c.fb_count=psramFound()?2:1;
  c.fb_location=psramFound()?CAMERA_FB_IN_PSRAM:CAMERA_FB_IN_DRAM;
  c.grab_mode=CAMERA_GRAB_LATEST;
  esp_err_t err = esp_camera_init(&c);
  if (err != ESP_OK) {
    Serial.printf("CAMERA_INIT_ERROR=%s (0x%X)\n", esp_err_to_name(err), (unsigned)err);
    return;
  }
  reportCamera();
  httpd_config_t config=HTTPD_DEFAULT_CONFIG();
  config.server_port=81; config.send_wait_timeout=2;
  static httpd_uri_t route={};
  route.uri="/stream"; route.method=HTTP_GET; route.handler=streamFrames;
  if (httpd_start(&streamer,&config)==ESP_OK) cameraReady=httpd_register_uri_handler(streamer,&route)==ESP_OK;
}
// Send each boot marker to USB before entering the next potentially blocking call.
void bootLog(const char *message) {
  Serial.println(message);
  Serial.flush();
}

void startAP() {
  networkMode = "OFFLINE";
  bootLog("BEGIN WIFI_MODE_AP");
  if (!WiFi.mode(WIFI_AP)) {
    bootLog("FAIL WIFI_MODE_AP");
    return;
  }
  bootLog("OK WIFI_MODE_AP");
#ifdef AP_PASSWORD
  String pass = AP_PASSWORD;
#else
  bootLog("BEGIN PAIRING_KEY");
  String pass = nextEpoch() + nextEpoch();
#endif
  if (pass.length() < 8 || pass.length() > 63) {
    bootLog("FAIL AP_PASSWORD_LENGTH");
    return;
  }
  bootLog("BEGIN SOFT_AP");
  if (!WiFi.softAP("EcoRover", pass.c_str())) {
    bootLog("FAIL SOFT_AP");
    return;
  }
  networkMode = "AP";
  bootLog("OK SOFT_AP SSID=EcoRover");
#ifndef AP_PASSWORD
  Serial.println("Local pairing password: " + pass);
#endif
  Serial.println("AP_IP=" + WiFi.softAPIP().toString());
  Serial.flush();
}

void startNetwork() {
  // Only query station status after requesting a station connection.
  if (strlen(STA_SSID)) {
    bootLog("BEGIN WIFI_STA");
    if (WiFi.mode(WIFI_STA)) {
      WiFi.begin(STA_SSID, STA_PASSWORD);
      uint32_t start = millis();
      while (WiFi.status() != WL_CONNECTED && millis() - start < 8000) {
        delay(20);
      }
      if (WiFi.status() == WL_CONNECTED) {
        networkMode = "STA";
        Serial.println("STA_IP=" + WiFi.localIP().toString());
        return;
      }
    }
    bootLog("STA unavailable; starting local AP");
  }
  startAP();
}

void setup() {
  Serial.begin(115200);
  bootLog("\nEcoRover CAM v2 | USB boot log");
  Serial.printf("CHIP=%s PSRAM_BYTES=%lu\n", ESP.getChipModel(),
                (unsigned long)ESP.getPsramSize());

  bootLog("BEGIN UART1");
  nano.begin(9600, SERIAL_8N1, 13, 14);
  bootLog("RETURN UART1");

  // Preserve the initial stop request before accepting network traffic.
  bootLog("BEGIN INITIAL_STOP");
  invalidate();
  bootLog("RETURN INITIAL_STOP");

  startNetwork();
  bootLog("BEGIN CAMERA");
  startCamera();
  bootLog("RETURN CAMERA");
  bootLog("BEGIN HTTP");
  const char *headers[]={"Origin","Sec-Fetch-Site"};
  api.collectHeaders(headers,2);
  api.on("/health",HTTP_GET,[]() {
    api.send(200,"application/json",String("{\"protocol\":1,\"network\":\"")+networkMode+
      "\",\"epoch\":\""+epoch+"\",\"camera\":"+(cameraReady?"true":"false")+
      ",\"capabilities\":[\"mjpeg\",\"uart_ack\",\"line5\",\"sonar\",\"slow\",\"heartbeat\"]}");
  });
  api.on("/cmd",HTTP_GET,handleCmd);
  api.on("/result",HTTP_GET,result);
  api.begin();
  bootLog("RETURN HTTP");
  if (networkMode != "OFFLINE") {
    IPAddress ip = networkMode == "STA" ? WiFi.localIP() : WiFi.softAPIP();
    Serial.println("HEALTH=http://" + ip.toString() + "/health");
    if (cameraReady) Serial.println("STREAM=http://" + ip.toString() + ":81/stream");
  }
  if (!cameraReady) Serial.println("STREAM=UNAVAILABLE");
  Serial.println("SETUP_END NETWORK=" + networkMode);
  Serial.flush();
}
void loop() {
  serviceUart();
  if (networkMode=="STA" && WiFi.status()!=WL_CONNECTED) {invalidate(); startAP();}
  api.handleClient(); delay(1);
}
