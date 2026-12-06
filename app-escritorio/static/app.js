/* ==========================================================================
   Control de Toldo — Lógica de interfaz, animación en tiempo real y reportes
   ========================================================================== */

let estadoActual = null;
let reportesActuales = null;
let primeraCarga = true;
let tabActiva = "panel";
let subtabActiva = "sim";
let periodoActivo = "hoy";
let vistaTabla = "eventos";
let filtroEventos = "TODOS";
let filtroMuestras = "TODAS";
let sliderBloqueado = false;
let chartHoverPoints = [];
let escenaToldo = null;
let pollTimerId = null;
let estadoSeq = 0;
let reportesAbortCtrl = null;
let ultimaFirmaReportes = "";
let tablaEventosDirty = true;
let tablaMuestrasDirty = true;
let elStatusPct = null;
let elStageFill = null;
let modoProyector = false;
let pinEnSesion = sessionStorage.getItem("toldo_pin") || "";
let pinModalResolver = null;
let controlInFlight = false;
let paroInFlight = false;
const ultimoEditInputMs = {};

const TRADUCCIONES = {
  EXTENDIDO: "Extendido",
  EN_REPOSO: "Recogido",
  SISTEMA_ESTABLE: "Normal",
  CONFORT_SOLAR: "Sol / calor",
  PROTECCION_LLUVIA: "Lluvia / humedad",
  AUTO: "Automático",
  MANUAL: "Manual",
};

const DESCRIPCIONES_PERFIL = {
  PROTECCION_TOTAL: "El toldo sale para dar sombra y proteger la ropa.",
  SECADO_SOLAR: "Queda recogido para secar la ropa; solo sale si llueve o hay humedad alta.",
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

function activarSubtab(nombre) {
  subtabActiva = nombre;
  document.querySelectorAll(".subtab-btn[data-subtab]").forEach((b) => {
    const activo = b.dataset.subtab === nombre;
    b.classList.toggle("active", activo);
    b.setAttribute("aria-selected", String(activo));
  });
  document.querySelectorAll(".subtab-pane[data-pane]").forEach((p) => {
    p.classList.toggle("active", p.dataset.pane === nombre);
  });
}

function sincronizarProgresoVisual(pct) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  if (!elStatusPct) elStatusPct = getEl("status-pct");
  if (!elStageFill) elStageFill = getEl("stage-progress-fill");
  if (elStatusPct) elStatusPct.textContent = `${Math.round(clamped)}%`;
  if (elStageFill) elStageFill.style.width = `${clamped.toFixed(1)}%`;
}

// ---------------- ACTUALIZAR INTERFAZ PRINCIPAL ----------------
function actualizarUI(data) {
  estadoActual = data;
  const sensores = data.sensores || {};
  const actuadores = data.actuadores || {};
  const config = data.config || {};
  const fuente = data.fuente || {};
  const sys = data.sistema || {};

  // Siempre actualizar el indicador de conexión en la barra superior
  const esSimulador = !fuente.modo || fuente.modo === "SIMULADOR";
  const conectado = fuente.conectado !== false;
  const connInd = getEl("conn-indicator");
  const connText = getEl("conn-text");
  if (connInd) connInd.classList.toggle("offline", !conectado);
  if (connText) {
    connText.textContent = conectado
      ? (esSimulador ? "Simulador conectado" : "ESP32 conectado")
      : "ESP32 sin respuesta";
  }

  const luz = sensores.luz ?? 0;
  const temp = Number(sensores.temperatura ?? 0);
  const hum = Number(sensores.humedad ?? 45.0);
  const dhtOk = sensores.dht_ok !== undefined ? Boolean(sensores.dht_ok) : (sys.dht_ok !== undefined ? Boolean(sys.dht_ok) : true);
  const lluvia = sensores.lluvia_confirmada !== undefined ? Boolean(sensores.lluvia_confirmada) : Boolean(sensores.lluvia);
  const intensidadLluvia = typeof sensores.intensidad_lluvia === "number"
    ? sensores.intensidad_lluvia
    : (lluvia ? 3 : 0);
  const uLuz = config.umbral_luz ?? 2000;
  const uTemp = config.umbral_temp ?? 30.0;
  const uHum = Number(config.umbral_humedad ?? 60.0);
  const uLluvia = config.umbral_lluvia ?? 2500;
  const extendido = actuadores.toldo === "EXTENDIDO";
  const moviendo = !!actuadores.motor_moviendo;
  const progreso = typeof actuadores.progreso_toldo === "number"
    ? Math.max(0, Math.min(100, actuadores.progreso_toldo))
    : (extendido ? 100 : 0);
  const reglaActiva = String(actuadores.regla_activa || "").toUpperCase();
  const esParo = reglaActiva === "PARO_EMERGENCIA";

  // Única fuente de verdad del foco LED: led_color (VERDE | AMBAR | AZUL | ROJO)
  let ledColor = String(actuadores.led_color || "").trim().toUpperCase();
  if (ledColor !== "AZUL" && ledColor !== "AMBAR" && ledColor !== "VERDE" && ledColor !== "ROJO") {
    if (data.nodo === "PROTECCION_LLUVIA") ledColor = "AZUL";
    else if (data.nodo === "CONFORT_SOLAR") ledColor = "AMBAR";
    else if (esParo) ledColor = "ROJO";
    else ledColor = "VERDE";
  }

  // 1. Alimentar escena Canvas 60fps (incluso si está pausada, guarda estado objetivo para al volver)
  if (escenaToldo) {
    escenaToldo.setEstado({
      progreso,
      objetivo: actuadores.toldo || "EN_REPOSO",
      luz,
      temperatura: temp,
      umbralLuz: uLuz,
      umbralTemp: uTemp,
      humedad: hum,
      umbralHum: uHum,
      lluvia,
      intensidadLluvia,
      motorMoviendo: moviendo,
      direccionMotor: actuadores.direccion_motor || "DETENIDO",
      velocidadMotor: Number(actuadores.velocidad_motor ?? (moviendo ? 50.0 : 0.0)),
      nodo: data.nodo || "SISTEMA_ESTABLE",
      ledColor,
      projectorMode: modoProyector,
    });
  }

  // Si estamos en la pestaña Reportes, evitar trabajo innecesario de DOM en #tab-panel
  if (tabActiva !== "panel") {
    return;
  }

  const btnSubSim = getEl("subtab-btn-sim");
  if (btnSubSim) btnSubSim.classList.toggle("hidden", !esSimulador);
  if (!esSimulador && subtabActiva === "sim") {
    activarSubtab("reglas");
  }
  const srcErr = getEl("source-error-msg");
  if (srcErr) srcErr.textContent = fuente.ultimo_error || "";

  document.querySelectorAll('input[name="source-mode"]').forEach((r) => {
    r.checked = r.value === (fuente.modo || "SIMULADOR");
  });

  // 3. Franja de estado bajo el patio — usa led_color como única verdad (VERDE | AMBAR | AZUL | ROJO)
  const dotColor = ledColor === "AZUL"
    ? "#2563eb"
    : (ledColor === "AMBAR" ? "#d97706" : (ledColor === "VERDE" ? "#1f7a4c" : "#c53030"));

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
    headline = "Toldo extendido: cubriendo la ropa";
  } else {
    headline = "Toldo recogido: la ropa está al aire libre";
  }

  getEl("status-headline").textContent = headline;
  getEl("status-reason").textContent = data.motivo || "Sistema en monitoreo";
  getEl("status-dot").style.background = dotColor;

  const badgeModo = getEl("status-mode-badge");
  badgeModo.textContent = esParo ? "Paro" : (data.modo_automatico ? "Automático" : "Manual");
  badgeModo.classList.toggle("manual", !data.modo_automatico && !esParo);
  badgeModo.classList.toggle("estop", esParo);

  // Cuando el motor está detenido, garantizar valor final exacto; en movimiento lo lleva escenaToldo a 60 FPS 1:1
  if (!moviendo || !escenaToldo) {
    sincronizarProgresoVisual(progreso);
  }

  // 4. Botones de control y aviso de modo manual en reglas
  const esAuto = !!data.modo_automatico;
  const extActivo = !esAuto && !esParo && (extendido || actuadores.direccion_motor === "EXTENDIENDO");
  getEl("btn-extender").classList.toggle("is-active", extActivo);
  getEl("btn-retraer").classList.toggle("is-active", !esAuto && !esParo && !extActivo);
  getEl("btn-auto").classList.toggle("is-active", esAuto);
  const btnParo = getEl("btn-paro");
  if (btnParo) btnParo.classList.toggle("is-active", esParo);

  const manualNotice = getEl("manual-rules-notice");
  if (manualNotice) manualNotice.classList.toggle("hidden", esAuto);

  const btnGota = getEl("btn-esc-gota");
  const btnLlovizna = getEl("btn-esc-llovizna");
  const btnLluviaFuerte = getEl("btn-esc-lluvia");
  if (btnGota) btnGota.classList.toggle("active", intensidadLluvia === 1);
  if (btnLlovizna) btnLlovizna.classList.toggle("active", intensidadLluvia === 2);
  if (btnLluviaFuerte) btnLluviaFuerte.classList.toggle("active", intensidadLluvia === 3);

  // 5. Panel Clima actual (con barra térmica a color, resalte de umbral y DHT offline)
  const meterTemp = getEl("meter-temp");
  const meterLuz = getEl("meter-luz");
  const meterHum = getEl("meter-hum");

  getEl("val-temp").textContent = dhtOk ? `${temp.toFixed(1)} °C` : "DHT sin señal";
  getEl("bar-temp").style.width = dhtOk ? `${Math.min(100, Math.max(0, (temp / 50) * 100))}%` : "0%";
  getEl("mark-temp").style.left = `${Math.min(100, Math.max(0, (uTemp / 50) * 100))}%`;
  if (meterTemp) {
    meterTemp.classList.toggle("is-offline", !dhtOk);
    meterTemp.classList.toggle("is-exceeded", dhtOk && temp >= uTemp);
  }

  getEl("val-luz").textContent = `${luz} / 4095`;
  getEl("bar-luz").style.width = `${Math.min(100, Math.max(0, (luz / 4095) * 100))}%`;
  getEl("mark-luz").style.left = `${Math.min(100, Math.max(0, (uLuz / 4095) * 100))}%`;
  if (meterLuz) meterLuz.classList.toggle("is-exceeded", luz >= uLuz);

  getEl("val-hum").textContent = dhtOk ? `${hum.toFixed(0)}%` : "DHT sin señal";
  getEl("bar-hum").style.width = dhtOk ? `${Math.min(100, Math.max(0, hum))}%` : "0%";
  getEl("mark-hum").style.left = `${Math.min(100, Math.max(0, uHum))}%`;
  if (meterHum) {
    meterHum.classList.toggle("is-offline", !dhtOk);
    meterHum.classList.toggle("is-exceeded", dhtOk && hum >= uHum);
  }

  const elStorm = getEl("storm-prealert");
  if (elStorm) elStorm.classList.toggle("hidden", !sys.prealerta_tormenta);

  const elLluvia = getEl("val-lluvia");
  if (intensidadLluvia === 1) {
    elLluvia.textContent = lluvia ? "1 gota (detectada)" : "1 gota (bajo límite)";
  } else if (intensidadLluvia === 2) {
    elLluvia.textContent = lluvia ? "Llovizna ahora" : "Llovizna (bajo límite)";
  } else if (intensidadLluvia === 3 || lluvia) {
    elLluvia.textContent = "Lluvia fuerte";
  } else {
    elLluvia.textContent = "Sin lluvia";
  }
  elLluvia.classList.toggle("wet", lluvia || intensidadLluvia > 0);
  getEl("card-sensores").classList.toggle("alerta-lluvia", lluvia);

  const ledDot = getEl("led-dot");
  const valLed = getEl("val-led");
  ledDot.style.background = dotColor;
  if (ledColor === "AZUL") {
    valLed.textContent = "Azul (lluvia o humedad)";
  } else if (ledColor === "AMBAR") {
    valLed.textContent = "Ámbar (confort térmico)";
  } else if (ledColor === "ROJO") {
    valLed.textContent = esParo ? "Rojo (paro de emergencia)" : "Rojo (toldo extendido / manual)";
  } else {
    valLed.textContent = "Verde (normal / recogido)";
  }

  getEl("val-motor-estado").textContent = moviendo
    ? (actuadores.direccion_motor === "EXTENDIENDO" ? "Extendiendo" : "Recogiendo")
    : (esParo ? "Paro de emergencia" : "Detenido");

  // 6. Perfil automático
  const perfil = data.perfil_auto || config.perfil_auto || "PROTECCION_TOTAL";
  document.querySelectorAll(".prof-btn[data-perfil]").forEach((b) => {
    b.classList.toggle("active", b.dataset.perfil === perfil);
  });
  getEl("profile-desc").textContent = DESCRIPCIONES_PERFIL[perfil] || DESCRIPCIONES_PERFIL.PROTECCION_TOTAL;

  // 7. Sliders del simulador
  if (!sliderBloqueado && esSimulador) {
    const slTemp = getEl("sim-slider-temp");
    const slLuz = getEl("sim-slider-luz");
    const slHum = getEl("sim-slider-hum");
    if (slTemp) slTemp.value = temp;
    getEl("sim-slider-temp-val").textContent = `${temp.toFixed(1)} °C`;
    if (slLuz) slLuz.value = luz;
    getEl("sim-slider-luz-val").textContent = luz;
    if (slHum) slHum.value = hum;
    const slHumVal = getEl("sim-slider-hum-val");
    if (slHumVal) slHumVal.textContent = `${hum.toFixed(0)}%`;
    const chkVar = getEl("sim-auto-var");
    if (chkVar && typeof fuente.auto_variacion === "boolean") {
      chkVar.checked = fuente.auto_variacion;
    }
  }

  // 8. Inputs de umbrales (espejado en vivo con protección de foco y gracia de 2 s)
  if (data.config) {
    const ahoraMs = Date.now();
    const campos = [
      ["in-temp", uTemp],
      ["in-luz", uLuz],
      ["in-hum", uHum],
      ["in-lluvia", uLluvia],
    ];
    for (const [id, val] of campos) {
      const el = getEl(id);
      if (!el) continue;
      const editReciente = (ahoraMs - (ultimoEditInputMs[id] || 0)) < 2000;
      if (primeraCarga || (document.activeElement !== el && !editReciente)) {
        el.value = val;
      }
    }
    if (primeraCarga && fuente.esp32_url) getEl("in-esp32-url").value = fuente.esp32_url;
    primeraCarga = false;
  }
}

// ---------------- PETICIONES AL SERVIDOR (CON POLLING ADAPTATIVO RÁPIDO) ----------------
function programarSiguientePoll(ms) {
  if (pollTimerId) clearTimeout(pollTimerId);
  pollTimerId = setTimeout(consultarEstado, ms);
}

let pollInFlight = false;
let pollFallos = 0;

async function consultarEstado() {
  if (pollInFlight) return;
  pollInFlight = true;
  const seq = ++estadoSeq;
  let proximoMs = tabActiva === "reportes" ? 2500 : 450;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch("/api/estado", { cache: "no-store", signal: controller.signal });
    if (!res.ok) throw new Error();
    const data = await res.json();
    pollFallos = 0;
    if (seq === estadoSeq) {
      actualizarUI(data);
    }
    if (tabActiva === "panel") {
      if (data?.actuadores?.motor_moviendo) {
        proximoMs = 120;
      } else if (data?.fuente?.modo === "ESP32_REAL") {
        proximoMs = 350;
      } else {
        proximoMs = 750;
      }
    }
  } catch {
    pollFallos++;
    if (pollFallos >= 3) {
      const connInd = getEl("conn-indicator");
      if (connInd) connInd.classList.add("offline");
      const connText = getEl("conn-text");
      if (connText) connText.textContent = "Sin conexión";
      proximoMs = 1500;
    } else {
      proximoMs = 500;
    }
  } finally {
    clearTimeout(timeoutId);
    pollInFlight = false;
    programarSiguientePoll(proximoMs);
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
  return new Promise((resolve) => { pinModalResolver = resolve; });
}

async function postJsonConPin(url, payloadObj) {
  const enviar = async (pinActual) => {
    const headers = { "Content-Type": "application/json" };
    if (pinActual) headers["X-Toldo-Pin"] = pinActual;
    return fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payloadObj),
    });
  };
  let res = await enviar(pinEnSesion);
  if (res.status === 401) {
    const ingresado = await solicitarPinModal(pinEnSesion ? "PIN rechazado. Ingresa el PIN vigente:" : "");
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
      showToast("PIN incorrecto: acceso denegado", true);
      return null;
    }
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function enviarControl(accion, extra = {}) {
  const esOrdenDirecta = accion === "EXTENDER" || accion === "RETRAER" || accion === "AUTO";
  if (esOrdenDirecta && controlInFlight) return;
  if (esOrdenDirecta) controlInFlight = true;
  try {
    const payload = await postJsonConPin("/api/control", { accion, ...extra });
    if (!payload) return;
    if (payload && payload.estado) {
      estadoSeq++;
      actualizarUI(payload.estado);
      programarSiguientePoll(payload.estado?.actuadores?.motor_moviendo ? 110 : 850);
    } else {
      await consultarEstado();
    }
    if (tabActiva === "reportes") cargarReportes(false);
    if (accion === "EXTENDER") showToast("Extendiendo el toldo");
    else if (accion === "RETRAER") showToast("Recogiendo el toldo");
    else if (accion === "AUTO") showToast("Modo automático activado");
  } catch {
    showToast("No se pudo enviar la orden", true);
  } finally {
    if (esOrdenDirecta) controlInFlight = false;
  }
}

async function paroEmergencia() {
  if (paroInFlight) return;
  paroInFlight = true;
  const btn = getEl("btn-paro");
  if (btn) btn.disabled = true;
  try {
    const res = await fetch("/api/paro", { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    if (payload && payload.estado_completo) {
      estadoSeq++;
      actualizarUI(payload.estado_completo);
    } else {
      await consultarEstado();
    }
    if (tabActiva === "reportes") cargarReportes(false);
    const progTxt = typeof payload?.progreso_toldo === "number" ? `${Math.round(payload.progreso_toldo)}%` : "";
    showToast(progTxt ? `Paro de emergencia ejecutado (${progTxt})` : "Paro de emergencia ejecutado");
  } catch {
    showToast("No se pudo ejecutar el paro de emergencia", true);
  } finally {
    paroInFlight = false;
    if (btn) btn.disabled = false;
  }
}

async function cambiarPerfil(perfil) {
  try {
    const payload = await postJsonConPin("/api/config", { perfil_auto: perfil });
    if (!payload) return;
    if (payload && payload.estado) {
      estadoSeq++;
      actualizarUI(payload.estado);
      programarSiguientePoll(payload.estado?.actuadores?.motor_moviendo ? 110 : 850);
    } else {
      await consultarEstado();
    }
    showToast(
      perfil === "SECADO_SOLAR"
        ? "Con sol fuerte la ropa quedará descubierta"
        : "Con sol fuerte el toldo cubrirá la ropa"
    );
  } catch {
    showToast("Error al actualizar preferencia", true);
  }
}

async function guardarConfig() {
  const temp = parseFloat(getEl("in-temp").value);
  const luz = parseInt(getEl("in-luz").value, 10);
  const hum = parseFloat(getEl("in-hum").value);
  const lluvia = parseInt(getEl("in-lluvia").value, 10);

  if (Number.isNaN(temp) || temp < 0 || temp > 60) {
    showToast("La temperatura límite debe estar entre 0 y 60 °C", true);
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
  if (Number.isNaN(lluvia) || lluvia < 200 || lluvia > 4000) {
    showToast("La sensibilidad a la lluvia debe estar entre 200 y 4000", true);
    return;
  }

  try {
    const payload = await postJsonConPin("/api/config", {
      umbral_temp: temp,
      umbral_luz: luz,
      umbral_humedad: hum,
      umbral_lluvia: lluvia,
    });
    if (!payload) return;
    if (payload && payload.estado) {
      estadoSeq++;
      actualizarUI(payload.estado);
      programarSiguientePoll(payload.estado?.actuadores?.motor_moviendo ? 110 : 850);
    } else {
      await consultarEstado();
    }
    showToast("Ajustes guardados");
  } catch {
    showToast("No se pudieron guardar los ajustes", true);
  }
}

async function aplicarFuente() {
  const checked = document.querySelector('input[name="source-mode"]:checked');
  const modo = checked ? checked.value : "SIMULADOR";
  const url = getEl("in-esp32-url").value.trim();

  try {
    const res = await fetch("/api/fuente", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modo, esp32_url: url }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Error al cambiar dispositivo");
    primeraCarga = true;
    await consultarEstado();
    showToast(modo === "ESP32_REAL" ? `Conectado a ${url}` : "Usando simulador local");
  } catch (e) {
    showToast(e.message || "Error al conectar", true);
  }
}

// ---------------- REPORTES POR PERIODO, GRÁFICAS E IMPRESIÓN CLARA ----------------
async function cargarReportes(notificar = false, forzarRender = false) {
  try {
    if (reportesAbortCtrl) {
      reportesAbortCtrl.abort();
    }
    reportesAbortCtrl = new AbortController();
    const res = await fetch(
      `/api/reportes?periodo=${encodeURIComponent(periodoActivo)}&limite=120`,
      { cache: "no-store", signal: reportesAbortCtrl.signal }
    );
    if (!res.ok) throw new Error();
    const data = await res.json();
    reportesActuales = data;

    // Fingerprinting ligero: si los datos no cambiaron, NO tocar DOM ni redibujar canvas
    const r = data.resumen || {};
    const pol = data.politica_registro || {};
    const muestras = data.muestras || [];
    const eventos = data.eventos || [];
    const ultM = muestras.length ? muestras[muestras.length - 1].timestamp : "";
    const ultE = eventos.length ? eventos[eventos.length - 1].timestamp : "";
    const firma = `${periodoActivo}|${r.total_muestras}|${eventos.length}|${ultM}|${ultE}|${pol.registros_evitados}|${r.tiempo_total_min}`;

    if (forzarRender || firma !== ultimaFirmaReportes) {
      ultimaFirmaReportes = firma;
      tablaEventosDirty = true;
      tablaMuestrasDirty = true;
      renderizarReportes(data);
    }
    if (notificar) showToast("Reportes actualizados");
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (notificar) showToast("No se pudieron cargar los reportes", true);
  }
}

function renderizarReportes(data) {
  const r = data.resumen || {};
  const politica = data.politica_registro || {};
  const muestras = data.muestras || [];
  const eventos = data.eventos || [];

  const periodoLabel = r.periodo_label || "Hoy";
  const periodoCorto = r.periodo_corto || "hoy";
  const tCub = Number(r.tiempo_cubierto_min ?? 0).toFixed(1);
  const tTot = Number(r.tiempo_total_min ?? r.duracion_minutos ?? 0).toFixed(1);

  getEl("rep-period-subtitle").textContent =
    `Periodo seleccionado: ${periodoLabel} — ${r.total_muestras ?? 0} registros relevantes (${tTot} min monitoreados).`;

  if (politica.descripcion) {
    const elDesc = getEl("policy-desc");
    if (elDesc) elDesc.textContent = politica.descripcion;
  }
  const elSaved = getEl("policy-saved");
  if (elSaved) {
    const omitidas = Number(politica.registros_evitados ?? 0);
    elSaved.textContent = `${omitidas} lecturas repetitivas evitadas`;
  }

  document.querySelectorAll("[data-period-text]").forEach((el) => {
    el.textContent = periodoCorto;
  });

  getEl("kpi-pct-ext").textContent = `${Number(r.porcentaje_extendido ?? 0).toFixed(0)}%`;
  getEl("kpi-tiempo-desc").textContent =
    `Cubrió la ropa ${tCub} min de ${tTot} min monitoreados ${periodoCorto}.`;

  getEl("kpi-lluvias").textContent = r.alertas_lluvia ?? 0;
  getEl("kpi-lluvias-desc").textContent =
    `Ocasiones ${periodoCorto} en que la lluvia activó el toldo.`;

  const ext = r.activaciones_extender ?? 0;
  const ret = r.activaciones_retraer ?? 0;
  getEl("kpi-movs").textContent = ext + ret;
  getEl("kpi-movs-det").textContent =
    `${ext} veces extendido y ${ret} veces recogido ${periodoCorto}.`;

  getEl("kpi-temp-avg").textContent = r.total_muestras
    ? `${Number(r.temp_promedio).toFixed(1)} °C`
    : "-- °C";
  getEl("kpi-temp-range").textContent = r.total_muestras
    ? `Mínima ${Number(r.temp_min).toFixed(1)} °C · Máxima ${Number(r.temp_max).toFixed(1)} °C ${periodoCorto}.`
    : `Sin lecturas ${periodoCorto}.`;

  actualizarContadoresFiltros(eventos, muestras);
  if (vistaTabla === "eventos") {
    renderizarTablaEventos(eventos);
    tablaEventosDirty = false;
  } else {
    renderizarTablaMuestras(muestras);
    tablaMuestrasDirty = false;
  }
  dibujarGraficaSeries(muestras);
}

function renderizarReporteImpresion(data) {
  const r = data.resumen || {};
  const cfg = data.config_actual || estadoActual?.config || {};
  const politica = data.politica_registro || {};
  const eventos = data.eventos || [];
  const muestras = data.muestras || [];

  const periodoLabel = r.periodo_label || "Hoy";
  const periodoCorto = r.periodo_corto || "hoy";
  const tCub = Number(r.tiempo_cubierto_min ?? 0).toFixed(1);
  const tTot = Number(r.tiempo_total_min ?? 0).toFixed(1);
  const pctExt = Number(r.porcentaje_extendido ?? 0).toFixed(0);
  const lluvias = Number(r.alertas_lluvia ?? 0);
  const ext = Number(r.activaciones_extender ?? 0);
  const ret = Number(r.activaciones_retraer ?? 0);
  const movs = ext + ret;

  const setTxt = (id, txt) => {
    const el = getEl(id);
    if (el) el.textContent = txt;
  };

  setTxt("print-fecha", new Date().toLocaleString("es-MX"));
  setTxt("print-periodo-desc", `Periodo consultado: ${periodoLabel}`);
  setTxt(
    "print-fuente",
    estadoActual?.fuente?.modo === "ESP32_REAL"
      ? `ESP32 (${estadoActual.fuente.esp32_url})`
      : "Simulador local"
  );
  setTxt("print-total-reg", `${r.total_muestras ?? 0} lecturas · ${eventos.length} sucesos`);

  // KPIs planos del reporte impreso
  setTxt("pr-kpi-prot", `${pctExt}%`);
  setTxt("pr-kpi-prot-note", `${tCub} min cubriendo la ropa de ${tTot} min`);
  setTxt("pr-kpi-rain", String(lluvias));
  setTxt(
    "pr-kpi-rain-note",
    lluvias === 0 ? "Sin lluvias registradas" : (lluvias === 1 ? "1 ocasión con lluvia" : `${lluvias} ocasiones con lluvia`)
  );
  setTxt("pr-kpi-movs", String(movs));
  setTxt(
    "pr-kpi-movs-note",
    `${ext} ${ext === 1 ? "vez" : "veces"} extendido · ${ret} ${ret === 1 ? "vez" : "veces"} recogido`
  );
  setTxt("pr-kpi-climate", r.total_muestras ? `${Number(r.temp_promedio).toFixed(1)} °C` : "-- °C");
  setTxt(
    "pr-kpi-climate-note",
    r.total_muestras
      ? `Entre ${Number(r.temp_min).toFixed(1)} y ${Number(r.temp_max).toFixed(1)} °C · Humedad ${Number(r.humedad_promedio ?? 45).toFixed(0)}%`
      : "Sin mediciones"
  );

  // 1. Resumen en palabras simples (para alguien que no lee gráficas)
  const ul = getEl("print-summary-bullets");
  if (ul) {
    if (!r.total_muestras && !eventos.length) {
      ul.innerHTML = `<li>No se registró actividad ${escapeHtml(periodoCorto)}. Cuando haya cambios de clima o movimientos del toldo aparecerán aquí explicados.</li>`;
    } else {
      const bullets = [];
      bullets.push(
        `<strong>Protección de la ropa:</strong> el toldo estuvo cubriendo la ropa durante <strong>${tCub} minutos</strong> (${pctExt}% del tiempo monitoreado ${escapeHtml(periodoCorto)}).`
      );
      if (lluvias > 0) {
        bullets.push(
          `<strong>Lluvia detectada:</strong> llovió en <strong>${lluvias} ${lluvias === 1 ? "ocasión" : "ocasiones"}</strong> y el sistema extendió el toldo para evitar que se mojara la ropa.`
        );
      } else {
        bullets.push(
          `<strong>Sin lluvia:</strong> no se detectaron lluvias ${escapeHtml(periodoCorto)}.`
        );
      }
      if (r.total_muestras) {
        const tempDesc = describirTemperatura(Number(r.temp_promedio));
        bullets.push(
          `<strong>Ambiente general:</strong> el clima fue mayormente <strong>${tempDesc}</strong>, con temperatura promedio de <strong>${Number(r.temp_promedio).toFixed(1)} °C</strong> (mínima ${Number(r.temp_min).toFixed(1)} °C, máxima ${Number(r.temp_max).toFixed(1)} °C) y humedad promedio de <strong>${Number(r.humedad_promedio ?? 45).toFixed(0)}%</strong>.`
        );
      }
      bullets.push(
        `<strong>Actividad del mecanismo:</strong> el toldo realizó <strong>${movs} ${movs === 1 ? "movimiento" : "movimientos"}</strong> en total (${ext} ${ext === 1 ? "extensión" : "extensiones"} y ${ret} ${ret === 1 ? "recogida" : "recogidas"}).`
      );
      ul.innerHTML = bullets.map((b) => `<li>${b}</li>`).join("");
    }
  }

  // 2. Desglose simple del clima (sin gráficas)
  const distPct = r.distribucion_nodo_pct || {
    SISTEMA_ESTABLE: 0,
    CONFORT_SOLAR: 0,
    PROTECCION_LLUVIA: 0,
  };
  const climateBody = getEl("print-climate-tbody");
  if (climateBody) {
    const rows = [
      {
        dot: "pr-dot-green",
        barColor: "#246b47",
        label: "Clima tranquilo (foco verde)",
        pct: Number(distPct.SISTEMA_ESTABLE || 0),
        meaning: "Sin lluvia ni calor excesivo; la ropa puede secarse al aire libre.",
      },
      {
        dot: "pr-dot-amber",
        barColor: "#d97706",
        label: "Sol o calor fuerte (foco ámbar)",
        pct: Number(distPct.CONFORT_SOLAR || 0),
        meaning: "La temperatura o la luz solar superaron el límite configurado.",
      },
      {
        dot: "pr-dot-blue",
        barColor: "#24578a",
        label: "Lluvia o humedad alta (foco azul)",
        pct: Number(distPct.PROTECCION_LLUVIA || 0),
        meaning: "Condición de riesgo de agua; el toldo protegió la ropa tendida.",
      },
    ];
    climateBody.innerHTML = rows.map((row) => `
      <tr>
        <td><span class="pr-dot ${row.dot}"></span>${row.label}</td>
        <td>
          <strong>${row.pct.toFixed(0)}%</strong>
          <span class="pr-bar-track"><span class="pr-bar-fill" style="width:${Math.min(100, Math.max(0, row.pct))}%;background:${row.barColor};"></span></span>
        </td>
        <td>${row.meaning}</td>
      </tr>
    `).join("");
  }

  // 3. Reglas activas explicadas en palabras claras
  const uTemp = Number(cfg.umbral_temp ?? 30.0).toFixed(1);
  const uLuz = cfg.umbral_luz ?? 2000;
  const uHum = Number(cfg.umbral_humedad ?? 60.0).toFixed(0);
  const perfilTxt = cfg.perfil_auto === "SECADO_SOLAR"
    ? "Si hace mucho sol sin lluvia, el toldo se mantiene recogido para secar la ropa."
    : "Si hace mucho sol o calor, el toldo también se extiende para dar sombra y proteger la ropa.";
  setTxt(
    "print-rules-text",
    `En modo automático, el toldo cubre la ropa si detecta lluvia, si la humedad alcanza ${uHum}%, si la temperatura llega a ${uTemp} °C o si la luz solar supera ${uLuz} (escala 0 a 4095). ${perfilTxt}`
  );

  // 4. Tabla cronológica clara de sucesos (fallback a lecturas relevantes si aún no hay sucesos)
  const prEventsTbody = getEl("print-events-tbody");
  if (prEventsTbody) {
    if (eventos.length) {
      prEventsTbody.innerHTML = [...eventos].reverse().slice(0, 35).map((ev) => `
        <tr>
          <td>${escapeHtml(ev.timestamp)}</td>
          <td><strong>${escapeHtml(ev.titulo)}</strong></td>
          <td>${escapeHtml(ev.detalle)}</td>
          <td>${escapeHtml(traducir(ev.toldo))} (${escapeHtml(traducir(ev.modo))})</td>
        </tr>
      `).join("");
    } else if (muestras.length) {
      prEventsTbody.innerHTML = [...muestras].reverse().slice(0, 20).map((m) => `
        <tr>
          <td>${escapeHtml(m.timestamp)}</td>
          <td><strong>${escapeHtml(m.motivo_registro || "Lectura relevante")}</strong></td>
          <td>Temp. ${Number(m.temperatura).toFixed(1)} °C, humedad ${Number(m.humedad ?? 45).toFixed(0)}%, ${m.lluvia ? "con lluvia" : "sin lluvia"}.</td>
          <td>${escapeHtml(traducir(m.toldo))} (${escapeHtml(traducir(m.modo || "AUTO"))})</td>
        </tr>
      `).join("");
    } else {
      prEventsTbody.innerHTML = '<tr><td colspan="4">No hay eventos relevantes registrados en este periodo.</td></tr>';
    }
  }

  if (politica.descripcion) {
    setTxt("print-policy-footer", `Bitácora inteligente: ${politica.descripcion}`);
  }
}

function actualizarContadoresFiltros(eventos, muestras) {
  const evCounts = { TODOS: eventos.length, TOLDO: 0, LLUVIA: 0, CLIMA: 0, CONTROL: 0, CONFIG: 0 };
  eventos.forEach((ev) => {
    const t = String(ev.tipo || "").toUpperCase();
    if (Object.prototype.hasOwnProperty.call(evCounts, t)) evCounts[t]++;
  });
  Object.entries(evCounts).forEach(([k, v]) => {
    const el = getEl(`cnt-ev-${k}`);
    if (el) el.textContent = v;
  });

  const mCounts = {
    TODAS: muestras.length,
    LLUVIA: muestras.filter((m) => !!m.lluvia).length,
    EXTENDIDO: muestras.filter((m) => m.toldo === "EXTENDIDO").length,
    CAMBIOS: muestras.filter((m) => !String(m.motivo_registro || "").toLowerCase().includes("periódico")).length,
  };
  Object.entries(mCounts).forEach(([k, v]) => {
    const el = getEl(`cnt-m-${k}`);
    if (el) el.textContent = v;
  });
}

function renderizarTablaEventos(eventos) {
  const tbody = getEl("tbody-eventos");
  const filtrados = filtroEventos === "TODOS"
    ? eventos
    : eventos.filter((ev) => String(ev.tipo || "").toUpperCase() === filtroEventos);

  if (!filtrados.length) {
    const msg = eventos.length
      ? "No hay sucesos de esta categoría en este periodo."
      : "No hay sucesos registrados en este periodo.";
    tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">${msg}</td></tr>`;
    return;
  }

  const labels = {
    LLUVIA: ["Lluvia", "cat-lluvia"],
    TOLDO: ["Toldo", "cat-toldo"],
    CLIMA: ["Clima", "cat-clima"],
    CONTROL: ["Control", "cat-control"],
    CONFIG: ["Ajustes", "cat-config"],
    SISTEMA: ["Sistema", "cat-sistema"],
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
  let filtradas = muestras;
  if (filtroMuestras === "LLUVIA") {
    filtradas = muestras.filter((m) => !!m.lluvia);
  } else if (filtroMuestras === "EXTENDIDO") {
    filtradas = muestras.filter((m) => m.toldo === "EXTENDIDO");
  } else if (filtroMuestras === "CAMBIOS") {
    filtradas = muestras.filter((m) => !String(m.motivo_registro || "").toLowerCase().includes("periódico"));
  }

  if (!filtradas.length) {
    const msg = muestras.length
      ? "No hay lecturas que coincidan con este filtro."
      : "No hay lecturas registradas en este periodo.";
    tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">${msg}</td></tr>`;
    return;
  }

  tbody.innerHTML = [...filtradas].reverse().slice(0, 80).map((m) => `
    <tr>
      <td>${escapeHtml(m.timestamp)}</td>
      <td>${escapeHtml(m.motivo_registro || "Cambio relevante")}</td>
      <td>${Number(m.temperatura).toFixed(1)} °C</td>
      <td>${Number(m.humedad ?? 45).toFixed(0)}%</td>
      <td>${m.luz}</td>
      <td>${m.lluvia ? '<span class="cat-lluvia">Lloviendo</span>' : '<span class="cat-sistema">Sin lluvia</span>'}</td>
      <td><strong>${escapeHtml(traducir(m.toldo))}</strong></td>
      <td>${escapeHtml(traducir(m.modo || "AUTO"))}</td>
    </tr>
  `).join("");
}

function dibujarGraficaSeries(muestras) {
  const canvas = getEl("chart-timeseries");
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetW = Math.round(rect.width * dpr);
  const targetH = Math.round(rect.height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = rect.width;
  const h = rect.height;
  const pad = { top: 22, right: 50, bottom: 28, left: 42 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  const gridColor = isDark ? "rgba(255,255,255,0.08)" : "rgba(29,28,25,0.08)";
  const textColor = isDark ? "#8f8d85" : "#757067";
  const axisFont = modoProyector ? "600 13px 'Segoe UI', sans-serif" : "600 11px 'Segoe UI', sans-serif";

  ctx.clearRect(0, 0, w, h);

  if (!muestras || muestras.length < 2) {
    ctx.fillStyle = textColor;
    ctx.font = modoProyector ? "600 14px 'Segoe UI', sans-serif" : "600 13px 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Se graficará en cuanto haya al menos 2 registros relevantes.", w / 2, h / 2);
    chartHoverPoints = [];
    return;
  }

  const pts = muestras.slice(-60);
  const maxTemp = 50;
  const maxLuz = 4095;
  const maxHum = 100;
  const xAt = (i) => pad.left + (i / (pts.length - 1)) * plotW;
  const yTemp = (v) => pad.top + plotH - (Math.max(0, Math.min(maxTemp, v)) / maxTemp) * plotH;
  const yLuz = (v) => pad.top + plotH - (Math.max(0, Math.min(maxLuz, v)) / maxLuz) * plotH;
  const yHum = (v) => pad.top + plotH - (Math.max(0, Math.min(maxHum, v)) / maxHum) * plotH;

  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.font = axisFont;
  for (let i = 0; i <= 4; i++) {
    const y = pad.top + (plotH / 4) * i;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();

    ctx.fillStyle = isDark ? "#de6458" : "#b43a2f";
    ctx.textAlign = "right";
    ctx.fillText(`${Math.round(maxTemp - (maxTemp / 4) * i)}°`, pad.left - 7, y + 4);

    ctx.fillStyle = isDark ? "#f59e0b" : "#d97706";
    ctx.textAlign = "left";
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

  const stepW = plotW / (pts.length - 1);

  // Bandas de lluvia
  ctx.fillStyle = isDark ? "rgba(94, 155, 214, 0.18)" : "rgba(36, 87, 138, 0.14)";
  pts.forEach((m, i) => {
    if (m.lluvia) {
      const startX = Math.max(pad.left, xAt(i) - stepW / 2);
      const rw = Math.min(w - pad.right - startX, stepW);
      if (rw > 0) ctx.fillRect(startX, pad.top, rw, plotH);
    }
  });

  // Franja superior de toldo extendido (morado coherente con leyenda)
  ctx.fillStyle = isDark ? "#8b5cf6" : "#6d28d9";
  pts.forEach((m, i) => {
    if (m.toldo === "EXTENDIDO") {
      const startX = Math.max(pad.left, xAt(i) - stepW / 2);
      const rw = Math.min(w - pad.right - startX, stepW);
      if (rw > 0) ctx.fillRect(startX, pad.top - 10, rw, 5);
    }
  });

  // Línea punteada de humedad (%)
  ctx.save();
  ctx.strokeStyle = isDark ? "#4da675" : "#246b47";
  ctx.lineWidth = 1.6;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  pts.forEach((m, i) => {
    const x = xAt(i), y = yHum(Number(m.humedad ?? 45));
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.restore();

  // Línea de luz (ámbar coherente con leyenda)
  ctx.strokeStyle = isDark ? "#f59e0b" : "#d97706";
  ctx.lineWidth = 2;
  ctx.beginPath();
  pts.forEach((m, i) => {
    const x = xAt(i), y = yLuz(m.luz);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // Línea de temperatura
  ctx.strokeStyle = isDark ? "#de6458" : "#b43a2f";
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  pts.forEach((m, i) => {
    const x = xAt(i), y = yTemp(m.temperatura);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // Puntos clave
  ctx.fillStyle = isDark ? "#de6458" : "#b43a2f";
  pts.forEach((m, i) => {
    ctx.beginPath();
    ctx.arc(xAt(i), yTemp(m.temperatura), 2.8, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.font = axisFont;
  ctx.fillStyle = textColor;
  ctx.textAlign = "center";
  [0, Math.floor(pts.length / 2), pts.length - 1].forEach((idx) => {
    const ts = (pts[idx].timestamp || "").split(" ")[1] || pts[idx].timestamp || "";
    ctx.fillText(ts, xAt(idx), h - 8);
  });

  chartHoverPoints = pts.map((m, i) => ({ x: xAt(i), y: yTemp(m.temperatura), data: m }));
}

function imprimirReporte() {
  if (reportesActuales) {
    renderizarReporteImpresion(reportesActuales);
  }
  setTimeout(() => window.print(), 80);
}

async function reiniciarReportes() {
  if (!confirm("¿Seguro que deseas borrar todo el historial guardado?")) return;
  try {
    await fetch("/api/reportes/reset", { method: "POST" });
    await cargarReportes(false);
    showToast("Historial borrado");
  } catch {
    showToast("No se pudo borrar el historial", true);
  }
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

  // Micro-modal PIN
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
      if (e.key === "Enter") { e.preventDefault(); cerrarPinModal(pinInput.value.trim()); }
      else if (e.key === "Escape") { e.preventDefault(); cerrarPinModal(null); }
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

  ["in-temp", "in-luz", "in-hum", "in-lluvia"].forEach((id) => {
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
        // Pausar la animación 60 FPS en segundo plano -> 0% lag en Reportes
        if (escenaToldo) escenaToldo.pause();
        cargarReportes(false, true);
      } else {
        if (escenaToldo) escenaToldo.resume();
        if (estadoActual) actualizarUI(estadoActual);
        consultarEstado();
      }
    });
  });

  getEl("btn-source-toggle").addEventListener("click", () => {
    getEl("source-drawer").classList.toggle("hidden");
  });
  getEl("btn-apply-source").addEventListener("click", aplicarFuente);
  document.querySelectorAll('input[name="source-mode"]').forEach((r) => {
    r.addEventListener("change", () => {
      if (r.value === "SIMULADOR") aplicarFuente();
    });
  });

  // Controles del toldo
  getEl("btn-extender").addEventListener("click", () => enviarControl("EXTENDER"));
  getEl("btn-retraer").addEventListener("click", () => enviarControl("RETRAER"));
  getEl("btn-auto").addEventListener("click", () => enviarControl("AUTO"));
  const btnParo = getEl("btn-paro");
  if (btnParo) btnParo.addEventListener("click", paroEmergencia);

  // Presets del simulador (incluyendo 1 gota, llovizna y lluvia fuerte)
  getEl("btn-esc-estable").addEventListener("click", () => enviarControl("ESCENARIO", { escenario: "ESTABLE" }));
  getEl("btn-esc-sol").addEventListener("click", () => enviarControl("ESCENARIO", { escenario: "SOL_INTENSO" }));
  getEl("btn-esc-gota").addEventListener("click", () => enviarControl("ESCENARIO", { escenario: "UNA_GOTA" }));
  getEl("btn-esc-llovizna").addEventListener("click", () => enviarControl("ESCENARIO", { escenario: "LLOVIZNA" }));
  getEl("btn-esc-lluvia").addEventListener("click", () => enviarControl("ESCENARIO", { escenario: "LLUVIA_FUERTE" }));

  // Sliders del simulador (visibles en su propia tarjeta)
  const slTemp = getEl("sim-slider-temp");
  const slLuz = getEl("sim-slider-luz");
  const slHum = getEl("sim-slider-hum");
  const chkVar = getEl("sim-auto-var");
  const enviarSim = () => {
    enviarControl("SET_SENSORES", {
      temperatura: parseFloat(slTemp.value),
      luz: parseInt(slLuz.value, 10),
      humedad: parseFloat(slHum.value),
      auto_variacion: chkVar.checked,
    });
  };
  [slTemp, slLuz, slHum].forEach((sl) => {
    sl.addEventListener("mousedown", () => { sliderBloqueado = true; });
    sl.addEventListener("touchstart", () => { sliderBloqueado = true; });
    sl.addEventListener("input", () => {
      getEl("sim-slider-temp-val").textContent = `${Number(slTemp.value).toFixed(1)} °C`;
      getEl("sim-slider-luz-val").textContent = slLuz.value;
      getEl("sim-slider-hum-val").textContent = `${Number(slHum.value).toFixed(0)}%`;
    });
    sl.addEventListener("change", () => {
      sliderBloqueado = false;
      enviarSim();
    });
  });
  window.addEventListener("mouseup", () => { sliderBloqueado = false; });
  window.addEventListener("touchend", () => { sliderBloqueado = false; });
  chkVar.addEventListener("change", enviarSim);

  // Presets rápidos de lluvia en ajustes
  document.querySelectorAll(".preset-link[data-lluvia]").forEach((btn) => {
    btn.addEventListener("click", () => {
      getEl("in-lluvia").value = btn.dataset.lluvia;
      ultimoEditInputMs["in-lluvia"] = Date.now();
      showToast(`Sensibilidad ajustada a ${btn.dataset.lluvia}. Pulsa Guardar ajustes para aplicar.`);
    });
  });

  // Perfil y guardar ajustes
  document.querySelectorAll(".prof-btn[data-perfil]").forEach((btn) => {
    btn.addEventListener("click", () => cambiarPerfil(btn.dataset.perfil));
  });
  getEl("btn-guardar-config").addEventListener("click", guardarConfig);

  // Periodos de reporte
  document.querySelectorAll("#period-group .period-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      periodoActivo = btn.dataset.periodo;
      document.querySelectorAll("#period-group .period-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      cargarReportes(false);
    });
  });

  getEl("btn-print-rep").addEventListener("click", imprimirReporte);
  getEl("btn-reset-rep").addEventListener("click", reiniciarReportes);

  // Sub-pestañas Simulador / Reglas automáticas
  document.querySelectorAll(".subtab-btn[data-subtab]").forEach((btn) => {
    btn.addEventListener("click", () => activarSubtab(btn.dataset.subtab));
  });

  // Switch tabla eventos / lecturas (renderizado bajo demanda)
  document.querySelectorAll("#table-view-switch .period-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      vistaTabla = btn.dataset.tview;
      document.querySelectorAll("#table-view-switch .period-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      getEl("wrap-eventos").classList.toggle("hidden", vistaTabla !== "eventos");
      getEl("wrap-muestras").classList.toggle("hidden", vistaTabla !== "muestras");
      getEl("filter-bar-eventos").classList.toggle("hidden", vistaTabla !== "eventos");
      getEl("filter-bar-muestras").classList.toggle("hidden", vistaTabla !== "muestras");
      if (reportesActuales) {
        if (vistaTabla === "eventos" && tablaEventosDirty) {
          renderizarTablaEventos(reportesActuales.eventos || []);
          tablaEventosDirty = false;
        } else if (vistaTabla === "muestras" && tablaMuestrasDirty) {
          renderizarTablaMuestras(reportesActuales.muestras || []);
          tablaMuestrasDirty = false;
        }
      }
    });
  });

  // Filtros ágiles por categoría en Sucesos importantes (0ms en memoria)
  document.querySelectorAll("#filter-bar-eventos .filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      filtroEventos = chip.dataset.evfilter || "TODOS";
      document.querySelectorAll("#filter-bar-eventos .filter-chip").forEach((c) => {
        c.classList.toggle("active", c === chip);
      });
      if (reportesActuales) {
        renderizarTablaEventos(reportesActuales.eventos || []);
      }
    });
  });

  // Filtros ágiles en Lecturas guardadas (0ms en memoria)
  document.querySelectorAll("#filter-bar-muestras .filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      filtroMuestras = chip.dataset.mfilter || "TODAS";
      document.querySelectorAll("#filter-bar-muestras .filter-chip").forEach((c) => {
        c.classList.toggle("active", c === chip);
      });
      if (reportesActuales) {
        renderizarTablaMuestras(reportesActuales.muestras || []);
      }
    });
  });

  window.addEventListener("beforeprint", () => {
    if (reportesActuales) renderizarReporteImpresion(reportesActuales);
  });

  // Tooltip de gráfica (mouse + táctil + clamp < 400px)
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
    if (minD > 32) {
      tooltip.classList.add("hidden");
      return;
    }
    const m = closest.data;
    tooltip.innerHTML = `
      <strong>${escapeHtml(m.timestamp)}</strong><br>
      ${escapeHtml(m.motivo_registro || "Lectura guardada")}<br>
      Temp: ${Number(m.temperatura).toFixed(1)} °C · Humedad: ${Number(m.humedad ?? 45).toFixed(0)}% · Luz: ${m.luz}<br>
      ${m.lluvia ? "Lloviendo" : "Sin lluvia"} · Toldo: ${escapeHtml(traducir(m.toldo))}
    `;
    tooltip.classList.remove("hidden");
    const tipW = tooltip.offsetWidth || 200;
    const tipH = tooltip.offsetHeight || 64;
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

  window.addEventListener("resize", () => {
    if (tabActiva === "reportes" && reportesActuales) {
      dibujarGraficaSeries(reportesActuales.muestras || []);
    }
  });
}

document.addEventListener("DOMContentLoaded", () => {
  const canvas = getEl("escena-toldo");
  if (canvas && window.EscenaToldo) {
    escenaToldo = new window.EscenaToldo(canvas, {
      onProgressVisual: sincronizarProgresoVisual,
    });
  }
  bindEvents();
  consultarEstado();
  cargarReportes(false, false);
  setInterval(() => {
    if (tabActiva === "reportes") cargarReportes(false, false);
  }, 5000);
});
