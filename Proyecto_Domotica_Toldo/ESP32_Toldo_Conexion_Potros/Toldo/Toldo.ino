#include <WiFi.h>
#include <WebServer.h>
#include <LittleFS.h>
#include <DHT.h>
#include <NoDelay.h>
#include <Preferences.h>
#include <ESPmDNS.h>
#include <esp_system.h>
#include <esp_task_wdt.h>
#include <time.h>

#if __has_include("secrets.h")
  #include "secrets.h"
#else
  #include "secrets.example.h"
#endif

#include "WiFiManagerESP.h"

// CONFIGURACIÓN DE RED Y SERVIDOR TCP (cargada desde secrets.h + NVS)
const char* SSID_WIFI = WIFI_SSID_SECRET;
const char* PASS_WIFI = WIFI_PASS_SECRET;
const char* PORTAL_USER = PORTAL_USER_SECRET;
const char* PORTAL_PASS = PORTAL_PASS_SECRET;
WiFiManagerESP WiFiManager(SSID_WIFI, PASS_WIFI, PORTAL_USER, PORTAL_PASS);

String ipServidorPC = DEFAULT_PC_IP_SECRET;
const uint16_t PUERTO_TCP = 5000;
unsigned long ultimoFalloTcpMs = 0;
const unsigned long TCP_RETRY_BACKOFF_MS = 15000;
unsigned long ultimoCheckWifiMs = 0;
unsigned long ultimoReintentoStaMs = 0;
const unsigned long AP_STA_RETRY_MS = 60000;
bool wifiEstabaConectado = false;
bool modoApActivo = false;
bool mdnsActivo = false;
bool tcpOk = false;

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
Preferences prefs;

// PARÁMETROS CONFIGURABLES (persistidos en NVS)
int umbralLuzAbrir = 2000;
int umbralLluviaCerrar = 2500;
float umbralHumCerrar = 60.0f;
float umbralTempCerrar = 30.0f;
unsigned long duracionRecorrido = 2000;
String perfilAuto = "SECADO"; // "SECADO" (ropa al sol) o "CONFORT" (sombra por calor)
bool pinActivo = false;
String pinSeguridad = DEFAULT_SECURITY_PIN;

const int POTENCIA_MOTOR = 255;
const int POTENCIA_INICIO_RAMPA = 150;
const unsigned long DURACION_RAMPA_MS = 180;
const unsigned long DEAD_TIME_MS = 150;

// LECTURAS DE SENSORES Y SALUD
int ultimaLuz = 0;
int ultimaLluvia = 4095;
float ultimaHum = 45.0f;
float ultimaTemp = 25.0f;
bool dhtOk = false;
int fallosDhtConsecutivos = 0;
bool ldrOk = true;
bool lluviaOk = true;
unsigned long tLdrExtremoMs = 0;
unsigned long tLluviaCeroMs = 0;
const unsigned long DIAGNOSTICO_ADC_MS = 10000;
bool ntpSync = false;
String ultimaFechaHora = "SIN_NTP (00:00:00)";

bool modoAutomatico = true;
bool toldoAbierto = false;
bool paroEmergenciaActivo = false;
int ultimoPwmMotor = -1;
String motivoEstado = "INICIO";
String reglaActiva = "RESGUARDO";
uint32_t ciclosMotor = 0;

// HISTÉRESIS Y CONFIRMACIÓN TEMPORAL (ANTI-CHATTERING)
const int HIST_LLUVIA = 200;
const float HIST_HUM = 4.0f;
const int HIST_LUZ = 180;
const float HIST_TEMP = 1.5f;

bool estadoLluviaConfirmado = false;
bool estadoHumConfirmado = false;
bool estadoCalorConfirmado = false;
bool estadoLuzConfirmado = false;

unsigned long tCondLluviaClear = 0;
unsigned long tCondHum = 0;
unsigned long tCondCalor = 0;
unsigned long tCondLuz = 0;

// PRE-ALERTA PREDICTIVA DE TORMENTA (buffer circular de 12 muestras cada 2.5 s = 30 s)
const int TENDENCIA_N = 12;
float histHum[TENDENCIA_N];
int histLuz[TENDENCIA_N];
int histIdx = 0;
int histCount = 0;
bool prealertaTormenta = false;

// SEGUIMIENTO EN TIEMPO REAL DEL RECORRIDO FÍSICO (0% = recogido/ABIERTO, 100% = extendido/CERRADO)
unsigned long inicioMovimientoMs = 0;
unsigned long duracionMovimientoActual = 2000;
float progresoInicioMovimiento = 100.0f;
unsigned long inicioFrenadoMs = 0;
unsigned long ultimoEnvioTcpMs = 0;
unsigned long ultimaActualizacionRelojMs = 0;

enum EstadoSistema {
  ESTADO_REPOSO_CERRADO,
  ESTADO_ABRIENDO,
  ESTADO_REPOSO_ABIERTO,
  ESTADO_CERRANDO,
  ESTADO_FRENANDO
};

EstadoSistema estadoActual = ESTADO_REPOSO_CERRADO;
EstadoSistema destinoTrasFrenado = ESTADO_REPOSO_CERRADO;
String motivoPendiente = "INICIO";

// RING BUFFER DE EVENTOS TCP (evita perder cambios si cae MySQL temporalmente)
const int TCP_QUEUE_SIZE = 12;
String tcpQueue[TCP_QUEUE_SIZE];
int tcpHead = 0;
int tcpTail = 0;
int tcpCount = 0;

void tareaSensadoRapido();
void tareaLecturaDHT();
void tareaEnvioTCP();
void finalizarMovimientoMotor();

noDelay timerSensadoRapido(150, tareaSensadoRapido);
noDelay timerDHT(2500, tareaLecturaDHT);
noDelay timerTCP(3000, tareaEnvioTCP);
noDelay timerMotor(duracionRecorrido, finalizarMovimientoMotor, false);

// -------------------- UTILIDADES DE DIAGNÓSTICO Y NVS --------------------
const char* obtenerMotivoReinicio() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "POWERON";
    case ESP_RST_SW: return "SW_RESET";
    case ESP_RST_PANIC: return "PANIC";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: return "WATCHDOG";
    case ESP_RST_BROWNOUT: return "BROWNOUT";
    case ESP_RST_EXT: return "EXT_PIN";
    default: return "OTHER";
  }
}

void cargarConfigNVS() {
  if (!prefs.begin("toldo_cfg", true)) return;
  umbralLuzAbrir = constrain(prefs.getInt("u_luz", umbralLuzAbrir), 250, 3900);
  umbralLluviaCerrar = constrain(prefs.getInt("u_lluvia", umbralLluviaCerrar), 200, 3850);
  umbralHumCerrar = constrain(prefs.getFloat("u_hum", umbralHumCerrar), 15.0f, 95.0f);
  umbralTempCerrar = constrain(prefs.getFloat("u_temp", umbralTempCerrar), 15.0f, 50.0f);
  duracionRecorrido = (unsigned long)constrain((long)prefs.getULong("dur_rec", duracionRecorrido), 500L, 15000L);
  String ipNvs = prefs.getString("ip_pc", ipServidorPC);
  IPAddress testIp;
  if (testIp.fromString(ipNvs)) ipServidorPC = ipNvs;
  String perfNvs = prefs.getString("perfil", perfilAuto);
  if (perfNvs == "SECADO" || perfNvs == "CONFORT") perfilAuto = perfNvs;
  modoAutomatico = prefs.getBool("modo_auto", true);
  pinActivo = prefs.getBool("pin_act", false);
  toldoAbierto = prefs.getBool("toldo_ab", false);
  ciclosMotor = prefs.getUInt("ciclos", 0);
  prefs.end();

  estadoActual = toldoAbierto ? ESTADO_REPOSO_ABIERTO : ESTADO_REPOSO_CERRADO;
  progresoInicioMovimiento = toldoAbierto ? 0.0f : 100.0f;
}

void guardarConfigNVS() {
  if (!prefs.begin("toldo_cfg", false)) return;
  prefs.putInt("u_luz", umbralLuzAbrir);
  prefs.putInt("u_lluvia", umbralLluviaCerrar);
  prefs.putFloat("u_hum", umbralHumCerrar);
  prefs.putFloat("u_temp", umbralTempCerrar);
  prefs.putULong("dur_rec", duracionRecorrido);
  prefs.putString("ip_pc", ipServidorPC);
  prefs.putString("perfil", perfilAuto);
  prefs.putBool("modo_auto", modoAutomatico);
  prefs.putBool("pin_act", pinActivo);
  prefs.putBool("toldo_ab", toldoAbierto);
  prefs.putUInt("ciclos", ciclosMotor);
  prefs.end();
}

void guardarEstadoPosicionNVS() {
  if (!prefs.begin("toldo_cfg", false)) return;
  prefs.putBool("toldo_ab", toldoAbierto);
  prefs.putUInt("ciclos", ciclosMotor);
  prefs.end();
}

bool esNumeroValido(const String& raw) {
  String s = raw;
  s.trim();
  if (s.length() == 0) return false;
  int start = 0;
  if (s[0] == '+' || s[0] == '-') start = 1;
  if (start >= (int)s.length()) return false;
  bool tieneDigito = false;
  bool tienePunto = false;
  for (int i = start; i < (int)s.length(); i++) {
    char c = s[i];
    if (c >= '0' && c <= '9') {
      tieneDigito = true;
    } else if (c == '.' && !tienePunto) {
      tienePunto = true;
    } else {
      return false;
    }
  }
  return tieneDigito;
}

// -------------------- FILTRO ADC Y RELOJ NO BLOQUEANTE --------------------
int leerAnalogicoFiltrado(int pin) {
  int a = analogRead(pin);
  int b = analogRead(pin);
  int c = analogRead(pin);
  if (a > b) { int t = a; a = b; b = t; }
  if (b > c) { int t = b; b = c; c = t; }
  if (a > b) { int t = a; a = b; b = t; }
  return b;
}

String obtenerFechaHoraActual() {
  struct tm timeinfo;
  if (getLocalTime(&timeinfo, 0) && timeinfo.tm_year >= (2024 - 1900)) {
    ntpSync = true;
    char buffer[25];
    strftime(buffer, sizeof(buffer), "%Y-%m-%d %H:%M:%S", &timeinfo);
    return String(buffer);
  }
  ntpSync = false;
  unsigned long segs = millis() / 1000;
  char buf[30];
  snprintf(buf, sizeof(buf), "SIN_NTP (%02lu:%02lu:%02lu)",
           (segs / 3600) % 24, (segs / 60) % 60, segs % 60);
  return String(buf);
}

// -------------------- ESTADO, PROGRESO Y VERDAD ÚNICA DE LED --------------------
bool motorEstaEnMovimiento() {
  return (estadoActual == ESTADO_ABRIENDO || estadoActual == ESTADO_CERRANDO || estadoActual == ESTADO_FRENANDO);
}

float calcularProgresoVisual() {
  if (paroEmergenciaActivo) return progresoInicioMovimiento;
  if (estadoActual == ESTADO_REPOSO_ABIERTO) return 0.0f;
  if (estadoActual == ESTADO_REPOSO_CERRADO) return 100.0f;
  if (estadoActual == ESTADO_FRENANDO) return progresoInicioMovimiento;
  unsigned long dur = duracionMovimientoActual > 0 ? duracionMovimientoActual : 2000UL;
  float fraccion = (float)(millis() - inicioMovimientoMs) / (float)dur;
  if (fraccion < 0.0f) fraccion = 0.0f;
  if (fraccion > 1.0f) fraccion = 1.0f;
  if (estadoActual == ESTADO_CERRANDO) {
    float p = progresoInicioMovimiento + (100.0f - progresoInicioMovimiento) * fraccion;
    return p > 100.0f ? 100.0f : p;
  } else {
    float p = progresoInicioMovimiento * (1.0f - fraccion);
    return p < 0.0f ? 0.0f : p;
  }
}

const char* obtenerEstadoToldoTexto() {
  switch (estadoActual) {
    case ESTADO_ABRIENDO: return "ABRIENDO";
    case ESTADO_CERRANDO: return "CERRANDO";
    case ESTADO_FRENANDO: return (destinoTrasFrenado == ESTADO_CERRANDO) ? "CERRANDO" : "ABRIENDO";
    case ESTADO_REPOSO_ABIERTO: return "ABIERTO";
    case ESTADO_REPOSO_CERRADO:
    default: return "CERRADO";
  }
}

const char* obtenerDireccionMotorTexto() {
  if (estadoActual == ESTADO_CERRANDO || (estadoActual == ESTADO_FRENANDO && destinoTrasFrenado == ESTADO_CERRANDO))
    return "EXTENDIENDO";
  if (estadoActual == ESTADO_ABRIENDO || (estadoActual == ESTADO_FRENANDO && destinoTrasFrenado == ESTADO_ABRIENDO))
    return "RETRAYENDO";
  return "DETENIDO";
}

// ÚNICA FUENTE DE VERDAD DEL LED RGB (físico == texto web == foco en Canvas)
const char* obtenerColorLedTexto() {
  if (motivoEstado == "PARO_EMERGENCIA") return "ROJO";
  if (motivoEstado == "LLUVIA_HUMEDAD") return "AZUL";
  if (motivoEstado == "CALOR_SOLAR") return "AMBAR";
  if (estadoActual == ESTADO_REPOSO_ABIERTO || estadoActual == ESTADO_ABRIENDO ||
      (estadoActual == ESTADO_FRENANDO && destinoTrasFrenado == ESTADO_ABRIENDO)) {
    return "VERDE";
  }
  return "ROJO";
}

void setColorRGB(bool r, bool g, bool b) {
  digitalWrite(LED_R, r ? HIGH : LOW);
  digitalWrite(LED_G, g ? HIGH : LOW);
  digitalWrite(LED_B, b ? HIGH : LOW);
}

void actualizarLED() {
  const char* col = obtenerColorLedTexto();
  if (strcmp(col, "AZUL") == 0) {
    setColorRGB(false, false, true);
  } else if (strcmp(col, "AMBAR") == 0) {
    setColorRGB(true, true, false);
  } else if (strcmp(col, "VERDE") == 0) {
    setColorRGB(false, true, false);
  } else {
    setColorRGB(true, false, false);
  }
}

// -------------------- COLA DE EVENTOS TCP (SIN REENTRANCIA) --------------------
String construirPaqueteTCPJson() {
  String json;
  json.reserve(240);
  json = "{";
  json += "\"fecha_hora\":\"" + ultimaFechaHora + "\",";
  json += "\"luz\":" + String(ultimaLuz) + ",";
  json += "\"lluvia\":" + String(ultimaLluvia) + ",";
  json += "\"humedad\":" + String(ultimaHum, 1) + ",";
  json += "\"temperatura\":" + String(ultimaTemp, 1) + ",";
  json += "\"estado_toldo\":\"" + String(toldoAbierto ? "ABIERTO" : "CERRADO") + "\",";
  json += "\"motivo_estado\":\"" + motivoEstado + "\",";
  json += "\"modo_operacion\":\"" + String(modoAutomatico ? "AUTO" : "MANUAL") + "\"";
  json += "}\n";
  return json;
}

void encolarEventoTCP() {
  if (tcpCount >= TCP_QUEUE_SIZE) {
    tcpHead = (tcpHead + 1) % TCP_QUEUE_SIZE;
    tcpCount--;
  }
  tcpQueue[tcpTail] = construirPaqueteTCPJson();
  tcpTail = (tcpTail + 1) % TCP_QUEUE_SIZE;
  tcpCount++;
}

// -------------------- ACTUADORES CON PROTECCIÓN OVER-TRAVEL Y DEAD-TIME --------------------
void detenerMotores() {
  analogWrite(MOTOR1_IN1, 0);
  analogWrite(MOTOR1_IN2, 0);
  analogWrite(MOTOR2_IN3, 0);
  analogWrite(MOTOR2_IN4, 0);
  ultimoPwmMotor = -1;
}

void iniciarMotorReal(EstadoSistema destino, String motivo, float progActual) {
  detenerMotores();
  paroEmergenciaActivo = false;
  motivoEstado = motivo;
  estadoActual = destino;
  progresoInicioMovimiento = progActual;
  inicioMovimientoMs = millis();

  // Cálculo proporcional al recorrido restante (evita choque contra tope mecánico)
  float pctRestante = (destino == ESTADO_CERRANDO) ? (100.0f - progActual) : progActual;
  if (pctRestante < 8.0f) pctRestante = 8.0f;
  duracionMovimientoActual = (unsigned long)((pctRestante / 100.0f) * (float)duracionRecorrido);
  if (duracionMovimientoActual < 180UL) duracionMovimientoActual = 180UL;

  // Arranque suave PWM (la rampa hasta 255 se completa en loop() en 180 ms)
  if (destino == ESTADO_ABRIENDO) {
    analogWrite(MOTOR1_IN1, POTENCIA_INICIO_RAMPA);
    analogWrite(MOTOR1_IN2, 0);
  } else {
    analogWrite(MOTOR2_IN3, POTENCIA_INICIO_RAMPA);
    analogWrite(MOTOR2_IN4, 0);
  }
  ultimoPwmMotor = POTENCIA_INICIO_RAMPA;
  actualizarLED();
  timerMotor.setdelay(duracionMovimientoActual);
  timerMotor.start();
}

void actualizarRampaMotor() {
  if (estadoActual == ESTADO_FRENANDO) {
    if (millis() - inicioFrenadoMs >= DEAD_TIME_MS) {
      iniciarMotorReal(destinoTrasFrenado, motivoPendiente, progresoInicioMovimiento);
    }
    return;
  }
  if (estadoActual != ESTADO_ABRIENDO && estadoActual != ESTADO_CERRANDO) return;

  unsigned long elapsed = millis() - inicioMovimientoMs;
  int pwm = POTENCIA_MOTOR;
  if (elapsed < DURACION_RAMPA_MS) {
    pwm = POTENCIA_INICIO_RAMPA + (int)(((POTENCIA_MOTOR - POTENCIA_INICIO_RAMPA) * elapsed) / DURACION_RAMPA_MS);
  }
  if (pwm != ultimoPwmMotor) {
    if (estadoActual == ESTADO_ABRIENDO) {
      analogWrite(MOTOR1_IN1, pwm);
    } else {
      analogWrite(MOTOR2_IN3, pwm);
    }
    ultimoPwmMotor = pwm;
  }
}

void transicionAAbrir(String motivo) {
  if (!paroEmergenciaActivo && (estadoActual == ESTADO_REPOSO_ABIERTO || estadoActual == ESTADO_ABRIENDO))
    return;
  if (paroEmergenciaActivo && progresoInicioMovimiento <= 0.5f) {
    paroEmergenciaActivo = false;
    estadoActual = ESTADO_REPOSO_ABIERTO;
    toldoAbierto = true;
    motivoEstado = motivo;
    actualizarLED();
    encolarEventoTCP();
    return;
  }
  if (estadoActual == ESTADO_FRENANDO) {
    if (destinoTrasFrenado == ESTADO_ABRIENDO) return;
    destinoTrasFrenado = ESTADO_ABRIENDO;
    motivoPendiente = motivo;
    motivoEstado = motivo;
    inicioFrenadoMs = millis();
    actualizarLED();
    return;
  }

  float progActual = calcularProgresoVisual();
  if (estadoActual == ESTADO_CERRANDO) {
    // Inversión en caliente -> pausa dead-time de 150 ms antes de invertir sentido
    detenerMotores();
    timerMotor.stop();
    progresoInicioMovimiento = progActual;
    estadoActual = ESTADO_FRENANDO;
    destinoTrasFrenado = ESTADO_ABRIENDO;
    motivoPendiente = motivo;
    motivoEstado = motivo;
    inicioFrenadoMs = millis();
    actualizarLED();
    return;
  }
  iniciarMotorReal(ESTADO_ABRIENDO, motivo, progActual);
}

void transicionACerrar(String motivo) {
  if (!paroEmergenciaActivo && (estadoActual == ESTADO_REPOSO_CERRADO || estadoActual == ESTADO_CERRANDO))
    return;
  if (paroEmergenciaActivo && progresoInicioMovimiento >= 99.5f) {
    paroEmergenciaActivo = false;
    estadoActual = ESTADO_REPOSO_CERRADO;
    toldoAbierto = false;
    motivoEstado = motivo;
    actualizarLED();
    encolarEventoTCP();
    return;
  }
  if (estadoActual == ESTADO_FRENANDO) {
    if (destinoTrasFrenado == ESTADO_CERRANDO) return;
    destinoTrasFrenado = ESTADO_CERRANDO;
    motivoPendiente = motivo;
    motivoEstado = motivo;
    inicioFrenadoMs = millis();
    actualizarLED();
    return;
  }

  float progActual = calcularProgresoVisual();
  if (estadoActual == ESTADO_ABRIENDO) {
    detenerMotores();
    timerMotor.stop();
    progresoInicioMovimiento = progActual;
    estadoActual = ESTADO_FRENANDO;
    destinoTrasFrenado = ESTADO_CERRANDO;
    motivoPendiente = motivo;
    motivoEstado = motivo;
    inicioFrenadoMs = millis();
    actualizarLED();
    return;
  }
  iniciarMotorReal(ESTADO_CERRANDO, motivo, progActual);
}

void finalizarMovimientoMotor() {
  detenerMotores();
  timerMotor.stop();
  if (estadoActual == ESTADO_ABRIENDO) {
    toldoAbierto = true;
    estadoActual = ESTADO_REPOSO_ABIERTO;
    ciclosMotor++;
  } else if (estadoActual == ESTADO_CERRANDO) {
    toldoAbierto = false;
    estadoActual = ESTADO_REPOSO_CERRADO;
    ciclosMotor++;
  }
  actualizarLED();
  guardarEstadoPosicionNVS();
  encolarEventoTCP();
}

// -------------------- TAREA RÁPIDA (150 ms): SENSADO + HISTÉRESIS + CONTROL --------------------
void inicializarEstadosSensores() {
  ultimaLuz = leerAnalogicoFiltrado(PIN_LDR);
  ultimaLluvia = leerAnalogicoFiltrado(PIN_LLUVIA);
  ultimaFechaHora = obtenerFechaHoraActual();

  estadoLluviaConfirmado = (ultimaLluvia < umbralLluviaCerrar);
  estadoHumConfirmado = dhtOk && (ultimaHum >= umbralHumCerrar);
  estadoCalorConfirmado = (perfilAuto == "CONFORT") && dhtOk &&
                          (ultimaTemp >= umbralTempCerrar) &&
                          (ultimaLuz >= max(0, umbralLuzAbrir - 250));
  estadoLuzConfirmado = (ultimaLuz >= umbralLuzAbrir);

  tCondLluviaClear = 0;
  tCondHum = 0;
  tCondCalor = 0;
  tCondLuz = 0;
}

void tareaSensadoRapido() {
  ultimaLuz = leerAnalogicoFiltrado(PIN_LDR);
  ultimaLluvia = leerAnalogicoFiltrado(PIN_LLUVIA);

  unsigned long ahoraMs = millis();
  if (ahoraMs - ultimaActualizacionRelojMs >= 1000) {
    ultimaActualizacionRelojMs = ahoraMs;
    ultimaFechaHora = obtenerFechaHoraActual();
  }

  // Diagnóstico de salud de sensores analógicos (clavado extremo > 10 s)
  if (ultimaLuz <= 0 || ultimaLuz >= 4095) {
    if (tLdrExtremoMs == 0) tLdrExtremoMs = (ahoraMs == 0 ? 1UL : ahoraMs);
    if (ahoraMs - tLdrExtremoMs >= DIAGNOSTICO_ADC_MS) {
      ldrOk = false;
    }
  } else {
    tLdrExtremoMs = 0;
    ldrOk = true;
  }

  // En YL-83, 4095 seco es NORMAL; marcar fallo solo si queda clavado en 0 (> 10 s) o rango imposible
  if (ultimaLluvia <= 0 || ultimaLluvia > 4095) {
    if (tLluviaCeroMs == 0) tLluviaCeroMs = (ahoraMs == 0 ? 1UL : ahoraMs);
    if (ahoraMs - tLluviaCeroMs >= DIAGNOSTICO_ADC_MS) {
      lluviaOk = false;
    }
  } else {
    tLluviaCeroMs = 0;
    lluviaOk = true;
  }

  // 1) Evaluación con histéresis (lluvia activa al instante; despeje y luz/humedad con anti-chattering)
  if (ultimaLluvia < umbralLluviaCerrar) {
    estadoLluviaConfirmado = true;
    tCondLluviaClear = 0;
  } else if (estadoLluviaConfirmado && ultimaLluvia >= min(4095, umbralLluviaCerrar + HIST_LLUVIA)) {
    if (tCondLluviaClear == 0) tCondLluviaClear = ahoraMs;
    if (ahoraMs - tCondLluviaClear >= 1000) {
      estadoLluviaConfirmado = false;
      tCondLluviaClear = 0;
    }
  } else {
    tCondLluviaClear = 0;
  }

  if (dhtOk && ultimaHum >= umbralHumCerrar) {
    if (!estadoHumConfirmado) {
      if (tCondHum == 0) tCondHum = ahoraMs;
      if (ahoraMs - tCondHum >= 600) { estadoHumConfirmado = true; tCondHum = 0; }
    } else {
      tCondHum = 0;
    }
  } else if (!dhtOk || ultimaHum <= max(0.0f, umbralHumCerrar - HIST_HUM)) {
    if (estadoHumConfirmado) {
      if (tCondHum == 0) tCondHum = ahoraMs;
      if (ahoraMs - tCondHum >= 1000) { estadoHumConfirmado = false; tCondHum = 0; }
    } else {
      tCondHum = 0;
    }
  } else {
    tCondHum = 0;
  }

  bool condCalorRaw = (perfilAuto == "CONFORT") && dhtOk &&
                      (ultimaTemp >= umbralTempCerrar) &&
                      (ultimaLuz >= max(0, umbralLuzAbrir - 250));
  bool condCalorOff = (perfilAuto != "CONFORT") || !dhtOk ||
                      (ultimaTemp <= umbralTempCerrar - HIST_TEMP) ||
                      (ultimaLuz < max(0, umbralLuzAbrir - 400));
  if (condCalorRaw) {
    if (!estadoCalorConfirmado) {
      if (tCondCalor == 0) tCondCalor = ahoraMs;
      if (ahoraMs - tCondCalor >= 700) { estadoCalorConfirmado = true; tCondCalor = 0; }
    } else {
      tCondCalor = 0;
    }
  } else if (condCalorOff) {
    if (estadoCalorConfirmado) {
      if (tCondCalor == 0) tCondCalor = ahoraMs;
      if (ahoraMs - tCondCalor >= 900) { estadoCalorConfirmado = false; tCondCalor = 0; }
    } else {
      tCondCalor = 0;
    }
  } else {
    tCondCalor = 0;
  }

  if (ultimaLuz >= umbralLuzAbrir) {
    if (!estadoLuzConfirmado) {
      if (tCondLuz == 0) tCondLuz = ahoraMs;
      if (ahoraMs - tCondLuz >= 600) { estadoLuzConfirmado = true; tCondLuz = 0; }
    } else {
      tCondLuz = 0;
    }
  } else if (ultimaLuz < max(0, umbralLuzAbrir - HIST_LUZ)) {
    if (estadoLuzConfirmado) {
      if (tCondLuz == 0) tCondLuz = ahoraMs;
      if (ahoraMs - tCondLuz >= 600) { estadoLuzConfirmado = false; tCondLuz = 0; }
    } else {
      tCondLuz = 0;
    }
  } else {
    tCondLuz = 0;
  }

  if (!modoAutomatico) {
    reglaActiva = paroEmergenciaActivo ? "PARO_EMERGENCIA" : "MANUAL";
    return;
  }

  // 2) Árbol de prioridad transparente: 1. Lluvia > 2. Humedad > 3. Calor solar (CONFORT) > 4. Luz > 5. Oscuridad
  if (estadoLluviaConfirmado || estadoHumConfirmado) {
    reglaActiva = estadoLluviaConfirmado ? "LLUVIA" : "HUMEDAD";
    String motivoPrevio = motivoEstado;
    motivoEstado = "LLUVIA_HUMEDAD";
    actualizarLED();
    if (estadoActual == ESTADO_REPOSO_ABIERTO || estadoActual == ESTADO_ABRIENDO ||
        (estadoActual == ESTADO_FRENANDO && destinoTrasFrenado == ESTADO_ABRIENDO) ||
        paroEmergenciaActivo) {
      transicionACerrar("LLUVIA_HUMEDAD");
    } else if (motivoPrevio != "LLUVIA_HUMEDAD") {
      encolarEventoTCP();
    }
  } else if (estadoCalorConfirmado) {
    reglaActiva = "CALOR_SOLAR";
    if (estadoActual == ESTADO_REPOSO_ABIERTO || paroEmergenciaActivo) {
      transicionACerrar("CALOR_SOLAR");
    } else if (estadoActual == ESTADO_REPOSO_CERRADO) {
      bool cambioMotivo = (motivoEstado != "CALOR_SOLAR");
      motivoEstado = "CALOR_SOLAR";
      actualizarLED();
      if (cambioMotivo) encolarEventoTCP();
    }
  } else if (estadoLuzConfirmado) {
    reglaActiva = "LUZ";
    if (estadoActual == ESTADO_REPOSO_CERRADO || paroEmergenciaActivo) {
      transicionAAbrir("LUZ");
    } else if (estadoActual == ESTADO_REPOSO_ABIERTO) {
      bool cambioMotivo = (motivoEstado != "LUZ");
      motivoEstado = "LUZ";
      actualizarLED();
      if (cambioMotivo) encolarEventoTCP();
    }
  } else {
    reglaActiva = "OSCURIDAD";
    if (estadoActual == ESTADO_REPOSO_ABIERTO || paroEmergenciaActivo) {
      transicionACerrar("OSCURIDAD");
    } else if (estadoActual == ESTADO_REPOSO_CERRADO) {
      bool cambioMotivo = (motivoEstado != "OSCURIDAD");
      motivoEstado = "OSCURIDAD";
      actualizarLED();
      if (cambioMotivo) encolarEventoTCP();
    }
  }
}

// -------------------- TAREA DHT11 + PRE-ALERTA DE TORMENTA (2500 ms) --------------------
void actualizarTendenciaTormenta() {
  if (!dhtOk) {
    prealertaTormenta = false;
    histCount = 0;
    histIdx = 0;
    return;
  }
  bool prealertaPrevia = prealertaTormenta;
  int oldestIdx = (histCount < TENDENCIA_N) ? 0 : histIdx;
  float deltaHum = (histCount >= 4) ? (ultimaHum - histHum[oldestIdx]) : 0.0f;
  int deltaLuz = (histCount >= 4) ? (ultimaLuz - histLuz[oldestIdx]) : 0;

  histHum[histIdx] = ultimaHum;
  histLuz[histIdx] = ultimaLuz;
  histIdx = (histIdx + 1) % TENDENCIA_N;
  if (histCount < TENDENCIA_N) histCount++;

  // Subida brusca de humedad (+5%) + caída notable de luz (-350 ADC) sin lluvia todavía
  prealertaTormenta = (!estadoLluviaConfirmado) && (deltaHum >= 5.0f) && (deltaLuz <= -350);
  if (!prealertaPrevia && prealertaTormenta) {
    Serial.println("PRE-ALERTA TORMENTA: deltaHum=" + String(deltaHum, 1) + "% | deltaLuz=" + String(deltaLuz));
    encolarEventoTCP();
  }
}

void tareaLecturaDHT() {
  if (motorEstaEnMovimiento()) return;
  float h = dht.readHumidity();
  float t = dht.readTemperature();
  if (!isnan(h) && !isnan(t) && h >= 0.0f && h <= 100.0f && t >= -10.0f && t <= 70.0f) {
    ultimaHum = h;
    ultimaTemp = t;
    dhtOk = true;
    fallosDhtConsecutivos = 0;
    actualizarTendenciaTormenta();
  } else {
    fallosDhtConsecutivos++;
    if (fallosDhtConsecutivos >= 3) {
      dhtOk = false;
      prealertaTormenta = false;
      histCount = 0;
      histIdx = 0;
    }
  }
}

// -------------------- ENVÍO TCP A MYSQL (SIN REENTRANCIA, CON COLA) --------------------
bool enviarJsonPorTCP(const String& payload) {
  unsigned long ahoraMs = millis();
  bool redDisponible = (WiFi.status() == WL_CONNECTED) || (modoApActivo && WiFi.softAPgetStationNum() > 0);
  bool puedeIntentar = (ultimoFalloTcpMs == 0) || (ahoraMs - ultimoFalloTcpMs >= TCP_RETRY_BACKOFF_MS);
  if (!redDisponible || !puedeIntentar || ipServidorPC.length() < 7) {
    return false;
  }

  WiFiClient clienteTCP;
  clienteTCP.setTimeout(250);
  if (clienteTCP.connect(ipServidorPC.c_str(), PUERTO_TCP, 250)) {
    ultimoFalloTcpMs = 0;
    ultimoEnvioTcpMs = ahoraMs;
    tcpOk = true;
    clienteTCP.print(payload);
    clienteTCP.stop();
    return true;
  } else {
    ultimoFalloTcpMs = ahoraMs;
    tcpOk = false;
    return false;
  }
}

void vaciarUnEventoTCP() {
  if (motorEstaEnMovimiento() || tcpCount <= 0) return;
  if (enviarJsonPorTCP(tcpQueue[tcpHead])) {
    tcpHead = (tcpHead + 1) % TCP_QUEUE_SIZE;
    tcpCount--;
  }
}

void tareaEnvioTCP() {
  if (motorEstaEnMovimiento()) return;
  if (tcpCount > 0) {
    vaciarUnEventoTCP();
    return;
  }
  enviarJsonPorTCP(construirPaqueteTCPJson());
}

// -------------------- API REST (CON VALIDACIÓN ESTRICTA Y PIN OPCIONAL) --------------------
void enviarHeadersComunes() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type, X-Toldo-Pin");
  server.sendHeader("Cache-Control", "no-store");
  server.sendHeader("Connection", "close");
}

bool validarPinAutorizado() {
  if (!pinActivo) return true;
  String pinRecibido = "";
  if (server.hasArg("pin")) {
    String argPin = server.arg("pin");
    argPin.trim();
    if (argPin.length() > 0) {
      pinRecibido = argPin;
    }
  }
  if (pinRecibido.length() == 0 && server.hasHeader("X-Toldo-Pin")) {
    pinRecibido = server.header("X-Toldo-Pin");
    pinRecibido.trim();
  }
  if (pinRecibido == pinSeguridad) return true;

  enviarHeadersComunes();
  server.send(401, "application/json", "{\"error\":\"PIN de seguridad requerido o incorrecto\",\"pin_requerido\":true}");
  return false;
}

void handleOptionsCors() {
  enviarHeadersComunes();
  server.send(204, "text/plain", "");
}

String construirEstadoJson(bool incluirCalib = false, int luzAmbiente = 0, bool saturado = false) {
  float prog = calcularProgresoVisual();
  bool moviendo = motorEstaEnMovimiento();
  float velMotor = (estadoActual == ESTADO_ABRIENDO || estadoActual == ESTADO_CERRANDO)
                   ? (duracionRecorrido > 0 ? (100000.0f / (float)duracionRecorrido) : 50.0f)
                   : 0.0f;
  int rssi = (WiFi.status() == WL_CONNECTED) ? WiFi.RSSI() : 0;
  uint32_t freeHeapKb = ESP.getFreeHeap() / 1024;
  unsigned long uptimeS = millis() / 1000;
  String ipActual = (WiFi.status() == WL_CONNECTED) ? WiFi.localIP().toString() : WiFi.softAPIP().toString();

  String json;
  json.reserve(incluirCalib ? 1060 : 980);
  json = "{";
  if (incluirCalib) {
    json += "\"ok\":true,";
    json += "\"luz_ambiente\":" + String(luzAmbiente) + ",";
    json += "\"saturado\":" + String(saturado ? "true" : "false") + ",";
    json += "\"umbral_luz\":" + String(umbralLuzAbrir) + ",";
  }
  json += "\"fecha_hora\":\"" + ultimaFechaHora + "\",";
  json += "\"sensores\":{";
  json += "\"luz\":" + String(ultimaLuz) + ",";
  json += "\"lluvia\":" + String(ultimaLluvia) + ",";
  json += "\"lluvia_confirmada\":" + String(estadoLluviaConfirmado ? "true" : "false") + ",";
  json += "\"humedad\":" + String(ultimaHum, 1) + ",";
  json += "\"temperatura\":" + String(ultimaTemp, 1) + ",";
  json += "\"dht_ok\":" + String(dhtOk ? "true" : "false") + ",";
  json += "\"ldr_ok\":" + String(ldrOk ? "true" : "false") + ",";
  json += "\"lluvia_ok\":" + String(lluviaOk ? "true" : "false");
  json += "},";
  json += "\"actuadores\":{";
  json += "\"estado_toldo\":\"" + String(obtenerEstadoToldoTexto()) + "\",";
  json += "\"led_color\":\"" + String(obtenerColorLedTexto()) + "\",";
  json += "\"motor_moviendo\":" + String(moviendo ? "true" : "false") + ",";
  json += "\"direccion_motor\":\"" + String(obtenerDireccionMotorTexto()) + "\",";
  json += "\"progreso_toldo\":" + String(prog, 1) + ",";
  json += "\"velocidad_motor\":" + String(velMotor, 1) + ",";
  json += "\"motivo\":\"" + motivoEstado + "\",";
  json += "\"regla_activa\":\"" + reglaActiva + "\",";
  json += "\"modo\":\"" + String(modoAutomatico ? "AUTO" : "MANUAL") + "\"";
  json += "},";
  json += "\"config\":{";
  json += "\"umbral_luz\":" + String(umbralLuzAbrir) + ",";
  json += "\"umbral_lluvia\":" + String(umbralLluviaCerrar) + ",";
  json += "\"umbral_humedad\":" + String(umbralHumCerrar, 1) + ",";
  json += "\"umbral_temp\":" + String(umbralTempCerrar, 1) + ",";
  json += "\"duracion_recorrido\":" + String(duracionRecorrido) + ",";
  json += "\"perfil_auto\":\"" + perfilAuto + "\",";
  json += "\"pin_activo\":" + String(pinActivo ? "true" : "false") + ",";
  json += "\"ip_pc\":\"" + ipServidorPC + "\"";
  json += "},";
  json += "\"sistema\":{";
  json += "\"rssi\":" + String(rssi) + ",";
  json += "\"free_heap_kb\":" + String(freeHeapKb) + ",";
  json += "\"uptime_s\":" + String(uptimeS) + ",";
  json += "\"reset_reason\":\"" + String(obtenerMotivoReinicio()) + "\",";
  json += "\"dht_ok\":" + String(dhtOk ? "true" : "false") + ",";
  json += "\"ldr_ok\":" + String(ldrOk ? "true" : "false") + ",";
  json += "\"lluvia_ok\":" + String(lluviaOk ? "true" : "false") + ",";
  json += "\"ntp_sync\":" + String(ntpSync ? "true" : "false") + ",";
  json += "\"tcp_ok\":" + String(tcpOk ? "true" : "false") + ",";
  json += "\"tcp_cola\":" + String(tcpCount) + ",";
  json += "\"modo_ap\":" + String(modoApActivo ? "true" : "false") + ",";
  json += "\"ip\":\"" + ipActual + "\",";
  json += "\"mdns\":\"" + String(mdnsActivo ? "toldo.local" : "") + "\",";
  json += "\"ciclos_motor\":" + String(ciclosMotor) + ",";
  json += "\"prealerta_tormenta\":" + String(prealertaTormenta ? "true" : "false");
  json += "}}";
  return json;
}

void handleGetEstado() {
  enviarHeadersComunes();
  server.send(200, "application/json", construirEstadoJson());
}

void handlePostConfig() {
  if (!validarPinAutorizado()) return;

  bool cambioNvs = false;

  if (server.hasArg("umbral_luz") && esNumeroValido(server.arg("umbral_luz"))) {
    umbralLuzAbrir = constrain(server.arg("umbral_luz").toInt(), 250, 3900);
    cambioNvs = true;
  }
  if (server.hasArg("umbral_lluvia") && esNumeroValido(server.arg("umbral_lluvia"))) {
    umbralLluviaCerrar = constrain(server.arg("umbral_lluvia").toInt(), 200, 3850);
    cambioNvs = true;
  }
  if (server.hasArg("umbral_humedad") && esNumeroValido(server.arg("umbral_humedad"))) {
    umbralHumCerrar = constrain(server.arg("umbral_humedad").toFloat(), 15.0f, 95.0f);
    cambioNvs = true;
  }
  if (server.hasArg("umbral_temp") && esNumeroValido(server.arg("umbral_temp"))) {
    umbralTempCerrar = constrain(server.arg("umbral_temp").toFloat(), 15.0f, 50.0f);
    cambioNvs = true;
  }
  if (server.hasArg("duracion_recorrido") && esNumeroValido(server.arg("duracion_recorrido"))) {
    duracionRecorrido = (unsigned long)constrain(server.arg("duracion_recorrido").toInt(), 500L, 15000L);
    cambioNvs = true;
  }
  if (server.hasArg("perfil_auto")) {
    String p = server.arg("perfil_auto");
    p.trim();
    p.toUpperCase();
    if (p == "SECADO" || p == "SECADO_SOLAR") {
      perfilAuto = "SECADO";
      cambioNvs = true;
    } else if (p == "CONFORT" || p == "PROTECCION_TOTAL") {
      perfilAuto = "CONFORT";
      cambioNvs = true;
    }
  }
  if (server.hasArg("pin_activo")) {
    String v = server.arg("pin_activo");
    v.trim();
    pinActivo = (v == "1" || v == "true" || v == "TRUE");
    cambioNvs = true;
  }
  if (server.hasArg("ip_pc")) {
    String nuevaIp = server.arg("ip_pc");
    nuevaIp.trim();
    IPAddress parsed;
    if (parsed.fromString(nuevaIp)) {
      ipServidorPC = parsed.toString();
      ultimoFalloTcpMs = 0;
      encolarEventoTCP();
      cambioNvs = true;
      Serial.println("IP servidor PC actualizada y guardada en NVS: " + ipServidorPC);
    }
  }

  String accionPendiente = "";
  if (server.hasArg("accion")) {
    String acc = server.arg("accion");
    acc.trim();
    acc.toUpperCase();
    if (acc == "ABRIR" || acc == "RETRAER") {
      modoAutomatico = false;
      reglaActiva = "MANUAL";
      accionPendiente = "ABRIR";
      cambioNvs = true;
    } else if (acc == "CERRAR" || acc == "EXTENDER") {
      modoAutomatico = false;
      reglaActiva = "MANUAL";
      accionPendiente = "CERRAR";
      cambioNvs = true;
    } else if (acc == "AUTO") {
      modoAutomatico = true;
      accionPendiente = "AUTO";
      cambioNvs = true;
    }
  }

  // Persistir NVS ANTES de activar el motor (evita pausas de flash durante el recorrido PWM)
  if (cambioNvs) {
    guardarConfigNVS();
  }

  if (accionPendiente == "ABRIR") {
    transicionAAbrir("MANUAL");
  } else if (accionPendiente == "CERRAR") {
    transicionACerrar("MANUAL");
  } else if (accionPendiente == "AUTO") {
    tareaSensadoRapido();
  }

  handleGetEstado();
}

// Calibración guiada en 1 clic: 20 muestras espaciadas 10 ms (cancela flicker 120 Hz del salón)
void handlePostCalibrar() {
  if (!validarPinAutorizado()) return;
  if (motorEstaEnMovimiento()) {
    enviarHeadersComunes();
    server.send(409, "application/json", "{\"error\":\"Motor en movimiento\"}");
    return;
  }
  long sumaLuz = 0;
  for (int i = 0; i < 20; i++) {
    sumaLuz += analogRead(PIN_LDR);
    delay(10);
  }
  int promLuz = (int)(sumaLuz / 20);
  bool saturado = (promLuz > 3650);
  umbralLuzAbrir = constrain(promLuz + 250, 400, 3900);
  ultimaLuz = promLuz;
  guardarConfigNVS();
  Serial.println("Calibracion salon -> Luz ambiente: " + String(promLuz) +
                 " | Nuevo umbral luz: " + String(umbralLuzAbrir) +
                 (saturado ? " | AVISO: Sensor saturado" : ""));
  enviarHeadersComunes();
  server.send(200, "application/json", construirEstadoJson(true, promLuz, saturado));
}

// Paro de emergencia físico-prioritario (SIN bloqueo por PIN)
void handlePostParo() {
  float progCongelado = calcularProgresoVisual();
  detenerMotores();
  timerMotor.stop();
  progresoInicioMovimiento = progCongelado;
  toldoAbierto = (progCongelado < 50.0f);
  estadoActual = toldoAbierto ? ESTADO_REPOSO_ABIERTO : ESTADO_REPOSO_CERRADO;
  paroEmergenciaActivo = true;
  modoAutomatico = false;
  motivoEstado = "PARO_EMERGENCIA";
  reglaActiva = "PARO_EMERGENCIA";
  actualizarLED();
  guardarConfigNVS();
  encolarEventoTCP();
  Serial.println("PARO DE EMERGENCIA activado! Progreso congelado: " + String(progCongelado, 1) + "%");

  String json = "{\"ok\":true,\"estado\":\"PARO_EMERGENCIA\",\"progreso_toldo\":" + String(progCongelado, 1) + "}";
  enviarHeadersComunes();
  server.send(200, "application/json", json);
}

void iniciarApRespaldo() {
  if (modoApActivo) return;
  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(AP_FALLBACK_SSID, AP_FALLBACK_PASS);
  modoApActivo = true;
  ultimoReintentoStaMs = millis();
  if (!mdnsActivo && MDNS.begin("toldo")) {
    MDNS.addService("http", "tcp", 80);
    mdnsActivo = true;
  }
  Serial.println("========================================");
  Serial.println("MODO OFFLINE / AP DE RESPALDO ACTIVO");
  Serial.println("Red WiFi propia: " + String(AP_FALLBACK_SSID));
  Serial.println("Abrir en navegador: http://" + WiFi.softAPIP().toString() + (mdnsActivo ? " | http://toldo.local" : ""));
  Serial.println("========================================");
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
  cargarConfigNVS();
  actualizarLED();

  // Jamás formatear LittleFS ante un corte de energía (evita perder el frontend web)
  if (!LittleFS.begin(false)) {
    Serial.println("AVISO: No se pudo montar LittleFS (verificar carga de datos FS).");
  }

  // Arranque Offline-First: intenta STA ~10 s; si falla, levanta SoftAP y opera autónomo
  WiFiManager.connectToWiFi();
  if (WiFi.status() == WL_CONNECTED) {
    WiFi.setSleep(false);
    WiFi.setAutoReconnect(true);
    WiFi.setTxPower(WIFI_POWER_15dBm);
    wifiEstabaConectado = true;
    Serial.println("\n========================================");
    Serial.println("WiFi conectado a: " + WiFi.SSID());
    Serial.println("IP ESP32: http://" + WiFi.localIP().toString());
    if (MDNS.begin("toldo")) {
      MDNS.addService("http", "tcp", 80);
      mdnsActivo = true;
      Serial.println("mDNS activo: http://toldo.local");
    }
    Serial.println("IP PC destino TCP 5000 (NVS): " + ipServidorPC);
    Serial.println("Motivo ultimo reinicio: " + String(obtenerMotivoReinicio()));
    Serial.println("========================================");
    configTime(-7 * 3600, 0, "pool.ntp.org", "time.nist.gov");
  } else {
    iniciarApRespaldo();
  }

  // Leer ADC inicial y DHT11 ANTES de pre-cargar estados y tomar la primera decisión automática
  ultimaLuz = leerAnalogicoFiltrado(PIN_LDR);
  ultimaLluvia = leerAnalogicoFiltrado(PIN_LLUVIA);
  tareaLecturaDHT();
  inicializarEstadosSensores();
  tareaSensadoRapido();

  const char* headerKeys[] = { "X-Toldo-Pin" };
  server.collectHeaders(headerKeys, 1);

  server.serveStatic("/", LittleFS, "/index.html", "no-cache");
  server.serveStatic("/styles.css", LittleFS, "/styles.css", "max-age=600");
  server.serveStatic("/app.js", LittleFS, "/app.js", "max-age=600");
  server.serveStatic("/escena_toldo.js", LittleFS, "/escena_toldo.js", "max-age=600");

  server.on("/api/estado", HTTP_GET, handleGetEstado);
  server.on("/api/estado", HTTP_OPTIONS, handleOptionsCors);
  server.on("/api/config", HTTP_POST, handlePostConfig);
  server.on("/api/config", HTTP_OPTIONS, handleOptionsCors);
  server.on("/api/calibrar", HTTP_POST, handlePostCalibrar);
  server.on("/api/calibrar", HTTP_OPTIONS, handleOptionsCors);
  server.on("/api/paro", HTTP_POST, handlePostParo);
  server.on("/api/paro", HTTP_OPTIONS, handleOptionsCors);
  server.begin();

  // Watchdog de hardware (12 s): recuperación automática ante cualquier cuelgue
  #if ESP_IDF_VERSION_MAJOR >= 5
    esp_task_wdt_config_t wdtCfg = {
      .timeout_ms = 12000,
      .idle_core_mask = 0,
      .trigger_panic = true
    };
    if (esp_task_wdt_reconfigure(&wdtCfg) == ESP_ERR_INVALID_STATE) {
      esp_task_wdt_init(&wdtCfg);
    }
  #else
    esp_task_wdt_init(12, true);
  #endif
  if (esp_task_wdt_status(NULL) != ESP_OK) {
    esp_task_wdt_add(NULL);
  }
}

void loop() {
  esp_task_wdt_reset();
  server.handleClient();
  actualizarRampaMotor();
  timerMotor.update();
  timerSensadoRapido.update();
  timerDHT.update();
  timerTCP.update();

  if (tcpCount > 0 && !motorEstaEnMovimiento() && (millis() - ultimoEnvioTcpMs >= 450)) {
    vaciarUnEventoTCP();
  }

  // Supervisión Wi-Fi 100% no bloqueante
  if (millis() - ultimoCheckWifiMs >= 10000) {
    ultimoCheckWifiMs = millis();
    bool conectadoAhora = (WiFi.status() == WL_CONNECTED);
    if (!conectadoAhora) {
      wifiEstabaConectado = false;
      if (!motorEstaEnMovimiento()) {
        if (!modoApActivo) {
          iniciarApRespaldo();
        }
        // No llamar WiFi.reconnect() mientras haya clientes en SoftAP (evita cambio de canal)
        if (WiFi.softAPgetStationNum() == 0 && (millis() - ultimoReintentoStaMs >= AP_STA_RETRY_MS)) {
          ultimoReintentoStaMs = millis();
          WiFi.reconnect();
        }
      }
    } else if (!wifiEstabaConectado) {
      wifiEstabaConectado = true;
      WiFi.setSleep(false);
      if (!mdnsActivo && MDNS.begin("toldo")) {
        MDNS.addService("http", "tcp", 80);
        mdnsActivo = true;
      }
      Serial.println("WiFi reconectado! IP: http://" + WiFi.localIP().toString() + (mdnsActivo ? " | http://toldo.local" : ""));
    }
  }
}
