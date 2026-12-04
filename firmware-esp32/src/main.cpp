#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <DHT.h>
#include <ArduinoJson.h>

// Credenciales de la red Wi-Fi (cambiar por la red local o hotspot del celular)
const char* ssid = "NOMBRE_DE_TU_WIFI";
const char* password = "CONTRASENA_DE_TU_WIFI";

WebServer server(80);

// Pines de entrada para los sensores
#define PIN_LDR 34      // Fotorresistencia (entrada analógica ADC1)
#define PIN_DHT 4       // Sensor de temperatura DHT11
#define PIN_LLUVIA 35   // Sensor de lluvia YL-83 (salida analógica AO)
#define DHTTYPE DHT11

DHT dht(PIN_DHT, DHTTYPE);

// Pines de salida para el puente H L298N (Motor de corriente directa)
#define MOTOR_IN1 26
#define MOTOR_IN2 27
#define MOTOR_ENA 25    // Control de velocidad por PWM

// Pines de salida para el módulo LED RGB KY-016 (cátodo común)
#define LED_R 14
#define LED_G 12
#define LED_B 13

// Variables globales de lectura de sensores
int lecturaLuz = 0;
float lecturaTemp = 0.0;
float lecturaHumedad = 45.0;
int lecturaLluviaRaw = 4095;
bool hayLluvia = false;

// Parámetros configurables desde la web o API REST
int umbralLuz = 2000;
float umbralTemp = 30.0;
int umbralLluvia = 2500;
float umbralHumedad = 60.0;
String perfilAuto = "PROTECCION_TOTAL"; // Valores válidos: "PROTECCION_TOTAL" y "SECADO_SOLAR"

// Variables de control y máquina de estados
bool modoAutomatico = true;
String estadoToldo = "EN_REPOSO";       // Valores: "EXTENDIDO" o "EN_REPOSO"
String estadoNodo = "SISTEMA_ESTABLE";  // Valores: "CONFORT_SOLAR", "PROTECCION_LLUVIA", "SISTEMA_ESTABLE"
String ledColor = "VERDE";              // Valores: "ROJO", "AZUL", "VERDE"
String motivoActual = "Clima tranquilo: el toldo permanece recogido";

// Temporización no bloqueante para sensores (DHT11 requiere >= 2000ms entre lecturas)
const unsigned long INTERVALO_EVALUACION_MS = 2000;
unsigned long ultimaEvaluacionMs = 0;
bool evaluacionInicialHecha = false;

// Control seguro del motor L298N y cálculo real de progreso (0..100)
const unsigned long DURACION_CARRERA_MS = 3000;
const int VELOCIDAD_MOTOR_PWM = 200;
unsigned long tiempoInicioMotor = 0;
unsigned long duracionMovimientoMs = DURACION_CARRERA_MS;
bool motorEnMovimiento = false;
String direccionMotor = "DETENIDO";     // Valores: "EXTENDIENDO", "RETRAYENDO", "DETENIDO"
int progresoToldo = 0;                  // 0 (retraído) .. 100 (extendido)
int progresoBaseMotor = 0;

// Interfaz web autocontenida almacenada en memoria flash (PROGMEM)
const char index_html[] PROGMEM = R"rawliteral(
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Toldo Inteligente ESP32</title>
  <style>
    :root {
      --bg: #0b1120;
      --card: #111827;
      --card-2: #1e293b;
      --border: #263349;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --blue: #38bdf8;
      --indigo: #6366f1;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: radial-gradient(circle at top, #172554 0%, var(--bg) 55%);
      color: var(--text);
      min-height: 100vh;
    }
    .container { max-width: 1080px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 18px;
    }
    h1 { margin: 0; font-size: 1.45rem; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 0.88rem; margin-top: 3px; }
    .status-pills { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .pill {
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 700;
      border: 1px solid var(--border);
      background: var(--card-2);
    }
    .pill.ok { border-color: rgba(34,197,94,.45); color: #86efac; background: rgba(34,197,94,.12); }
    .pill.warn { border-color: rgba(245,158,11,.45); color: #fde68a; background: rgba(245,158,11,.12); }
    .pill.err { border-color: rgba(239,68,68,.5); color: #fca5a5; background: rgba(239,68,68,.15); }
    .pill.info { border-color: rgba(56,189,248,.45); color: #bae6fd; background: rgba(56,189,248,.12); }

    .scene-card {
      background: linear-gradient(180deg, #0f172a 0%, #111827 100%);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px;
      margin-bottom: 18px;
      box-shadow: 0 12px 28px rgba(0,0,0,.35);
    }
    .scene-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin-bottom: 10px;
    }
    .motivo-box {
      font-size: 0.9rem;
      color: #e2e8f0;
      background: rgba(30,41,59,.85);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 8px 12px;
      flex: 1 1 320px;
    }
    .svg-wrap {
      width: 100%;
      overflow: hidden;
      border-radius: 12px;
      border: 1px solid var(--border);
      background: #091224;
    }
    svg { display: block; width: 100%; height: auto; max-height: 230px; }

    @keyframes rainDrop {
      0% { transform: translate(0, -10px); opacity: 0; }
      25% { opacity: 0.85; }
      100% { transform: translate(-12px, 145px); opacity: 0; }
    }
    .drop { animation: rainDrop 1s linear infinite; }
    .drop.d2 { animation-delay: .25s; }
    .drop.d3 { animation-delay: .55s; }
    .drop.d4 { animation-delay: .8s; }

    .grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
      margin-bottom: 18px;
    }
    @media (max-width: 780px) {
      .grid { grid-template-columns: 1fr; }
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 18px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      box-shadow: 0 8px 20px rgba(0,0,0,.25);
      transition: border-color .25s, background .25s;
    }
    .card.alerta-lluvia {
      border-color: rgba(239,68,68,.7);
      background: linear-gradient(180deg, rgba(127,29,29,.22), var(--card));
    }
    .card h2 {
      margin: 0 0 14px 0;
      font-size: 1rem;
      font-weight: 700;
      color: #e2e8f0;
      padding-bottom: 9px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin: 10px 0;
      font-size: 0.9rem;
      color: var(--muted);
    }
    .val { font-weight: 700; color: var(--text); font-size: 0.98rem; text-align: right; }
    .val.rain { color: #f87171; }
    .val.dry { color: #4ade80; }

    .bar-bg {
      width: 100%;
      height: 14px;
      background: #0f172a;
      border: 1px solid var(--border);
      border-radius: 999px;
      overflow: hidden;
      margin: 8px 0 12px;
    }
    .bar-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #3b82f6, #38bdf8);
      transition: width .35s ease;
    }
    .led-wrap { display: inline-flex; align-items: center; gap: 8px; }
    .dot {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      display: inline-block;
      box-shadow: 0 0 10px currentColor;
    }

    input, select {
      background: #0f172a;
      color: var(--text);
      border: 1px solid #334155;
      border-radius: 8px;
      padding: 7px 10px;
      font-size: 0.88rem;
      font-weight: 600;
    }
    input { width: 105px; text-align: center; }
    select { max-width: 185px; }
    input:focus, select:focus { outline: none; border-color: var(--blue); }

    .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 8px; }
    button {
      width: 100%;
      border: none;
      border-radius: 9px;
      padding: 10px 12px;
      font-size: 0.88rem;
      font-weight: 700;
      cursor: pointer;
      color: #fff;
      transition: filter .15s, transform .05s;
    }
    button:hover { filter: brightness(1.1); }
    button:active { transform: translateY(1px); }
    .btn-blue { background: #2563eb; }
    .btn-red { background: #dc2626; }
    .btn-slate { background: #334155; margin-top: 10px; }
    .btn-green { background: #16a34a; margin-top: 10px; }
    .btn-sm { width: auto; padding: 7px 12px; font-size: 0.8rem; }

    .feedback {
      margin-top: 8px;
      font-size: 0.8rem;
      min-height: 1.1em;
      color: #86efac;
    }
    .feedback.err { color: #fca5a5; }

    .table-wrap {
      overflow-x: auto;
      max-height: 240px;
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-top: 10px;
    }
    table { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
    th, td { padding: 8px 10px; text-align: left; border-bottom: 1px solid #1e293b; white-space: nowrap; }
    th { background: #0f172a; color: var(--muted); position: sticky; top: 0; }
    tr:hover td { background: rgba(30,41,59,.45); }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>Sistema de Toldo Inteligente ESP32</h1>
        <div class="sub">Monitoreo ambiental, protección de ropa y control L298N en tiempo real</div>
      </div>
      <div class="status-pills">
        <span class="pill info" id="pill-conn">Conectando...</span>
        <span class="pill ok" id="pill-modo">Automático</span>
        <span class="pill info" id="pill-perfil">Protección Total</span>
      </div>
    </header>

    <!-- Escena animada SVG -->
    <section class="scene-card">
      <div class="scene-head">
        <div class="motivo-box"><strong>Estado actual:</strong> <span id="txt-motivo">Cargando telemetría...</span></div>
        <span class="pill info" id="pill-nodo">SISTEMA_ESTABLE</span>
      </div>
      <div class="svg-wrap">
        <svg viewBox="0 0 560 215" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="skyGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#0f294a" id="sky-top"/>
              <stop offset="100%" stop-color="#1e3a5f" id="sky-bot"/>
            </linearGradient>
            <linearGradient id="awningGrad" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#2563eb"/>
              <stop offset="50%" stop-color="#38bdf8"/>
              <stop offset="100%" stop-color="#0284c7"/>
            </linearGradient>
          </defs>

          <!-- Cielo y suelo -->
          <rect width="560" height="215" fill="url(#skyGrad)"/>
          <rect x="0" y="182" width="560" height="33" fill="#0f172a"/>
          <line x1="0" y1="182" x2="560" y2="182" stroke="#334155" stroke-width="2"/>

          <!-- Sol -->
          <g id="svg-sun" opacity="0.9">
            <circle cx="495" cy="44" r="20" fill="#fbbf24"/>
            <circle cx="495" cy="44" r="29" fill="#fbbf24" opacity="0.2"/>
          </g>

          <!-- Nube y lluvia -->
          <g id="svg-rain" style="display:none;">
            <path d="M310 46 a18 18 0 0 1 34 -6 a22 22 0 0 1 42 4 a16 16 0 0 1 8 30 h-82 a14 14 0 0 1 -2 -28 z" fill="#64748b"/>
            <path d="M405 52 a14 14 0 0 1 28 -4 a18 18 0 0 1 32 4 a13 13 0 0 1 6 24 h-64 a12 12 0 0 1 -2 -24 z" fill="#475569"/>
            <g stroke="#60a5fa" stroke-width="2" stroke-linecap="round">
              <line class="drop" x1="320" y1="78" x2="314" y2="92"/>
              <line class="drop d2" x1="355" y1="76" x2="349" y2="90"/>
              <line class="drop d3" x1="395" y1="80" x2="389" y2="94"/>
              <line class="drop d4" x1="435" y1="78" x2="429" y2="92"/>
              <line class="drop d2" x1="470" y1="82" x2="464" y2="96"/>
            </g>
          </g>

          <!-- Casa -->
          <polygon points="48,96 148,40 248,96" fill="#334155" stroke="#475569" stroke-width="2"/>
          <rect x="62" y="96" width="172" height="86" fill="#1e293b" stroke="#475569" stroke-width="2"/>
          <!-- Ventana y puerta -->
          <rect x="82" y="114" width="38" height="32" rx="3" fill="#fde047" opacity="0.75" stroke="#64748b" stroke-width="2"/>
          <line x1="101" y1="114" x2="101" y2="146" stroke="#475569" stroke-width="2"/>
          <line x1="82" y1="130" x2="120" y2="130" stroke="#475569" stroke-width="2"/>
          <rect x="148" y="124" width="34" height="58" rx="2" fill="#0f172a" stroke="#64748b" stroke-width="2"/>
          <circle cx="175" cy="154" r="2.5" fill="#fbbf24"/>

          <!-- Tendedero de ropa -->
          <rect x="268" y="132" width="4" height="50" fill="#94a3b8"/>
          <rect x="466" y="132" width="4" height="50" fill="#94a3b8"/>
          <line x1="270" y1="138" x2="468" y2="138" stroke="#cbd5e1" stroke-width="2"/>
          <!-- Prendas -->
          <path d="M292 138 h26 l4 9 l-6 3 l-3 -5 v20 h-18 v-20 l-3 5 l-6 -3 z" fill="#38bdf8"/>
          <rect x="352" y="138" width="24" height="27" rx="2" fill="#f472b6"/>
          <path d="M408 138 h28 l4 9 l-6 3 l-3 -5 v21 h-20 v-21 l-3 5 l-6 -3 z" fill="#4ade80"/>

          <!-- Toldo retráctil -->
          <rect x="232" y="96" width="8" height="10" rx="2" fill="#cbd5e1"/>
          <polygon id="svg-awning" points="236,98 250,98 250,114 236,110" fill="url(#awningGrad)" stroke="#bae6fd" stroke-width="1.5"/>
          <line id="svg-arm" x1="236" y1="120" x2="248" y2="112" stroke="#94a3b8" stroke-width="2.5" stroke-linecap="round"/>
        </svg>
      </div>
    </section>

    <div class="grid">
      <!-- Tarjeta 1: Sensores -->
      <div class="card" id="card-sensores">
        <div>
          <h2>1. Sensores Ambientales</h2>
          <div class="row"><span>Luz Solar (LDR)</span><span class="val" id="val-luz">-- / 4095</span></div>
          <div class="row"><span>Temperatura (DHT11)</span><span class="val" id="val-temp">-- °C</span></div>
          <div class="row"><span>Estado Lluvia (YL-83)</span><span class="val" id="val-lluvia">--</span></div>
          <div class="row"><span>Lectura Lluvia Raw</span><span class="val" id="val-lluvia-raw">-- / 4095</span></div>
        </div>
      </div>

      <!-- Tarjeta 2: Actuadores -->
      <div class="card">
        <div>
          <h2>2. Actuadores (Motor L298N + LED)</h2>
          <div class="row"><span>Posición del Toldo</span><span class="val" id="val-toldo">--</span></div>
          <div class="row"><span>Dirección Motor</span><span class="val" id="val-dir">--</span></div>
          <div class="row"><span>Progreso Recorrido</span><span class="val" id="val-prog">0%</span></div>
          <div class="bar-bg"><div class="bar-fill" id="barra-toldo"></div></div>
          <div class="row">
            <span>LED RGB (KY-016)</span>
            <span class="val led-wrap"><span class="dot" id="led-dot"></span><span id="val-led">--</span></span>
          </div>
        </div>
      </div>

      <!-- Tarjeta 3: Configuración -->
      <div class="card">
        <div>
          <h2>3. Configuración de Umbrales y Perfil</h2>
          <div class="row"><span>Umbral Luz (0-4095)</span><input type="number" min="0" max="4095" id="in-luz" value="1800"></div>
          <div class="row"><span>Umbral Temp (°C, 0-60)</span><input type="number" step="0.5" min="0" max="60" id="in-temp" value="30.0"></div>
          <div class="row"><span>Umbral Lluvia (0-4095)</span><input type="number" min="0" max="4095" id="in-lluvia" value="2500"></div>
          <div class="row">
            <span>Perfil Automático</span>
            <select id="in-perfil">
              <option value="PROTECCION_TOTAL">Protección Total</option>
              <option value="SECADO_SOLAR">Secado Solar</option>
            </select>
          </div>
        </div>
        <div>
          <button class="btn-green" onclick="guardarConfig()">Guardar Configuración</button>
          <div class="feedback" id="msg-config"></div>
        </div>
      </div>

      <!-- Tarjeta 4: Control -->
      <div class="card">
        <div>
          <h2>4. Control Manual y Automático</h2>
          <div class="row"><span>Modo Activo</span><span class="val" id="val-modo-txt">--</span></div>
          <div class="row"><span>Motor en Movimiento</span><span class="val" id="val-moviendo">--</span></div>
          <div class="btn-row">
            <button class="btn-blue" onclick="enviarControl('EXTENDER')">Extender Toldo</button>
            <button class="btn-red" onclick="enviarControl('RETRAER')">Retraer Toldo</button>
          </div>
          <button class="btn-slate" onclick="enviarControl('AUTO')">Volver a Modo Automático</button>
        </div>
        <div class="feedback" id="msg-control"></div>
      </div>
    </div>

    <!-- Historial en memoria -->
    <section class="card">
      <h2 style="margin-bottom:6px;">
        <span>5. Historial Reciente de Telemetría</span>
        <button class="btn-blue btn-sm" onclick="exportarCSV()">Exportar CSV</button>
      </h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Hora</th>
              <th>Luz</th>
              <th>Temp</th>
              <th>Lluvia</th>
              <th>Raw</th>
              <th>Toldo</th>
              <th>Prog.</th>
              <th>Nodo</th>
              <th>Modo</th>
            </tr>
          </thead>
          <tbody id="tbody-hist"></tbody>
        </table>
      </div>
    </section>
  </div>

  <script>
    let primeraCarga = true;
    let timerPoll = null;
    const historial = [];
    const MAX_HIST = 40;

    function mostrarMensaje(id, texto, esError) {
      const el = document.getElementById(id);
      el.textContent = texto;
      el.className = esError ? 'feedback err' : 'feedback';
      setTimeout(() => { if (el.textContent === texto) el.textContent = ''; }, 3500);
    }

    function actualizarEscenaSVG(progreso, lluvia, luz, umbralLuz) {
      const xStart = 236;
      const maxAncho = 246;
      const ancho = 14 + (maxAncho - 14) * (Math.max(0, Math.min(100, progreso)) / 100);
      const xEnd = Math.round(xStart + ancho);
      const ySlope = Math.round(98 + (progreso / 100) * 14);
      const awning = document.getElementById('svg-awning');
      const arm = document.getElementById('svg-arm');
      awning.setAttribute('points', `${xStart},96 ${xEnd},${ySlope} ${xEnd},${ySlope + 10} ${xStart},108`);
      arm.setAttribute('x2', xEnd - 8);
      arm.setAttribute('y2', ySlope + 8);

      const rainGroup = document.getElementById('svg-rain');
      const sunGroup = document.getElementById('svg-sun');
      const skyTop = document.getElementById('sky-top');
      const skyBot = document.getElementById('sky-bot');

      if (lluvia) {
        rainGroup.style.display = 'inline';
        sunGroup.setAttribute('opacity', '0.12');
        skyTop.setAttribute('stop-color', '#0f172a');
        skyBot.setAttribute('stop-color', '#1e293b');
      } else if (luz >= umbralLuz) {
        rainGroup.style.display = 'none';
        sunGroup.setAttribute('opacity', '1');
        skyTop.setAttribute('stop-color', '#0c4a6e');
        skyBot.setAttribute('stop-color', '#0284c7');
      } else {
        rainGroup.style.display = 'none';
        sunGroup.setAttribute('opacity', '0.45');
        skyTop.setAttribute('stop-color', '#0f294a');
        skyBot.setAttribute('stop-color', '#1e3a5f');
      }
    }

    function renderHistorial() {
      const tbody = document.getElementById('tbody-hist');
      tbody.innerHTML = historial.map(r => `
        <tr>
          <td>${r.hora}</td>
          <td>${r.luz}</td>
          <td>${r.temp} °C</td>
          <td>${r.lluvia ? 'Sí' : 'No'}</td>
          <td>${r.raw}</td>
          <td>${r.toldo}</td>
          <td>${r.progreso}%</td>
          <td>${r.nodo}</td>
          <td>${r.modo}</td>
        </tr>
      `).join('');
    }

    function exportarCSV() {
      if (!historial.length) return;
      const cab = ['hora','luz','temperatura_c','lluvia','lluvia_raw','toldo','progreso_pct','nodo','modo','motivo'];
      const filas = historial.map(r => [
        r.hora, r.luz, r.temp, r.lluvia ? 'SI' : 'NO', r.raw,
        r.toldo, r.progreso, r.nodo, r.modo, `"${String(r.motivo).replace(/"/g, '""')}"`
      ].join(','));
      const csv = [cab.join(','), ...filas].join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'historial_toldo_esp32.csv';
      a.click();
      URL.revokeObjectURL(url);
    }

    async function actualizarEstado() {
      let proximoMs = 1500;
      try {
        const res = await fetch('/api/estado');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();

        const pillConn = document.getElementById('pill-conn');
        pillConn.textContent = 'En línea';
        pillConn.className = 'pill ok';

        const pillModo = document.getElementById('pill-modo');
        pillModo.textContent = data.modo_automatico ? 'Automático' : 'Manual';
        pillModo.className = data.modo_automatico ? 'pill ok' : 'pill warn';

        const pillPerfil = document.getElementById('pill-perfil');
        pillPerfil.textContent = data.perfil_auto === 'SECADO_SOLAR' ? 'Secado Solar' : 'Protección Total';

        document.getElementById('pill-nodo').textContent = data.nodo;
        document.getElementById('pill-nodo').className =
          data.nodo === 'PROTECCION_LLUVIA' ? 'pill info' : (data.nodo === 'CONFORT_SOLAR' ? 'pill err' : 'pill ok');
        document.getElementById('txt-motivo').textContent = data.motivo || '--';

        document.getElementById('val-luz').textContent = `${data.sensores.luz} / 4095`;
        document.getElementById('val-temp').textContent = `${Number(data.sensores.temperatura).toFixed(1)} °C`;
        document.getElementById('val-lluvia-raw').textContent = `${data.sensores.lluvia_raw} / 4095`;

        const elLluvia = document.getElementById('val-lluvia');
        const cardSensores = document.getElementById('card-sensores');
        if (data.sensores.lluvia) {
          elLluvia.textContent = '¡Lluvia Detectada!';
          elLluvia.className = 'val rain';
          cardSensores.classList.add('alerta-lluvia');
        } else {
          elLluvia.textContent = 'Seco (Sin lluvia)';
          elLluvia.className = 'val dry';
          cardSensores.classList.remove('alerta-lluvia');
        }

        const prog = Number(data.actuadores.progreso_toldo || 0);
        document.getElementById('val-toldo').textContent = data.actuadores.toldo === 'EXTENDIDO' ? 'Extendido' : 'En Reposo';
        document.getElementById('val-dir').textContent = data.actuadores.direccion_motor;
        document.getElementById('val-prog').textContent = `${prog}%`;
        document.getElementById('barra-toldo').style.width = `${prog}%`;
        document.getElementById('val-modo-txt').textContent = data.modo_automatico ? 'Automático' : 'Manual';
        document.getElementById('val-moviendo').textContent = data.actuadores.motor_moviendo ? 'Sí (Girando)' : 'No (Detenido)';

        const dot = document.getElementById('led-dot');
        const txtLed = document.getElementById('val-led');
        const led = data.actuadores.led_color;
        if (led === 'AZUL') {
          dot.style.color = '#38bdf8'; dot.style.background = '#38bdf8'; txtLed.textContent = 'Azul (Lluvia)';
        } else if (led === 'ROJO') {
          dot.style.color = '#ef4444'; dot.style.background = '#ef4444'; txtLed.textContent = 'Rojo (Calor/Sol)';
        } else {
          dot.style.color = '#22c55e'; dot.style.background = '#22c55e'; txtLed.textContent = 'Verde (Normal)';
        }

        if (primeraCarga && data.config) {
          document.getElementById('in-luz').value = data.config.umbral_luz;
          document.getElementById('in-temp').value = data.config.umbral_temp;
          document.getElementById('in-lluvia').value = data.config.umbral_lluvia;
          document.getElementById('in-perfil').value = data.config.perfil_auto;
          primeraCarga = false;
        }

        actualizarEscenaSVG(prog, data.sensores.lluvia, data.sensores.luz, data.config.umbral_luz);

        historial.unshift({
          hora: new Date().toLocaleTimeString(),
          luz: data.sensores.luz,
          temp: Number(data.sensores.temperatura).toFixed(1),
          lluvia: data.sensores.lluvia,
          raw: data.sensores.lluvia_raw,
          toldo: data.actuadores.toldo,
          progreso: prog,
          nodo: data.nodo,
          modo: data.modo_automatico ? 'AUTO' : 'MANUAL',
          motivo: data.motivo
        });
        if (historial.length > MAX_HIST) historial.pop();
        renderHistorial();

        if (data.actuadores.motor_moviendo) proximoMs = 450;
      } catch (e) {
        const pillConn = document.getElementById('pill-conn');
        pillConn.textContent = 'Sin conexión';
        pillConn.className = 'pill err';
      } finally {
        clearTimeout(timerPoll);
        timerPoll = setTimeout(actualizarEstado, proximoMs);
      }
    }

    async function guardarConfig() {
      const payload = {
        umbral_luz: parseInt(document.getElementById('in-luz').value, 10),
        umbral_temp: parseFloat(document.getElementById('in-temp').value),
        umbral_lluvia: parseInt(document.getElementById('in-lluvia').value, 10),
        perfil_auto: document.getElementById('in-perfil').value
      };
      try {
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Error guardando configuración');
        mostrarMensaje('msg-config', 'Configuración guardada correctamente', false);
        actualizarEstado();
      } catch (err) {
        mostrarMensaje('msg-config', err.message, true);
      }
    }

    async function enviarControl(accion) {
      try {
        const res = await fetch('/api/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accion })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Error enviando comando');
        mostrarMensaje('msg-control', `Comando ${accion} aplicado`, false);
        actualizarEstado();
      } catch (err) {
        mostrarMensaje('msg-control', err.message, true);
      }
    }

    actualizarEstado();
  </script>
</body>
</html>
)rawliteral";

// Agrega cabeceras CORS en todas las respuestas HTTP
void enviarCabecerasCORS() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type");
}

// Responde preflight CORS (OPTIONS)
void handleOptions() {
  enviarCabecerasCORS();
  server.send(204);
}

// Enciende el color indicado en el LED RGB
void setColorLED(int r, int g, int b) {
  digitalWrite(LED_R, r);
  digitalWrite(LED_G, g);
  digitalWrite(LED_B, b);
}

// Detiene físicamente las salidas del puente H L298N
void detenerSalidaMotor() {
  digitalWrite(MOTOR_IN1, LOW);
  digitalWrite(MOTOR_IN2, LOW);
  analogWrite(MOTOR_ENA, 0);
  motorEnMovimiento = false;
  direccionMotor = "DETENIDO";
}

// Actualiza progresoToldo (0..100) en tiempo real y detiene el motor al concluir la carrera
void actualizarProgresoMotor() {
  if (!motorEnMovimiento) {
    return;
  }

  unsigned long elapsed = millis() - tiempoInicioMotor;
  if (duracionMovimientoMs == 0 || elapsed >= duracionMovimientoMs) {
    if (direccionMotor == "EXTENDIENDO") {
      progresoToldo = 100;
      estadoToldo = "EXTENDIDO";
    } else if (direccionMotor == "RETRAYENDO") {
      progresoToldo = 0;
      estadoToldo = "EN_REPOSO";
    }
    detenerSalidaMotor();
    return;
  }

  if (direccionMotor == "EXTENDIENDO") {
    int delta = (int)((elapsed * (unsigned long)(100 - progresoBaseMotor)) / duracionMovimientoMs);
    progresoToldo = constrain(progresoBaseMotor + delta, 0, 100);
  } else if (direccionMotor == "RETRAYENDO") {
    int delta = (int)((elapsed * (unsigned long)progresoBaseMotor) / duracionMovimientoMs);
    progresoToldo = constrain(progresoBaseMotor - delta, 0, 100);
  }
}

// Activa el puente H L298N de forma segura (con tiempo muerto si se invierte en movimiento)
void accionarMotor(const String& direccion) {
  actualizarProgresoMotor();

  if (direccion == "EXTENDER") {
    if (motorEnMovimiento && direccionMotor == "EXTENDIENDO") {
      return;
    }
    if (!motorEnMovimiento && estadoToldo == "EXTENDIDO" && progresoToldo >= 100) {
      return;
    }

    // Si estaba moviéndose en sentido contrario, detener con tiempo muerto seguro antes de invertir
    if (motorEnMovimiento && direccionMotor == "RETRAYENDO") {
      detenerSalidaMotor();
      delay(50);
    }

    progresoBaseMotor = progresoToldo;
    duracionMovimientoMs = (unsigned long)(((unsigned long)(100 - progresoBaseMotor) * DURACION_CARRERA_MS) / 100UL);
    if (duracionMovimientoMs == 0) {
      progresoToldo = 100;
      estadoToldo = "EXTENDIDO";
      detenerSalidaMotor();
      return;
    }

    digitalWrite(MOTOR_IN1, HIGH);
    digitalWrite(MOTOR_IN2, LOW);
    analogWrite(MOTOR_ENA, VELOCIDAD_MOTOR_PWM);
    tiempoInicioMotor = millis();
    motorEnMovimiento = true;
    direccionMotor = "EXTENDIENDO";
    estadoToldo = "EXTENDIDO";
  } else if (direccion == "RETRAER") {
    if (motorEnMovimiento && direccionMotor == "RETRAYENDO") {
      return;
    }
    if (!motorEnMovimiento && estadoToldo == "EN_REPOSO" && progresoToldo <= 0) {
      return;
    }

    // Si estaba moviéndose en sentido contrario, detener con tiempo muerto seguro antes de invertir
    if (motorEnMovimiento && direccionMotor == "EXTENDIENDO") {
      detenerSalidaMotor();
      delay(50);
    }

    progresoBaseMotor = progresoToldo;
    duracionMovimientoMs = (unsigned long)(((unsigned long)progresoBaseMotor * DURACION_CARRERA_MS) / 100UL);
    if (duracionMovimientoMs == 0) {
      progresoToldo = 0;
      estadoToldo = "EN_REPOSO";
      detenerSalidaMotor();
      return;
    }

    digitalWrite(MOTOR_IN1, LOW);
    digitalWrite(MOTOR_IN2, HIGH);
    analogWrite(MOTOR_ENA, VELOCIDAD_MOTOR_PWM);
    tiempoInicioMotor = millis();
    motorEnMovimiento = true;
    direccionMotor = "RETRAYENDO";
    estadoToldo = "EN_REPOSO";
  }
}

// Evalúa estadoNodo, LED RGB, motivoActual y comanda el motor si modoAutomatico está activo
void aplicarLogicaSistema() {
  bool climaHumedo = (lecturaHumedad >= umbralHumedad);

  if (hayLluvia || climaHumedo) {
    estadoNodo = "PROTECCION_LLUVIA";
    ledColor = "AZUL";
    setColorLED(LOW, LOW, HIGH);
  } else if (lecturaLuz >= umbralLuz || lecturaTemp >= umbralTemp) {
    estadoNodo = "CONFORT_SOLAR";
    ledColor = "ROJO";
    setColorLED(HIGH, LOW, LOW);
  } else {
    estadoNodo = "SISTEMA_ESTABLE";
    ledColor = "VERDE";
    setColorLED(LOW, HIGH, LOW);
  }

  if (!modoAutomatico) {
    motivoActual = "Control manual activo";
    return;
  }

  if (hayLluvia || climaHumedo) {
    // Prioridad máxima: extender siempre el toldo para cubrir y proteger la ropa tendida
    if (hayLluvia && climaHumedo) {
      motivoActual = "Lluvia y humedad alta (" + String(lecturaHumedad, 0) + "% >= " +
                     String(umbralHumedad, 0) + "%): toldo extendido para proteger la ropa";
    } else if (hayLluvia) {
      motivoActual = "Lluvia detectada: toldo extendido para proteger la ropa tendida";
    } else {
      motivoActual = "Humedad alta (" + String(lecturaHumedad, 0) + "% >= " +
                     String(umbralHumedad, 0) + "%): toldo extendido para proteger la ropa";
    }
    accionarMotor("EXTENDER");
  } else if (estadoNodo == "CONFORT_SOLAR") {
    bool muchaLuz = (lecturaLuz >= umbralLuz);
    bool muchoCalor = (lecturaTemp >= umbralTemp);
    bool secado = (perfilAuto == "SECADO_SOLAR");
    String accionTxt = secado ? "toldo recogido para secar la ropa"
                              : "toldo extendido para proteger la ropa";

    if (muchaLuz && muchoCalor) {
      motivoActual = "Sol y temperatura altos: " + accionTxt;
    } else if (muchoCalor) {
      motivoActual = "Temperatura alta (" + String(lecturaTemp, 1) + " °C >= " +
                     String(umbralTemp, 1) + " °C): " + accionTxt;
    } else {
      motivoActual = "Luz solar intensa (" + String(lecturaLuz) + " >= " +
                     String(umbralLuz) + "): " + accionTxt;
    }

    accionarMotor(secado ? "RETRAER" : "EXTENDER");
  } else {
    motivoActual = "Clima tranquilo: el toldo permanece recogido";
    accionarMotor("RETRAER");
  }
}

// Lee los 3 sensores cada 2000ms de forma no bloqueante (vital para el DHT11)
void evaluarSistema() {
  unsigned long ahora = millis();
  if (evaluacionInicialHecha && (ahora - ultimaEvaluacionMs < INTERVALO_EVALUACION_MS)) {
    return;
  }
  ultimaEvaluacionMs = ahora;
  evaluacionInicialHecha = true;

  lecturaLuz = analogRead(PIN_LDR);

  float t = dht.readTemperature();
  if (!isnan(t)) {
    lecturaTemp = t;
  }
  float h = dht.readHumidity();
  if (!isnan(h)) {
    lecturaHumedad = h;
  }

  // En el sensor YL-83, a mayor presencia de agua menor voltaje analógico
  lecturaLluviaRaw = analogRead(PIN_LLUVIA);
  hayLluvia = (lecturaLluviaRaw < umbralLluvia);

  aplicarLogicaSistema();
}

// Endpoint GET / -> Entrega la página HTML principal
void handleRoot() {
  enviarCabecerasCORS();
  server.send(200, "text/html", index_html);
}

// Endpoint GET /api/estado -> Devuelve JSON completo con telemetría y configuración
void handleGetEstado() {
  actualizarProgresoMotor();

  StaticJsonDocument<768> doc;
  doc["modo_automatico"] = modoAutomatico;
  doc["perfil_auto"] = perfilAuto;
  doc["nodo"] = estadoNodo;
  doc["motivo"] = motivoActual;

  JsonObject sensores = doc.createNestedObject("sensores");
  sensores["luz"] = lecturaLuz;
  sensores["temperatura"] = lecturaTemp;
  sensores["humedad"] = lecturaHumedad;
  sensores["lluvia"] = hayLluvia;
  sensores["lluvia_raw"] = lecturaLluviaRaw;

  JsonObject actuadores = doc.createNestedObject("actuadores");
  actuadores["toldo"] = estadoToldo;
  actuadores["motor_moviendo"] = motorEnMovimiento;
  actuadores["direccion_motor"] = direccionMotor;
  actuadores["progreso_toldo"] = progresoToldo;
  actuadores["led_color"] = ledColor;

  JsonObject config = doc.createNestedObject("config");
  config["umbral_luz"] = umbralLuz;
  config["umbral_temp"] = umbralTemp;
  config["umbral_lluvia"] = umbralLluvia;
  config["umbral_humedad"] = umbralHumedad;
  config["perfil_auto"] = perfilAuto;

  String jsonStr;
  serializeJson(doc, jsonStr);
  enviarCabecerasCORS();
  server.send(200, "application/json", jsonStr);
}

// Endpoint POST /api/config -> Valida y actualiza umbrales y perfil automático
void handlePostConfig() {
  enviarCabecerasCORS();

  if (!server.hasArg("plain") || server.arg("plain").length() == 0) {
    server.send(400, "application/json", "{\"error\":\"Cuerpo JSON vacío\"}");
    return;
  }

  StaticJsonDocument<384> doc;
  DeserializationError err = deserializeJson(doc, server.arg("plain"));
  if (err) {
    server.send(400, "application/json", "{\"error\":\"JSON inválido\"}");
    return;
  }

  int nuevoUmbralLuz = umbralLuz;
  float nuevaUmbralTemp = umbralTemp;
  int nuevoUmbralLluvia = umbralLluvia;
  float nuevoUmbralHumedad = umbralHumedad;
  String nuevoPerfil = perfilAuto;
  bool hayCambios = false;

  if (doc.containsKey("umbral_luz")) {
    if (!doc["umbral_luz"].is<int>()) {
      server.send(400, "application/json", "{\"error\":\"umbral_luz debe ser entero\"}");
      return;
    }
    nuevoUmbralLuz = doc["umbral_luz"].as<int>();
    if (nuevoUmbralLuz < 0 || nuevoUmbralLuz > 4095) {
      server.send(400, "application/json", "{\"error\":\"umbral_luz fuera de rango (0..4095)\"}");
      return;
    }
    hayCambios = true;
  }

  if (doc.containsKey("umbral_temp")) {
    if (!doc["umbral_temp"].is<float>()) {
      server.send(400, "application/json", "{\"error\":\"umbral_temp debe ser numérico\"}");
      return;
    }
    nuevaUmbralTemp = doc["umbral_temp"].as<float>();
    if (isnan(nuevaUmbralTemp) || nuevaUmbralTemp < 0.0f || nuevaUmbralTemp > 60.0f) {
      server.send(400, "application/json", "{\"error\":\"umbral_temp fuera de rango (0..60)\"}");
      return;
    }
    hayCambios = true;
  }

  if (doc.containsKey("umbral_lluvia")) {
    if (!doc["umbral_lluvia"].is<int>()) {
      server.send(400, "application/json", "{\"error\":\"umbral_lluvia debe ser entero\"}");
      return;
    }
    nuevoUmbralLluvia = doc["umbral_lluvia"].as<int>();
    if (nuevoUmbralLluvia < 0 || nuevoUmbralLluvia > 4095) {
      server.send(400, "application/json", "{\"error\":\"umbral_lluvia fuera de rango (0..4095)\"}");
      return;
    }
    hayCambios = true;
  }

  if (doc.containsKey("umbral_humedad")) {
    if (!doc["umbral_humedad"].is<float>()) {
      server.send(400, "application/json", "{\"error\":\"umbral_humedad debe ser numérico\"}");
      return;
    }
    nuevoUmbralHumedad = doc["umbral_humedad"].as<float>();
    if (isnan(nuevoUmbralHumedad) || nuevoUmbralHumedad < 10.0f || nuevoUmbralHumedad > 100.0f) {
      server.send(400, "application/json", "{\"error\":\"umbral_humedad fuera de rango (10..100)\"}");
      return;
    }
    hayCambios = true;
  }

  if (doc.containsKey("perfil_auto")) {
    if (!doc["perfil_auto"].is<const char*>()) {
      server.send(400, "application/json", "{\"error\":\"perfil_auto debe ser texto\"}");
      return;
    }
    nuevoPerfil = doc["perfil_auto"].as<String>();
    if (nuevoPerfil != "PROTECCION_TOTAL" && nuevoPerfil != "SECADO_SOLAR") {
      server.send(400, "application/json", "{\"error\":\"perfil_auto inválido (use PROTECCION_TOTAL o SECADO_SOLAR)\"}");
      return;
    }
    hayCambios = true;
  }

  if (!hayCambios) {
    server.send(400, "application/json", "{\"error\":\"No se enviaron parámetros válidos\"}");
    return;
  }

  umbralLuz = nuevoUmbralLuz;
  umbralTemp = nuevaUmbralTemp;
  umbralLluvia = nuevoUmbralLluvia;
  umbralHumedad = nuevoUmbralHumedad;
  perfilAuto = nuevoPerfil;

  hayLluvia = (lecturaLluviaRaw < umbralLluvia);
  aplicarLogicaSistema();

  server.send(200, "application/json", "{\"status\":\"ok\"}");
}

// Endpoint POST /api/control -> Cambia entre modo automático y control manual
void handlePostControl() {
  enviarCabecerasCORS();

  if (!server.hasArg("plain") || server.arg("plain").length() == 0) {
    server.send(400, "application/json", "{\"error\":\"Cuerpo JSON vacío\"}");
    return;
  }

  StaticJsonDocument<200> doc;
  DeserializationError err = deserializeJson(doc, server.arg("plain"));
  if (err) {
    server.send(400, "application/json", "{\"error\":\"JSON inválido\"}");
    return;
  }

  if (!doc.containsKey("accion") || !doc["accion"].is<const char*>()) {
    server.send(400, "application/json", "{\"error\":\"Falta el campo accion\"}");
    return;
  }

  String accion = doc["accion"].as<String>();

  if (accion == "AUTO") {
    modoAutomatico = true;
    aplicarLogicaSistema();
  } else if (accion == "EXTENDER") {
    modoAutomatico = false;
    motivoActual = "Control manual activo";
    accionarMotor("EXTENDER");
  } else if (accion == "RETRAER") {
    modoAutomatico = false;
    motivoActual = "Control manual activo";
    accionarMotor("RETRAER");
  } else {
    server.send(400, "application/json", "{\"error\":\"Acción inválida (use AUTO, EXTENDER o RETRAER)\"}");
    return;
  }

  server.send(200, "application/json", "{\"status\":\"ok\"}");
}

void handleNotFound() {
  enviarCabecerasCORS();
  if (server.method() == HTTP_OPTIONS) {
    server.send(204);
    return;
  }
  server.send(404, "application/json", "{\"error\":\"Ruta no encontrada\"}");
}

void setup() {
  Serial.begin(115200);
  dht.begin();

  pinMode(MOTOR_IN1, OUTPUT);
  pinMode(MOTOR_IN2, OUTPUT);
  pinMode(MOTOR_ENA, OUTPUT);
  pinMode(LED_R, OUTPUT);
  pinMode(LED_G, OUTPUT);
  pinMode(LED_B, OUTPUT);

  detenerSalidaMotor();
  setColorLED(LOW, HIGH, LOW);

  // Conexión a la red Wi-Fi
  WiFi.begin(ssid, password);
  Serial.print("Conectando a WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println("\nConectado. IP del ESP32: " + WiFi.localIP().toString());

  // Registro de rutas del servidor web (con soporte OPTIONS para CORS)
  server.on("/", HTTP_GET, handleRoot);
  server.on("/", HTTP_OPTIONS, handleOptions);
  server.on("/api/estado", HTTP_GET, handleGetEstado);
  server.on("/api/estado", HTTP_OPTIONS, handleOptions);
  server.on("/api/config", HTTP_POST, handlePostConfig);
  server.on("/api/config", HTTP_OPTIONS, handleOptions);
  server.on("/api/control", HTTP_POST, handlePostControl);
  server.on("/api/control", HTTP_OPTIONS, handleOptions);
  server.onNotFound(handleNotFound);

  server.begin();
}

void loop() {
  server.handleClient();
  evaluarSistema();
  actualizarProgresoMotor();
}
