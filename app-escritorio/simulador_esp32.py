from collections import deque
import csv
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
import queue
import random
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    import requests
except ImportError:
    requests = None

HOST = "127.0.0.1"
PORT = 8080

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
CSV_PATH = os.path.join(BASE_DIR, "historial_sensores_toldo.csv")
EVENTS_CSV_PATH = os.path.join(BASE_DIR, "historial_eventos_toldo.csv")

CSV_HEADERS = [
    "timestamp",
    "luz",
    "temperatura",
    "humedad",
    "lluvia",
    "lluvia_raw",
    "toldo",
    "progreso_toldo",
    "nodo",
    "modo_automatico",
    "perfil_auto",
    "motivo_registro",
]

EVENTS_CSV_HEADERS = [
    "timestamp",
    "tipo",
    "titulo",
    "detalle",
    "toldo",
    "modo",
]

PERFILES_VALIDOS = {"PROTECCION_TOTAL", "SECADO_SOLAR"}
MODOS_FUENTE_VALIDOS = {"SIMULADOR", "ESP32_REAL"}
PERIODOS_VALIDOS = {"hoy", "semana", "mes", "todo"}

MOTOR_TICK_SEG = 0.04
MOTOR_VELOCIDAD_PCT_SEG = 50.0  # 100% / 2.0s exactos con reloj monotónico (sin jitter Windows)
SIM_TICK_SEG = 2.0
REGISTRO_EVAL_TICK_SEG = 3.0
ESP32_TIMEOUT_SEG = 2.0

# Política de registro inteligente (por eventos y cambios reales, nunca spam cada 2-3 s)
DELTA_TEMP_REGISTRO = 1.0     # °C de variación mínima para guardar lectura
DELTA_LUZ_REGISTRO = 250      # Unidades ADC (0-4095) de cambio en luz solar
DELTA_HUMEDAD_REGISTRO = 5.0  # % de cambio mínimo en humedad
HEARTBEAT_SEG = 300           # 5 min: 1 lectura de control si todo estuvo estable
MAX_CSV_ROWS = 2500           # Tope de filas en CSV para evitar archivos gigantes
MAX_EVENTS_ROWS = 600         # Tope de eventos persistidos

# Registrar tipos MIME explícitos para asegurar compatibilidad en Windows
mimetypes.add_type("text/html", ".html")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/json", ".json")
mimetypes.add_type("image/png", ".png")
mimetypes.add_type("image/svg+xml", ".svg")


def _parse_bool(valor, default=False):
    if isinstance(valor, bool):
        return valor
    if isinstance(valor, (int, float)):
        return valor != 0
    if isinstance(valor, str):
        limpio = valor.strip().lower()
        if limpio in {"1", "true", "si", "sí", "yes", "on"}:
            return True
        if limpio in {"0", "false", "no", "off", ""}:
            return False
    return default


def _normalizar_url(url):
    limpia = (url or "").strip().rstrip("/")
    if limpia and not limpia.startswith(("http://", "https://")):
        limpia = "http://" + limpia
    return limpia


class SimuladorToldo:
    """Máquina de estados thread-safe, proxy ESP32 y motor de reportes del toldo."""

    def __init__(self, csv_path=CSV_PATH, events_csv_path=EVENTS_CSV_PATH):
        self.csv_path = csv_path
        self.events_csv_path = events_csv_path
        self.lock = threading.Lock()
        self.csv_lock = threading.Lock()
        self.events_csv_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._threads = []

        self.estado = {
            "luz": 1100,
            "temperatura": 25.0,
            "humedad": 45.0,
            "lluvia": False,
            "lluvia_raw": 3950,
            "intensidad_lluvia": 0,  # 0=seco, 1=1 gota (3550), 2=llovizna (2400), 3=lluvia fuerte (950)
            "umbral_luz": 2000,
            "umbral_temp": 30.0,
            "umbral_lluvia": 2500,
            "umbral_humedad": 60.0,
            "modo_automatico": True,
            "perfil_auto": "PROTECCION_TOTAL",
            "toldo": "EN_REPOSO",
            "objetivo_toldo": "EN_REPOSO",
            "progreso_toldo": 0,
            "motor_moviendo": False,
            "direccion_motor": "DETENIDO",
            "nodo": "SISTEMA_ESTABLE",
            "led_color": "VERDE",
            "motivo": "Clima tranquilo: el toldo permanece recogido",
            "auto_variacion": True,
        }

        self.fuente = {
            "modo": "SIMULADOR",
            "esp32_url": "http://192.168.1.100",
            "conectado": True,
            "ultimo_error": "",
        }

        self.muestras = deque(maxlen=MAX_CSV_ROWS)
        self.eventos = deque(maxlen=MAX_EVENTS_ROWS)
        self.contadores = {
            "activaciones_extender": 0,
            "activaciones_retraer": 0,
            "alertas_lluvia": 0,
        }
        self._ultimo_estado_remoto = None
        self._ultima_muestra_guardada = None
        self._ultimo_registro_ts = None
        self._registros_omitidos = 0
        self._escrituras_csv = 0
        self._escrituras_eventos = 0
        self._last_motor_ts = time.monotonic()
        self._ts_cache = {}
        self._cola_eventos_csv = queue.SimpleQueue()

        with self.lock:
            self._evaluar_logica_locked()

        self.cargar_csv_inicial()
        self.cargar_eventos_csv_inicial()

    @staticmethod
    def _ahora_iso():
        return datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    @staticmethod
    def _parse_timestamp(ts_str):
        if not ts_str:
            return None
        limpio = str(ts_str).strip()
        try:
            return datetime.strptime(limpio, "%Y-%m-%d %H:%M:%S")
        except ValueError:
            try:
                return datetime.fromisoformat(limpio)
            except ValueError:
                return None

    def _parse_timestamp_cached(self, ts_str):
        if not ts_str:
            return None
        key = str(ts_str).strip()
        cached = self._ts_cache.get(key)
        if cached is not None:
            return cached
        dt = self._parse_timestamp(key)
        if dt is not None:
            if len(self._ts_cache) > 6000:
                self._ts_cache.clear()
            self._ts_cache[key] = dt
        return dt

    def _flush_eventos_csv(self):
        while True:
            try:
                evento, compactar_eventos, eventos_snap = self._cola_eventos_csv.get_nowait()
            except queue.Empty:
                break
            with self.events_csv_lock:
                try:
                    if compactar_eventos and eventos_snap is not None:
                        with open(self.events_csv_path, "w", encoding="utf-8", newline="") as f:
                            writer = csv.writer(f)
                            writer.writerow(EVENTS_CSV_HEADERS)
                            for ev in eventos_snap[-MAX_EVENTS_ROWS:]:
                                writer.writerow([ev[col] for col in EVENTS_CSV_HEADERS])
                    else:
                        necesita_header = (
                            not os.path.isfile(self.events_csv_path)
                            or os.path.getsize(self.events_csv_path) == 0
                        )
                        with open(self.events_csv_path, "a", encoding="utf-8", newline="") as f:
                            writer = csv.writer(f)
                            if necesita_header:
                                writer.writerow(EVENTS_CSV_HEADERS)
                            writer.writerow([evento[col] for col in EVENTS_CSV_HEADERS])
                except OSError:
                    pass

    def _registrar_evento_locked(self, tipo, titulo, detalle=None):
        texto_detalle = detalle if detalle is not None else titulo
        evento = {
            "timestamp": self._ahora_iso(),
            "tipo": tipo,
            "titulo": titulo,
            "detalle": texto_detalle,
            "mensaje": texto_detalle,
            "toldo": self.estado["toldo"],
            "modo": "AUTO" if self.estado["modo_automatico"] else "MANUAL",
        }
        self.eventos.append(evento)
        self._escrituras_eventos += 1
        compactar_eventos = self._escrituras_eventos % 40 == 0
        eventos_snap = list(self.eventos) if compactar_eventos else None
        # Encolar escritura a disco fuera de self.lock para nunca frenar /api/estado ni el motor
        self._cola_eventos_csv.put((evento, compactar_eventos, eventos_snap))

    def _aplicar_objetivo_toldo_locked(self, nuevo_objetivo):
        anterior = self.estado["objetivo_toldo"]
        if nuevo_objetivo == anterior:
            return

        self.estado["objetivo_toldo"] = nuevo_objetivo
        self.estado["toldo"] = nuevo_objetivo

        if nuevo_objetivo == "EXTENDIDO":
            self.contadores["activaciones_extender"] += 1
            self._registrar_evento_locked(
                "TOLDO",
                "Extensión de toldo iniciada",
                self.estado.get("motivo") or "Extensión de toldo iniciada",
            )
            if self.estado["progreso_toldo"] < 100:
                self.estado["motor_moviendo"] = True
                self.estado["direccion_motor"] = "EXTENDIENDO"
                self._last_motor_ts = time.monotonic()
            else:
                self.estado["motor_moviendo"] = False
                self.estado["direccion_motor"] = "DETENIDO"
        else:
            self.contadores["activaciones_retraer"] += 1
            self._registrar_evento_locked(
                "TOLDO",
                "Retracción de toldo iniciada",
                self.estado.get("motivo") or "Retracción de toldo iniciada",
            )
            if self.estado["progreso_toldo"] > 0:
                self.estado["motor_moviendo"] = True
                self.estado["direccion_motor"] = "RETRAYENDO"
                self._last_motor_ts = time.monotonic()
            else:
                self.estado["motor_moviendo"] = False
                self.estado["direccion_motor"] = "DETENIDO"

    def _evaluar_logica_locked(self):
        e = self.estado
        luz = e["luz"]
        u_luz = e["umbral_luz"]
        temp = e["temperatura"]
        u_temp = e["umbral_temp"]
        clima_humedo = e["humedad"] >= e["umbral_humedad"]

        if e["lluvia"] or clima_humedo:
            e["nodo"] = "PROTECCION_LLUVIA"
            e["led_color"] = "AZUL"
            objetivo_auto = "EXTENDIDO"
            if e["lluvia"] and clima_humedo:
                motivo_auto = (
                    f"Lluvia y humedad alta ({e['humedad']:.0f}% >= {e['umbral_humedad']:.0f}%): "
                    "toldo extendido para proteger la ropa"
                )
            elif e["lluvia"]:
                motivo_auto = "Lluvia detectada: toldo extendido para proteger la ropa tendida"
            else:
                motivo_auto = (
                    f"Humedad alta ({e['humedad']:.0f}% >= {e['umbral_humedad']:.0f}%): "
                    "toldo extendido para proteger la ropa"
                )
        elif luz >= u_luz or temp >= u_temp:
            e["nodo"] = "CONFORT_SOLAR"
            e["led_color"] = "ROJO"
            mucha_luz = luz >= u_luz
            mucho_calor = temp >= u_temp
            secado = e["perfil_auto"] == "SECADO_SOLAR"
            objetivo_auto = "EN_REPOSO" if secado else "EXTENDIDO"
            accion_txt = (
                "toldo recogido para secar la ropa"
                if secado
                else "toldo extendido para proteger la ropa"
            )
            if mucha_luz and mucho_calor:
                motivo_auto = f"Sol y temperatura altos: {accion_txt}"
            elif mucho_calor:
                motivo_auto = f"Temperatura alta ({temp:.1f} °C >= {u_temp:.1f} °C): {accion_txt}"
            else:
                motivo_auto = f"Luz solar intensa ({luz} >= {u_luz}): {accion_txt}"
        else:
            e["nodo"] = "SISTEMA_ESTABLE"
            e["led_color"] = "VERDE"
            objetivo_auto = "EN_REPOSO"
            motivo_auto = "Clima tranquilo: el toldo permanece recogido"

        if e["modo_automatico"]:
            e["motivo"] = motivo_auto
            self._aplicar_objetivo_toldo_locked(objetivo_auto)
        else:
            e["motivo"] = f"Control manual activo ({e['toldo']})"

    def _fluctuar_sensores_locked(self):
        e = self.estado
        if not e["auto_variacion"]:
            return
        # Micro-variación realista y suave para no generar ruido excesivo en reposo
        e["luz"] = max(100, min(4095, e["luz"] + random.randint(-12, 12)))
        e["temperatura"] = round(
            max(18.0, min(42.0, e["temperatura"] + random.uniform(-0.12, 0.12))), 1
        )
        e["humedad"] = round(
            max(20.0, min(95.0, e["humedad"] + random.uniform(-0.4, 0.4))), 1
        )
        nivel = e.get("intensidad_lluvia", 3 if e["lluvia"] else 0)
        if nivel == 3:
            e["lluvia_raw"] = max(400, min(1350, e["lluvia_raw"] + random.randint(-20, 20)))
        elif nivel == 2:
            e["lluvia_raw"] = max(2100, min(2460, e["lluvia_raw"] + random.randint(-15, 15)))
        elif nivel == 1:
            e["lluvia_raw"] = max(3480, min(3580, e["lluvia_raw"] + random.randint(-10, 10)))
        else:
            e["lluvia_raw"] = max(3880, min(4080, e["lluvia_raw"] + random.randint(-15, 15)))

    def _tick_motor_locked(self):
        e = self.estado
        ahora = time.monotonic()
        if not e["motor_moviendo"]:
            self._last_motor_ts = ahora
            return

        dt = max(0.001, min(0.25, ahora - self._last_motor_ts))
        self._last_motor_ts = ahora
        delta = dt * MOTOR_VELOCIDAD_PCT_SEG

        if e["objetivo_toldo"] == "EXTENDIDO":
            e["progreso_toldo"] = round(min(100.0, float(e["progreso_toldo"]) + delta), 1)
            if e["progreso_toldo"] >= 100.0:
                e["progreso_toldo"] = 100.0
                e["motor_moviendo"] = False
                e["direccion_motor"] = "DETENIDO"
            else:
                e["direccion_motor"] = "EXTENDIENDO"
        else:
            e["progreso_toldo"] = round(max(0.0, float(e["progreso_toldo"]) - delta), 1)
            if e["progreso_toldo"] <= 0.0:
                e["progreso_toldo"] = 0.0
                e["motor_moviendo"] = False
                e["direccion_motor"] = "DETENIDO"
            else:
                e["direccion_motor"] = "RETRAYENDO"

    def _construir_estado_locked(self):
        e = self.estado
        f = self.fuente
        return {
            "modo_automatico": e["modo_automatico"],
            "perfil_auto": e["perfil_auto"],
            "nodo": e["nodo"],
            "motivo": e["motivo"],
            "sensores": {
                "luz": e["luz"],
                "temperatura": e["temperatura"],
                "humedad": e["humedad"],
                "lluvia": e["lluvia"],
                "lluvia_raw": e["lluvia_raw"],
                "intensidad_lluvia": e.get("intensidad_lluvia", 3 if e["lluvia"] else 0),
            },
            "actuadores": {
                "toldo": e["toldo"],
                "motor_moviendo": e["motor_moviendo"],
                "direccion_motor": e["direccion_motor"],
                "progreso_toldo": round(float(e["progreso_toldo"]), 1),
                "velocidad_motor": MOTOR_VELOCIDAD_PCT_SEG if e["motor_moviendo"] else 0.0,
                "led_color": e["led_color"],
            },
            "config": {
                "umbral_luz": e["umbral_luz"],
                "umbral_temp": e["umbral_temp"],
                "umbral_lluvia": e["umbral_lluvia"],
                "umbral_humedad": e["umbral_humedad"],
                "perfil_auto": e["perfil_auto"],
            },
            "fuente": {
                "modo": f["modo"],
                "esp32_url": f["esp32_url"],
                "conectado": f["conectado"],
                "auto_variacion": e["auto_variacion"],
                "ultimo_error": f["ultimo_error"],
            },
        }

    def _normalizar_estado_remoto(self, raw, fuente_snapshot, auto_variacion):
        sensores = raw.get("sensores") if isinstance(raw.get("sensores"), dict) else {}
        actuadores = raw.get("actuadores") if isinstance(raw.get("actuadores"), dict) else {}
        config = raw.get("config") if isinstance(raw.get("config"), dict) else {}

        umbral_luz = int(config.get("umbral_luz", 2000))
        umbral_temp = float(config.get("umbral_temp", 30.0))
        umbral_lluvia = int(config.get("umbral_lluvia", 2500))
        umbral_humedad = round(float(config.get("umbral_humedad", 60.0)), 1)

        # Compatibilidad dual: main.cpp (lluvia bool) y Toldo.ino (lluvia ADC entero 0..4095)
        es_toldo_ino = "estado_toldo" in actuadores and "toldo" not in actuadores
        raw_lluvia_val = sensores.get("lluvia", raw.get("lluvia", False))
        if isinstance(raw_lluvia_val, (int, float)) and not isinstance(raw_lluvia_val, bool) and raw_lluvia_val > 1:
            lluvia_raw = int(raw_lluvia_val)
            lluvia = lluvia_raw < umbral_lluvia
        else:
            lluvia = _parse_bool(raw_lluvia_val)
            lluvia_raw = int(sensores.get("lluvia_raw", 950 if lluvia else 3950))

        if not lluvia:
            intensidad_lluvia = 0
        elif lluvia_raw <= 1500:
            intensidad_lluvia = 3
        elif lluvia_raw <= 2800:
            intensidad_lluvia = 2
        else:
            intensidad_lluvia = 1

        luz = int(sensores.get("luz", raw.get("luz", 0)))
        temperatura = round(float(sensores.get("temperatura", raw.get("temperatura", 0.0))), 1)
        humedad = round(float(sensores.get("humedad", raw.get("humedad", 45.0))), 1)

        perfil_auto = config.get("perfil_auto", raw.get("perfil_auto", "PROTECCION_TOTAL"))
        if perfil_auto not in PERFILES_VALIDOS:
            perfil_auto = "PROTECCION_TOTAL"

        if "nodo" in raw:
            nodo = raw["nodo"]
        elif lluvia or humedad >= umbral_humedad:
            nodo = "PROTECCION_LLUVIA"
        elif luz >= umbral_luz or temperatura >= umbral_temp:
            nodo = "CONFORT_SOLAR"
        else:
            nodo = "SISTEMA_ESTABLE"

        led_por_nodo = {
            "PROTECCION_LLUVIA": "AZUL",
            "CONFORT_SOLAR": "ROJO",
            "SISTEMA_ESTABLE": "VERDE",
        }
        led_color = actuadores.get("led_color", led_por_nodo.get(nodo, "VERDE"))

        toldo_raw = actuadores.get("toldo", actuadores.get("estado_toldo", raw.get("toldo", "EN_REPOSO")))
        toldo_up = str(toldo_raw).strip().upper()
        if es_toldo_ino:
            # En Toldo.ino: CERRADO = toldo extendido protegiendo, ABIERTO = toldo recogido
            toldo = "EXTENDIDO" if toldo_up in {"CERRADO", "CERRANDO"} else "EN_REPOSO"
        elif toldo_up in {"EXTENDIDO", "ABIERTO"} or "EXTEND" in toldo_up:
            toldo = "EXTENDIDO"
        else:
            toldo = "EN_REPOSO"

        motor_moviendo = _parse_bool(actuadores.get("motor_moviendo", False))
        direccion_motor = actuadores.get("direccion_motor", "DETENIDO")
        progreso_toldo = float(
            actuadores.get("progreso_toldo", 100 if toldo == "EXTENDIDO" else 0)
        )
        if "modo_automatico" in raw:
            modo_automatico = _parse_bool(raw.get("modo_automatico", True), default=True)
        elif "modo" in actuadores:
            modo_automatico = str(actuadores.get("modo", "AUTO")).strip().upper() == "AUTO"
        else:
            modo_automatico = True
        motivo = raw.get("motivo") or actuadores.get("motivo") or f"Estado sincronizado desde ESP32 ({nodo})"

        return {
            "modo_automatico": modo_automatico,
            "perfil_auto": perfil_auto,
            "nodo": nodo,
            "motivo": motivo,
            "sensores": {
                "luz": luz,
                "temperatura": temperatura,
                "humedad": humedad,
                "lluvia": lluvia,
                "lluvia_raw": lluvia_raw,
                "intensidad_lluvia": intensidad_lluvia,
            },
            "actuadores": {
                "toldo": toldo,
                "motor_moviendo": motor_moviendo,
                "direccion_motor": direccion_motor,
                "progreso_toldo": max(0, min(100, progreso_toldo)),
                "led_color": led_color,
            },
            "config": {
                "umbral_luz": umbral_luz,
                "umbral_temp": umbral_temp,
                "umbral_lluvia": umbral_lluvia,
                "umbral_humedad": umbral_humedad,
                "perfil_auto": perfil_auto,
            },
            "fuente": {
                "modo": fuente_snapshot["modo"],
                "esp32_url": fuente_snapshot["esp32_url"],
                "conectado": fuente_snapshot["conectado"],
                "auto_variacion": auto_variacion,
                "ultimo_error": fuente_snapshot["ultimo_error"],
            },
        }

    def obtener_estado(self):
        with self.lock:
            modo = self.fuente["modo"]
            esp32_url = self.fuente["esp32_url"]
            auto_variacion = self.estado["auto_variacion"]
            if modo == "SIMULADOR":
                self._tick_motor_locked()
                return self._construir_estado_locked()

        try:
            if requests is not None:
                resp = requests.get(f"{esp32_url}/api/estado", timeout=ESP32_TIMEOUT_SEG)
                resp.raise_for_status()
                raw = resp.json()
            else:
                with urllib.request.urlopen(
                    f"{esp32_url}/api/estado", timeout=ESP32_TIMEOUT_SEG
                ) as resp:
                    raw = json.loads(resp.read().decode("utf-8"))
            with self.lock:
                self.fuente["conectado"] = True
                self.fuente["ultimo_error"] = ""
                fuente_snap = dict(self.fuente)
                normalizado = self._normalizar_estado_remoto(raw, fuente_snap, auto_variacion)
                self._ultimo_estado_remoto = normalizado
                return normalizado
        except (OSError, urllib.error.URLError, ValueError, TypeError) as exc:
            with self.lock:
                self.fuente["conectado"] = False
                self.fuente["ultimo_error"] = str(exc)
                fuente_snap = dict(self.fuente)
                base = (
                    dict(self._ultimo_estado_remoto)
                    if self._ultimo_estado_remoto
                    else self._construir_estado_locked()
                )
                base["fuente"] = {
                    "modo": fuente_snap["modo"],
                    "esp32_url": fuente_snap["esp32_url"],
                    "conectado": False,
                    "auto_variacion": auto_variacion,
                    "ultimo_error": fuente_snap["ultimo_error"],
                }
                return base

    def _reenviar_post_esp32(self, ruta, payload, form_mode=False):
        with self.lock:
            esp32_url = self.fuente["esp32_url"]

        try:
            if requests is not None:
                if form_mode:
                    resp = requests.post(
                        f"{esp32_url}{ruta}",
                        data=payload,
                        timeout=ESP32_TIMEOUT_SEG,
                    )
                else:
                    resp = requests.post(
                        f"{esp32_url}{ruta}",
                        json=payload,
                        timeout=ESP32_TIMEOUT_SEG,
                    )
                resp.raise_for_status()
                data = {}
                if resp.content:
                    try:
                        data = resp.json()
                    except ValueError:
                        data = {"raw": resp.text}
            else:
                if form_mode:
                    encoded = urllib.parse.urlencode(payload).encode("utf-8")
                    ctype = "application/x-www-form-urlencoded"
                else:
                    encoded = json.dumps(payload).encode("utf-8")
                    ctype = "application/json"
                req = urllib.request.Request(
                    f"{esp32_url}{ruta}",
                    data=encoded,
                    headers={"Content-Type": ctype},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=ESP32_TIMEOUT_SEG) as resp:
                    cuerpo = resp.read().decode("utf-8")
                    data = json.loads(cuerpo) if cuerpo.strip() else {}
            with self.lock:
                self.fuente["conectado"] = True
                self.fuente["ultimo_error"] = ""
                fuente_snap = dict(self.fuente)
            return True, {"status": "ok", "esp32": data, "fuente": fuente_snap}
        except (OSError, urllib.error.URLError, ValueError) as exc:
            with self.lock:
                self.fuente["conectado"] = False
                self.fuente["ultimo_error"] = str(exc)
                fuente_snap = dict(self.fuente)
            return False, {
                "status": "error",
                "error": f"ESP32 no responde: {exc}",
                "fuente": fuente_snap,
            }

    def actualizar_config(self, body):
        with self.lock:
            modo_fuente = self.fuente["modo"]

        if modo_fuente == "ESP32_REAL":
            # Toldo.ino lee form-urlencoded en /api/config
            form_payload = {
                k: v for k, v in body.items()
                if k in {"umbral_luz", "umbral_lluvia", "umbral_humedad", "duracion_recorrido"}
            }
            return self._reenviar_post_esp32("/api/config", form_payload or body, form_mode=True)

        with self.lock:
            cambios = []
            if "umbral_luz" in body:
                nuevo = max(0, min(4095, int(body["umbral_luz"])))
                if nuevo != self.estado["umbral_luz"]:
                    self.estado["umbral_luz"] = nuevo
                    cambios.append(f"umbral_luz={nuevo}")

            if "umbral_temp" in body:
                nuevo = round(float(body["umbral_temp"]), 1)
                if nuevo != self.estado["umbral_temp"]:
                    self.estado["umbral_temp"] = nuevo
                    cambios.append(f"umbral_temp={nuevo}")

            if "umbral_lluvia" in body:
                nuevo = max(0, min(4095, int(body["umbral_lluvia"])))
                if nuevo != self.estado["umbral_lluvia"]:
                    self.estado["umbral_lluvia"] = nuevo
                    cambios.append(f"umbral_lluvia={nuevo}")
                    # Re-evaluar detección física de lluvia con la nueva sensibilidad
                    nueva_det = self.estado["lluvia_raw"] <= nuevo
                    self._set_lluvia_locked(
                        nueva_det,
                        raw_explicito=self.estado["lluvia_raw"],
                        intensidad=self.estado.get("intensidad_lluvia", 0),
                    )

            if "umbral_humedad" in body:
                nuevo = round(max(10.0, min(100.0, float(body["umbral_humedad"]))), 1)
                if nuevo != self.estado["umbral_humedad"]:
                    self.estado["umbral_humedad"] = nuevo
                    cambios.append(f"umbral_humedad={nuevo}")

            if "perfil_auto" in body:
                perfil = str(body["perfil_auto"]).strip().upper()
                if perfil not in PERFILES_VALIDOS:
                    raise ValueError(f"Perfil inválido: {perfil}")
                if perfil != self.estado["perfil_auto"]:
                    self.estado["perfil_auto"] = perfil
                    cambios.append(f"perfil_auto={perfil}")

            if cambios:
                self._registrar_evento_locked(
                    "CONFIG", "Parámetros actualizados: " + ", ".join(cambios)
                )

            self._evaluar_logica_locked()
            resp = {"status": "ok", "estado": self._construir_estado_locked()}
            hubo_cambios = bool(cambios)

        if hubo_cambios:
            self.registrar_muestra(motivo_forzado="Ajuste de reglas automáticas")
        self._flush_eventos_csv()
        return True, resp

    def _set_lluvia_locked(self, nueva_lluvia, raw_explicito=None, intensidad=None):
        anterior = self.estado["lluvia"]
        self.estado["lluvia"] = bool(nueva_lluvia)
        if raw_explicito is not None:
            self.estado["lluvia_raw"] = max(0, min(4095, int(raw_explicito)))
        else:
            self.estado["lluvia_raw"] = 950 if self.estado["lluvia"] else 3950

        if intensidad is not None:
            self.estado["intensidad_lluvia"] = max(0, min(3, int(intensidad)))
        else:
            self.estado["intensidad_lluvia"] = 3 if self.estado["lluvia"] else 0

        if self.estado["lluvia"] != anterior:
            if self.estado["lluvia"]:
                self.contadores["alertas_lluvia"] += 1
                self._registrar_evento_locked(
                    "LLUVIA",
                    "Inicio de lluvia detectado",
                    "El sensor detectó agua; se activa la protección para la ropa.",
                )
            else:
                self._registrar_evento_locked(
                    "LLUVIA",
                    "Fin de lluvia / sensor seco",
                    "El sensor volvió a estado seco sin lluvia.",
                )

    def ejecutar_control(self, body):
        with self.lock:
            modo_fuente = self.fuente["modo"]

        if modo_fuente == "ESP32_REAL":
            acc_in = str(body.get("accion", "")).strip().upper()
            mapa_toldo_ino = {
                "EXTENDER": "CERRAR",
                "RETRAER": "ABRIR",
                "AUTO": "AUTO",
                "ABRIR": "ABRIR",
                "CERRAR": "CERRAR",
            }
            if acc_in in mapa_toldo_ino:
                return self._reenviar_post_esp32(
                    "/api/config",
                    {"accion": mapa_toldo_ino[acc_in]},
                    form_mode=True,
                )
            return self._reenviar_post_esp32("/api/control", body)

        accion = str(body.get("accion", "")).strip().upper()
        with self.lock:
            if accion == "AUTO":
                if not self.estado["modo_automatico"]:
                    self.estado["modo_automatico"] = True
                    self._registrar_evento_locked(
                        "CONTROL",
                        "Cambio a modo automático",
                        "El toldo vuelve a decidir automáticamente según el clima.",
                    )
                self._evaluar_logica_locked()

            elif accion == "EXTENDER":
                if self.estado["modo_automatico"]:
                    self.estado["modo_automatico"] = False
                    self._registrar_evento_locked(
                        "CONTROL",
                        "Cambio a modo manual",
                        "El usuario tomó el control directo del toldo.",
                    )
                self.estado["motivo"] = "Extensión manual solicitada por el usuario"
                self._aplicar_objetivo_toldo_locked("EXTENDIDO")
                self._evaluar_logica_locked()

            elif accion == "RETRAER":
                if self.estado["modo_automatico"]:
                    self.estado["modo_automatico"] = False
                    self._registrar_evento_locked(
                        "CONTROL",
                        "Cambio a modo manual",
                        "El usuario tomó el control directo del toldo.",
                    )
                self.estado["motivo"] = "Recogida manual solicitada por el usuario"
                self._aplicar_objetivo_toldo_locked("EN_REPOSO")
                self._evaluar_logica_locked()

            elif accion == "TOGGLE_LLUVIA":
                self._set_lluvia_locked(not self.estado["lluvia"])
                self._evaluar_logica_locked()

            elif accion == "SET_LLUVIA":
                self._set_lluvia_locked(_parse_bool(body.get("valor", False)))
                self._evaluar_logica_locked()

            elif accion == "SET_SENSORES":
                if "luz" in body:
                    self.estado["luz"] = max(0, min(4095, int(body["luz"])))
                if "temperatura" in body:
                    self.estado["temperatura"] = round(float(body["temperatura"]), 1)
                if "humedad" in body:
                    self.estado["humedad"] = round(
                        max(0.0, min(100.0, float(body["humedad"]))), 1
                    )
                if "auto_variacion" in body:
                    self.estado["auto_variacion"] = _parse_bool(body["auto_variacion"])
                if "lluvia" in body:
                    self._set_lluvia_locked(
                        _parse_bool(body["lluvia"]),
                        raw_explicito=body.get("lluvia_raw"),
                    )
                elif "lluvia_raw" in body:
                    raw = max(0, min(4095, int(body["lluvia_raw"])))
                    self._set_lluvia_locked(raw <= self.estado["umbral_lluvia"], raw_explicito=raw)
                self._evaluar_logica_locked()

            elif accion == "ESCENARIO":
                escenario = str(body.get("escenario", "")).strip().upper()
                # (luz, temp, hum, lluvia_raw, intensidad_visual 0..3)
                escenarios = {
                    "ESTABLE": (900, 24.0, 45.0, 3950, 0),
                    "SOL_INTENSO": (3100, 35.5, 35.0, 3950, 0),
                    "UNA_GOTA": (1050, 23.0, 52.0, 3550, 1),
                    "LLOVIZNA": (720, 21.5, 56.0, 2400, 2),
                    "LLUVIA": (420, 19.5, 82.0, 950, 3),
                    "LLUVIA_FUERTE": (420, 19.5, 82.0, 950, 3),
                }
                if escenario not in escenarios:
                    raise ValueError(f"Escenario no soportado: {escenario}")
                luz, temp, hum, lluvia_raw, intensidad = escenarios[escenario]
                self.estado["luz"] = luz
                self.estado["temperatura"] = temp
                self.estado["humedad"] = hum
                detecta_lluvia = (intensidad > 0) and (lluvia_raw <= self.estado["umbral_lluvia"])
                self._set_lluvia_locked(detecta_lluvia, raw_explicito=lluvia_raw, intensidad=intensidad)
                self._evaluar_logica_locked()

            else:
                raise ValueError(f"Acción no soportada: {accion}")

            resp = {"status": "ok", "estado": self._construir_estado_locked()}

        # Evaluar inmediatamente si el comando produjo un cambio significativo para la bitácora
        self.registrar_muestra()
        self._flush_eventos_csv()
        return True, resp

    def obtener_fuente(self):
        with self.lock:
            return {
                "modo": self.fuente["modo"],
                "esp32_url": self.fuente["esp32_url"],
                "conectado": self.fuente["conectado"],
                "auto_variacion": self.estado["auto_variacion"],
                "ultimo_error": self.fuente["ultimo_error"],
            }

    def actualizar_fuente(self, body):
        with self.lock:
            cambios = []
            if "modo" in body:
                nuevo_modo = str(body["modo"]).strip().upper()
                if nuevo_modo not in MODOS_FUENTE_VALIDOS:
                    raise ValueError(f"Modo de fuente inválido: {nuevo_modo}")
                if nuevo_modo != self.fuente["modo"]:
                    self.fuente["modo"] = nuevo_modo
                    cambios.append(f"modo={nuevo_modo}")

            if "esp32_url" in body:
                nueva_url = _normalizar_url(str(body["esp32_url"]))
                if not nueva_url:
                    raise ValueError("esp32_url no puede estar vacía")
                if nueva_url != self.fuente["esp32_url"]:
                    self.fuente["esp32_url"] = nueva_url
                    cambios.append(f"esp32_url={nueva_url}")

            if "auto_variacion" in body:
                self.estado["auto_variacion"] = _parse_bool(body["auto_variacion"])

            if self.fuente["modo"] == "SIMULADOR":
                self.fuente["conectado"] = True
                self.fuente["ultimo_error"] = ""

            if cambios:
                self._registrar_evento_locked(
                    "SISTEMA", "Cambio de fuente: " + ", ".join(cambios)
                )

            modo_actual = self.fuente["modo"]

        self._flush_eventos_csv()
        if modo_actual == "ESP32_REAL":
            self.obtener_estado()

        return {"status": "ok", "fuente": self.obtener_fuente()}

    def _fila_a_muestra(self, row_dict):
        luz = int(float(row_dict.get("luz", 0) or 0))
        temperatura = round(float(row_dict.get("temperatura", 0.0) or 0.0), 1)
        humedad_raw = row_dict.get("humedad")
        humedad = round(float(humedad_raw), 1) if humedad_raw not in (None, "") else 45.0
        lluvia = _parse_bool(row_dict.get("lluvia", False))
        lluvia_raw = int(float(row_dict.get("lluvia_raw", 950 if lluvia else 3850) or 3850))
        toldo = str(row_dict.get("toldo", "EN_REPOSO") or "EN_REPOSO").strip()
        if toldo not in {"EXTENDIDO", "EN_REPOSO"}:
            toldo = "EXTENDIDO" if "EXTEND" in toldo.upper() else "EN_REPOSO"
        progreso_default = 100 if toldo == "EXTENDIDO" else 0
        progreso_toldo = int(float(row_dict.get("progreso_toldo", progreso_default) or 0))
        nodo = str(row_dict.get("nodo", "SISTEMA_ESTABLE") or "SISTEMA_ESTABLE").strip()
        modo_automatico = _parse_bool(row_dict.get("modo_automatico", True), default=True)
        perfil_auto = str(row_dict.get("perfil_auto", "PROTECCION_TOTAL") or "PROTECCION_TOTAL")
        if perfil_auto not in PERFILES_VALIDOS:
            perfil_auto = "PROTECCION_TOTAL"

        return {
            "timestamp": str(row_dict.get("timestamp") or self._ahora_iso()),
            "luz": luz,
            "temperatura": temperatura,
            "humedad": humedad,
            "lluvia": lluvia,
            "lluvia_raw": lluvia_raw,
            "toldo": toldo,
            "progreso_toldo": max(0, min(100, progreso_toldo)),
            "nodo": nodo,
            "modo_automatico": modo_automatico,
            "modo": "AUTO" if modo_automatico else "MANUAL",
            "perfil_auto": perfil_auto,
            "motivo_registro": str(row_dict.get("motivo_registro") or "Registro histórico").strip(),
        }

    def _fila_a_evento(self, row_dict):
        titulo = str(row_dict.get("titulo") or row_dict.get("mensaje") or "Evento").strip()
        detalle = str(row_dict.get("detalle") or row_dict.get("mensaje") or titulo).strip()
        toldo = str(row_dict.get("toldo") or "EN_REPOSO").strip()
        modo = str(row_dict.get("modo") or "AUTO").strip()
        return {
            "timestamp": str(row_dict.get("timestamp") or self._ahora_iso()),
            "tipo": str(row_dict.get("tipo") or "SISTEMA").strip().upper(),
            "titulo": titulo,
            "detalle": detalle,
            "mensaje": detalle,
            "toldo": toldo,
            "modo": modo,
        }

    def cargar_csv_inicial(self):
        with self.csv_lock:
            if not os.path.isfile(self.csv_path) or os.path.getsize(self.csv_path) == 0:
                self._inicializar_archivo_csv_locked()
                return

            filas_cargadas = deque(maxlen=MAX_CSV_ROWS)
            requiere_normalizar = False
            try:
                with open(self.csv_path, "r", encoding="utf-8-sig", newline="") as f:
                    reader = csv.reader(f)
                    primera = next(reader, None)
                    if primera is None:
                        self._inicializar_archivo_csv_locked()
                        return

                    primera_limpia = [c.strip() for c in primera]
                    tiene_header = any(
                        col in {"timestamp", "luz", "temperatura", "lluvia", "toldo", "nodo"}
                        for col in primera_limpia
                    )
                    if tiene_header:
                        headers = primera_limpia
                        if headers != CSV_HEADERS:
                            requiere_normalizar = True
                    else:
                        headers = CSV_HEADERS[: len(primera_limpia)]
                        requiere_normalizar = True
                        try:
                            row_dict = dict(zip(headers, primera_limpia))
                            filas_cargadas.append(self._fila_a_muestra(row_dict))
                        except (ValueError, TypeError):
                            pass

                    for fila in reader:
                        if not fila or not any(c.strip() for c in fila):
                            continue
                        try:
                            row_dict = {
                                headers[idx]: fila[idx]
                                for idx in range(min(len(headers), len(fila)))
                            }
                            filas_cargadas.append(self._fila_a_muestra(row_dict))
                        except (ValueError, TypeError):
                            continue
            except OSError:
                return

            if requiere_normalizar:
                try:
                    with open(self.csv_path, "w", encoding="utf-8", newline="") as f:
                        writer = csv.writer(f)
                        writer.writerow(CSV_HEADERS)
                        for m in filas_cargadas:
                            writer.writerow([m[col] for col in CSV_HEADERS])
                except OSError:
                    pass

        with self.lock:
            self.muestras.clear()
            self.muestras.extend(filas_cargadas)
            self._recalcular_contadores_desde_muestras_locked()
            if self.muestras:
                self._ultima_muestra_guardada = dict(self.muestras[-1])
                self._ultimo_registro_ts = self._parse_timestamp(self.muestras[-1]["timestamp"])
            else:
                self._ultima_muestra_guardada = None
                self._ultimo_registro_ts = None

    def cargar_eventos_csv_inicial(self):
        with self.events_csv_lock:
            if (
                not os.path.isfile(self.events_csv_path)
                or os.path.getsize(self.events_csv_path) == 0
            ):
                self._inicializar_archivo_eventos_csv_locked()
                return

            eventos_cargados = deque(maxlen=MAX_EVENTS_ROWS)
            try:
                with open(self.events_csv_path, "r", encoding="utf-8-sig", newline="") as f:
                    reader = csv.DictReader(f)
                    for fila in reader:
                        if not fila or not any(str(v or "").strip() for v in fila.values()):
                            continue
                        try:
                            eventos_cargados.append(self._fila_a_evento(fila))
                        except (ValueError, TypeError):
                            continue
            except OSError:
                return

        with self.lock:
            self.eventos.clear()
            self.eventos.extend(eventos_cargados)

    def _recalcular_contadores_desde_muestras_locked(self):
        ext = 0
        ret = 0
        lluvias = 0
        prev_toldo = None
        prev_lluvia = None
        for m in self.muestras:
            if prev_toldo is not None and m["toldo"] != prev_toldo:
                if m["toldo"] == "EXTENDIDO":
                    ext += 1
                else:
                    ret += 1
            if prev_lluvia is not None and m["lluvia"] and not prev_lluvia:
                lluvias += 1
            prev_toldo = m["toldo"]
            prev_lluvia = m["lluvia"]
        self.contadores["activaciones_extender"] = ext
        self.contadores["activaciones_retraer"] = ret
        self.contadores["alertas_lluvia"] = lluvias

    def _inicializar_archivo_csv_locked(self):
        os.makedirs(os.path.dirname(self.csv_path), exist_ok=True)
        with open(self.csv_path, "w", encoding="utf-8", newline="") as f:
            writer = csv.writer(f)
            writer.writerow(CSV_HEADERS)

    def _inicializar_archivo_eventos_csv_locked(self):
        os.makedirs(os.path.dirname(self.events_csv_path), exist_ok=True)
        with open(self.events_csv_path, "w", encoding="utf-8", newline="") as f:
            writer = csv.writer(f)
            writer.writerow(EVENTS_CSV_HEADERS)

    def _evaluar_necesidad_registro_locked(self, candidato, ahora_dt, motivo_forzado=None):
        """Decide si una lectura merece guardarse (registro inteligente por eventos/cambios)."""
        if motivo_forzado:
            return True, motivo_forzado, None

        prev = self._ultima_muestra_guardada
        if prev is None:
            return True, "Inicio de monitoreo", None

        # 1. Cambios de estado operativo o clima crítico (siempre se registran)
        if candidato["toldo"] != prev["toldo"]:
            motivo = (
                "Toldo extendido para cubrir la ropa"
                if candidato["toldo"] == "EXTENDIDO"
                else "Toldo recogido en reposo"
            )
            return True, motivo, None

        if candidato["lluvia"] != prev["lluvia"]:
            motivo = "Inicio de lluvia detectado" if candidato["lluvia"] else "Fin de lluvia / sensor seco"
            return True, motivo, None

        if candidato["nodo"] != prev["nodo"]:
            etiquetas = {
                "PROTECCION_LLUVIA": "Alerta de lluvia o humedad alta",
                "CONFORT_SOLAR": "Alerta de sol o calor fuerte",
                "SISTEMA_ESTABLE": "Regreso a clima normal",
            }
            return True, etiquetas.get(candidato["nodo"], "Cambio de estado climático"), None

        if candidato["modo_automatico"] != prev["modo_automatico"]:
            motivo = "Cambio a modo automático" if candidato["modo_automatico"] else "Cambio a modo manual"
            return True, motivo, None

        if candidato["perfil_auto"] != prev["perfil_auto"]:
            return True, "Cambio de comportamiento ante sol fuerte", None

        # 2. Variaciones significativas de sensores (banda muerta / deadband)
        d_temp = round(candidato["temperatura"] - prev["temperatura"], 1)
        d_luz = int(candidato["luz"] - prev["luz"])
        d_hum = round(candidato["humedad"] - prev["humedad"], 1)

        cambios = []
        if abs(d_temp) >= DELTA_TEMP_REGISTRO:
            cambios.append(f"temperatura {'+' if d_temp > 0 else ''}{d_temp:.1f} °C")
        if abs(d_luz) >= DELTA_LUZ_REGISTRO:
            cambios.append(f"luz solar {'+' if d_luz > 0 else ''}{d_luz}")
        if abs(d_hum) >= DELTA_HUMEDAD_REGISTRO:
            cambios.append(f"humedad {'+' if d_hum > 0 else ''}{d_hum:.0f}%")

        if cambios:
            resumen_cambios = ", ".join(cambios)
            motivo = f"Cambio significativo: {resumen_cambios}"
            evento_clima = None
            if candidato["modo_automatico"]:
                evento_clima = (
                    "CLIMA",
                    "Cambio significativo del clima",
                    f"Variación detectada en modo automático: {resumen_cambios}.",
                )
            return True, motivo, evento_clima

        # 3. Latido periódico de control (1 lectura cada 5 min si no hubo cambios)
        if self._ultimo_registro_ts is None:
            return True, "Registro periódico (clima estable)", None

        segundos = (ahora_dt - self._ultimo_registro_ts).total_seconds()
        if segundos >= HEARTBEAT_SEG:
            return True, "Registro periódico (clima estable)", None

        self._registros_omitidos += 1
        return False, "", None

    def registrar_muestra(self, motivo_forzado=None):
        ahora_dt = datetime.now()
        ahora_str = ahora_dt.strftime("%Y-%m-%d %H:%M:%S")
        compactar_csv = False
        muestras_snap = None

        with self.lock:
            if self.fuente["modo"] == "ESP32_REAL":
                if not self.fuente["conectado"] or not self._ultimo_estado_remoto:
                    return False
                src = self._ultimo_estado_remoto
                modo_auto = src["modo_automatico"]
                muestra = {
                    "timestamp": ahora_str,
                    "luz": src["sensores"]["luz"],
                    "temperatura": src["sensores"]["temperatura"],
                    "humedad": src["sensores"].get("humedad", 45.0),
                    "lluvia": src["sensores"]["lluvia"],
                    "lluvia_raw": src["sensores"]["lluvia_raw"],
                    "toldo": src["actuadores"]["toldo"],
                    "progreso_toldo": src["actuadores"]["progreso_toldo"],
                    "nodo": src["nodo"],
                    "modo_automatico": modo_auto,
                    "modo": "AUTO" if modo_auto else "MANUAL",
                    "perfil_auto": src["perfil_auto"],
                    "motivo_registro": "",
                }
            else:
                e = self.estado
                modo_auto = e["modo_automatico"]
                muestra = {
                    "timestamp": ahora_str,
                    "luz": e["luz"],
                    "temperatura": e["temperatura"],
                    "humedad": e["humedad"],
                    "lluvia": e["lluvia"],
                    "lluvia_raw": e["lluvia_raw"],
                    "toldo": e["toldo"],
                    "progreso_toldo": int(round(e["progreso_toldo"])),
                    "nodo": e["nodo"],
                    "modo_automatico": modo_auto,
                    "modo": "AUTO" if modo_auto else "MANUAL",
                    "perfil_auto": e["perfil_auto"],
                    "motivo_registro": "",
                }

            debe_guardar, motivo_reg, evento_clima = self._evaluar_necesidad_registro_locked(
                muestra, ahora_dt, motivo_forzado=motivo_forzado
            )
            if not debe_guardar:
                return False

            muestra["motivo_registro"] = motivo_reg
            self.muestras.append(muestra)
            self._ultima_muestra_guardada = dict(muestra)
            self._ultimo_registro_ts = ahora_dt
            self._escrituras_csv += 1
            if evento_clima is not None:
                self._registrar_evento_locked(*evento_clima)
            if self._escrituras_csv % 50 == 0 and len(self.muestras) >= MAX_CSV_ROWS:
                compactar_csv = True
                muestras_snap = list(self.muestras)

        with self.csv_lock:
            try:
                if compactar_csv and muestras_snap is not None:
                    with open(self.csv_path, "w", encoding="utf-8", newline="") as f:
                        writer = csv.writer(f)
                        writer.writerow(CSV_HEADERS)
                        for m in muestras_snap[-MAX_CSV_ROWS:]:
                            writer.writerow([m[col] for col in CSV_HEADERS])
                else:
                    necesita_header = (
                        not os.path.isfile(self.csv_path) or os.path.getsize(self.csv_path) == 0
                    )
                    with open(self.csv_path, "a", encoding="utf-8", newline="") as f:
                        writer = csv.writer(f)
                        if necesita_header:
                            writer.writerow(CSV_HEADERS)
                        writer.writerow([muestra[col] for col in CSV_HEADERS])
            except OSError:
                pass
        self._flush_eventos_csv()
        return True

    def reiniciar_reportes(self):
        with self.lock:
            self.muestras.clear()
            self.eventos.clear()
            self.contadores["activaciones_extender"] = 0
            self.contadores["activaciones_retraer"] = 0
            self.contadores["alertas_lluvia"] = 0
            self._ultima_muestra_guardada = None
            self._ultimo_registro_ts = None
            self._registros_omitidos = 0
        with self.csv_lock:
            self._inicializar_archivo_csv_locked()
        with self.events_csv_lock:
            self._inicializar_archivo_eventos_csv_locked()
        self.registrar_muestra(motivo_forzado="Inicio de monitoreo")
        return {"status": "ok"}

    def obtener_reportes(self, periodo="hoy", limite=120):
        periodo_norm = str(periodo or "hoy").strip().lower()
        if periodo_norm not in PERIODOS_VALIDOS:
            periodo_norm = "hoy"

        hoy_date = datetime.now().date()
        if periodo_norm == "hoy":
            fecha_inicio = hoy_date
            periodo_label = f"Hoy ({hoy_date.strftime('%d/%m/%Y')})"
            periodo_corto = "hoy"
        elif periodo_norm == "semana":
            fecha_inicio = hoy_date - timedelta(days=6)
            periodo_label = "Últimos 7 días"
            periodo_corto = "en los últimos 7 días"
        elif periodo_norm == "mes":
            fecha_inicio = hoy_date - timedelta(days=29)
            periodo_label = "Últimos 30 días"
            periodo_corto = "en los últimos 30 días"
        else:
            fecha_inicio = None
            periodo_label = "Todo el historial"
            periodo_corto = "en todo el historial"

        def _en_periodo(registro):
            if fecha_inicio is None:
                return True
            dt = self._parse_timestamp_cached(registro.get("timestamp"))
            if dt is None:
                return False
            d = dt.date()
            if periodo_norm == "hoy":
                return d == hoy_date
            return fecha_inicio <= d <= hoy_date

        with self.lock:
            muestras_todas = list(self.muestras)
            eventos_todos = list(self.eventos)
            registros_omitidos = self._registros_omitidos
            config_actual = {
                "umbral_luz": self.estado["umbral_luz"],
                "umbral_temp": self.estado["umbral_temp"],
                "umbral_lluvia": self.estado["umbral_lluvia"],
                "umbral_humedad": self.estado["umbral_humedad"],
                "perfil_auto": self.estado["perfil_auto"],
            }

        politica_registro = {
            "modo": "inteligente",
            "descripcion": (
                "Solo guarda movimientos del toldo, cambios reales de clima "
                f"(±{DELTA_TEMP_REGISTRO:.1f} °C, ±{DELTA_LUZ_REGISTRO} luz, "
                f"±{DELTA_HUMEDAD_REGISTRO:.0f}% humedad) y 1 lectura de control cada "
                f"{HEARTBEAT_SEG // 60} min."
            ),
            "delta_temp": DELTA_TEMP_REGISTRO,
            "delta_luz": DELTA_LUZ_REGISTRO,
            "delta_humedad": DELTA_HUMEDAD_REGISTRO,
            "latido_seg": HEARTBEAT_SEG,
            "max_registros": MAX_CSV_ROWS,
            "registros_evitados": registros_omitidos,
        }

        muestras = [m for m in muestras_todas if _en_periodo(m)]
        eventos = [ev for ev in eventos_todos if _en_periodo(ev)]

        ext_m = 0
        ret_m = 0
        lluvia_m = 0
        prev_toldo = None
        prev_lluvia = None
        for m in muestras:
            if prev_toldo is not None and m["toldo"] != prev_toldo:
                if m["toldo"] == "EXTENDIDO":
                    ext_m += 1
                else:
                    ret_m += 1
            if prev_lluvia is not None and m["lluvia"] and not prev_lluvia:
                lluvia_m += 1
            prev_toldo = m["toldo"]
            prev_lluvia = m["lluvia"]

        ext_ev = 0
        ret_ev = 0
        lluvia_ev = 0
        for ev in eventos:
            tipo_ev = str(ev.get("tipo", "")).upper()
            txt = f"{ev.get('titulo', '')} {ev.get('detalle', '')} {ev.get('mensaje', '')}".lower()
            if tipo_ev == "TOLDO":
                if ev.get("toldo") == "EXTENDIDO" or "exten" in txt:
                    ext_ev += 1
                elif ev.get("toldo") == "EN_REPOSO" or "retra" in txt or "recog" in txt:
                    ret_ev += 1
            elif tipo_ev == "LLUVIA" and "inicio" in txt:
                lluvia_ev += 1

        activaciones_extender = max(ext_m, ext_ev)
        activaciones_retraer = max(ret_m, ret_ev)
        alertas_lluvia = max(lluvia_m, lluvia_ev)

        total = len(muestras)
        distribucion_nodo = {
            "SISTEMA_ESTABLE": 0,
            "CONFORT_SOLAR": 0,
            "PROTECCION_LLUVIA": 0,
        }

        if limite is not None and limite > 0:
            muestras_salida = muestras[-limite:]
            eventos_salida = eventos[-limite:]
        else:
            muestras_salida = muestras
            eventos_salida = eventos

        if total == 0:
            resumen = {
                "periodo": periodo_norm,
                "periodo_label": periodo_label,
                "periodo_corto": periodo_corto,
                "total_muestras": 0,
                "duracion_minutos": 0.0,
                "tiempo_cubierto_min": 0.0,
                "tiempo_total_min": 0.0,
                "activaciones_extender": activaciones_extender,
                "activaciones_retraer": activaciones_retraer,
                "alertas_lluvia": alertas_lluvia,
                "porcentaje_extendido": 0.0,
                "porcentaje_reposo": 0.0,
                "luz_promedio": 0.0,
                "luz_min": 0,
                "luz_max": 0,
                "temp_promedio": 0.0,
                "temp_min": 0.0,
                "temp_max": 0.0,
                "humedad_promedio": 0.0,
                "humedad_min": 0.0,
                "humedad_max": 0.0,
                "distribucion_nodo": distribucion_nodo,
                "distribucion_nodo_pct": {
                    "SISTEMA_ESTABLE": 0.0,
                    "CONFORT_SOLAR": 0.0,
                    "PROTECCION_LLUVIA": 0.0,
                },
            }
            return {
                "resumen": resumen,
                "politica_registro": politica_registro,
                "config_actual": config_actual,
                "muestras": muestras_salida,
                "eventos": eventos_salida,
            }

        ahora_dt = datetime.now()
        seg_total = 0.0
        seg_extendido = 0.0
        seg_nodo = {
            "SISTEMA_ESTABLE": 0.0,
            "CONFORT_SOLAR": 0.0,
            "PROTECCION_LLUVIA": 0.0,
        }
        luces = []
        temps = []
        humedades = []
        max_tramo = float(HEARTBEAT_SEG * 2)

        for idx, m in enumerate(muestras):
            luces.append(m["luz"])
            temps.append(m["temperatura"])
            humedades.append(m.get("humedad", 45.0))
            nodo = m["nodo"]
            if nodo in distribucion_nodo:
                distribucion_nodo[nodo] += 1

            t_cur = self._parse_timestamp_cached(m["timestamp"])
            if idx < total - 1:
                t_next = self._parse_timestamp_cached(muestras[idx + 1]["timestamp"])
                if t_cur is not None and t_next is not None:
                    dt_seg = max(1.0, min(max_tramo, (t_next - t_cur).total_seconds()))
                else:
                    dt_seg = float(REGISTRO_EVAL_TICK_SEG)
            else:
                if t_cur is not None:
                    diff = (ahora_dt - t_cur).total_seconds()
                    if 0 <= diff <= max_tramo:
                        dt_seg = max(2.0, min(float(HEARTBEAT_SEG), diff))
                    else:
                        dt_seg = 15.0
                else:
                    dt_seg = 15.0

            seg_total += dt_seg
            if m["toldo"] == "EXTENDIDO":
                seg_extendido += dt_seg
            if nodo in seg_nodo:
                seg_nodo[nodo] += dt_seg

        duracion_min = 0.0
        if total >= 2:
            t_ini = self._parse_timestamp_cached(muestras[0]["timestamp"])
            t_fin = self._parse_timestamp_cached(muestras[-1]["timestamp"])
            if t_ini is not None and t_fin is not None:
                duracion_min = max(0.0, round((t_fin - t_ini).total_seconds() / 60.0, 2))
            else:
                duracion_min = round(seg_total / 60.0, 2)
        else:
            duracion_min = round(seg_total / 60.0, 2)

        tiempo_total_min = round(seg_total / 60.0, 1)
        tiempo_cubierto_min = round(seg_extendido / 60.0, 1)
        pct_ext = round((seg_extendido / seg_total) * 100.0, 1) if seg_total > 0 else 0.0
        pct_rep = round(max(0.0, 100.0 - pct_ext), 1) if seg_total > 0 else 0.0
        distribucion_nodo_pct = {
            k: round((v / seg_total) * 100.0, 1) if seg_total > 0 else 0.0
            for k, v in seg_nodo.items()
        }

        resumen = {
            "periodo": periodo_norm,
            "periodo_label": periodo_label,
            "periodo_corto": periodo_corto,
            "total_muestras": total,
            "duracion_minutos": duracion_min,
            "tiempo_cubierto_min": tiempo_cubierto_min,
            "tiempo_total_min": tiempo_total_min,
            "activaciones_extender": activaciones_extender,
            "activaciones_retraer": activaciones_retraer,
            "alertas_lluvia": alertas_lluvia,
            "porcentaje_extendido": pct_ext,
            "porcentaje_reposo": pct_rep,
            "luz_promedio": round(sum(luces) / total, 1),
            "luz_min": min(luces),
            "luz_max": max(luces),
            "temp_promedio": round(sum(temps) / total, 1),
            "temp_min": min(temps),
            "temp_max": max(temps),
            "humedad_promedio": round(sum(humedades) / total, 1),
            "humedad_min": min(humedades),
            "humedad_max": max(humedades),
            "distribucion_nodo": distribucion_nodo,
            "distribucion_nodo_pct": distribucion_nodo_pct,
        }
        return {
            "resumen": resumen,
            "politica_registro": politica_registro,
            "config_actual": config_actual,
            "muestras": muestras_salida,
            "eventos": eventos_salida,
        }

    def obtener_csv_bytes(self):
        with self.csv_lock:
            if os.path.isfile(self.csv_path):
                with open(self.csv_path, "r", encoding="utf-8-sig", newline="") as f:
                    contenido = f.read()
            else:
                contenido = ",".join(CSV_HEADERS) + "\n"
        return ("\ufeff" + contenido).encode("utf-8")

    def _loop_motor(self):
        while not self._stop_event.wait(MOTOR_TICK_SEG):
            with self.lock:
                if self.fuente["modo"] == "SIMULADOR":
                    self._tick_motor_locked()

    def _loop_simulacion(self):
        while not self._stop_event.wait(SIM_TICK_SEG):
            with self.lock:
                if self.fuente["modo"] == "SIMULADOR":
                    self._fluctuar_sensores_locked()
                    self._evaluar_logica_locked()

    def _loop_registro(self):
        while not self._stop_event.wait(REGISTRO_EVAL_TICK_SEG):
            self.registrar_muestra()
            self._flush_eventos_csv()

    def iniciar_hilos(self):
        if self._threads:
            return
        if not self.muestras:
            self.registrar_muestra(motivo_forzado="Inicio de monitoreo")
        targets = [
            ("SimuladorMotor", self._loop_motor),
            ("SimuladorLogica", self._loop_simulacion),
            ("RegistradorInteligente", self._loop_registro),
        ]
        for nombre, fn in targets:
            t = threading.Thread(target=fn, name=nombre, daemon=True)
            t.start()
            self._threads.append(t)

    def detener(self):
        self._stop_event.set()
        for t in self._threads:
            t.join(timeout=1.0)
        self._threads.clear()


_simulador_global = None


def obtener_simulador():
    global _simulador_global
    if _simulador_global is None:
        _simulador_global = SimuladorToldo()
    return _simulador_global


class SimuladorHandler(BaseHTTPRequestHandler):
    """Manejador HTTP con CORS, archivos estáticos seguros y endpoints REST."""

    def _sim(self):
        return getattr(self.server, "simulador", None) or obtener_simulador()

    def _enviar_cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _enviar_bytes(self, codigo, content_type, data, extra_headers=None):
        self.send_response(codigo)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self._enviar_cors()
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _enviar_json(self, codigo, payload):
        cuerpo = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._enviar_bytes(codigo, "application/json; charset=utf-8", cuerpo)

    def _leer_json_body(self):
        length = int(self.headers.get("Content-Length", 0) or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        if not raw.strip():
            return {}
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError("El cuerpo JSON debe ser un objeto")
        return data

    def _servir_archivo_estatico(self, ruta_relativa):
        static_real = os.path.realpath(STATIC_DIR)
        limpia = urllib.parse.unquote(ruta_relativa).lstrip("/\\")
        if not limpia:
            self._enviar_json(404, {"error": "Archivo no especificado"})
            return

        candidato = os.path.realpath(os.path.join(static_real, limpia))
        if not candidato.startswith(static_real + os.sep):
            self._enviar_json(403, {"error": "Acceso denegado"})
            return

        if not os.path.isfile(candidato):
            self._enviar_json(404, {"error": "Archivo no encontrado"})
            return

        mime, _ = mimetypes.guess_type(candidato)
        if not mime:
            mime = "application/octet-stream"
        if mime.startswith("text/") or mime in {
            "application/javascript",
            "application/json",
            "image/svg+xml",
        }:
            mime = f"{mime}; charset=utf-8"

        with open(candidato, "rb") as f:
            self._enviar_bytes(200, mime, f.read())

    def do_OPTIONS(self):
        self.send_response(204)
        self._enviar_cors()
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        ruta = parsed.path

        if ruta == "/":
            self._servir_archivo_estatico("index.html")
        elif ruta.startswith("/static/"):
            self._servir_archivo_estatico(ruta[len("/static/"):])
        elif ruta == "/api/estado":
            self._enviar_json(200, self._sim().obtener_estado())
        elif ruta == "/api/fuente":
            self._enviar_json(200, self._sim().obtener_fuente())
        elif ruta == "/api/reportes":
            qs = urllib.parse.parse_qs(parsed.query)
            periodo = qs.get("periodo", ["hoy"])[0]
            limite_raw = qs.get("limite", ["120"])[0]
            try:
                limite = max(1, min(5000, int(limite_raw)))
            except (TypeError, ValueError):
                limite = 120
            self._enviar_json(
                200, self._sim().obtener_reportes(periodo=periodo, limite=limite)
            )
        elif ruta == "/api/reportes/csv":
            csv_bytes = self._sim().obtener_csv_bytes()
            self._enviar_bytes(
                200,
                "text/csv; charset=utf-8",
                csv_bytes,
                extra_headers={
                    "Content-Disposition": 'attachment; filename="reporte_toldo_esp32.csv"'
                },
            )
        else:
            self._enviar_json(404, {"error": "Endpoint no encontrado"})

    def do_POST(self):
        ruta = urllib.parse.urlparse(self.path).path
        try:
            body = self._leer_json_body()
        except (ValueError, UnicodeDecodeError) as exc:
            self._enviar_json(400, {"status": "error", "error": f"JSON inválido: {exc}"})
            return

        sim = self._sim()
        try:
            if ruta == "/api/config":
                ok, resp = sim.actualizar_config(body)
                self._enviar_json(200 if ok else 502, resp)
            elif ruta == "/api/control":
                ok, resp = sim.ejecutar_control(body)
                self._enviar_json(200 if ok else 502, resp)
            elif ruta == "/api/fuente":
                resp = sim.actualizar_fuente(body)
                self._enviar_json(200, resp)
            elif ruta == "/api/reportes/reset":
                resp = sim.reiniciar_reportes()
                self._enviar_json(200, resp)
            else:
                self._enviar_json(404, {"error": "Endpoint no encontrado"})
        except (ValueError, TypeError) as exc:
            self._enviar_json(400, {"status": "error", "error": str(exc)})

    def log_message(self, format, *args):
        pass


def main():
    sim = SimuladorToldo()
    sim.iniciar_hilos()
    server = ThreadingHTTPServer((HOST, PORT), SimuladorHandler)
    server.simulador = sim
    print(f"Servidor web del toldo ESP32 activo en: http://{HOST}:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nDeteniendo servidor...")
    finally:
        sim.detener()
        server.server_close()


if __name__ == "__main__":
    main()
