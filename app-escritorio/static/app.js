/* ==========================================================================
   Control de Toldo — Lógica de interfaz, animación en tiempo real y reportes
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
  SECADO_SOLAR: "El toldo queda recogido para secar la ropa; solo sale si llueve o hay humedad alta.",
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

// ---------------- ACTUALIZAR INTERFAZ PRINCIPAL ----------------
function actualizarUI(data) {
  estadoActual = data;
  const sensores = data.sensores || {};
  const actuadores = data.actuadores || {};
  const config = data.config || {};
  const fuente = data.fuente || {};

  const luz = sensores.luz ?? 0;
  const temp = Number(sensores.temperatura ?? 0);
  const hum = Number(sensores.humedad ?? 45.0);
  const lluvia = !!sensores.lluvia;
  const uLuz = config.umbral_luz ?? 2000;
  const uTemp = config.umbral_temp ?? 30.0;
  const uHum = Number(config.umbral_humedad ?? 60.0);
  const uLluvia = config.umbral_lluvia ?? 2500;
  const extendido = actuadores.toldo === "EXTENDIDO";
  const moviendo = !!actuadores.motor_moviendo;
  const progreso = typeof actuadores.progreso_toldo === "number"
    ? Math.max(0, Math.min(100, actuadores.progreso_toldo))
    : (extendido ? 100 : 0);

  // 1. Alimentar escena Canvas 60fps
  if (escenaToldo) {
    escenaToldo.setEstado({
      progreso,
      luz,
      temperatura: temp,
      umbralLuz: uLuz,
      umbralTemp: uTemp,
      lluvia,
      motorMoviendo: moviendo,
      direccionMotor: actuadores.direccion_motor || "DETENIDO",
      nodo: data.nodo || "SISTEMA_ESTABLE",
    });
  }

  // 2. Conexión y fuente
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

  const simLab = getEl("sim-lab");
  if (simLab) simLab.classList.toggle("hidden", !esSimulador);
  const srcErr = getEl("source-error-msg");
  if (srcErr) srcErr.textContent = fuente.ultimo_error || "";

  document.querySelectorAll('input[name="source-mode"]').forEach((r) => {
    r.checked = r.value === (fuente.modo || "SIMULADOR");
  });

  // 3. Franja de estado bajo el patio (Rojo=calor/sol, Azul=lluvia/humedad, Verde=normal)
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
  getEl("status-reason").textContent = data.motivo || "Sistema en monitoreo";
  getEl("status-dot").style.background = dotColor;

  const badgeModo = getEl("status-mode-badge");
  badgeModo.textContent = data.modo_automatico ? "Automático" : "Manual";
  badgeModo.classList.toggle("manual", !data.modo_automatico);

  getEl("status-pct").textContent = `${progreso}%`;
  getEl("stage-progress-fill").style.width = `${progreso}%`;

  // 4. Botones de control
  const esAuto = !!data.modo_automatico;
  const extActivo = !esAuto && (extendido || actuadores.direccion_motor === "EXTENDIENDO");
  getEl("btn-extender").classList.toggle("is-active", extActivo);
  getEl("btn-retraer").classList.toggle("is-active", !esAuto && !extActivo);
  getEl("btn-auto").classList.toggle("is-active", esAuto);

  const btnRain = getEl("btn-toggle-lluvia");
  if (btnRain) {
    btnRain.classList.toggle("active", lluvia);
    btnRain.textContent = lluvia ? "Detener lluvia" : "Activar lluvia";
  }

  // 5. Panel Clima actual (con barra térmica a color)
  getEl("val-temp").textContent = `${temp.toFixed(1)} °C`;
  getEl("bar-temp").style.width = `${Math.min(100, Math.max(0, (temp / 50) * 100))}%`;
  getEl("mark-temp").style.left = `${Math.min(100, Math.max(0, (uTemp / 50) * 100))}%`;

  getEl("val-luz").textContent = `${luz} / 4095`;
  getEl("bar-luz").style.width = `${Math.min(100, Math.max(0, (luz / 4095) * 100))}%`;
  getEl("mark-luz").style.left = `${Math.min(100, Math.max(0, (uLuz / 4095) * 100))}%`;

  getEl("val-hum").textContent = `${hum.toFixed(0)}%`;
  getEl("bar-hum").style.width = `${Math.min(100, Math.max(0, hum))}%`;
  getEl("mark-hum").style.left = `${Math.min(100, Math.max(0, uHum))}%`;

  const elLluvia = getEl("val-lluvia");
  elLluvia.textContent = lluvia ? "Lloviendo ahora" : "Sin lluvia";
  elLluvia.classList.toggle("wet", lluvia);
  getEl("card-sensores").classList.toggle("alerta-lluvia", lluvia);

  const ledDot = getEl("led-dot");
  const valLed = getEl("val-led");
  if (data.nodo === "PROTECCION_LLUVIA") {
    ledDot.style.background = "#2563eb";
    valLed.textContent = "Azul (lluvia o humedad)";
  } else if (data.nodo === "CONFORT_SOLAR") {
    ledDot.style.background = "#c53030";
    valLed.textContent = "Rojo (calor o sol)";
  } else {
    ledDot.style.background = "#1f7a4c";
    valLed.textContent = "Verde (normal)";
  }

  getEl("val-motor-estado").textContent = moviendo
    ? (actuadores.direccion_motor === "EXTENDIENDO" ? "Extendiendo" : "Recogiendo")
    : "Detenido";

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

  // 8. Inputs de umbrales en primera carga
  if (primeraCarga && data.config) {
    getEl("in-temp").value = uTemp;
    getEl("in-luz").value = uLuz;
    getEl("in-hum").value = uHum;
    getEl("in-lluvia").value = uLluvia;
    if (fuente.esp32_url) getEl("in-esp32-url").value = fuente.esp32_url;
    primeraCarga = false;
  }
}

// ---------------- PETICIONES AL SERVIDOR ----------------
async function consultarEstado() {
  try {
    const res = await fetch("/api/estado");
    if (!res.ok) throw new Error();
    const data = await res.json();
    actualizarUI(data);
  } catch {
    const connInd = getEl("conn-indicator");
    if (connInd) connInd.classList.add("offline");
    const connText = getEl("conn-text");
    if (connText) connText.textContent = "Sin conexión";
  }
}

async function enviarControl(accion, extra = {}) {
  try {
    const res = await fetch("/api/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accion, ...extra }),
    });
    if (!res.ok) throw new Error();
    await consultarEstado();
    if (tabActiva === "reportes") cargarReportes(false);
    if (accion === "EXTENDER") showToast("Extendiendo el toldo");
    else if (accion === "RETRAER") showToast("Recogiendo el toldo");
    else if (accion === "AUTO") showToast("Modo automático activado");
  } catch {
    showToast("No se pudo enviar la orden", true);
  }
}

async function cambiarPerfil(perfil) {
  try {
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ perfil_auto: perfil }),
    });
    if (!res.ok) throw new Error();
    await consultarEstado();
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
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        umbral_temp: temp,
        umbral_luz: luz,
        umbral_humedad: hum,
        umbral_lluvia: lluvia,
      }),
    });
    if (!res.ok) throw new Error();
    await consultarEstado();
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
async function cargarReportes(notificar = false) {
  try {
    const res = await fetch(`/api/reportes?periodo=${encodeURIComponent(periodoActivo)}&limite=120`);
    if (!res.ok) throw new Error();
    const data = await res.json();
    reportesActuales = data;
    renderizarReportes(data);
    if (notificar) showToast("Reportes actualizados");
  } catch {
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

  renderizarTablaEventos(eventos);
  renderizarTablaMuestras(muestras);
  dibujarGraficaSeries(muestras);
  dibujarGraficaDonut(r.distribucion_nodo_pct || r.distribucion_nodo || {}, Boolean(r.distribucion_nodo_pct), r.total_muestras || 0);
  renderizarReporteImpresion(data);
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
        dot: "pr-dot-red",
        barColor: "#b43a2f",
        label: "Sol o calor fuerte (foco rojo)",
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

function renderizarTablaEventos(eventos) {
  const tbody = getEl("tbody-eventos");
  if (!eventos.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No hay sucesos registrados en este periodo.</td></tr>';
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
    tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No hay lecturas registradas en este periodo.</td></tr>';
    return;
  }

  tbody.innerHTML = [...muestras].reverse().slice(0, 80).map((m) => `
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

  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = rect.width;
  const h = rect.height;
  const pad = { top: 16, right: 48, bottom: 28, left: 42 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  const gridColor = isDark ? "rgba(255,255,255,0.08)" : "rgba(29,28,25,0.08)";
  const textColor = isDark ? "#8f8d85" : "#757067";

  ctx.clearRect(0, 0, w, h);

  if (!muestras || muestras.length < 2) {
    ctx.fillStyle = textColor;
    ctx.font = "600 13px 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Se graficará en cuanto haya al menos 2 registros relevantes.", w / 2, h / 2);
    chartHoverPoints = [];
    return;
  }

  const pts = muestras.slice(-60);
  const maxTemp = 50;
  const maxLuz = 4095;
  const xAt = (i) => pad.left + (i / (pts.length - 1)) * plotW;
  const yTemp = (v) => pad.top + plotH - (Math.max(0, Math.min(maxTemp, v)) / maxTemp) * plotH;
  const yLuz = (v) => pad.top + plotH - (Math.max(0, Math.min(maxLuz, v)) / maxLuz) * plotH;

  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.font = "600 11px 'Segoe UI', sans-serif";
  for (let i = 0; i <= 4; i++) {
    const y = pad.top + (plotH / 4) * i;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();

    ctx.fillStyle = isDark ? "#de6458" : "#b43a2f";
    ctx.textAlign = "right";
    ctx.fillText(`${Math.round(maxTemp - (maxTemp / 4) * i)}°`, pad.left - 7, y + 4);

    ctx.fillStyle = isDark ? "#5e9bd6" : "#24578a";
    ctx.textAlign = "left";
    ctx.fillText(`${Math.round(maxLuz - (maxLuz / 4) * i)}`, w - pad.right + 7, y + 4);
  }

  const stepW = plotW / (pts.length - 1);
  ctx.fillStyle = "rgba(36, 87, 138, 0.14)";
  pts.forEach((m, i) => {
    if (m.lluvia) {
      const startX = Math.max(pad.left, xAt(i) - stepW / 2);
      const rw = Math.min(w - pad.right - startX, stepW);
      if (rw > 0) ctx.fillRect(startX, pad.top, rw, plotH);
    }
  });

  // Línea de luz
  ctx.strokeStyle = isDark ? "#5e9bd6" : "#24578a";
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

  // Puntos clave sobre la línea
  ctx.fillStyle = isDark ? "#de6458" : "#b43a2f";
  pts.forEach((m, i) => {
    ctx.beginPath();
    ctx.arc(xAt(i), yTemp(m.temperatura), 2.5, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.fillStyle = textColor;
  ctx.textAlign = "center";
  [0, Math.floor(pts.length / 2), pts.length - 1].forEach((idx) => {
    const ts = (pts[idx].timestamp || "").split(" ")[1] || pts[idx].timestamp || "";
    ctx.fillText(ts, xAt(idx), h - 8);
  });

  chartHoverPoints = pts.map((m, i) => ({ x: xAt(i), y: yTemp(m.temperatura), data: m }));
}

function dibujarGraficaDonut(dist, esPorcentaje = false, totalRegistros = 0) {
  const canvas = getEl("chart-donut");
  const legend = getEl("donut-legend");
  if (!canvas || !legend) return;

  const dpr = window.devicePixelRatio || 1;
  const size = 148;
  canvas.width = size * dpr;
  canvas.height = size * dpr;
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
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(117,112,103,0.22)";
    ctx.lineWidth = thick;
    ctx.stroke();
  } else {
    let start = -Math.PI / 2;
    items.forEach((it) => {
      if (!it.val) return;
      const ang = (it.val / total) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, start, start + ang);
      ctx.strokeStyle = it.color;
      ctx.lineWidth = thick;
      ctx.stroke();
      start += ang;
    });
  }

  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  ctx.fillStyle = isDark ? "#efeee8" : "#1d1c19";
  ctx.font = "700 18px 'Segoe UI', sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(esPorcentaje ? totalRegistros : Math.round(total), cx, cy + 4);
  ctx.fillStyle = isDark ? "#8f8d85" : "#757067";
  ctx.font = "600 10px 'Segoe UI', sans-serif";
  ctx.fillText("registros", cx, cy + 18);

  legend.innerHTML = items.map((it) => {
    const pct = total ? (esPorcentaje ? it.val : (it.val / total) * 100).toFixed(0) : "0";
    return `
      <div class="d-row">
        <span class="d-left"><i class="d-dot" style="background:${it.color}"></i>${it.label}</span>
        <strong>${pct}%</strong>
      </div>
    `;
  }).join("");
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

// ---------------- EVENTOS ----------------
function bindEvents() {
  getEl("btn-theme").addEventListener("click", () => {
    const html = document.documentElement;
    const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
    html.setAttribute("data-theme", next);
    getEl("theme-label").textContent = next === "dark" ? "Modo claro" : "Modo oscuro";
    if (tabActiva === "reportes" && reportesActuales) {
      dibujarGraficaSeries(reportesActuales.muestras || []);
      dibujarGraficaDonut(
        reportesActuales.resumen?.distribucion_nodo_pct || reportesActuales.resumen?.distribucion_nodo || {},
        Boolean(reportesActuales.resumen?.distribucion_nodo_pct),
        reportesActuales.resumen?.total_muestras || 0
      );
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

  // Presets del simulador
  getEl("btn-esc-estable").addEventListener("click", () => enviarControl("ESCENARIO", { escenario: "ESTABLE" }));
  getEl("btn-esc-sol").addEventListener("click", () => enviarControl("ESCENARIO", { escenario: "SOL_INTENSO" }));
  getEl("btn-toggle-lluvia").addEventListener("click", () => enviarControl("TOGGLE_LLUVIA"));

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
  chkVar.addEventListener("change", enviarSim);

  // Presets rápidos de lluvia en ajustes
  document.querySelectorAll(".preset-link[data-lluvia]").forEach((btn) => {
    btn.addEventListener("click", () => {
      getEl("in-lluvia").value = btn.dataset.lluvia;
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

  // Switch tabla eventos / lecturas
  document.querySelectorAll("#table-view-switch .period-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      vistaTabla = btn.dataset.tview;
      document.querySelectorAll("#table-view-switch .period-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      getEl("wrap-eventos").classList.toggle("hidden", vistaTabla !== "eventos");
      getEl("wrap-muestras").classList.toggle("hidden", vistaTabla !== "muestras");
    });
  });

  // Tooltip de gráfica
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
    if (minD > 28) {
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
    tooltip.style.left = `${Math.min(rect.width - 220, Math.max(8, closest.x + 10))}px`;
    tooltip.style.top = `${Math.max(8, closest.y - 54)}px`;
    tooltip.classList.remove("hidden");
  });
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
    escenaToldo = new window.EscenaToldo(canvas);
  }
  bindEvents();
  consultarEstado();
  cargarReportes(false);
  setInterval(consultarEstado, 1200);
  setInterval(() => {
    if (tabActiva === "reportes") cargarReportes(false);
  }, 5000);
});
