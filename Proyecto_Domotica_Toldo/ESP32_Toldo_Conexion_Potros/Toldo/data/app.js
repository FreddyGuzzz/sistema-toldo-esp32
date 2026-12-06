/* ==========================================================================
   Control de Toldo — Servidor Web ESP32 (LittleFS)
   Verdad única físico-visual, telemetría Edge, Modo Proyector y PIN opcional
   ========================================================================== */

let estadoActual = null;
let reportesActuales = null;
let primeraCarga = true;
let tabActiva = "panel";
let vistaTabla = "eventos";
let filtroEventos = "TODOS";
let filtroMuestras = "TODAS";
let chartHoverPoints = [];
let escenaToldo = null;
let printReportDirty = true;
let pollTimerId = null;
let pollInFlight = false;
let fallosConsecutivos = 0;
let estadoSeq = 0;
let ultimoRttMs = 0;
let modoProyector = false;
let pinEnSesion = sessionStorage.getItem("toldo_pin") || "";
let controlInFlight = false;
let calibrarInFlight = false;
let paroInFlight = false;
let pinModalResolver = null;
const ultimoEditInputMs = {};

const SESSION_KEY = "toldo_esp32_historial_v8";

function crearHistorialVacio() {
  return {
    inicioMs: Date.now(),
    ultimoTickMs: null,
    muestras: [],
    eventos: [],
    ultimoEstadoToldo: null,
    ultimaLluvia: null,
    ultimoModo: null,
    ultimaPrealerta: false,
    ultimaMuestraClima: null,
    extCount: 0,
    retCount: 0,
    lluviaCount: 0,
    segPorLed: { VERDE: 0, AMBAR: 0, ROJO: 0, AZUL: 0 },
    segTotales: 0,
    segCubierto: 0
  };
}

let historialSesion = crearHistorialVacio();

function cargarHistorialSesion() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.muestras) && Array.isArray(parsed.eventos)) {
      historialSesion = { ...crearHistorialVacio(), ...parsed, ultimoTickMs: Date.now() };
    }
  } catch {
    historialSesion = crearHistorialVacio();
  }
}

function guardarHistorialSesion() {
  try {
    const copia = {
      ...historialSesion,
      muestras: historialSesion.muestras.slice(-160),
      eventos: historialSesion.eventos.slice(-120)
    };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(copia));
  } catch {
    // Ignorar si el navegador restringe sessionStorage
  }
}

const TRADUCCIONES = {
  EXTENDIDO: "Extendido",
  EN_REPOSO: "Recogido",
  SISTEMA_ESTABLE: "Normal",
  CONFORT_SOLAR: "Sol / calor",
  PROTECCION_LLUVIA: "Lluvia / humedad",
  AUTO: "Automático",
  MANUAL: "Manual",
};

function getEl(id) {
  return document.getElementById(id);
}

function traducir(valor) {
  if (valor === null || valor === undefined || valor === "") return "--";
  if (typeof valor === "boolean") return valor ? "Automático" : "Manual";
  return TRADUCCIONES[valor] || String(valor);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function showToast(msg, isError = false) {
  const container = getEl("toast-container");
  if (!container) return;
  const el = document.createElement("div");
  el.className = isError ? "toast error" : "toast";
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s";
    setTimeout(() => el.remove(), 220);
  }, 2600);
}

function describirTemperatura(t) {
  if (t >= 32) return "caluroso";
  if (t >= 27) return "cálido";
  if (t >= 20) return "templado";
  return "fresco";
}

function ahoraTexto() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatearUptime(seg) {
  const s = Math.max(0, Math.floor(Number(seg) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

// Escala proporcional al umbral configurado (hace alcanzables 1 gota, llovizna y lluvia fuerte siempre)
function calcularIntensidadLluvia(lluviaRaw, umbralLluvia, lluviaConfirmada = false) {
  if (!lluviaConfirmada && lluviaRaw >= umbralLluvia) return 0;
  if (lluviaRaw >= umbralLluvia) return 1;
  const ratio = lluviaRaw / Math.max(1, umbralLluvia);
  if (ratio <= 0.55) return 3; // Lluvia fuerte
  if (ratio <= 0.85) return 2; // Llovizna
  return 1; // 1 gota
}

// ---------------- ADAPTADOR JSON DEL ESP32 AL MODELO DE LA INTERFAZ ----------------
function adaptarRespuestaESP32(raw) {
  const s = raw.sensores || {};
  const a = raw.actuadores || {};
  const c = raw.config || {};
  const sys = raw.sistema || {};

  const luz = Number(s.luz ?? 0);
  const lluviaRaw = Number(s.lluvia ?? 4095);
  const hum = Number(s.humedad ?? 45.0);
  const temp = Number(s.temperatura ?? 25.0);
  const dhtOk = s.dht_ok !== undefined ? Boolean(s.dht_ok) : (sys.dht_ok !== undefined ? Boolean(sys.dht_ok) : true);
  const ldrOk = s.ldr_ok !== undefined ? Boolean(s.ldr_ok) : (sys.ldr_ok !== undefined ? Boolean(sys.ldr_ok) : true);
  const lluviaOk = s.lluvia_ok !== undefined ? Boolean(s.lluvia_ok) : (sys.lluvia_ok !== undefined ? Boolean(sys.lluvia_ok) : true);

  const uLuz = Number(c.umbral_luz ?? 2000);
  const uLluvia = Number(c.umbral_lluvia ?? 2500);
  const uHum = Number(c.umbral_humedad ?? 60.0);
  const uTemp = Number(c.umbral_temp ?? 30.0);
  const durRecorrido = Number(c.duracion_recorrido ?? 2000);
  const perfilAuto = String(c.perfil_auto || "SECADO").toUpperCase();
  const pinActivo = Boolean(c.pin_activo);

  const hayLluvia = s.lluvia_confirmada !== undefined ? Boolean(s.lluvia_confirmada) : (lluviaRaw < uLluvia);
  const intensidadLluvia = calcularIntensidadLluvia(lluviaRaw, uLluvia, hayLluvia);

  // En Toldo.ino: ABIERTO = toldo recogido (0%), CERRADO = toldo extendido protegiendo (100%)
  const estadoRaw = String(a.estado_toldo || "CERRADO").toUpperCase();
  const motivoRaw = String(a.motivo || "INICIO").toUpperCase();
  const reglaActiva = String(a.regla_activa || (motivoRaw === "PARO_EMERGENCIA" ? "PARO_EMERGENCIA" : (motivoRaw === "MANUAL" ? "MANUAL" : "OSCURIDAD"))).toUpperCase();
  const modoRaw = String(a.modo || "AUTO").toUpperCase();

  const esExtendidaVisual = (estadoRaw === "CERRADO" || estadoRaw === "CERRANDO");
  const moviendo = typeof a.motor_moviendo === "boolean"
    ? a.motor_moviendo
    : (estadoRaw === "ABRIENDO" || estadoRaw === "CERRANDO");
  const direccionMotor = a.direccion_motor
    ? String(a.direccion_motor).toUpperCase()
    : (estadoRaw === "CERRANDO" ? "EXTENDIENDO" : (estadoRaw === "ABRIENDO" ? "RETRAYENDO" : "DETENIDO"));
  const progresoReal = typeof a.progreso_toldo === "number" && Number.isFinite(a.progreso_toldo)
    ? Math.max(0, Math.min(100, a.progreso_toldo))
    : (esExtendidaVisual ? 100 : 0);
  const velReal = typeof a.velocidad_motor === "number" && Number.isFinite(a.velocidad_motor) && a.velocidad_motor >= 0
    ? a.velocidad_motor
    : (moviendo ? (100000 / Math.max(500, durRecorrido)) : 0);

  // Única fuente de verdad del foco LED: viene directo del ESP32 (VERDE | AMBAR | AZUL | ROJO)
  let ledColor = String(a.led_color || "").toUpperCase();
  if (ledColor !== "AZUL" && ledColor !== "VERDE" && ledColor !== "ROJO" && ledColor !== "AMBAR") {
    if (motivoRaw === "LLUVIA_HUMEDAD") ledColor = "AZUL";
    else if (motivoRaw === "CALOR_SOLAR") ledColor = "AMBAR";
    else if (!esExtendidaVisual && motivoRaw !== "PARO_EMERGENCIA") ledColor = "VERDE";
    else ledColor = "ROJO";
  }

  let nodo = "SISTEMA_ESTABLE";
  if (ledColor === "AZUL") nodo = "PROTECCION_LLUVIA";
  else if (motivoRaw === "CALOR_SOLAR" || ledColor === "AMBAR") nodo = "CONFORT_SOLAR";

  let motivoTexto = "Sistema en monitoreo";
  if (motivoRaw === "PARO_EMERGENCIA") motivoTexto = "Paro de emergencia activo: motor detenido por seguridad";
  else if (motivoRaw === "LLUVIA_HUMEDAD") motivoTexto = hayLluvia ? "Lluvia detectada: protección inmediata activa" : "Humedad alta: protección preventiva activa";
  else if (motivoRaw === "CALOR_SOLAR") motivoTexto = `Confort térmico activo (${temp.toFixed(1)} °C >= ${uTemp.toFixed(1)} °C): sombra desplegada`;
  else if (motivoRaw === "LUZ") motivoTexto = "Luz solar detectada: toldo recogido para aprovechar el sol";
  else if (motivoRaw === "OSCURIDAD") motivoTexto = "Poca luz ambiental: toldo extendido en resguardo";
  else if (motivoRaw === "MANUAL") motivoTexto = "Accionado manualmente por el usuario";
  else if (motivoRaw === "INICIO") motivoTexto = "Inicializando lectura de sensores...";

  return {
    fecha_hora: raw.fecha_hora || ahoraTexto(),
    nodo,
    motivo: motivoTexto,
    motivo_raw: motivoRaw,
    regla_activa: reglaActiva,
    modo_automatico: modoRaw === "AUTO",
    fuente: { modo: "ESP32_REAL", conectado: true },
    sensores: {
      luz,
      temperatura: temp,
      humedad: hum,
      lluvia: hayLluvia,
      lluvia_confirmada: hayLluvia,
      lluvia_raw: lluviaRaw,
      intensidad_lluvia: intensidadLluvia,
      dht_ok: dhtOk,
      ldr_ok: ldrOk,
      lluvia_ok: lluviaOk
    },
    actuadores: {
      toldo: esExtendidaVisual ? "EXTENDIDO" : "EN_REPOSO",
      estado_raw: estadoRaw,
      led_color: ledColor,
      motor_moviendo: moviendo,
      direccion_motor: direccionMotor,
      progreso_toldo: progresoReal,
      velocidad_motor: velReal
    },
    config: {
      umbral_luz: uLuz,
      umbral_lluvia: uLluvia,
      umbral_humedad: uHum,
      umbral_temp: uTemp,
      duracion_recorrido: durRecorrido,
      perfil_auto: perfilAuto,
      pin_activo: pinActivo,
      ip_pc: c.ip_pc || ""
    },
    sistema: {
      rssi: Number(sys.rssi ?? 0),
      free_heap_kb: Number(sys.free_heap_kb ?? 0),
      uptime_s: Number(sys.uptime_s ?? 0),
      reset_reason: String(sys.reset_reason || "POWERON"),
      dht_ok: dhtOk,
      ldr_ok: ldrOk,
      lluvia_ok: lluviaOk,
      ntp_sync: Boolean(sys.ntp_sync),
      tcp_ok: Boolean(sys.tcp_ok),
      tcp_cola: Number(sys.tcp_cola ?? 0),
      modo_ap: Boolean(sys.modo_ap),
      ip: String(sys.ip || ""),
      mdns: sys.mdns !== undefined ? String(sys.mdns) : "toldo.local",
      ciclos_motor: Number(sys.ciclos_motor ?? 0),
      prealerta_tormenta: Boolean(sys.prealerta_tormenta)
    }
  };
}

// ---------------- TELEMETRÍA LOCAL CON INTEGRACIÓN REAL POR TIEMPO dt ----------------
function registrarTelemetriaLocal(data) {
  const ahoraMs = Date.now();
  const ts = ahoraTexto();
  const toldo = data.actuadores.toldo;
  const lluvia = data.sensores.lluvia;
  const modo = data.modo_automatico ? "AUTO" : "MANUAL";
  const led = data.actuadores.led_color || "VERDE";

  // Integración temporal real (evita sesgo 14x del polling adaptativo)
  if (historialSesion.ultimoTickMs !== null) {
    const dtSeg = Math.min(10, Math.max(0.05, (ahoraMs - historialSesion.ultimoTickMs) / 1000));
    historialSesion.segTotales += dtSeg;
    if (toldo === "EXTENDIDO") historialSesion.segCubierto += dtSeg;
    historialSesion.segPorLed[led] = (historialSesion.segPorLed[led] || 0) + dtSeg;
  }
  historialSesion.ultimoTickMs = ahoraMs;

  let motivoCambio = "";

  if (historialSesion.ultimoEstadoToldo !== null && historialSesion.ultimoEstadoToldo !== toldo) {
    if (toldo === "EXTENDIDO") historialSesion.extCount++;
    else historialSesion.retCount++;

    motivoCambio = toldo === "EXTENDIDO" ? "Toldo extendido" : "Toldo recogido";
    historialSesion.eventos.push({
      timestamp: ts,
      tipo: "TOLDO",
      titulo: motivoCambio,
      detalle: data.motivo,
      toldo,
      modo
    });
  }
  historialSesion.ultimoEstadoToldo = toldo;

  if (historialSesion.ultimaLluvia !== null && historialSesion.ultimaLluvia !== lluvia) {
    if (lluvia) {
      historialSesion.lluviaCount++;
      motivoCambio = motivoCambio || "Lluvia detectada";
      historialSesion.eventos.push({
        timestamp: ts,
        tipo: "LLUVIA",
        titulo: "Lluvia detectada",
        detalle: `Sensor YL-83 en ${data.sensores.lluvia_raw} (umbral < ${data.config.umbral_lluvia})`,
        toldo,
        modo
      });
    } else {
      motivoCambio = motivoCambio || "Lluvia finalizada";
      historialSesion.eventos.push({
        timestamp: ts,
        tipo: "LLUVIA",
        titulo: "Lluvia finalizada",
        detalle: `Sensor YL-83 seco (${data.sensores.lluvia_raw})`,
        toldo,
        modo
      });
    }
  }
  historialSesion.ultimaLluvia = lluvia;

  if (historialSesion.ultimoModo !== null && historialSesion.ultimoModo !== modo) {
    historialSesion.eventos.push({
      timestamp: ts,
      tipo: "CONTROL",
      titulo: modo === "AUTO" ? "Modo automático activado" : "Control manual activado",
      detalle: data.motivo,
      toldo,
      modo
    });
    motivoCambio = motivoCambio || (modo === "AUTO" ? "Cambio a modo automático" : "Cambio a modo manual");
  }
  historialSesion.ultimoModo = modo;

  const prealertaActual = Boolean(data.sistema?.prealerta_tormenta);
  if (prealertaActual && !historialSesion.ultimaPrealerta) {
    historialSesion.eventos.push({
      timestamp: ts,
      tipo: "CLIMA",
      titulo: "Pre-alerta de tormenta",
      detalle: "Tendencia multivariada en el borde: subida rápida de humedad y caída de luz solar.",
      toldo,
      modo
    });
    motivoCambio = motivoCambio || "Pre-alerta de tormenta";
    printReportDirty = true;
    guardarHistorialSesion();
  }
  historialSesion.ultimaPrealerta = prealertaActual;

  const ult = historialSesion.ultimaMuestraClima;
  const dhtValido = Boolean(data.sensores.dht_ok);
  const deltaTemp = (ult && dhtValido) ? Math.abs(data.sensores.temperatura - ult.temperatura) : 0;
  const deltaLuz = ult ? Math.abs(data.sensores.luz - ult.luz) : 9999;
  const deltaHum = (ult && dhtValido) ? Math.abs(data.sensores.humedad - ult.humedad) : 0;
  const cambioClima = ult && ((dhtValido && (deltaTemp >= 1.0 || deltaHum >= 5.0)) || deltaLuz >= 250);

  if (cambioClima && !motivoCambio) {
    const diffs = [];
    if (dhtValido && deltaTemp >= 1.0) diffs.push(`temp ${(data.sensores.temperatura - ult.temperatura) >= 0 ? "+" : ""}${(data.sensores.temperatura - ult.temperatura).toFixed(1)} °C`);
    if (deltaLuz >= 250) diffs.push(`luz ${(data.sensores.luz - ult.luz) >= 0 ? "+" : ""}${Math.round(data.sensores.luz - ult.luz)}`);
    if (dhtValido && deltaHum >= 5.0) diffs.push(`humedad ${(data.sensores.humedad - ult.humedad) >= 0 ? "+" : ""}${Math.round(data.sensores.humedad - ult.humedad)}%`);
    motivoCambio = `Cambio significativo: ${diffs.join(", ")}`;
    historialSesion.eventos.push({
      timestamp: ts,
      tipo: "CLIMA",
      titulo: "Cambio significativo del clima",
      detalle: `Variación medida en sensores ESP32 (${diffs.join(", ")})`,
      toldo,
      modo
    });
  }

  const tocaControl = !ult || (ahoraMs - ult._ms) >= 15000;
  if (motivoCambio || tocaControl) {
    const muestra = {
      _ms: ahoraMs,
      timestamp: ts,
      motivo_registro: motivoCambio || "Lectura de control periódica",
      temperatura: data.sensores.temperatura,
      humedad: data.sensores.humedad,
      luz: data.sensores.luz,
      lluvia,
      toldo,
      modo
    };
    historialSesion.muestras.push(muestra);
    historialSesion.ultimaMuestraClima = muestra;
    if (historialSesion.muestras.length > 160) historialSesion.muestras.shift();
    printReportDirty = true;
    guardarHistorialSesion();
  }
}

function sincronizarProgresoVisual(pctVisual) {
  const pctRedondeado = Math.round(Math.max(0, Math.min(100, pctVisual)));
  const elPct = getEl("status-pct");
  const elFill = getEl("stage-progress-fill");
  if (elPct) elPct.textContent = `${pctRedondeado}%`;
  if (elFill) elFill.style.width = `${pctVisual.toFixed(1)}%`;
}

// ---------------- ACTUALIZAR INTERFAZ PRINCIPAL ----------------
function actualizarUI(data) {
  estadoActual = data;
  registrarTelemetriaLocal(data);

  const sensores = data.sensores;
  const actuadores = data.actuadores;
  const config = data.config;
  const sys = data.sistema;

  const luz = sensores.luz;
  const temp = sensores.temperatura;
  const hum = sensores.humedad;
  const lluvia = sensores.lluvia;
  const intensidadLluvia = sensores.intensidad_lluvia;
  const uLuz = config.umbral_luz;
  const uHum = config.umbral_humedad;
  const uTemp = config.umbral_temp;
  const uLluvia = config.umbral_lluvia;
  const extendido = actuadores.toldo === "EXTENDIDO";
  const moviendo = actuadores.motor_moviendo;
  const progreso = actuadores.progreso_toldo;
  const ledColor = actuadores.led_color;

  if (escenaToldo) {
    escenaToldo.setEstado({
      progreso,
      luz,
      temperatura: temp,
      umbralLuz: uLuz,
      umbralTemp: uTemp,
      humedad: hum,
      umbralHum: uHum,
      lluvia,
      intensidadLluvia,
      motorMoviendo: moviendo,
      direccionMotor: actuadores.direccion_motor,
      velocidadMotor: actuadores.velocidad_motor,
      nodo: data.nodo,
      ledColor,
      projectorMode: modoProyector
    });
  } else {
    sincronizarProgresoVisual(progreso);
  }

  const connInd = getEl("conn-indicator");
  const connText = getEl("conn-text");
  const reconBanner = getEl("reconnect-banner");
  if (connInd) connInd.classList.remove("offline");
  if (reconBanner) reconBanner.classList.add("hidden");
  if (connText) {
    const modoRed = sys.modo_ap ? "AP local" : "ESP32";
    connText.textContent = ultimoRttMs > 0 ? `${modoRed} · ${ultimoRttMs} ms` : `${modoRed} conectado`;
  }

  // Punto de cabecera y foco indicador siguen 100% la verdad única del LED físico (4 estados)
  const dotColor = ledColor === "AZUL"
    ? "#2563eb"
    : (ledColor === "AMBAR" ? "#d97706" : (ledColor === "VERDE" ? "#1f7a4c" : "#c53030"));

  const esParo = data.motivo_raw === "PARO_EMERGENCIA" || data.regla_activa === "PARO_EMERGENCIA";
  let headline = "";
  if (esParo) {
    headline = "Paro de emergencia: motor detenido";
  } else if (moviendo) {
    headline = actuadores.direccion_motor === "EXTENDIENDO"
      ? "Extendiendo el toldo..."
      : "Recogiendo el toldo...";
  } else if (extendido && lluvia) {
    headline = "Toldo extendido: protegiendo la ropa de la lluvia";
  } else if (extendido) {
    headline = "Toldo extendido: área cubierta";
  } else {
    headline = "Toldo recogido: área al aire libre";
  }

  getEl("status-headline").textContent = headline;
  getEl("status-reason").textContent = data.motivo;
  getEl("status-dot").style.background = dotColor;

  const badgeModo = getEl("status-mode-badge");
  badgeModo.textContent = esParo ? "Paro" : (data.modo_automatico ? "Automático" : "Manual");
  badgeModo.classList.toggle("manual", !data.modo_automatico && !esParo);
  badgeModo.classList.toggle("estop", esParo);

  const esAuto = data.modo_automatico;
  getEl("btn-extender").classList.toggle("is-active", !esAuto && !esParo && extendido);
  getEl("btn-retraer").classList.toggle("is-active", !esAuto && !esParo && !extendido);
  getEl("btn-auto").classList.toggle("is-active", esAuto);
  const btnParo = getEl("btn-paro");
  if (btnParo) btnParo.classList.toggle("is-active", esParo);

  const manualNotice = getEl("manual-rules-notice");
  if (manualNotice) manualNotice.classList.toggle("hidden", esAuto);

  // Perfiles de operación (Secado solar vs Confort térmico)
  document.querySelectorAll(".prof-chip[data-perfil]").forEach((b) => {
    b.classList.toggle("active", b.dataset.perfil === config.perfil_auto);
  });

  // Medidores de clima + resalte de regla superada + estado DHT offline sin valores fantasma
  const dhtOk = Boolean(sensores.dht_ok);
  const meterTemp = getEl("meter-temp");
  const meterLuz = getEl("meter-luz");
  const meterHum = getEl("meter-hum");

  getEl("val-temp").textContent = dhtOk ? `${temp.toFixed(1)} °C` : "DHT sin señal";
  getEl("bar-temp").style.width = dhtOk ? `${Math.min(100, Math.max(0, (temp / 50) * 100))}%` : "0%";
  if (meterTemp) {
    meterTemp.classList.toggle("is-offline", !dhtOk);
    meterTemp.classList.toggle("is-exceeded", dhtOk && temp >= uTemp && config.perfil_auto === "CONFORT");
  }
  const markTemp = getEl("mark-temp");
  if (markTemp) {
    markTemp.style.left = `${Math.min(100, Math.max(0, (uTemp / 50) * 100))}%`;
    markTemp.style.opacity = config.perfil_auto === "CONFORT" ? "1" : "0.25";
  }

  getEl("val-luz").textContent = `${luz} / 4095`;
  getEl("bar-luz").style.width = `${Math.min(100, Math.max(0, (luz / 4095) * 100))}%`;
  getEl("mark-luz").style.left = `${Math.min(100, Math.max(0, (uLuz / 4095) * 100))}%`;
  if (meterLuz) {
    meterLuz.classList.toggle("is-exceeded", luz >= uLuz);
  }

  getEl("val-hum").textContent = dhtOk ? `${hum.toFixed(0)}%` : "DHT sin señal";
  getEl("bar-hum").style.width = dhtOk ? `${Math.min(100, Math.max(0, hum))}%` : "0%";
  getEl("mark-hum").style.left = `${Math.min(100, Math.max(0, uHum))}%`;
  if (meterHum) {
    meterHum.classList.toggle("is-offline", !dhtOk);
    meterHum.classList.toggle("is-exceeded", dhtOk && hum >= uHum);
  }

  const elLluvia = getEl("val-lluvia");
  if (lluvia) {
    const etiqueta = intensidadLluvia === 1 ? "1 gota" : (intensidadLluvia === 2 ? "Llovizna ahora" : "Lluvia fuerte");
    elLluvia.textContent = etiqueta;
  } else {
    elLluvia.textContent = "Sin lluvia";
  }
  elLluvia.classList.toggle("wet", lluvia);
  getEl("card-sensores").classList.toggle("alerta-lluvia", lluvia);

  // Pre-alerta predictiva de tormenta y Árbol de prioridad en vivo (incluyendo Manual / Paro)
  const elStorm = getEl("storm-prealert");
  if (elStorm) elStorm.classList.toggle("hidden", !sys.prealerta_tormenta);

  const pillManual = getEl("prio-manual");
  const pillParo = getEl("prio-paro");
  if (pillParo) {
    pillParo.classList.toggle("hidden", !esParo);
    pillParo.classList.toggle("active", esParo);
  }
  if (pillManual) {
    const mostrarManual = !esAuto && !esParo;
    pillManual.classList.toggle("hidden", !mostrarManual);
    pillManual.classList.toggle("active", mostrarManual);
  }
  document.querySelectorAll("#priority-strip .prio-pill:not(.prio-override):not(.prio-estop)").forEach((pill) => {
    pill.classList.toggle("active", esAuto && !esParo && pill.dataset.rule === data.regla_activa);
  });

  // Foco indicador físico 1:1 (4 estados unívocos)
  const ledDot = getEl("led-dot");
  const valLed = getEl("val-led");
  ledDot.style.background = dotColor;
  if (ledColor === "AZUL") {
    valLed.textContent = "Azul (lluvia / humedad)";
  } else if (ledColor === "AMBAR") {
    valLed.textContent = "Ámbar (confort térmico)";
  } else if (ledColor === "VERDE") {
    valLed.textContent = "Verde (sol / recogido)";
  } else {
    valLed.textContent = esParo ? "Rojo (paro de emergencia)" : "Rojo (resguardo / manual)";
  }

  getEl("val-motor-estado").textContent = moviendo
    ? (actuadores.direccion_motor === "EXTENDIENDO" ? "Extendiendo" : "Recogiendo")
    : (esParo ? "Paro de emergencia" : "Detenido");

  // Telemetría embebida en Estado del equipo
  const setTxt = (id, txt) => { const el = getEl(id); if (el) el.textContent = txt; };
  setTxt("hw-lluvia-raw", `${sensores.lluvia_raw} / 4095`);
  setTxt("hw-estado-raw", `${actuadores.estado_raw} (${esParo ? "PARO" : (esAuto ? "AUTO" : "MANUAL")})`);
  setTxt("hw-rssi", sys.modo_ap ? "AP Local" : `${sys.rssi} dBm`);
  setTxt("hw-mem-up", `${sys.free_heap_kb} KB · ${formatearUptime(sys.uptime_s)}`);
  setTxt("hw-ciclos", `${sys.ciclos_motor} ciclos`);
  setTxt(
    "hw-salud",
    `DHT ${sys.dht_ok ? "OK" : "FALLO"} · LDR ${sys.ldr_ok ? "OK" : "FALLO"} · YL83 ${sys.lluvia_ok ? "OK" : "FALLO"} · SQL ${sys.tcp_ok ? "OK" : "ESPERA"}`
  );
  const ipStr = sys.ip ? `IP: ${sys.ip}` : "";
  const mdnsStr = sys.mdns ? `http://${sys.mdns}` : "";
  const redStr = [ipStr, mdnsStr].filter(Boolean).join(" · ") || "http://toldo.local";
  setTxt("hw-motivo-raw", `Motivo: ${data.motivo_raw} · Reinicio: ${sys.reset_reason} · ${redStr}`);
  setTxt("hw-fecha-hora", `Reloj ESP32: ${data.fecha_hora}`);
  setTxt("hw-tcp-dest", `TCP 5000 (cada 3.0 s) → ${config.ip_pc || "sin IP"} · Cola: ${sys.tcp_cola}`);

  const resetAlert = getEl("hw-reset-alert");
  if (resetAlert) {
    const rr = String(sys.reset_reason || "").toUpperCase();
    if (rr.includes("BROWNOUT")) {
      resetAlert.textContent = "Aviso de alimentación: último reinicio por BROWNOUT (caída de voltaje). Revisa la fuente de 5V / motor.";
      resetAlert.classList.remove("hidden");
    } else if (rr.includes("WATCHDOG") || rr.includes("WDT")) {
      resetAlert.textContent = "Aviso de estabilidad: último reinicio por WATCHDOG (recuperación automática ante bloqueo).";
      resetAlert.classList.remove("hidden");
    } else {
      resetAlert.classList.add("hidden");
    }
  }

  const pinLbl = getEl("pin-status-label");
  const pinBtn = getEl("btn-toggle-pin");
  if (pinLbl) pinLbl.textContent = config.pin_activo ? "Seguridad escritura: PIN activo" : "Seguridad escritura: Libre";
  if (pinBtn) {
    pinBtn.textContent = config.pin_activo ? "PIN activo" : "Proteger con PIN";
    pinBtn.classList.toggle("is-active", config.pin_activo);
    pinBtn.title = config.pin_activo ? "Pulsa para desactivar la protección con PIN" : "Pulsa para activar la protección con PIN";
  }

  // Espejado en vivo de inputs de reglas (sin interrumpir al usuario si tiene foco o editó hace < 2 s)
  const ahoraMs = Date.now();
  const camposEspejo = [
    ["in-duracion", config.duracion_recorrido],
    ["in-temp", uTemp],
    ["in-luz", uLuz],
    ["in-hum", uHum],
    ["in-lluvia", uLluvia]
  ];
  for (const [id, val] of camposEspejo) {
    const el = getEl(id);
    if (!el) continue;
    const editReciente = (ahoraMs - (ultimoEditInputMs[id] || 0)) < 2000;
    if (primeraCarga || (document.activeElement !== el && !editReciente)) {
      el.value = val;
    }
  }
  primeraCarga = false;
}

// ---------------- PETICIONES AL ESP32 (SIN SOLAPAMIENTO + PIN AUTOMÁTICO) ----------------
function programarSiguientePoll(ms) {
  if (pollTimerId) clearTimeout(pollTimerId);
  if (document.hidden) return;
  pollTimerId = setTimeout(consultarEstado, ms);
}

async function fetchConTimeout(url, options = {}, timeoutMs = 2200) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, cache: "no-store", signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

function cerrarPinModal(valor = null) {
  const modal = getEl("pin-modal");
  if (modal) modal.classList.add("hidden");
  const resolver = pinModalResolver;
  pinModalResolver = null;
  if (resolver) resolver(valor);
}

function solicitarPinModal(mensajeError = "") {
  const modal = getEl("pin-modal");
  const input = getEl("pin-modal-input");
  const errEl = getEl("pin-modal-err");
  if (!modal || !input) return Promise.resolve(null);

  if (pinModalResolver) cerrarPinModal(null);

  input.value = "";
  if (errEl) {
    errEl.textContent = mensajeError || "";
    errEl.classList.toggle("hidden", !mensajeError);
  }
  modal.classList.remove("hidden");
  setTimeout(() => input.focus(), 20);

  return new Promise((resolve) => {
    pinModalResolver = resolve;
  });
}

async function postSeguroESP32(url, params) {
  const enviar = async (pinActual) => {
    const headers = {};
    if (pinActual) headers["X-Toldo-Pin"] = pinActual;
    return fetchConTimeout(url, { method: "POST", body: params, headers }, 3000);
  };

  let res = await enviar(pinEnSesion);
  if (res.status === 401) {
    const ingresado = await solicitarPinModal(pinEnSesion ? "PIN anterior rechazado. Ingresa el PIN vigente:" : "");
    if (!ingresado) {
      showToast("Operación cancelada (PIN requerido)", true);
      return null;
    }
    pinEnSesion = ingresado.trim();
    sessionStorage.setItem("toldo_pin", pinEnSesion);
    res = await enviar(pinEnSesion);
    if (res.status === 401) {
      pinEnSesion = "";
      sessionStorage.removeItem("toldo_pin");
      showToast("PIN incorrecto: acceso denegado por el ESP32", true);
      return null;
    }
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function consultarEstado() {
  if (pollInFlight) return;
  pollInFlight = true;
  const seq = ++estadoSeq;
  let proximoMs = tabActiva === "reportes" ? 2000 : 300;
  const t0 = performance.now();
  try {
    const res = await fetchConTimeout("/api/estado", {}, 2200);
    if (!res.ok) throw new Error();
    const raw = await res.json();
    ultimoRttMs = Math.max(1, Math.round(performance.now() - t0));
    fallosConsecutivos = 0;
    const adaptado = adaptarRespuestaESP32(raw);
    if (seq === estadoSeq) {
      actualizarUI(adaptado);
    }
    if (tabActiva === "panel" && adaptado.actuadores.motor_moviendo) {
      proximoMs = 140;
    }
  } catch {
    fallosConsecutivos++;
    if (fallosConsecutivos >= 3) {
      const connInd = getEl("conn-indicator");
      if (connInd) connInd.classList.add("offline");
      const connText = getEl("conn-text");
      if (connText) connText.textContent = "Reconectando ESP32...";
      const reconBanner = getEl("reconnect-banner");
      if (reconBanner) reconBanner.classList.remove("hidden");
      proximoMs = 1200;
    } else {
      proximoMs = 400;
    }
  } finally {
    pollInFlight = false;
    programarSiguientePoll(proximoMs);
  }
}

async function enviarControl(accion) {
  if (controlInFlight) return;
  controlInFlight = true;
  let comandoESP32 = "AUTO";
  if (accion === "EXTENDER") comandoESP32 = "CERRAR";
  else if (accion === "RETRAER") comandoESP32 = "ABRIR";
  else if (accion === "AUTO") comandoESP32 = "AUTO";

  const btns = [getEl("btn-extender"), getEl("btn-retraer"), getEl("btn-auto")];
  btns.forEach((b) => { if (b) b.disabled = true; });

  try {
    const params = new URLSearchParams();
    params.append("accion", comandoESP32);
    const raw = await postSeguroESP32("/api/config", params);
    if (!raw) return;

    fallosConsecutivos = 0;
    estadoSeq++;
    const adaptado = adaptarRespuestaESP32(raw);
    actualizarUI(adaptado);
    programarSiguientePoll(adaptado.actuadores.motor_moviendo ? 140 : 300);
    if (tabActiva === "reportes") cargarReportes(false);

    if (accion === "EXTENDER") showToast("Orden enviada: Extender toldo");
    else if (accion === "RETRAER") showToast("Orden enviada: Recoger toldo");
    else if (accion === "AUTO") showToast("Modo automático activado");
  } catch {
    showToast("No se pudo enviar la orden al ESP32", true);
  } finally {
    controlInFlight = false;
    btns.forEach((b) => { if (b) b.disabled = false; });
  }
}

async function paroEmergencia() {
  if (paroInFlight) return;
  paroInFlight = true;
  const btn = getEl("btn-paro");
  if (btn) btn.disabled = true;
  try {
    const res = await fetchConTimeout("/api/paro", { method: "POST" }, 2500);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const dataParo = await res.json();
    fallosConsecutivos = 0;
    const progTxt = typeof dataParo.progreso_toldo === "number"
      ? `${Math.round(dataParo.progreso_toldo)}%`
      : `${Math.round(estadoActual?.actuadores?.progreso_toldo ?? 0)}%`;

    historialSesion.eventos.push({
      timestamp: ahoraTexto(),
      tipo: "CONTROL",
      titulo: "Paro de emergencia activado",
      detalle: `Motor detenido inmediatamente por seguridad (posición congelada en ${progTxt}).`,
      toldo: estadoActual?.actuadores?.toldo || "EN_REPOSO",
      modo: "MANUAL"
    });
    printReportDirty = true;
    guardarHistorialSesion();

    await consultarEstado();
    if (tabActiva === "reportes") cargarReportes(false);
    showToast(`Paro de emergencia ejecutado: motor detenido en ${progTxt}`);
  } catch {
    showToast("No se pudo ejecutar el paro de emergencia", true);
  } finally {
    paroInFlight = false;
    if (btn) btn.disabled = false;
  }
}

async function cambiarPerfil(perfil) {
  try {
    const params = new URLSearchParams();
    params.append("perfil_auto", perfil);
    const raw = await postSeguroESP32("/api/config", params);
    if (!raw) return;
    estadoSeq++;
    const adaptado = adaptarRespuestaESP32(raw);

    historialSesion.eventos.push({
      timestamp: ahoraTexto(),
      tipo: "CONFIG",
      titulo: "Perfil automático cambiado",
      detalle: perfil === "CONFORT"
        ? "Perfil activo: Confort térmico (protección por calor solar, LED Ámbar)."
        : "Perfil activo: Secado solar (aprovechamiento solar directo).",
      toldo: adaptado.actuadores.toldo,
      modo: adaptado.modo_automatico ? "AUTO" : "MANUAL"
    });
    printReportDirty = true;
    guardarHistorialSesion();

    actualizarUI(adaptado);
    if (tabActiva === "reportes") cargarReportes(false);
    showToast(perfil === "CONFORT" ? "Perfil activo: Confort térmico (ahorro HVAC)" : "Perfil activo: Secado solar");
  } catch {
    showToast("No se pudo cambiar el perfil en el ESP32", true);
  }
}

async function calibrarLuzSalon() {
  if (calibrarInFlight) return;
  calibrarInFlight = true;
  const btn = getEl("btn-calibrar-luz");
  if (btn) btn.disabled = true;
  try {
    const raw = await postSeguroESP32("/api/calibrar", new URLSearchParams());
    if (!raw) return;
    estadoSeq++;
    const adaptado = adaptarRespuestaESP32(raw);
    const luzAmb = raw.luz_ambiente !== undefined ? raw.luz_ambiente : adaptado.sensores.luz;
    const saturado = Boolean(raw.saturado);
    getEl("in-luz").value = adaptado.config.umbral_luz;
    ultimoEditInputMs["in-luz"] = Date.now();

    historialSesion.eventos.push({
      timestamp: ahoraTexto(),
      tipo: "CONFIG",
      titulo: "Calibración de luz del salón",
      detalle: `Luz ambiente: ${luzAmb} -> Nuevo umbral guardado en NVS: ${adaptado.config.umbral_luz}${saturado ? " (sensor cerca de saturación)" : ""}.`,
      toldo: adaptado.actuadores.toldo,
      modo: adaptado.modo_automatico ? "AUTO" : "MANUAL"
    });
    printReportDirty = true;
    guardarHistorialSesion();

    actualizarUI(adaptado);
    if (tabActiva === "reportes") cargarReportes(false);
    showToast(
      saturado
        ? `Luz calibrada en ${adaptado.config.umbral_luz} (aviso: luz ambiente muy alta)`
        : `Luz del salón calibrada: umbral guardado en ${adaptado.config.umbral_luz} (NVS)`
    );
  } catch (err) {
    if (err && err.status === 409) {
      showToast("Motor en movimiento: espera a que se detenga para calibrar", true);
    } else {
      showToast("No se pudo calibrar la luz en el ESP32", true);
    }
  } finally {
    calibrarInFlight = false;
    if (btn) btn.disabled = false;
  }
}

async function alternarPinSeguridad() {
  const actual = Boolean(estadoActual?.config?.pin_activo);
  try {
    const params = new URLSearchParams();
    params.append("pin_activo", actual ? "0" : "1");
    const raw = await postSeguroESP32("/api/config", params);
    if (!raw) return;
    estadoSeq++;
    const adaptado = adaptarRespuestaESP32(raw);
    actualizarUI(adaptado);
    showToast(adaptado.config.pin_activo ? "Protección con PIN activada" : "Protección con PIN desactivada");
  } catch {
    showToast("No se pudo actualizar la seguridad PIN", true);
  }
}

async function guardarConfig() {
  const duracion = parseInt(getEl("in-duracion").value, 10);
  const temp = parseFloat(getEl("in-temp").value);
  const luz = parseInt(getEl("in-luz").value, 10);
  const hum = parseFloat(getEl("in-hum").value);
  const lluvia = parseInt(getEl("in-lluvia").value, 10);

  if (Number.isNaN(duracion) || duracion < 500 || duracion > 15000) {
    showToast("La duración del motor debe estar entre 500 y 15000 ms", true);
    return;
  }
  if (Number.isNaN(temp) || temp < 15 || temp > 50) {
    showToast("El límite de calor debe estar entre 15 y 50 °C", true);
    return;
  }
  if (Number.isNaN(luz) || luz < 250 || luz > 3900) {
    showToast("El límite de luz debe estar entre 250 y 3900", true);
    return;
  }
  if (Number.isNaN(hum) || hum < 15 || hum > 95) {
    showToast("El límite de humedad debe estar entre 15 y 95%", true);
    return;
  }
  if (Number.isNaN(lluvia) || lluvia < 200 || lluvia > 3850) {
    showToast("La sensibilidad a la lluvia debe estar entre 200 y 3850", true);
    return;
  }

  try {
    const params = new URLSearchParams();
    params.append("umbral_luz", luz);
    params.append("umbral_lluvia", lluvia);
    params.append("umbral_humedad", hum);
    params.append("umbral_temp", temp);
    params.append("duracion_recorrido", duracion);

    const raw = await postSeguroESP32("/api/config", params);
    if (!raw) return;
    fallosConsecutivos = 0;

    historialSesion.eventos.push({
      timestamp: ahoraTexto(),
      tipo: "CONFIG",
      titulo: "Umbrales guardados en memoria NVS",
      detalle: `Luz >= ${luz}, Lluvia < ${lluvia}, Hum >= ${hum}%, Calor >= ${temp}°C, Motor ${duracion} ms`,
      toldo: estadoActual?.actuadores?.toldo || "EN_REPOSO",
      modo: estadoActual?.modo_automatico ? "AUTO" : "MANUAL"
    });
    printReportDirty = true;
    guardarHistorialSesion();

    estadoSeq++;
    const adaptado = adaptarRespuestaESP32(raw);
    actualizarUI(adaptado);
    programarSiguientePoll(adaptado.actuadores.motor_moviendo ? 140 : 300);
    if (tabActiva === "reportes") cargarReportes(false);
    showToast("Parámetros guardados en memoria NVS del ESP32");
  } catch {
    showToast("No se pudieron guardar los ajustes en el ESP32", true);
  }
}

// ---------------- REPORTES LOCALES DE SESIÓN (INTEGRACIÓN TEMPORAL REAL) ----------------
function construirDatosReportes() {
  const muestras = historialSesion.muestras;
  const total = muestras.length;
  const minTot = Math.max(0.1, historialSesion.segTotales / 60 || (Date.now() - historialSesion.inicioMs) / 60000);
  const pctExt = historialSesion.segTotales > 0
    ? (historialSesion.segCubierto / historialSesion.segTotales) * 100
    : 0;
  const minCub = historialSesion.segCubierto / 60;

  const temps = muestras.map((m) => m.temperatura);
  const hums = muestras.map((m) => m.humedad);
  const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;

  const sumLed = (historialSesion.segPorLed.VERDE || 0)
    + (historialSesion.segPorLed.AMBAR || 0)
    + (historialSesion.segPorLed.ROJO || 0)
    + (historialSesion.segPorLed.AZUL || 0);
  const distLed = sumLed > 0 ? {
    VERDE: ((historialSesion.segPorLed.VERDE || 0) / sumLed) * 100,
    AMBAR: ((historialSesion.segPorLed.AMBAR || 0) / sumLed) * 100,
    ROJO: ((historialSesion.segPorLed.ROJO || 0) / sumLed) * 100,
    AZUL: ((historialSesion.segPorLed.AZUL || 0) / sumLed) * 100
  } : { VERDE: 0, AMBAR: 0, ROJO: 0, AZUL: 0 };

  return {
    resumen: {
      periodo_label: "Sesión en vivo (ESP32)",
      total_muestras: total,
      tiempo_total_min: minTot,
      tiempo_cubierto_min: minCub,
      porcentaje_extendido: pctExt,
      alertas_lluvia: historialSesion.lluviaCount,
      activaciones_extender: historialSesion.extCount,
      activaciones_retraer: historialSesion.retCount,
      temp_promedio: avg(temps),
      temp_min: temps.length ? Math.min(...temps) : 0,
      temp_max: temps.length ? Math.max(...temps) : 0,
      humedad_promedio: avg(hums) || 45,
      distribucion_led_pct: distLed
    },
    muestras,
    eventos: historialSesion.eventos,
    config_actual: estadoActual?.config || {}
  };
}

function cargarReportes(notificar = false) {
  const data = construirDatosReportes();
  reportesActuales = data;
  renderizarReportes(data);
  if (notificar) showToast("Reportes actualizados");
}

function actualizarContadoresFiltros(eventos, muestras) {
  const conteosEv = { TODOS: eventos.length, TOLDO: 0, LLUVIA: 0, CLIMA: 0, CONTROL: 0, CONFIG: 0 };
  for (const ev of eventos) {
    if (Object.prototype.hasOwnProperty.call(conteosEv, ev.tipo)) {
      conteosEv[ev.tipo] += 1;
    }
  }
  for (const [clave, total] of Object.entries(conteosEv)) {
    const badge = getEl(`cnt-ev-${clave}`);
    if (badge) badge.textContent = String(total);
  }

  let conLluvia = 0;
  let extendido = 0;
  let soloCambios = 0;
  for (const m of muestras) {
    if (m.lluvia) conLluvia += 1;
    if (m.toldo === "EXTENDIDO") extendido += 1;
    if (!String(m.motivo_registro || "").toLowerCase().includes("control periódica")) soloCambios += 1;
  }
  const mapaM = { TODAS: muestras.length, LLUVIA: conLluvia, EXTENDIDO: extendido, CAMBIOS: soloCambios };
  for (const [clave, total] of Object.entries(mapaM)) {
    const badge = getEl(`cnt-m-${clave}`);
    if (badge) badge.textContent = String(total);
  }
}

function renderizarReportes(data) {
  const r = data.resumen;
  const muestras = data.muestras;
  const eventos = data.eventos;

  const tCub = r.tiempo_cubierto_min.toFixed(1);
  const tTot = r.tiempo_total_min.toFixed(1);

  getEl("rep-period-subtitle").textContent =
    `Sesión en vivo — ${r.total_muestras} lecturas relevantes (${tTot} min reales monitoreados).`;

  const elSaved = getEl("policy-saved");
  if (elSaved) elSaved.textContent = `${eventos.length} sucesos registrados`;

  getEl("kpi-pct-ext").textContent = `${r.porcentaje_extendido.toFixed(0)}%`;
  getEl("kpi-tiempo-desc").textContent = `Cubrió el área ${tCub} min de ${tTot} min monitoreados.`;

  getEl("kpi-lluvias").textContent = r.alertas_lluvia;
  getEl("kpi-lluvias-desc").textContent = `Ocasiones en que la lluvia activó el toldo.`;

  const ext = r.activaciones_extender;
  const ret = r.activaciones_retraer;
  getEl("kpi-movs").textContent = ext + ret;
  getEl("kpi-movs-det").textContent = `${ext} veces extendido y ${ret} veces recogido.`;

  getEl("kpi-temp-avg").textContent = r.total_muestras ? `${r.temp_promedio.toFixed(1)} °C` : "-- °C";
  getEl("kpi-temp-range").textContent = r.total_muestras
    ? `Mínima ${r.temp_min.toFixed(1)} °C · Máxima ${r.temp_max.toFixed(1)} °C.`
    : `Sin lecturas aún.`;

  actualizarContadoresFiltros(eventos, muestras);
  renderizarTablaEventos(eventos);
  renderizarTablaMuestras(muestras);
  dibujarGraficaSeries(muestras);
}

function renderizarReporteImpresion(data) {
  const r = data.resumen;
  const cfg = data.config_actual;
  const eventos = data.eventos;
  const muestras = data.muestras;

  const setTxt = (id, txt) => { const el = getEl(id); if (el) el.textContent = txt; };
  setTxt("print-fecha", new Date().toLocaleString("es-MX"));
  setTxt("print-periodo-desc", `Periodo consultado: ${r.periodo_label}`);
  setTxt("print-total-reg", `${r.total_muestras} lecturas · ${eventos.length} sucesos`);

  setTxt("pr-kpi-prot", `${r.porcentaje_extendido.toFixed(0)}%`);
  setTxt("pr-kpi-prot-note", `${r.tiempo_cubierto_min.toFixed(1)} min de ${r.tiempo_total_min.toFixed(1)} min`);
  setTxt("pr-kpi-rain", String(r.alertas_lluvia));
  setTxt("pr-kpi-movs", String(r.activaciones_extender + r.activaciones_retraer));
  setTxt("pr-kpi-movs-note", `${r.activaciones_extender} extendido · ${r.activaciones_retraer} recogido`);
  setTxt("pr-kpi-climate", r.total_muestras ? `${r.temp_promedio.toFixed(1)} °C` : "-- °C");
  setTxt("pr-kpi-climate-note", r.total_muestras ? `Humedad promedio: ${r.humedad_promedio.toFixed(0)}%` : "Sin mediciones");

  const ul = getEl("print-summary-bullets");
  if (ul) {
    const ambienteTxt = r.total_muestras
      ? `clima ${describirTemperatura(r.temp_promedio)}, temperatura promedio de <strong>${r.temp_promedio.toFixed(1)} °C</strong> y humedad de <strong>${r.humedad_promedio.toFixed(0)}%</strong>.`
      : `sin lecturas suficientes aún en esta sesión.`;
    ul.innerHTML = `
      <li><strong>Protección:</strong> el toldo cubrió el área durante <strong>${r.tiempo_cubierto_min.toFixed(1)} minutos</strong> (${r.porcentaje_extendido.toFixed(0)}%).</li>
      <li><strong>Lluvia:</strong> se detectaron <strong>${r.alertas_lluvia} episodios de lluvia</strong> en la sesión.</li>
      <li><strong>Ambiente:</strong> ${ambienteTxt}</li>
    `;
  }

  const distLed = r.distribucion_led_pct;
  const climateBody = getEl("print-climate-tbody");
  if (climateBody) {
    const rows = [
      { dot: "pr-dot-green", barColor: "#246b47", label: "Toldo recogido al sol (foco verde)", pct: distLed.VERDE || 0, meaning: "Iluminación favorable para secado al aire libre." },
      { dot: "pr-dot-amber", barColor: "#d97706", label: "Protección térmica solar (foco ámbar)", pct: distLed.AMBAR || 0, meaning: "Sombra desplegada en perfil Confort térmico por calor solar." },
      { dot: "pr-dot-red", barColor: "#b43a2f", label: "Resguardo / control manual / paro (foco rojo)", pct: distLed.ROJO || 0, meaning: "Resguardo nocturno, cierre manual o paro de emergencia." },
      { dot: "pr-dot-blue", barColor: "#24578a", label: "Protección lluvia o humedad (foco azul)", pct: distLed.AZUL || 0, meaning: "Cierre preventivo inmediato por agua o humedad alta." }
    ];
    climateBody.innerHTML = rows.map((row) => `
      <tr>
        <td><span class="pr-dot ${row.dot}"></span>${row.label}</td>
        <td><strong>${row.pct.toFixed(0)}%</strong> <span class="pr-bar-track"><span class="pr-bar-fill" style="width:${row.pct}%;background:${row.barColor};"></span></span></td>
        <td>${row.meaning}</td>
      </tr>
    `).join("");
  }

  setTxt("print-rules-text", `Perfil: ${cfg.perfil_auto ?? "SECADO"} · Luz: ${cfg.umbral_luz ?? 2000} · Lluvia: < ${cfg.umbral_lluvia ?? 2500} · Humedad: ${cfg.umbral_humedad ?? 60}% · Calor: ${cfg.umbral_temp ?? 30}°C · Motor: ${cfg.duracion_recorrido ?? 2000} ms.`);

  const prEventsTbody = getEl("print-events-tbody");
  if (prEventsTbody) {
    const lista = eventos.length ? eventos : muestras.map((m) => ({
      timestamp: m.timestamp,
      titulo: m.motivo_registro,
      detalle: `Temp ${m.temperatura.toFixed(1)}°C, Hum ${m.humedad.toFixed(0)}%, Luz ${m.luz}`,
      toldo: m.toldo,
      modo: m.modo
    }));
    prEventsTbody.innerHTML = lista.length
      ? [...lista].reverse().slice(0, 25).map((ev) => `
          <tr>
            <td>${escapeHtml(ev.timestamp)}</td>
            <td><strong>${escapeHtml(ev.titulo)}</strong></td>
            <td>${escapeHtml(ev.detalle)}</td>
            <td>${escapeHtml(traducir(ev.toldo))} (${escapeHtml(traducir(ev.modo))})</td>
          </tr>
        `).join("")
      : '<tr><td colspan="4">No hay eventos registrados aún.</td></tr>';
  }
  printReportDirty = false;
}

function renderizarTablaEventos(eventos) {
  const tbody = getEl("tbody-eventos");
  if (!tbody) return;
  const filtrados = filtroEventos === "TODOS"
    ? eventos
    : eventos.filter((ev) => ev.tipo === filtroEventos);

  if (!filtrados.length) {
    const msg = eventos.length
      ? "No hay sucesos de esta categoría en la sesión."
      : "No hay sucesos registrados en esta sesión.";
    tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">${msg}</td></tr>`;
    return;
  }

  const labels = {
    LLUVIA: ["Lluvia", "cat-lluvia"],
    TOLDO: ["Toldo", "cat-toldo"],
    CLIMA: ["Clima", "cat-clima"],
    CONTROL: ["Control", "cat-control"],
    CONFIG: ["Ajustes", "cat-config"]
  };
  tbody.innerHTML = [...filtrados].reverse().slice(0, 80).map((ev) => {
    const [lbl, cls] = labels[ev.tipo] || [ev.tipo, "cat-sistema"];
    return `
      <tr>
        <td>${escapeHtml(ev.timestamp)}</td>
        <td><span class="${cls}">${escapeHtml(lbl)}</span></td>
        <td><strong>${escapeHtml(ev.titulo)}</strong></td>
        <td>${escapeHtml(ev.detalle)}</td>
        <td>${escapeHtml(traducir(ev.toldo))}</td>
        <td>${escapeHtml(traducir(ev.modo))}</td>
      </tr>
    `;
  }).join("");
}

function renderizarTablaMuestras(muestras) {
  const tbody = getEl("tbody-muestras");
  if (!tbody) return;
  let filtradas = muestras;
  if (filtroMuestras === "LLUVIA") {
    filtradas = muestras.filter((m) => Boolean(m.lluvia));
  } else if (filtroMuestras === "EXTENDIDO") {
    filtradas = muestras.filter((m) => m.toldo === "EXTENDIDO");
  } else if (filtroMuestras === "CAMBIOS") {
    filtradas = muestras.filter((m) => !String(m.motivo_registro || "").toLowerCase().includes("control periódica"));
  }

  if (!filtradas.length) {
    const msg = muestras.length
      ? "No hay lecturas que coincidan con este filtro."
      : "No hay lecturas registradas aún.";
    tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">${msg}</td></tr>`;
    return;
  }
  tbody.innerHTML = [...filtradas].reverse().slice(0, 80).map((m) => `
    <tr>
      <td>${escapeHtml(m.timestamp)}</td>
      <td>${escapeHtml(m.motivo_registro)}</td>
      <td>${Number(m.temperatura).toFixed(1)} °C</td>
      <td>${Number(m.humedad).toFixed(0)}%</td>
      <td>${m.luz}</td>
      <td>${m.lluvia ? '<span class="cat-lluvia">Lloviendo</span>' : '<span class="cat-sistema">Sin lluvia</span>'}</td>
      <td><strong>${escapeHtml(traducir(m.toldo))}</strong></td>
      <td>${escapeHtml(traducir(m.modo))}</td>
    </tr>
  `).join("");
}

function dibujarGraficaSeries(muestras) {
  const canvas = getEl("chart-timeseries");
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = rect.width, h = rect.height;
  const pad = { top: 20, right: 56, bottom: 26, left: 46 };
  const plotW = w - pad.left - pad.right, plotH = h - pad.top - pad.bottom;

  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  const gridColor = isDark ? "rgba(255,255,255,0.08)" : "rgba(29,28,25,0.08)";
  const textColor = isDark ? "#a5a39b" : "#757067";
  const axisFont = modoProyector ? "600 13px 'Segoe UI', sans-serif" : "600 11px 'Segoe UI', sans-serif";

  ctx.clearRect(0, 0, w, h);

  if (!muestras || muestras.length < 2) {
    ctx.fillStyle = textColor;
    ctx.font = modoProyector ? "600 14px 'Segoe UI', sans-serif" : "600 13px 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Esperando al menos 2 lecturas del ESP32 para graficar...", w / 2, h / 2);
    chartHoverPoints = [];
    return;
  }

  const pts = muestras.slice(-60);
  const maxTemp = 50, maxLuz = 4095;
  const xAt = (i) => pad.left + (i / (pts.length - 1)) * plotW;
  const yTemp = (v) => pad.top + plotH - (Math.max(0, Math.min(maxTemp, v)) / maxTemp) * plotH;
  const yLuz = (v) => pad.top + plotH - (Math.max(0, Math.min(maxLuz, v)) / maxLuz) * plotH;
  const yHum = (v) => pad.top + plotH - (Math.max(0, Math.min(100, v)) / 100) * plotH;

  // Franjas de lluvia (azul) y cinta superior de toldo extendido (morado)
  const stepW = plotW / Math.max(1, pts.length - 1);
  pts.forEach((m, i) => {
    const cx = xAt(i);
    if (m.lluvia) {
      ctx.fillStyle = isDark ? "rgba(94, 155, 214, 0.18)" : "rgba(36, 87, 138, 0.13)";
      ctx.fillRect(cx - stepW * 0.5, pad.top, stepW, plotH);
    }
    if (m.toldo === "EXTENDIDO") {
      ctx.fillStyle = isDark ? "#8b5cf6" : "#6d28d9";
      ctx.fillRect(cx - stepW * 0.45, pad.top - 10, Math.max(4, stepW * 0.9), 5);
    }
  });

  // Cuadrícula y ejes (izquierda: Temp °C, derecha: Luz ADC)
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.font = axisFont;
  for (let i = 0; i <= 4; i++) {
    const y = pad.top + (plotH / 4) * i;
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(w - pad.right, y); ctx.stroke();
    ctx.fillStyle = isDark ? "#de6458" : "#b43a2f"; ctx.textAlign = "right";
    ctx.fillText(`${Math.round(maxTemp - (maxTemp / 4) * i)}°`, pad.left - 7, y + 4);
    ctx.fillStyle = isDark ? "#f59e0b" : "#d97706"; ctx.textAlign = "left";
    ctx.fillText(`${Math.round(maxLuz - (maxLuz / 4) * i)}`, w - pad.right + 7, y + 4);
  }

  // Mini-escala discreta de Humedad (0%, 50%, 100%) en verde
  ctx.save();
  ctx.font = modoProyector ? "600 12px 'Segoe UI', sans-serif" : "600 10px 'Segoe UI', sans-serif";
  ctx.fillStyle = isDark ? "rgba(77, 166, 117, 0.85)" : "rgba(36, 107, 71, 0.82)";
  ctx.textAlign = "left";
  [100, 50, 0].forEach((hv) => {
    const yh = yHum(hv);
    const yOff = hv === 100 ? 10 : (hv === 0 ? -3 : 3);
    ctx.fillText(`${hv}%`, pad.left + 4, yh + yOff);
  });
  ctx.restore();

  // Humedad (verde punteada, escala 0–100%)
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = isDark ? "#3ba36b" : "#246b47";
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  pts.forEach((m, i) => { const x = xAt(i), y = yHum(m.humedad); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();
  ctx.restore();

  // Luz solar (ámbar dorado coherente con leyenda y vista Inicio)
  ctx.strokeStyle = isDark ? "#f59e0b" : "#d97706";
  ctx.lineWidth = 2;
  ctx.beginPath();
  pts.forEach((m, i) => { const x = xAt(i), y = yLuz(m.luz); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  // Temperatura (terracota)
  ctx.strokeStyle = isDark ? "#de6458" : "#b43a2f";
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  pts.forEach((m, i) => { const x = xAt(i), y = yTemp(m.temperatura); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  ctx.font = axisFont;
  ctx.fillStyle = textColor; ctx.textAlign = "center";
  [0, Math.floor(pts.length / 2), pts.length - 1].forEach((idx) => {
    const ts = (pts[idx].timestamp || "").split(" ")[1] || pts[idx].timestamp || "";
    ctx.fillText(ts, xAt(idx), h - 6);
  });

  chartHoverPoints = pts.map((m, i) => ({ x: xAt(i), y: yTemp(m.temperatura), data: m }));
}

function descargarCSV() {
  const filas = ["Fecha_Hora,Motivo,Temperatura_C,Humedad_Pct,Luz_LDR,Lluvia,Estado_Toldo,Modo"];
  historialSesion.muestras.forEach((m) => {
    const mot = String(m.motivo_registro || "").replaceAll('"', '""');
    filas.push(`"${m.timestamp}","${mot}",${m.temperatura},${m.humedad},${m.luz},${m.lluvia ? 1 : 0},${m.toldo},${m.modo}`);
  });
  // BOM UTF-8 (\uFEFF) para que Excel en Windows respete acentos y °C
  const blob = new Blob(["\uFEFF" + filas.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "reporte_toldo_esp32.csv";
  a.click();
}

function imprimirReporte() {
  if (!reportesActuales) reportesActuales = construirDatosReportes();
  if (printReportDirty) renderizarReporteImpresion(reportesActuales);
  setTimeout(() => window.print(), 80);
}

function reiniciarReportes() {
  if (!confirm("¿Deseas limpiar el historial de esta sesión?")) return;
  historialSesion = crearHistorialVacio();
  sessionStorage.removeItem(SESSION_KEY);
  printReportDirty = true;
  cargarReportes(false);
  showToast("Historial de sesión reiniciado");
}

function alternarModoProyector() {
  modoProyector = !modoProyector;
  document.body.classList.toggle("mode-projector", modoProyector);
  const btn = getEl("btn-projector");
  if (btn) btn.classList.toggle("is-on", modoProyector);
  if (escenaToldo) escenaToldo.setEstado({ projectorMode: modoProyector });
  if (tabActiva === "reportes" && reportesActuales) {
    dibujarGraficaSeries(reportesActuales.muestras || []);
  }
  showToast(modoProyector ? "Modo proyector activado (alta legibilidad)" : "Modo normal restaurado");
}

// ---------------- EVENTOS ----------------
function bindEvents() {
  getEl("btn-theme").addEventListener("click", () => {
    const html = document.documentElement;
    const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
    html.setAttribute("data-theme", next);
    getEl("theme-label").textContent = next === "dark" ? "Modo claro" : "Modo oscuro";
    if (tabActiva === "reportes" && reportesActuales) {
      dibujarGraficaSeries(reportesActuales.muestras || []);
    }
  });

  const btnProj = getEl("btn-projector");
  if (btnProj) btnProj.addEventListener("click", alternarModoProyector);

  // Micro-modal PIN (Confirmar / Cancelar / Enter / Escape)
  const pinModal = getEl("pin-modal");
  const pinInput = getEl("pin-modal-input");
  const btnPinOk = getEl("btn-pin-confirm");
  const btnPinCancel = getEl("btn-pin-cancel");
  if (btnPinOk) btnPinOk.addEventListener("click", () => cerrarPinModal(pinInput ? pinInput.value.trim() : ""));
  if (btnPinCancel) btnPinCancel.addEventListener("click", () => cerrarPinModal(null));
  if (pinModal) {
    pinModal.addEventListener("click", (e) => {
      if (e.target === pinModal) cerrarPinModal(null);
    });
  }
  if (pinInput) {
    pinInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        cerrarPinModal(pinInput.value.trim());
      } else if (e.key === "Escape") {
        e.preventDefault();
        cerrarPinModal(null);
      }
    });
  }

  document.addEventListener("keydown", (e) => {
    if (pinModalResolver) {
      if (e.key === "Escape") cerrarPinModal(null);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "p" || e.key === "P") alternarModoProyector();
  });

  // Marca de edición local para gracia de 2 s en espejado de inputs
  ["in-duracion", "in-temp", "in-luz", "in-hum", "in-lluvia"].forEach((id) => {
    const el = getEl(id);
    if (!el) return;
    el.addEventListener("input", () => { ultimoEditInputMs[id] = Date.now(); });
    el.addEventListener("change", () => { ultimoEditInputMs[id] = Date.now(); });
  });

  document.querySelectorAll(".nav-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      tabActiva = tab.dataset.tab;
      document.querySelectorAll(".nav-tab").forEach((t) => {
        t.classList.toggle("active", t === tab);
        t.setAttribute("aria-selected", String(t === tab));
      });
      document.querySelectorAll(".tab-content").forEach((c) => {
        c.classList.toggle("active", c.id === `tab-${tabActiva}`);
      });
      if (tabActiva === "reportes") {
        if (escenaToldo && typeof escenaToldo.pause === "function") escenaToldo.pause();
        cargarReportes(false);
      } else {
        if (escenaToldo && typeof escenaToldo.resume === "function") escenaToldo.resume();
        consultarEstado();
      }
    });
  });

  document.querySelectorAll(".subtab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.subtab;
      document.querySelectorAll(".subtab-btn").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", String(active));
      });
      document.querySelectorAll(".subtab-pane").forEach((p) => {
        p.classList.toggle("active", p.dataset.pane === target);
      });
    });
  });

  document.querySelectorAll(".prof-chip[data-perfil]").forEach((btn) => {
    btn.addEventListener("click", () => cambiarPerfil(btn.dataset.perfil));
  });

  getEl("btn-extender").addEventListener("click", () => enviarControl("EXTENDER"));
  getEl("btn-retraer").addEventListener("click", () => enviarControl("RETRAER"));
  getEl("btn-auto").addEventListener("click", () => enviarControl("AUTO"));
  const btnParo = getEl("btn-paro");
  if (btnParo) btnParo.addEventListener("click", paroEmergencia);

  const btnCal = getEl("btn-calibrar-luz");
  if (btnCal) btnCal.addEventListener("click", calibrarLuzSalon);

  const btnPin = getEl("btn-toggle-pin");
  if (btnPin) btnPin.addEventListener("click", alternarPinSeguridad);

  document.querySelectorAll(".preset-link[data-lluvia]").forEach((btn) => {
    btn.addEventListener("click", () => {
      getEl("in-lluvia").value = btn.dataset.lluvia;
      ultimoEditInputMs["in-lluvia"] = Date.now();
      showToast(`Sensibilidad ajustada a ${btn.dataset.lluvia}. Pulsa Guardar en memoria (NVS).`);
    });
  });

  getEl("btn-guardar-config").addEventListener("click", guardarConfig);
  getEl("btn-export-csv").addEventListener("click", descargarCSV);
  getEl("btn-print-rep").addEventListener("click", imprimirReporte);
  getEl("btn-reset-rep").addEventListener("click", reiniciarReportes);

  window.addEventListener("beforeprint", () => {
    if (!reportesActuales) reportesActuales = construirDatosReportes();
    if (printReportDirty) renderizarReporteImpresion(reportesActuales);
  });

  window.addEventListener("resize", () => {
    if (tabActiva === "reportes" && reportesActuales) {
      dibujarGraficaSeries(reportesActuales.muestras || []);
    }
  });

  document.querySelectorAll("#table-view-switch .period-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      vistaTabla = btn.dataset.tview;
      document.querySelectorAll("#table-view-switch .period-btn").forEach((b) => b.classList.toggle("active", b === btn));
      getEl("wrap-eventos").classList.toggle("hidden", vistaTabla !== "eventos");
      getEl("wrap-muestras").classList.toggle("hidden", vistaTabla !== "muestras");
      getEl("filter-bar-eventos").classList.toggle("hidden", vistaTabla !== "eventos");
      getEl("filter-bar-muestras").classList.toggle("hidden", vistaTabla !== "muestras");
    });
  });

  document.querySelectorAll("#filter-bar-eventos .filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      filtroEventos = chip.dataset.evfilter || "TODOS";
      document.querySelectorAll("#filter-bar-eventos .filter-chip").forEach((c) => c.classList.toggle("active", c === chip));
      renderizarTablaEventos(historialSesion.eventos);
    });
  });

  document.querySelectorAll("#filter-bar-muestras .filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      filtroMuestras = chip.dataset.mfilter || "TODAS";
      document.querySelectorAll("#filter-bar-muestras .filter-chip").forEach((c) => c.classList.toggle("active", c === chip));
      renderizarTablaMuestras(historialSesion.muestras);
    });
  });

  const chartCanvas = getEl("chart-timeseries");
  const tooltip = getEl("chart-tooltip");
  const mostrarTooltipEnX = (clientX) => {
    if (!chartHoverPoints.length) return;
    const rect = chartCanvas.getBoundingClientRect();
    const mx = clientX - rect.left;
    let closest = chartHoverPoints[0];
    let minD = Math.abs(mx - closest.x);
    for (const p of chartHoverPoints) {
      const d = Math.abs(mx - p.x);
      if (d < minD) { minD = d; closest = p; }
    }
    if (minD > 32) { tooltip.classList.add("hidden"); return; }
    const m = closest.data;
    tooltip.innerHTML = `<strong>${escapeHtml(m.timestamp)}</strong><br>Temp: ${Number(m.temperatura).toFixed(1)} °C · Hum: ${Number(m.humedad).toFixed(0)}% · Luz: ${m.luz}<br>Toldo: ${escapeHtml(traducir(m.toldo))}${m.lluvia ? " · Lluvia" : ""}`;
    tooltip.classList.remove("hidden");
    const tipW = tooltip.offsetWidth || 190;
    const tipH = tooltip.offsetHeight || 52;
    const maxLeft = Math.max(4, rect.width - tipW - 4);
    const idealLeft = closest.x + 10 > maxLeft ? closest.x - tipW - 10 : closest.x + 10;
    tooltip.style.left = `${Math.max(4, Math.min(maxLeft, idealLeft))}px`;
    tooltip.style.top = `${Math.max(4, Math.min(rect.height - tipH - 4, closest.y - tipH - 6))}px`;
  };
  chartCanvas.addEventListener("mousemove", (e) => mostrarTooltipEnX(e.clientX));
  chartCanvas.addEventListener("click", (e) => mostrarTooltipEnX(e.clientX));
  chartCanvas.addEventListener("touchstart", (e) => {
    if (e.touches && e.touches[0]) mostrarTooltipEnX(e.touches[0].clientX);
  }, { passive: true });
  chartCanvas.addEventListener("touchmove", (e) => {
    if (e.touches && e.touches[0]) mostrarTooltipEnX(e.touches[0].clientX);
  }, { passive: true });
  chartCanvas.addEventListener("mouseleave", () => tooltip.classList.add("hidden"));
}

document.addEventListener("DOMContentLoaded", () => {
  cargarHistorialSesion();
  const canvas = getEl("escena-toldo");
  if (canvas && window.EscenaToldo) {
    escenaToldo = new window.EscenaToldo(canvas, {
      onProgressVisual: sincronizarProgresoVisual
    });
  }
  bindEvents();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (pollTimerId) clearTimeout(pollTimerId);
    } else {
      consultarEstado();
    }
  });
  consultarEstado();
  setInterval(() => {
    if (tabActiva === "reportes" && !document.hidden) cargarReportes(false);
  }, 5000);
});
