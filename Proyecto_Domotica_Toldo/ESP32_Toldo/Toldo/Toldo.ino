  #include <WiFi.h>
#include <WebServer.h>
#include <LittleFS.h>
#include <DHT.h>
#include <NoDelay.h>
#include <time.h>


// CONFIGURACIÓN DE RED Y SERVIDOR TCP

const char *SSID_WIFI = "IoT_ITSON";
const char *PASS_WIFI = "lv323-750103";
String ipServidorPC = "172.16.0.134";
const uint16_t PUERTO_TCP = 5000;
unsigned long ultimoFalloTcpMs = 0;
const unsigned long TCP_RETRY_BACKOFF_MS = 10000;

// PINES DE HARDWARE
const int MOTOR1_IN1 = 25;
const int MOTOR1_IN2 = 26;
const int MOTOR2_IN3 = 33;
const int MOTOR2_IN4 = 32;

const int PIN_LDR = 34;
const int PIN_LLUVIA = 35;
const int PIN_DHT = 4;

const int LED_R = 14;
const int LED_G = 27;
const int LED_B = 13;

#define DHTTYPE DHT11
DHT dht(PIN_DHT, DHTTYPE);
WebServer server(80);

// PARÁMETROS CONFIGURABLES Y ESTADO GLOBAL
int umbralLuzAbrir = 2000;
int umbralLluviaCerrar = 2500;
float umbralHumCerrar = 60.0;
unsigned long duracionRecorrido = 2000;
const int POTENCIA_MOTOR = 255;

int ultimaLuz = 0;
int ultimaLluvia = 0;
float ultimaHum = 0.0;
float ultimaTemp = 0.0;
String ultimaFechaHora = "2026-12-04 00:00:00";

bool modoAutomatico = true;
bool toldoAbierto = false;
String motivoEstado = "INICIO";

// MODELO DE GRÁFICA DE ESTADOS (MAIN APP)
enum EstadoSistema {
  ESTADO_REPOSO_CERRADO,
  ESTADO_ABRIENDO,
  ESTADO_REPOSO_ABIERTO,
  ESTADO_CERRANDO
};

EstadoSistema estadoActual = ESTADO_REPOSO_CERRADO;

void tareaSensadoYEnvioTCP();
void finalizarMovimientoMotor();

noDelay timerSensado(2500, tareaSensadoYEnvioTCP);
noDelay timerMotor(duracionRecorrido, finalizarMovimientoMotor, false);

// FUNCIONES AUXILIARES DE TIEMPO Y ACTUADORES
String obtenerFechaHoraActual() {
  struct tm timeinfo;
  if (getLocalTime(&timeinfo, 10)) {
    char buffer[25];
    strftime(buffer, sizeof(buffer), "%Y-%m-%d %H:%M:%S", &timeinfo);
    return String(buffer);
  }
  unsigned long segs = millis() / 1000;
  char buf[25];
  snprintf(buf, sizeof(buf), "2026-12-04 %02lu:%02lu:%02lu",
           (segs / 3600) % 24, (segs / 60) % 60, segs % 60);
  return String(buf);
}

void setColorRGB(bool r, bool g, bool b) {
  digitalWrite(LED_R, r ? HIGH : LOW);
  digitalWrite(LED_G, g ? HIGH : LOW);
  digitalWrite(LED_B, b ? HIGH : LOW);
}

void actualizarLED() {
  if (motivoEstado == "LLUVIA_HUMEDAD") {
    setColorRGB(false, false, true);
  } else if (toldoAbierto) {
    setColorRGB(false, true, false);
  } else {
    setColorRGB(true, false, false);
  }
}

void detenerMotores() {
  analogWrite(MOTOR1_IN1, 0);
  analogWrite(MOTOR1_IN2, 0);
  analogWrite(MOTOR2_IN3, 0);
  analogWrite(MOTOR2_IN4, 0);
}

void transicionAAbrir(String motivo) {
  if (estadoActual == ESTADO_REPOSO_ABIERTO || estadoActual == ESTADO_ABRIENDO)
    return;
  detenerMotores();
  motivoEstado = motivo;
  estadoActual = ESTADO_ABRIENDO;
  analogWrite(MOTOR1_IN1, POTENCIA_MOTOR);
  analogWrite(MOTOR1_IN2, 0);
  timerMotor.setdelay(duracionRecorrido);
  timerMotor.start();
}

void transicionACerrar(String motivo) {
  if (estadoActual == ESTADO_REPOSO_CERRADO || estadoActual == ESTADO_CERRANDO)
    return;
  detenerMotores();
  motivoEstado = motivo;
  estadoActual = ESTADO_CERRANDO;
  analogWrite(MOTOR2_IN3, POTENCIA_MOTOR);
  analogWrite(MOTOR2_IN4, 0);
  timerMotor.setdelay(duracionRecorrido);
  timerMotor.start();
}

void finalizarMovimientoMotor() {
  detenerMotores();
  timerMotor.stop();
  if (estadoActual == ESTADO_ABRIENDO) {
    toldoAbierto = true;
    estadoActual = ESTADO_REPOSO_ABIERTO;
  } else if (estadoActual == ESTADO_CERRANDO) {
    toldoAbierto = false;
    estadoActual = ESTADO_REPOSO_CERRADO;
  }
  actualizarLED();
}

// TAREA PERIÓDICA DE SENSADO Y ENVÍO TCP
void tareaSensadoYEnvioTCP() {
  ultimaLuz = analogRead(PIN_LDR);
  ultimaLluvia = analogRead(PIN_LLUVIA);
  float h = dht.readHumidity();
  float t = dht.readTemperature();
  if (!isnan(h))
    ultimaHum = h;
  if (!isnan(t))
    ultimaTemp = t;
  ultimaFechaHora = obtenerFechaHoraActual();

  if (modoAutomatico && (estadoActual == ESTADO_REPOSO_ABIERTO || estadoActual == ESTADO_REPOSO_CERRADO)) {
    bool hayLluvia = (ultimaLluvia < umbralLluviaCerrar);
    bool hayHumedad = (ultimaHum >= umbralHumCerrar);
    bool hayLuz = (ultimaLuz >= umbralLuzAbrir);

    if (hayLluvia || hayHumedad) {
      motivoEstado = "LLUVIA_HUMEDAD";
      actualizarLED();
      if (estadoActual == ESTADO_REPOSO_ABIERTO) {
        transicionACerrar("LLUVIA_HUMEDAD");
      }
    } else if (hayLuz) {
      if (estadoActual == ESTADO_REPOSO_CERRADO) {
        transicionAAbrir("LUZ");
      } else {
        motivoEstado = "LUZ";
        actualizarLED();
      }
    } else {
      if (estadoActual == ESTADO_REPOSO_ABIERTO) {
        transicionACerrar("OSCURIDAD");
      } else {
        motivoEstado = "OSCURIDAD";
        actualizarLED();
      }
    }
  }

  unsigned long ahoraMs = millis();
  bool puedeIntentarTcp = (ultimoFalloTcpMs == 0) || (ahoraMs - ultimoFalloTcpMs >= TCP_RETRY_BACKOFF_MS);
  if (WiFi.status() == WL_CONNECTED && puedeIntentarTcp && ipServidorPC.length() >= 7) {
    WiFiClient clienteTCP;
    if (clienteTCP.connect(ipServidorPC.c_str(), PUERTO_TCP, 350)) {
      ultimoFalloTcpMs = 0;
      String json = "{";
      json += "\"fecha_hora\":\"" + ultimaFechaHora + "\",";
      json += "\"luz\":" + String(ultimaLuz) + ",";
      json += "\"lluvia\":" + String(ultimaLluvia) + ",";
      json += "\"humedad\":" + String(ultimaHum, 1) + ",";
      json += "\"temperatura\":" + String(ultimaTemp, 1) + ",";
      json += "\"estado_toldo\":\"" + String(toldoAbierto ? "ABIERTO" : "CERRADO") + "\",";
      json += "\"motivo_estado\":\"" + motivoEstado + "\",";
      json += "\"modo_operacion\":\"" + String(modoAutomatico ? "AUTO" : "MANUAL") + "\"";
      json += "}\n";
      clienteTCP.print(json);
      clienteTCP.stop();
    } else {
      ultimoFalloTcpMs = ahoraMs;
    }
  }
}

// SERVIDOR WEB (LITTLEFS) Y API-REST
void handleGetEstado() {
  String json = "{";
  json += "\"fecha_hora\":\"" + ultimaFechaHora + "\",";
  json += "\"sensores\":{";
  json += "\"luz\":" + String(ultimaLuz) + ",";
  json += "\"lluvia\":" + String(ultimaLluvia) + ",";
  json += "\"humedad\":" + String(ultimaHum, 1) + ",";
  json += "\"temperatura\":" + String(ultimaTemp, 1);
  json += "},";
  json += "\"actuadores\":{";
  json += "\"estado_toldo\":\"" + String(toldoAbierto ? "ABIERTO" : "CERRADO") + "\",";
  json += "\"motivo\":\"" + motivoEstado + "\",";
  json += "\"modo\":\"" + String(modoAutomatico ? "AUTO" : "MANUAL") + "\"";
  json += "},";
  json += "\"config\":{";
  json += "\"umbral_luz\":" + String(umbralLuzAbrir) + ",";
  json += "\"umbral_lluvia\":" + String(umbralLluviaCerrar) + ",";
  json += "\"umbral_humedad\":" + String(umbralHumCerrar, 1) + ",";
  json += "\"duracion_recorrido\":" + String(duracionRecorrido) + ",";
  json += "\"ip_pc\":\"" + ipServidorPC + "\"";
  json += "}}";

  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.send(200, "application/json", json);
}

void handlePostConfig() {
  if (server.hasArg("umbral_luz"))
    umbralLuzAbrir = server.arg("umbral_luz").toInt();
  if (server.hasArg("umbral_lluvia"))
    umbralLluviaCerrar = server.arg("umbral_lluvia").toInt();
  if (server.hasArg("umbral_humedad"))
    umbralHumCerrar = server.arg("umbral_humedad").toFloat();
  if (server.hasArg("duracion_recorrido"))
    duracionRecorrido = server.arg("duracion_recorrido").toInt();
  if (server.hasArg("ip_pc")) {
    String nuevaIp = server.arg("ip_pc");
    nuevaIp.trim();
    if (nuevaIp.length() >= 7) {
      ipServidorPC = nuevaIp;
      ultimoFalloTcpMs = 0;
    }
  }

  if (server.hasArg("accion")) {
    String acc = server.arg("accion");
    if (acc == "ABRIR") {
      modoAutomatico = false;
      transicionAAbrir("MANUAL");
    } else if (acc == "CERRAR") {
      modoAutomatico = false;
      transicionACerrar("MANUAL");
    } else if (acc == "AUTO") {
      modoAutomatico = true;
    }
  }
  handleGetEstado();
}

void setup() {
  Serial.begin(115200);
  dht.begin();

  pinMode(MOTOR1_IN1, OUTPUT);
  pinMode(MOTOR1_IN2, OUTPUT);
  pinMode(MOTOR2_IN3, OUTPUT);
  pinMode(MOTOR2_IN4, OUTPUT);
  pinMode(LED_R, OUTPUT);
  pinMode(LED_G, OUTPUT);
  pinMode(LED_B, OUTPUT);

  detenerMotores();
  actualizarLED();

  if (!LittleFS.begin(true)) {
    Serial.println("Error montando LittleFS");
  }

  WiFi.begin(SSID_WIFI, PASS_WIFI);
  while (WiFi.status() != WL_CONNECTED) {
    delay(250);
    Serial.print(".");
  }
  Serial.println("\nWiFi conectado. IP ESP32: " + WiFi.localIP().toString());

  configTime(-7 * 3600, 0, "pool.ntp.org", "time.nist.gov");

  server.serveStatic("/", LittleFS, "/index.html");
  server.serveStatic("/styles.css", LittleFS, "/styles.css");
  server.serveStatic("/app.js", LittleFS, "/app.js");
  server.serveStatic("/escena_toldo.js", LittleFS, "/escena_toldo.js");

  server.on("/api/estado", HTTP_GET, handleGetEstado);
  server.on("/api/config", HTTP_POST, handlePostConfig);
  server.begin();
}

void loop() {
  server.handleClient();
  timerSensado.update();
  timerMotor.update();

  switch (estadoActual) {
    case ESTADO_REPOSO_CERRADO:
    case ESTADO_REPOSO_ABIERTO:
      break;
    case ESTADO_ABRIENDO:
    case ESTADO_CERRANDO:
      break;
  }
}