/* ==========================================================================
   Control de Toldo — Adaptado a API-REST nativa del ESP32 (/api/estado y /api/config)
   ========================================================================== */

let estadoActual = null;
let reportesActuales = null;
let primeraCarga = true;
let tabActiva = "panel";
let periodoActivo = "hoy";
let vistaTabla = "eventos";
let sliderBloqueado = false;
let chartHoverPoints = [];
let escenaToldo = null;

// Bitácora local en memoria para que la pestaña Reportes funcione 100% en el ESP32
const historialSesion = {
  inicioMs: Date.now(),
  muestras: [],
  eventos: [],
  ultimoEstadoToldo: null,
  ultimaLluvia: null,
  ultimosUmbrales: null,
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
  return d.toLocaleDateString("es-MX") + " " + d.toLocaleTimeString("es-MX", { hour12: false });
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
  const durRecorrido = Number(c.duracion_recorrido ?? 3000);

  // En el ESP32: menor valor analógico en YL-83 significa agua detectada
  const hayLluvia = lluviaRaw < uLluvia;

  // Mapear estados del ESP32 (ABIERTO/ABRIENDO/CERRADO/CERRANDO)
  // Nota: En la maqueta física, "ABIERTO" = lona retraída/abierta al sol; "CERRADO" = lona extendida protegiendo
  const estadoRaw = String(a.estado_toldo || "CERRADO").toUpperCase();
  const motivoRaw = String(a.motivo || "OSCURIDAD").toUpperCase();
  const modoRaw = String(a.modo || "AUTO").toUpperCase();

  // En la escena visual: "EXTENDIDO" muestra la lona desplegada sobre el tendedero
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
  else if (motivoRaw === "OSCURIDAD") motivoTexto = "Nivel de luz bajo / reposo";
  else if (motivoRaw === "MANUAL") motivoTexto = "Accionado manualmente por el usuario";

  return {
    nodo,
    motivo: motivoTexto,
    modo_automatico: modoRaw === "AUTO",
    fuente: { modo: "ESP32_REAL", conectado: true },
    sensores: {
      luz,
      temperatura: temp,
      humedad: hum,
      lluvia: hayLluvia,
      lluvia_raw: lluviaRaw
    },
    actuadores: {
      toldo: esExtendidaVisual ? "EXTENDIDO" : "EN_REPOSO",
      estado_raw: estadoRaw,
      motor_moviendo: moviendo,
      direccion_motor: estadoRaw === "CERRANDO" ? "EXTENDIENDO" : (estadoRaw === "ABRIENDO" ? "RECOGIENDO" : "DETENIDO"),
      progreso_toldo: esExtendidaVisual ? 100 : 0
    },
    config: {
      umbral_luz: uLuz,
      umbral_lluvia: uLluvia,
      umbral_humedad: uHum,
      umbral_temp: durRecorrido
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

  if (historialSesion.ultimoEstadoToldo !== null && historialSesion.ultimoEstadoToldo !== toldo) {
    if (toldo === "EXTENDIDO") historialSesion.extCount++;
    else historialSesion.retCount++;

    historialSesion.eventos.push({
      timestamp: ts,
      tipo: "TOLDO",
      titulo: toldo === "EXTENDIDO" ? "Toldo extendido" : "Toldo recogido",
      detalle: data.motivo,
      toldo,
      modo
    });
  }
  historialSesion.ultimoEstadoToldo = toldo;

  if (historialSesion.ultimaLluvia !== null && !historialSesion.ultimaLluvia && lluvia) {
    historialSesion.lluviaCount++;
    historialSesion.eventos.push({
      timestamp: ts,
      tipo: "LLUVIA",
      titulo: "Lluvia detectada",
      detalle: `Sensor YL-83 en ${data.sensores.lluvia_raw} (umbral < ${data.config.umbral_lluvia})`,
      toldo,
      modo
    });
  }
  historialSesion.ultimaLluvia = lluvia;

  // Guardar muestra cada ~5 segundos para gráficas
  const ultima = historialSesion.muestras[historialSesion.muestras.length - 1];
  if (!ultima || (Date.now() - ultima._ms) >= 5000) {
    historialSesion.muestras.push({
      _ms: Date.now(),
      timestamp: ts,
      motivo_registro: data.motivo,
      temperatura: data.sensores.temperatura,
      humedad: data.sensores.humedad,
      luz: data.sensores.luz,
      lluvia,
      toldo,
      modo
    });
    if (historialSesion.muestras.length > 120) historialSesion.muestras.shift();
  }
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
  const uLuz = config.umbral_luz;
  const uHum = config.umbral_humedad;
  const uLluvia = config.umbral_lluvia;
  const extendido = actuadores.toldo === "EXTENDIDO";
  const moviendo = actuadores.motor_moviendo;
  const progreso = actuadores.progreso_toldo;

  // 1. Alimentar escena Canvas 60fps
  if (escenaToldo) {
    escenaToldo.setEstado({
      progreso,
      luz,
      temperatura: temp,
      umbralLuz: uLuz,
      umbralTemp: 30,
      lluvia,
      motorMoviendo: moviendo,
      direccionMotor: actuadores.direccion_motor,
      nodo: data.nodo,
    });
  }

  // 2. Estado de conexión
  const connInd = getEl("conn-indicator");
  const connText = getEl("conn-text");
  if (connInd) connInd.classList.remove("offline");
  if (connText) connText.textContent = "ESP32 conectado";

  // 3. Franja de estado bajo el patio
  const dotColor = data.nodo === "PROTECCION_LLUVIA"
    ? "#24578a"
    : (data.nodo === "CONFORT_SOLAR" ? "#b43a2f" : "#246b47");

  let headline = "";
  if (moviendo) {
    headline = actuadores.direccion_motor === "EXTENDIENDO"
      ? "Extendiendo el toldo..."
      : "Recogiendo el toldo...";
  } else if (extendido && lluvia) {
    headline = "Toldo extendido: protegiendo el área de la lluvia";
  } else if (extendido) {
    headline = "Toldo extendido (lona desplegada)";
  } else {
    headline = "Toldo abierto / recogido al aire libre";
  }

  getEl("status-headline").textContent = headline;
  getEl("status-reason").textContent = data.motivo;
  getEl("status-dot").style.background = dotColor;

  const badgeModo = getEl("status-mode-badge");
  badgeModo.textContent = data.modo_automatico ? "Automático" : "Manual";
  badgeModo.classList.toggle("manual", !data.modo_automatico);

  getEl("status-pct").textContent = `${progreso}%`;
  getEl("stage-progress-fill").style.width = `${progreso}%`;

  // 4. Botones de control
  const esAuto = data.modo_automatico;
  getEl("btn-extender").classList.toggle("is-active", !esAuto && extendido);
  getEl("btn-retraer").classList.toggle("is-active", !esAuto && !extendido);
  getEl("btn-auto").classList.toggle("is-active", esAuto);

  // 5. Panel Clima actual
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
  elLluvia.textContent = lluvia ? `Lloviendo (${sensores.lluvia_raw})` : `Sin lluvia (${sensores.lluvia_raw})`;
  elLluvia.classList.toggle("wet", lluvia);
  getEl("card-sensores").classList.toggle("alerta-lluvia", lluvia);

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

  // 6. Inputs de umbrales en primera carga
  if (primeraCarga) {
    getEl("in-temp").value = config.umbral_temp;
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
  // Mapeo exacto a los comandos que acepta tu ESP32 ("ABRIR", "CERRAR", "AUTO")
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
  const duracion = parseInt(getEl("in-temp").value, 10);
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
      titulo: "Umbrales actualizados",
      detalle: `Luz >= ${luz}, Lluvia < ${lluvia}, Hum >= ${hum}%, Motor ${duracion}ms`,
      toldo: estadoActual?.actuadores?.toldo || "EN_REPOSO",
      modo: estadoActual?.modo_automatico ? "AUTO" : "MANUAL"
    });

    await consultarEstado();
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
  const pctExt = total ? (historialSesion.muestrasCubierto / total) * 100 : 0;
  const minCub = minTot * (pctExt / 100);

  const temps = muestras.map((m) => m.temperatura);
  const hums = muestras.map((m) => m.humedad);
  const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;

  const sumNodos =
    historialSesion.conteoNodos.SISTEMA_ESTABLE +
    historialSesion.conteoNodos.CONFORT_SOLAR +
    historialSesion.conteoNodos.PROTECCION_LLUVIA;

  const distPct = sumNodos ? {
    SISTEMA_ESTABLE: (historialSesion.conteoNodos.SISTEMA_ESTABLE / sumNodos) * 100,
    CONFORT_SOLAR: (historialSesion.conteoNodos.CONFORT_SOLAR / sumNodos) * 100,
    PROTECCION_LLUVIA: (historialSesion.conteoNodos.PROTECCION_LLUVIA / sumNodos) * 100,
  } : { SISTEMA_ESTABLE: 0, CONFORT_SOLAR: 0, PROTECCION_LLUVIA: 0 };

  return {
    resumen: {
      periodo_label: "Sesión en vivo (ESP32)",
      periodo_corto: "en sesión",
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

function renderizarReportes(data) {
  const r = data.resumen;
  const muestras = data.muestras;
  const eventos = data.eventos;

  const tCub = r.tiempo_cubierto_min.toFixed(1);
  const tTot = r.tiempo_total_min.toFixed(1);

  getEl("rep-period-subtitle").textContent =
    `Sesión actual — ${r.total_muestras} lecturas en vivo (${tTot} min monitoreados).`;

  const elSaved = getEl("policy-saved");
  if (elSaved) elSaved.textContent = `${eventos.length} sucesos registrados`;

  document.querySelectorAll("[data-period-text]").forEach((el) => {
    el.textContent = r.periodo_corto;
  });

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

  renderizarTablaEventos(eventos);
  renderizarTablaMuestras(muestras);
  dibujarGraficaSeries(muestras);
  dibujarGraficaDonut(r.distribucion_nodo_pct, true, r.total_muestras);
  renderizarReporteImpresion(data);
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
  setTxt("pr-kpi-climate-note", r.total_muestras ? `Humedad ${r.humedad_promedio.toFixed(0)}%` : "Sin mediciones");

  const ul = getEl("print-summary-bullets");
  if (ul) {
    ul.innerHTML = `
      <li><strong>Protección:</strong> el toldo cubrió el área durante <strong>${r.tiempo_cubierto_min.toFixed(1)} minutos</strong> (${r.porcentaje_extendido.toFixed(0)}%).</li>
      <li><strong>Lluvia:</strong> se detectaron <strong>${r.alertas_lluvia} eventos de lluvia</strong> en la sesión.</li>
      <li><strong>Ambiente:</strong> clima ${describirTemperatura(r.temp_promedio)}, temperatura promedio de <strong>${r.temp_promedio.toFixed(1)} °C</strong>.</li>
    `;
  }

  const distPct = r.distribucion_nodo_pct;
  const climateBody = getEl("print-climate-tbody");
  if (climateBody) {
    const rows = [
      { dot: "pr-dot-green", barColor: "#246b47", label: "Clima tranquilo (foco verde)", pct: distPct.SISTEMA_ESTABLE, meaning: "Sin lluvia ni calor excesivo." },
      { dot: "pr-dot-red", barColor: "#b43a2f", label: "Sol o calor fuerte (foco rojo)", pct: distPct.CONFORT_SOLAR, meaning: "Iluminación solar por encima del umbral." },
      { dot: "pr-dot-blue", barColor: "#24578a", label: "Lluvia o humedad alta (foco azul)", pct: distPct.PROTECCION_LLUVIA, meaning: "Cierre preventivo activo." }
    ];
    climateBody.innerHTML = rows.map((row) => `
      <tr>
        <td><span class="pr-dot ${row.dot}"></span>${row.label}</td>
        <td><strong>${row.pct.toFixed(0)}%</strong> <span class="pr-bar-track"><span class="pr-bar-fill" style="width:${row.pct}%;background:${row.barColor};"></span></span></td>
        <td>${row.meaning}</td>
      </tr>
    `).join("");
  }

  setTxt("print-rules-text", `Umbral luz: ${cfg.umbral_luz ?? 2000} | Umbral lluvia: < ${cfg.umbral_lluvia ?? 2500} | Umbral humedad: ${cfg.umbral_humedad ?? 60}% | Motor: ${cfg.umbral_temp ?? 3000} ms.`);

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
      ? [...lista].reverse().slice(0, 30).map((ev) => `
          <tr>
            <td>${escapeHtml(ev.timestamp)}</td>
            <td><strong>${escapeHtml(ev.titulo)}</strong></td>
            <td>${escapeHtml(ev.detalle)}</td>
            <td>${escapeHtml(traducir(ev.toldo))} (${escapeHtml(traducir(ev.modo))})</td>
          </tr>
        `).join("")
      : '<tr><td colspan="4">No hay eventos registrados aún.</td></tr>';
  }
}

function renderizarTablaEventos(eventos) {
  const tbody = getEl("tbody-eventos");
  if (!eventos.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No hay sucesos registrados en esta sesión.</td></tr>';
    return;
  }
  const labels = {
    LLUVIA: ["Lluvia", "cat-lluvia"],
    TOLDO: ["Toldo", "cat-toldo"],
    CONFIG: ["Ajustes", "cat-config"]
  };
  tbody.innerHTML = [...eventos].reverse().slice(0, 80).map((ev) => {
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
  if (!muestras.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No hay lecturas registradas aún.</td></tr>';
    return;
  }
  tbody.innerHTML = [...muestras].reverse().slice(0, 80).map((m) => `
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

  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = rect.width, h = rect.height;
  const pad = { top: 16, right: 48, bottom: 28, left: 42 };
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

  ctx.strokeStyle = isDark ? "#5e9bd6" : "#24578a"; ctx.lineWidth = 2; ctx.beginPath();
  pts.forEach((m, i) => { const x = xAt(i), y = yLuz(m.luz); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  ctx.strokeStyle = isDark ? "#de6458" : "#b43a2f"; ctx.lineWidth = 2.4; ctx.beginPath();
  pts.forEach((m, i) => { const x = xAt(i), y = yTemp(m.temperatura); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  ctx.fillStyle = textColor; ctx.textAlign = "center";
  [0, Math.floor(pts.length / 2), pts.length - 1].forEach((idx) => {
    const ts = (pts[idx].timestamp || "").split(" ")[1] || pts[idx].timestamp || "";
    ctx.fillText(ts, xAt(idx), h - 8);
  });

  chartHoverPoints = pts.map((m, i) => ({ x: xAt(i), y: yTemp(m.temperatura), data: m }));
}

function dibujarGraficaDonut(dist, esPorcentaje = true, totalRegistros = 0) {
  const canvas = getEl("chart-donut");
  const legend = getEl("donut-legend");
  if (!canvas || !legend) return;

  const dpr = window.devicePixelRatio || 1;
  const size = 148;
  canvas.width = size * dpr; canvas.height = size * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const items = [
    { label: "Clima normal", color: "#246b47", val: Number(dist.SISTEMA_ESTABLE || 0) },
    { label: "Sol o calor fuerte", color: "#b43a2f", val: Number(dist.CONFORT_SOLAR || 0) },
    { label: "Lluvia o humedad", color: "#24578a", val: Number(dist.PROTECCION_LLUVIA || 0) },
  ];
  const total = items.reduce((a, b) => a + b.val, 0);

  ctx.clearRect(0, 0, size, size);
  const cx = size / 2, cy = size / 2, r = 54, thick = 18;

  if (!total) {
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(117,112,103,0.22)"; ctx.lineWidth = thick; ctx.stroke();
  } else {
    let start = -Math.PI / 2;
    items.forEach((it) => {
      if (!it.val) return;
      const ang = (it.val / total) * Math.PI * 2;
      ctx.beginPath(); ctx.arc(cx, cy, r, start, start + ang);
      ctx.strokeStyle = it.color; ctx.lineWidth = thick; ctx.stroke();
      start += ang;
    });
  }

  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  ctx.fillStyle = isDark ? "#efeee8" : "#1d1c19";
  ctx.font = "700 18px 'Segoe UI', sans-serif"; ctx.textAlign = "center";
  ctx.fillText(totalRegistros, cx, cy + 4);
  ctx.fillStyle = isDark ? "#8f8d85" : "#757067";
  ctx.font = "600 10px 'Segoe UI', sans-serif";
  ctx.fillText("lecturas", cx, cy + 18);

  legend.innerHTML = items.map((it) => `
    <div class="d-row">
      <span class="d-left"><i class="d-dot" style="background:${it.color}"></i>${it.label}</span>
      <strong>${total ? it.val.toFixed(0) : "0"}%</strong>
    </div>
  `).join("");
}

function descargarCSV() {
  const filas = ["Fecha_Hora,Temperatura_C,Humedad_Pct,Luz_LDR,Lluvia,Estado_Toldo,Modo"];
  historialSesion.muestras.forEach((m) => {
    filas.push(`"${m.timestamp}",${m.temperatura},${m.humedad},${m.luz},${m.lluvia ? 1 : 0},${m.toldo},${m.modo}`);
  });
  const blob = new Blob([filas.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "reporte_toldo_esp32.csv";
  a.click();
}

function imprimirReporte() {
  if (reportesActuales) renderizarReporteImpresion(reportesActuales);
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
  historialSesion.conteoNodos = { SISTEMA_ESTABLE: 0, CONFORT_SOLAR: 0, PROTECCION_LLUVIA: 0 };
  cargarReportes(false);
  showToast("Historial reiniciado");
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
      dibujarGraficaDonut(reportesActuales.resumen.distribucion_nodo_pct, true, reportesActuales.resumen.total_muestras);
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
      if (tabActiva === "reportes") cargarReportes(false);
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

  document.querySelectorAll("#table-view-switch .period-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      vistaTabla = btn.dataset.tview;
      document.querySelectorAll("#table-view-switch .period-btn").forEach((b) => b.classList.toggle("active", b === btn));
      getEl("wrap-eventos").classList.toggle("hidden", vistaTabla !== "eventos");
      getEl("wrap-muestras").classList.toggle("hidden", vistaTabla !== "muestras");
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
    tooltip.innerHTML = `<strong>${escapeHtml(m.timestamp)}</strong><br>Temp: ${Number(m.temperatura).toFixed(1)} °C · Luz: ${m.luz}`;
    tooltip.style.left = `${Math.min(rect.width - 200, Math.max(8, closest.x + 10))}px`;
    tooltip.style.top = `${Math.max(8, closest.y - 44)}px`;
    tooltip.classList.remove("hidden");
  });
  chartCanvas.addEventListener("mouseleave", () => tooltip.classList.add("hidden"));
}

document.addEventListener("DOMContentLoaded", () => {
  const canvas = getEl("escena-toldo");
  if (canvas && window.EscenaToldo) {
    escenaToldo = new window.EscenaToldo(canvas);
  }
  bindEvents();
  consultarEstado();
  setInterval(consultarEstado, 1500);
  setInterval(() => {
    if (tabActiva === "reportes") cargarReportes(false);
  }, 5000);
});