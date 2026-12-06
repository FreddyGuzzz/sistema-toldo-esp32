#include "WiFiManagerESP.h"

WiFiManagerESP::WiFiManagerESP(const char* ssid, const char* password, const char* user, const char* pass)
: _ssid(ssid), _password(password), _username(user), _pass(pass) {}

void WiFiManagerESP::connectToWiFi() {
    int attempts = 0;
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    WiFi.setAutoReconnect(true);
    WiFi.persistent(false);
    WiFi.setTxPower(WIFI_POWER_15dBm);
    WiFi.begin(_ssid, _password);

    Serial.print("Conectando a WiFi");
    while (WiFi.status() != WL_CONNECTED && attempts < 18) {
        delay(500);
        Serial.print(".");
        attempts++;
    }
    Serial.println();

    if (WiFi.status() == WL_CONNECTED) {
        WiFi.setSleep(false);
        Serial.print("Conectado a la red: ");
        Serial.println(WiFi.SSID());
        getWiFiInfo();

        if (!checkInternetAccess()) {
            bool authOk = authenticateCaptivePortal();
            Serial.print("Portal cautivo autenticado: ");
            Serial.println(authOk ? "SI" : "NO");
        }
    } else {
        Serial.println("Aviso: No se pudo conectar a WiFi STA en el tiempo limite.");
    }
}

bool WiFiManagerESP::isConnectedToWiFi() {
    return WiFi.status() == WL_CONNECTED;
}

void WiFiManagerESP::getWiFiInfo() {
    if (isConnectedToWiFi()) {
        Serial.println("===== INFORMACION DE LA RED =====");
        Serial.print("SSID: "); Serial.println(WiFi.SSID());
        Serial.print("IP: ");   Serial.println(WiFi.localIP());
        Serial.print("MAC: ");  Serial.println(WiFi.macAddress());

        int rssi = WiFi.RSSI();
        int signalStrength = map(rssi, -100, -50, 0, 100);
        signalStrength = constrain(signalStrength, 0, 100);
        Serial.print("Señal WiFi: "); Serial.print(signalStrength); Serial.println("/100");
        Serial.println("=================================");
    } else {
        Serial.println("No conectado a WiFi.");
    }
}

bool WiFiManagerESP::checkInternetAccess() {
    if (!isConnectedToWiFi()) return false;

    HTTPClient http;
    http.setTimeout(3000);
    WiFiClient client; // HTTP simple (no TLS) para generate_204
    if (!http.begin(client, testURL)) {
        return false;
    }
    int httpCode = http.GET();
    http.end();

    // 204 indica salida directa a internet (sin portal cautivo)
    return httpCode == 204;
}

bool WiFiManagerESP::authenticateCaptivePortal() {
    Serial.println("Autenticando en portal cautivo...");

    WiFiClientSecure tls;
    // ⚠️ Para producción, usa setCACert() con el certificado de la autoridad o del servidor.
    tls.setInsecure(); // Solo pruebas: desactiva validación de certificado

    HTTPClient http;
    http.setTimeout(4000);

    // Datos POST (ajústalos si el portal cambia parámetros)
    String postData = "mode=191&username=" + String(_username)
                    + "&password=" + String(_pass)
                    + "&a=" + String(millis()) + "&producttype=0";

    // HTTPS con puerto 8090
    const char* loginURL = "https://captiveportalnai.itson.edu.mx:8090/login.xml";

    if (!http.begin(tls, loginURL)) {
        Serial.println("Fallo en http.begin()");
        return false;
    }

    http.addHeader("Content-Type", "application/x-www-form-urlencoded");

    int httpResponseCode = http.POST(postData);
    String response = http.getString();
    http.end();

    if (httpResponseCode > 0) {
        Serial.print("Código HTTP: ");
        Serial.println(httpResponseCode);
        // No se imprime el body completo (evita fugas de datos de sesion)
        Serial.print("Longitud respuesta portal: ");
        Serial.println(response.length());
    } else {
        Serial.print("Error en la autenticación: ");
        Serial.println(httpResponseCode);
    }

    // Ajusta esta condición a lo que realmente devuelva el portal en éxito
    return (httpResponseCode == 200) && (response.indexOf("LIVE") >= 0);
}