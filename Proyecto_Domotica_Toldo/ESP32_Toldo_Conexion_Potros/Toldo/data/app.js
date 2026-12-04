/* ==========================================================================
   Control de Toldo — Servidor Web ESP32 (LittleFS)
   Compatible 100% con Toldo.ino (GET /api/estado y POST /api/config)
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

// Bitácora inteligente en memoria de la sesión en vivo del ESP32
const historialSesion = {
  inicioMs: Date.now(),
  muestras: [],
  eventos: [],
  ultimoEstadoToldo: null,
  ultimaLluvia: null,
  ultimoModo: null,
  ultimaMuestraClima: null,
  extCount: 0,
  retCount: 0,
  lluviaCount: 0,
  conteoNodos: { SISTEMA_ESTABLE: 0, CONFORT_SOLAR: 0, PROTECCION_LLUVIA: 0 },
  muestrasCubierto: 0
};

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

function calcularIntensidadLluvia(lluviaRaw, umbralLluvia) {
  if (lluviaRaw >= umbralLluvia) return 0;
  if (lluviaRaw <= 1500) return 3; // Lluvia fuerte
  if (lluviaRaw <= 2800) return 2; // Llovizna
  return 1; // 1 gota
}

// ---------------- ADAPTADOR JSON DEL ESP32 AL MODELO DE LA INTERFAZ ----------------
function adaptarRespuestaESP32(raw) {
  const s = raw.sensores || {};
  const a = raw.actuadores || {};
  const c = raw.config || {};

  const luz = Number(s.luz ?? 0);
  const lluviaRaw = Number(s.lluvia ?? 4095);
  const hum = Number(s.humedad ?? 45.0);
  const temp = Number(s.temperatura ?? 25.0);

  const uLuz = Number(c.umbral_luz ?? 2000);
  const uLluvia = Number(c.umbral_lluvia ?? 2500);
  const uHum = Number(c.umbral_humedad ?? 60.0);
  const durRecorrido = Number(c.duracion_recorrido ?? 2000);

  const hayLluvia = lluviaRaw < uLluvia;
  const intensidadLluvia = calcularIntensidadLluvia(lluviaRaw, uLluvia);

  // En la maqueta física (Toldo.ino):
  // ABIERTO = toldo retraído dejando entrar sol; CERRADO = toldo extendido protegiendo
  const estadoRaw = String(a.estado_toldo || "CERRADO").toUpperCase();
  const motivoRaw = String(a.motivo || "OSCURIDAD").toUpperCase();
  const modoRaw = String(a.modo || "AUTO").toUpperCase();

  const esExtendidaVisual = (estadoRaw === "CERRADO" || estadoRaw === "CERRANDO");
  const moviendo = (estadoRaw === "ABRIENDO" || estadoRaw === "CERRANDO");

  let nodo = "SISTEMA_ESTABLE";
  if (motivoRaw === "LLUVIA_HUMEDAD" || hayLluvia || hum >= uHum) {
    nodo = "PROTECCION_LLUVIA";
  } else if (motivoRaw === "LUZ" || luz >= uLuz) {
    nodo = "CONFORT_SOLAR";
  }

  let motivoTexto = "Sistema en monitoreo";
  if (motivoRaw === "LLUVIA_HUMEDAD") motivoTexto = "Protección activa por lluvia o humedad alta";
  else if (motivoRaw === "LUZ") motivoTexto = "Iluminación solar detectada";
  else if (motivoRaw === "OSCURIDAD") motivoTexto = "Nivel de luz bajo / toldo en resguardo";
  else if (motivoRaw === "MANUAL") motivoTexto = "Accionado manualmente por el usuario";

  return {
    fecha_hora: raw.fecha_hora || ahoraTexto(),
    nodo,
    motivo: motivoTexto,
    motivo_raw: motivoRaw,
    modo_automatico: modoRaw === "AUTO",
    fuente: { modo: "ESP32_REAL", conectado: true },
    sensores: {
      luz,
      temperatura: temp,
      humedad: hum,
      lluvia: hayLluvia,
      lluvia_raw: lluviaRaw,
      intensidad_lluvia: intensidadLluvia
    },
    actuadores: {
      toldo: esExtendidaVisual ? "EXTENDIDO" : "EN_REPOSO",
      estado_raw: estadoRaw,
      motor_moviendo: moviendo,
      direccion_motor: estadoRaw === "CERRANDO" ? "EXTENDIENDO" : (estadoRaw === "ABRIENDO" ? "RECOGIENDO" : "DETENIDO"),
      progreso_toldo: esExtendidaVisual ? 100 : 0,
      velocidad_motor: 50
    },
    config: {
      umbral_luz: uLuz,
      umbral_lluvia: uLluvia,
      umbral_humedad: uHum,
      duracion_recorrido: durRecorrido,
      ip_pc: c.ip_pc || ""
    }
  };
}

function registrarTelemetriaLocal(data) {
  const ts = ahoraTexto();
  const toldo = data.actuadores.toldo;
  const lluvia = data.sensores.lluvia;
  const modo = data.modo_automatico ? "AUTO" : "MANUAL";

  historialSesion.conteoNodos[data.nodo] = (historialSesion.conteoNodos[data.nodo] || 0) + 1;
  if (toldo === "EXTENDIDO") historialSesion.muestrasCubierto++;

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

  // Cambio significativo de clima o lectura periódica cada 15s para gráficas suaves
  const ult = historialSesion.ultimaMuestraClima;
  const ahoraMs = Date.now();
  const deltaTemp = ult ? Math.abs(data.sensores.temperatura - ult.temperatura) : 99;
  const deltaLuz = ult ? Math.abs(data.sensores.luz - ult.luz) : 9999;
  const deltaHum = ult ? Math.abs(data.sensores.humedad - ult.humedad) : 99;
  const cambioClima = ult && (deltaTemp >= 1.0 || deltaLuz >= 250 || deltaHum >= 5.0);

  if (cambioClima && !motivoCambio) {
    const diffs = [];
    if (deltaTemp >= 1.0) diffs.push(`temp ${(data.sensores.temperatura - ult.temperatura) >= 0 ? "+" : ""}${(data.sensores.temperatura - ult.temperatura).toFixed(1)} °C`);
    if (deltaLuz >= 250) diffs.push(`luz ${(data.sensores.luz - ult.luz) >= 0 ? "+" : ""}${Math.round(data.sensores.luz - ult.luz)}`);
    if (deltaHum >= 5.0) diffs.push(`humedad ${(data.sensores.humedad - ult.humedad) >= 0 ? "+" : ""}${Math.round(data.sensores.humedad - ult.humedad)}%`);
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

  const luz = sensores.luz;
  const temp = sensores.temperatura;
  const hum = sensores.humedad;
  const lluvia = sensores.lluvia;
  const intensidadLluvia = sensores.intensidad_lluvia;
  const uLuz = config.umbral_luz;
  const uHum = config.umbral_humedad;
  const uLluvia = config.umbral_lluvia;
  const extendido = actuadores.toldo === "EXTENDIDO";
  const moviendo = actuadores.motor_moviendo;
  const progreso = actuadores.progreso_toldo;

  if (escenaToldo) {
    escenaToldo.setEstado({
      progreso,
      luz,
      temperatura: temp,
      umbralLuz: uLuz,
      umbralTemp: 30,
      lluvia,
      intensidadLluvia,
      motorMoviendo: moviendo,
      direccionMotor: actuadores.direccion_motor,
      velocidadMotor: actuadores.velocidad_motor,
      nodo: data.nodo,
    });
  } else {
    sincronizarProgresoVisual(progreso);
  }

  const connInd = getEl("conn-indicator");
  const connText = getEl("conn-text");
  if (connInd) connInd.classList.remove("offline");
  if (connText) connText.textContent = "ESP32 conectado";

  const dotColor = data.nodo === "PROTECCION_LLUVIA"
    ? "#24578a"
    : (data.nodo === "CONFORT_SOLAR" ? "#b43a2f" : "#246b47");

  let headline = "";
  if (moviendo) {
    headline = actuadores.direccion_motor === "EXTENDIENDO"
      ? "Extendiendo el toldo..."
      : "Recogiendo el toldo...";
  } else if (extendido && lluvia) {
    headline = "Toldo extendido: protegiendo la ropa de la lluvia";
  } else if (extendido) {
    headline = "Toldo extendido: cubriendo la ropa";
  } else {
    headline = "Toldo recogido: la ropa está al aire libre";
  }

  getEl("status-headline").textContent = headline;
  getEl("status-reason").textContent = data.motivo;
  getEl("status-dot").style.background = dotColor;

  const badgeModo = getEl("status-mode-badge");
  badgeModo.textContent = data.modo_automatico ? "Automático" : "Manual";
  badgeModo.classList.toggle("manual", !data.modo_automatico);

  const esAuto = data.modo_automatico;
  getEl("btn-extender").classList.toggle("is-active", !esAuto && extendido);
  getEl("btn-retraer").classList.toggle("is-active", !esAuto && !extendido);
  getEl("btn-auto").classList.toggle("is-active", esAuto);

  const manualNotice = getEl("manual-rules-notice");
  if (manualNotice) manualNotice.classList.toggle("hidden", esAuto);

  getEl("val-temp").textContent = `${temp.toFixed(1)} °C`;
  getEl("bar-temp").style.width = `${Math.min(100, Math.max(0, (temp / 50) * 100))}%`;
  getEl("mark-temp").style.left = "60%";

  getEl("val-luz").textContent = `${luz} / 4095`;
  getEl("bar-luz").style.width = `${Math.min(100, Math.max(0, (luz / 4095) * 100))}%`;
  getEl("mark-luz").style.left = `${Math.min(100, Math.max(0, (uLuz / 4095) * 100))}%`;

  getEl("val-hum").textContent = `${hum.toFixed(0)}%`;
  getEl("bar-hum").style.width = `${Math.min(100, Math.max(0, hum))}%`;
  getEl("mark-hum").style.left = `${Math.min(100, Math.max(0, uHum))}%`;

  const elLluvia = getEl("val-lluvia");
  if (lluvia) {
    const etiqueta = intensidadLluvia === 1 ? "1 gota" : (intensidadLluvia === 2 ? "Llovizna ahora" : "Lluvia fuerte");
    elLluvia.textContent = etiqueta;
  } else {
    elLluvia.textContent = "Sin lluvia";
  }
  elLluvia.classList.toggle("wet", lluvia);
  getEl("card-sensores").classList.toggle("alerta-lluvia", lluvia);

  const elHwLluvia = getEl("hw-lluvia-raw");
  if (elHwLluvia) elHwLluvia.textContent = `${sensores.lluvia_raw} / 4095`;
  const elHwEstado = getEl("hw-estado-raw");
  if (elHwEstado) elHwEstado.textContent = `${actuadores.estado_raw || "--"} (${data.modo_automatico ? "AUTO" : "MANUAL"})`;
  const elHwMotivo = getEl("hw-motivo-raw");
  if (elHwMotivo) elHwMotivo.textContent = `Motivo interno: ${data.motivo_raw || "--"}`;
  const elHwFecha = getEl("hw-fecha-hora");
  if (elHwFecha) elHwFecha.textContent = data.fecha_hora || ahoraTexto();
  const elHwTcp = getEl("hw-tcp-dest");
  if (elHwTcp && config.ip_pc) {
    elHwTcp.textContent = `Destino TCP 5000 (MySQL): ${config.ip_pc}`;
  }

  const ledDot = getEl("led-dot");
  const valLed = getEl("val-led");
  if (data.nodo === "PROTECCION_LLUVIA") {
    ledDot.style.background = "#2563eb";
    valLed.textContent = "Azul (lluvia o humedad)";
  } else if (extendido) {
    ledDot.style.background = "#c53030";
    valLed.textContent = "Rojo (toldo cerrado)";
  } else {
    ledDot.style.background = "#1f7a4c";
    valLed.textContent = "Verde (toldo abierto)";
  }

  getEl("val-motor-estado").textContent = moviendo
    ? (actuadores.direccion_motor === "EXTENDIENDO" ? "Extendiendo" : "Recogiendo")
    : "Detenido";

  if (primeraCarga) {
    getEl("in-duracion").value = config.duracion_recorrido;
    getEl("in-luz").value = uLuz;
    getEl("in-hum").value = uHum;
    getEl("in-lluvia").value = uLluvia;
    primeraCarga = false;
  }
}

// ---------------- PETICIONES AL ESP32 ----------------
async function consultarEstado() {
  try {
    const res = await fetch("/api/estado");
    if (!res.ok) throw new Error();
    const raw = await res.json();
    const adaptado = adaptarRespuestaESP32(raw);
    actualizarUI(adaptado);
  } catch {
    const connInd = getEl("conn-indicator");
    if (connInd) connInd.classList.add("offline");
    const connText = getEl("conn-text");
    if (connText) connText.textContent = "ESP32 sin respuesta";
  }
}

async function enviarControl(accion) {
  let comandoESP32 = "AUTO";
  if (accion === "EXTENDER") comandoESP32 = "CERRAR";
  else if (accion === "RETRAER") comandoESP32 = "ABRIR";
  else if (accion === "AUTO") comandoESP32 = "AUTO";

  try {
    const params = new URLSearchParams();
    params.append("accion", comandoESP32);

    const res = await fetch("/api/config", {
      method: "POST",
      body: params,
    });
    if (!res.ok) throw new Error();
    await consultarEstado();
    if (tabActiva === "reportes") cargarReportes(false);

    if (accion === "EXTENDER") showToast("Orden enviada: Extender toldo");
    else if (accion === "RETRAER") showToast("Orden enviada: Recoger toldo");
    else if (accion === "AUTO") showToast("Modo automático activado");
  } catch {
    showToast("No se pudo enviar la orden al ESP32", true);
  }
}

async function guardarConfig() {
  const duracion = parseInt(getEl("in-duracion").value, 10);
  const luz = parseInt(getEl("in-luz").value, 10);
  const hum = parseFloat(getEl("in-hum").value);
  const lluvia = parseInt(getEl("in-lluvia").value, 10);

  if (Number.isNaN(duracion) || duracion < 500 || duracion > 30000) {
    showToast("La duración del motor debe estar entre 500 y 30000 ms", true);
    return;
  }
  if (Number.isNaN(luz) || luz < 0 || luz > 4095) {
    showToast("El límite de luz debe estar entre 0 y 4095", true);
    return;
  }
  if (Number.isNaN(hum) || hum < 10 || hum > 100) {
    showToast("El límite de humedad debe estar entre 10 y 100%", true);
    return;
  }
  if (Number.isNaN(lluvia) || lluvia < 200 || lluvia > 4095) {
    showToast("La sensibilidad a la lluvia debe estar entre 200 y 4095", true);
    return;
  }

  try {
    const params = new URLSearchParams();
    params.append("umbral_luz", luz);
    params.append("umbral_lluvia", lluvia);
    params.append("umbral_humedad", hum);
    params.append("duracion_recorrido", duracion);

    const res = await fetch("/api/config", {
      method: "POST",
      body: params,
    });
    if (!res.ok) throw new Error();

    historialSesion.eventos.push({
      timestamp: ahoraTexto(),
      tipo: "CONFIG",
      titulo: "Umbrales actualizados en ESP32",
      detalle: `Luz >= ${luz}, Lluvia < ${lluvia}, Hum >= ${hum}%, Motor ${duracion} ms`,
      toldo: estadoActual?.actuadores?.toldo || "EN_REPOSO",
      modo: estadoActual?.modo_automatico ? "AUTO" : "MANUAL"
    });
    printReportDirty = true;

    await consultarEstado();
    if (tabActiva === "reportes") cargarReportes(false);
    showToast("Parámetros guardados en el ESP32");
  } catch {
    showToast("No se pudieron guardar los ajustes en el ESP32", true);
  }
}

// ---------------- REPORTES LOCALES DE SESIÓN ----------------
function construirDatosReportes() {
  const muestras = historialSesion.muestras;
  const total = muestras.length;
  const minTot = Math.max(0.1, (Date.now() - historialSesion.inicioMs) / 60000);
  const sumNodos =
    historialSesion.conteoNodos.SISTEMA_ESTABLE +
    historialSesion.conteoNodos.CONFORT_SOLAR +
    historialSesion.conteoNodos.PROTECCION_LLUVIA;
  const pctExt = sumNodos ? (historialSesion.muestrasCubierto / sumNodos) * 100 : 0;
  const minCub = minTot * (pctExt / 100);

  const temps = muestras.map((m) => m.temperatura);
  const hums = muestras.map((m) => m.humedad);
  const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;

  const distPct = sumNodos ? {
    SISTEMA_ESTABLE: (historialSesion.conteoNodos.SISTEMA_ESTABLE / sumNodos) * 100,
    CONFORT_SOLAR: (historialSesion.conteoNodos.CONFORT_SOLAR / sumNodos) * 100,
    PROTECCION_LLUVIA: (historialSesion.conteoNodos.PROTECCION_LLUVIA / sumNodos) * 100,
  } : { SISTEMA_ESTABLE: 0, CONFORT_SOLAR: 0, PROTECCION_LLUVIA: 0 };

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
      distribucion_nodo_pct: distPct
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
    `Sesión en vivo — ${r.total_muestras} lecturas relevantes (${tTot} min monitoreados).`;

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
    ul.innerHTML = `
      <li><strong>Protección:</strong> el toldo cubrió el área durante <strong>${r.tiempo_cubierto_min.toFixed(1)} minutos</strong> (${r.porcentaje_extendido.toFixed(0)}%).</li>
      <li><strong>Lluvia:</strong> se detectaron <strong>${r.alertas_lluvia} episodios de lluvia</strong> en la sesión.</li>
      <li><strong>Ambiente:</strong> clima ${describirTemperatura(r.temp_promedio)}, temperatura promedio de <strong>${r.temp_promedio.toFixed(1)} °C</strong> y humedad de <strong>${r.humedad_promedio.toFixed(0)}%</strong>.</li>
    `;
  }

  const distPct = r.distribucion_nodo_pct;
  const climateBody = getEl("print-climate-tbody");
  if (climateBody) {
    const rows = [
      { dot: "pr-dot-green", barColor: "#246b47", label: "Clima tranquilo (foco verde)", pct: distPct.SISTEMA_ESTABLE, meaning: "Sin lluvia ni humedad alta." },
      { dot: "pr-dot-red", barColor: "#b43a2f", label: "Sol o luz intensa (foco rojo)", pct: distPct.CONFORT_SOLAR, meaning: "Iluminación solar por encima del umbral." },
      { dot: "pr-dot-blue", barColor: "#24578a", label: "Lluvia o humedad alta (foco azul)", pct: distPct.PROTECCION_LLUVIA, meaning: "Protección preventiva activa." }
    ];
    climateBody.innerHTML = rows.map((row) => `
      <tr>
        <td><span class="pr-dot ${row.dot}"></span>${row.label}</td>
        <td><strong>${row.pct.toFixed(0)}%</strong> <span class="pr-bar-track"><span class="pr-bar-fill" style="width:${row.pct}%;background:${row.barColor};"></span></span></td>
        <td>${row.meaning}</td>
      </tr>
    `).join("");
  }

  setTxt("print-rules-text", `Umbral luz: ${cfg.umbral_luz ?? 2000} · Umbral lluvia: < ${cfg.umbral_lluvia ?? 2500} · Umbral humedad: ${cfg.umbral_humedad ?? 60}% · Recorrido motor: ${cfg.duracion_recorrido ?? 2000} ms.`);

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
  const pad = { top: 20, right: 50, bottom: 26, left: 44 };
  const plotW = w - pad.left - pad.right, plotH = h - pad.top - pad.bottom;

  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  const gridColor = isDark ? "rgba(255,255,255,0.08)" : "rgba(29,28,25,0.08)";
  const textColor = isDark ? "#8f8d85" : "#757067";

  ctx.clearRect(0, 0, w, h);

  if (!muestras || muestras.length < 2) {
    ctx.fillStyle = textColor;
    ctx.font = "600 13px 'Segoe UI', sans-serif";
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

  // Franjas de lluvia y cinta superior de toldo extendido
  const stepW = plotW / Math.max(1, pts.length - 1);
  pts.forEach((m, i) => {
    const cx = xAt(i);
    if (m.lluvia) {
      ctx.fillStyle = isDark ? "rgba(94, 155, 214, 0.16)" : "rgba(36, 87, 138, 0.12)";
      ctx.fillRect(cx - stepW * 0.5, pad.top, stepW, plotH);
    }
    if (m.toldo === "EXTENDIDO") {
      ctx.fillStyle = isDark ? "#d9922b" : "#9a6116";
      ctx.fillRect(cx - stepW * 0.45, pad.top - 10, Math.max(4, stepW * 0.9), 5);
    }
  });

  // Cuadrícula y ejes
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.font = "600 11px 'Segoe UI', sans-serif";
  for (let i = 0; i <= 4; i++) {
    const y = pad.top + (plotH / 4) * i;
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(w - pad.right, y); ctx.stroke();
    ctx.fillStyle = isDark ? "#de6458" : "#b43a2f"; ctx.textAlign = "right";
    ctx.fillText(`${Math.round(maxTemp - (maxTemp / 4) * i)}°`, pad.left - 7, y + 4);
    ctx.fillStyle = isDark ? "#5e9bd6" : "#24578a"; ctx.textAlign = "left";
    ctx.fillText(`${Math.round(maxLuz - (maxLuz / 4) * i)}`, w - pad.right + 7, y + 4);
  }

  // Humedad (verde punteada)
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = isDark ? "#3ba36b" : "#246b47";
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  pts.forEach((m, i) => { const x = xAt(i), y = yHum(m.humedad); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();
  ctx.restore();

  // Luz solar (azul)
  ctx.strokeStyle = isDark ? "#5e9bd6" : "#24578a";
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
  const blob = new Blob([filas.join("\n")], { type: "text/csv;charset=utf-8;" });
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
  historialSesion.inicioMs = Date.now();
  historialSesion.muestras = [];
  historialSesion.eventos = [];
  historialSesion.extCount = 0;
  historialSesion.retCount = 0;
  historialSesion.lluviaCount = 0;
  historialSesion.muestrasCubierto = 0;
  historialSesion.ultimaMuestraClima = null;
  historialSesion.conteoNodos = { SISTEMA_ESTABLE: 0, CONFORT_SOLAR: 0, PROTECCION_LLUVIA: 0 };
  printReportDirty = true;
  cargarReportes(false);
  showToast("Historial de sesión reiniciado");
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
      } else if (escenaToldo && typeof escenaToldo.resume === "function") {
        escenaToldo.resume();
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

  getEl("btn-extender").addEventListener("click", () => enviarControl("EXTENDER"));
  getEl("btn-retraer").addEventListener("click", () => enviarControl("RETRAER"));
  getEl("btn-auto").addEventListener("click", () => enviarControl("AUTO"));

  document.querySelectorAll(".preset-link[data-lluvia]").forEach((btn) => {
    btn.addEventListener("click", () => {
      getEl("in-lluvia").value = btn.dataset.lluvia;
      showToast(`Sensibilidad ajustada a ${btn.dataset.lluvia}. Pulsa Guardar ajustes.`);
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
  chartCanvas.addEventListener("mousemove", (e) => {
    if (!chartHoverPoints.length) return;
    const rect = chartCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    let closest = chartHoverPoints[0];
    let minD = Math.abs(mx - closest.x);
    for (const p of chartHoverPoints) {
      const d = Math.abs(mx - p.x);
      if (d < minD) { minD = d; closest = p; }
    }
    if (minD > 28) { tooltip.classList.add("hidden"); return; }
    const m = closest.data;
    tooltip.innerHTML = `<strong>${escapeHtml(m.timestamp)}</strong><br>Temp: ${Number(m.temperatura).toFixed(1)} °C · Hum: ${Number(m.humedad).toFixed(0)}% · Luz: ${m.luz}<br>Toldo: ${escapeHtml(traducir(m.toldo))}${m.lluvia ? " · Lluvia" : ""}`;
    tooltip.style.left = `${Math.min(rect.width - 210, Math.max(8, closest.x + 10))}px`;
    tooltip.style.top = `${Math.max(8, closest.y - 54)}px`;
    tooltip.classList.remove("hidden");
  });
  chartCanvas.addEventListener("mouseleave", () => tooltip.classList.add("hidden"));
}

document.addEventListener("DOMContentLoaded", () => {
  const canvas = getEl("escena-toldo");
  if (canvas && window.EscenaToldo) {
    escenaToldo = new window.EscenaToldo(canvas, {
      onProgressVisual: sincronizarProgresoVisual
    });
  }
  bindEvents();
  consultarEstado();
  setInterval(consultarEstado, 1500);
  setInterval(() => {
    if (tabActiva === "reportes") cargarReportes(false);
  }, 5000);
});
