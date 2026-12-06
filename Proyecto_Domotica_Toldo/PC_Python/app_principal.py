import csv
import os
import queue
import socket
import threading
import tkinter as tk
from datetime import datetime, timedelta
from tkinter import filedialog, messagebox, simpledialog, ttk
from urllib.parse import urlparse

import matplotlib
matplotlib.use("TkAgg")
import matplotlib.dates as mdates
import matplotlib.pyplot as plt
from matplotlib.backends.backend_tkagg import FigureCanvasTkAgg, NavigationToolbar2Tk
import mysql.connector
from mysql.connector import pooling
import numpy as np
import requests

IP_ESP32_DEFAULT = "http://toldo.local"
PIN_DEFAULT = os.environ.get("TOLDO_PIN", "")
PIN_PLACEHOLDER = "PIN opcional"
BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# Paleta sobria coherente con el dashboard web (cero emojis, alto contraste)
COLORS_NORMAL = {
    "bg": "#f4f3ef",
    "surface": "#ffffff",
    "surface_alt": "#f8f7f3",
    "border": "#dcd7cc",
    "ink": "#1d1c19",
    "ink_soft": "#4a4740",
    "muted": "#6e6960",
    "navy": "#1f4e79",
    "navy_dark": "#163858",
    "green": "#1f7a4c",
    "green_bg": "#e6f4ec",
    "red": "#b43a2f",
    "red_bg": "#fdecea",
    "blue": "#24578a",
    "blue_bg": "#e8f0f8",
    "amber": "#c97a16",
    "amber_bg": "#fef3c7",
}

COLORS_PROYECTOR = {
    "bg": "#ebe9e2",
    "surface": "#ffffff",
    "surface_alt": "#f1f0ea",
    "border": "#7a756b",
    "ink": "#0f0e0c",
    "ink_soft": "#24221e",
    "muted": "#3d3a34",
    "navy": "#10375c",
    "navy_dark": "#0a2540",
    "green": "#14633a",
    "green_bg": "#d8f0e2",
    "red": "#9e1c14",
    "red_bg": "#fbd7d4",
    "blue": "#164373",
    "blue_bg": "#d9e8f7",
    "amber": "#a65b00",
    "amber_bg": "#fde68a",
}

COLORS = dict(COLORS_NORMAL)

DB_POOL_LOCK = threading.Lock()
DB_POOL = None


def _leer_env_local():
    """
    Lee credenciales locales opcionales desde Proyecto_Domotica_Toldo/PC_Python/.env.local
    (archivo ignorado por git). Formato esperado:
        MYSQL_HOST=localhost
        MYSQL_USER=root
        MYSQL_PASSWORD=<tu_password_mysql>
        MYSQL_DATABASE=domotica_toldo
    Tambien soporta las claves heredadas TOLDO_DB_HOST/USER/PASSWORD/NAME.
    """
    valores = {}
    ruta_env = os.path.join(BASE_DIR, ".env.local")
    if not os.path.isfile(ruta_env):
        return valores
    try:
        with open(ruta_env, "r", encoding="utf-8-sig") as f:
            for linea in f:
                linea = linea.strip()
                if not linea or linea.startswith("#") or "=" not in linea:
                    continue
                clave, valor = linea.split("=", 1)
                clave = clave.strip()
                valor = valor.strip().strip('"').strip("'")
                if clave:
                    valores[clave] = valor
    except OSError:
        pass
    return valores


def cargar_config_db():
    env_local = _leer_env_local()

    def obtener(claves, default=""):
        for k in claves:
            v = os.environ.get(k)
            if v is not None:
                return v
        for k in claves:
            if k in env_local:
                return env_local[k]
        return default

    return {
        "host": obtener(("MYSQL_HOST", "TOLDO_DB_HOST"), "localhost"),
        "user": obtener(("MYSQL_USER", "TOLDO_DB_USER"), "root"),
        "password": obtener(("MYSQL_PASSWORD", "TOLDO_DB_PASSWORD"), ""),
        "database": obtener(("MYSQL_DATABASE", "TOLDO_DB_NAME"), "domotica_toldo"),
        "connection_timeout": 3,
    }


DB_CONFIG = cargar_config_db()


def resetear_pool_db():
    global DB_POOL
    with DB_POOL_LOCK:
        DB_POOL = None


def obtener_conexion_db():
    global DB_POOL
    if DB_POOL is None:
        with DB_POOL_LOCK:
            if DB_POOL is None:
                DB_POOL = pooling.MySQLConnectionPool(
                    pool_name="toldo_app_pool",
                    pool_size=6,
                    pool_reset_session=True,
                    **DB_CONFIG,
                )
    return DB_POOL.get_connection()


def _extraer_host(host_objetivo):
    if not host_objetivo:
        return None
    texto = str(host_objetivo).strip()
    if not texto:
        return None
    if "://" in texto:
        parsed = urlparse(texto)
        return parsed.hostname
    if ":" in texto and texto.count(":") == 1:
        return texto.split(":", 1)[0].strip()
    return texto.split("/", 1)[0].strip()


def _es_ip_usable(ip):
    if not ip:
        return False
    if ip.startswith("127.") or ip.startswith("169.254.") or ip == "0.0.0.0":
        return False
    return True


def _es_posible_virtual_windows(ip):
    if not ip:
        return False
    partes = ip.split(".")
    if len(partes) != 4:
        return False
    try:
        a, b = int(partes[0]), int(partes[1])
    except ValueError:
        return False
    if a == 172 and 17 <= b <= 31:
        return True
    return False


def obtener_ip_local(host_objetivo=None):
    """
    Obtiene la IPv4 local hacia el host/IP del ESP32 (puerto 80) primero,
    con fallback a 192.168.4.1, 8.8.8.8 y gethostname(), evitando adaptadores
    virtuales WSL/Hyper-V.
    """
    destinos = []
    host = _extraer_host(host_objetivo)
    host_resuelto = None
    if host:
        try:
            infos = socket.getaddrinfo(host, 80, socket.AF_INET, socket.SOCK_DGRAM)
            if infos:
                host_resuelto = infos[0][4][0]
                destinos.append(host_resuelto)
        except OSError:
            pass

    for fallback in ("192.168.4.1", "8.8.8.8"):
        if fallback not in destinos:
            destinos.append(fallback)

    mejor_virtual = None
    for destino in destinos:
        sock = None
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.settimeout(0.5)
            sock.connect((destino, 80))
            ip = sock.getsockname()[0]
            if _es_ip_usable(ip):
                if destino == host_resuelto or ip.startswith("192.168.4."):
                    return ip
                if not _es_posible_virtual_windows(ip):
                    return ip
                if mejor_virtual is None:
                    mejor_virtual = ip
        except OSError:
            pass
        finally:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass

    try:
        _nombre, _alias, ips = socket.gethostbyname_ex(socket.gethostname())
        candidatas = [ip for ip in ips if _es_ip_usable(ip)]
        no_virtuales = [ip for ip in candidatas if not _es_posible_virtual_windows(ip)]
        if no_virtuales:
            return no_virtuales[0]
        if candidatas:
            return candidatas[0]
    except OSError:
        pass

    if mejor_virtual:
        return mejor_virtual
    return "127.0.0.1"


def _downsample_inteligente(filas, u_lluvia, max_puntos=320):
    """
    Reduce series largas preservando:
      - Primer y ultimo punto
      - Transiciones de estado o motivo (idx - 1 e idx)
      - Picos minimos de lluvia ADC por bloque y cruces de umbral de lluvia
      - Bordes exactos de cualquier gap > 60 s (idx e idx + 1)
    """
    n = len(filas)
    if n <= max_puntos:
        return filas

    paso = max(1, n // max_puntos)
    indices = {0, n - 1}

    estado_prev = filas[0]["estado_toldo"]
    motivo_prev = filas[0]["motivo_estado"]
    lluvia_prev = float(filas[0]["lluvia"]) < u_lluvia

    for idx in range(n):
        f = filas[idx]
        if idx % paso == 0:
            indices.add(idx)

        lluvia_act = float(f["lluvia"]) < u_lluvia
        if (
            f["estado_toldo"] != estado_prev
            or f["motivo_estado"] != motivo_prev
            or lluvia_act != lluvia_prev
        ):
            if idx > 0:
                indices.add(idx - 1)
            indices.add(idx)
            estado_prev = f["estado_toldo"]
            motivo_prev = f["motivo_estado"]
            lluvia_prev = lluvia_act

        if idx + 1 < n:
            dt = (filas[idx + 1]["fecha_hora"] - f["fecha_hora"]).total_seconds()
            if dt > 60:
                indices.add(idx)
                indices.add(idx + 1)

    # Preservar el pico minimo de lluvia (valor ADC mas bajo = lluvia mas fuerte) por cada cubo
    for inicio_cubo in range(0, n, paso):
        fin_cubo = min(n, inicio_cubo + paso)
        min_idx = min(range(inicio_cubo, fin_cubo), key=lambda k: float(filas[k]["lluvia"]))
        indices.add(min_idx)

    return [filas[i] for i in sorted(indices)]


def _construir_series_con_gaps(filas_plot, u_lluvia):
    """
    Inserta separadores np.nan (y mascaras False) cuando dt > 60 s entre lecturas
    consecutivas para eliminar lineas diagonales falsas y bloques cruzando sesiones.
    """
    tiempos = []
    luz = []
    lluvia = []
    hum = []
    temp = []
    lluvia_mask = []
    ext_mask = []

    for i, f in enumerate(filas_plot):
        t_act = f["fecha_hora"]
        if i > 0:
            t_prev = filas_plot[i - 1]["fecha_hora"]
            dt = (t_act - t_prev).total_seconds()
            if dt > 60:
                # Dos guardas NaN en bordes del hueco para cortar plot y fill_between(step='mid')
                t_g1 = t_prev + timedelta(seconds=1)
                t_g2 = t_act - timedelta(seconds=1)
                for tg in (t_g1, t_g2):
                    tiempos.append(tg)
                    luz.append(np.nan)
                    lluvia.append(np.nan)
                    hum.append(np.nan)
                    temp.append(np.nan)
                    lluvia_mask.append(False)
                    ext_mask.append(False)

        tiempos.append(t_act)
        val_lluvia = float(f["lluvia"])
        luz.append(float(f["luz"]))
        lluvia.append(val_lluvia)
        hum.append(float(f["humedad"]))
        temp.append(float(f["temperatura"]))
        lluvia_mask.append((f["motivo_estado"] == "LLUVIA_HUMEDAD") or (val_lluvia < u_lluvia))
        ext_mask.append(f["estado_toldo"] == "CERRADO")

    return (
        tiempos,
        np.array(luz, dtype=float),
        np.array(lluvia, dtype=float),
        np.array(hum, dtype=float),
        np.array(temp, dtype=float),
        np.array(lluvia_mask, dtype=bool),
        np.array(ext_mask, dtype=bool),
    )


def configurar_graficas_matplotlib(fig, ax1, ax2, ax2_hum, filas, umbrales=None, modo_proyector=False):
    """Dibuja graficas limpias con quiebre de sesiones (>60 s), sharex y alto contraste."""
    pal = COLORS_PROYECTOR if modo_proyector else COLORS_NORMAL
    umbrales = umbrales or {}
    u_luz = float(umbrales.get("umbral_luz", 2000))
    u_lluvia = float(umbrales.get("umbral_lluvia", 2500))
    u_hum = float(umbrales.get("umbral_humedad", 60.0))
    u_temp = float(umbrales.get("umbral_temp", 30.0))

    fs_title = 13 if modo_proyector else 11
    fs_label = 12 if modo_proyector else 10
    fs_tick = 11 if modo_proyector else 9
    fs_leg = 11 if modo_proyector else 9
    lw_main = 2.8 if modo_proyector else 2.2
    lw_ref = 1.8 if modo_proyector else 1.3

    ax1.clear()
    ax2.clear()
    ax2_hum.clear()

    # Re-aplicar eje secundario derecho tras clear()
    ax2_hum.yaxis.tick_right()
    ax2_hum.yaxis.set_label_position("right")
    ax2_hum.spines["top"].set_visible(False)
    ax2_hum.spines["left"].set_visible(False)
    ax2_hum.spines["right"].set_color(pal["green"])

    fig.patch.set_facecolor(pal["surface"])
    for ax in (ax1, ax2):
        ax.set_facecolor(pal["surface"])
        ax.spines["top"].set_visible(False)
        ax.grid(True, linestyle="--", linewidth=0.7, alpha=0.35, color="#94a3b8")
    ax1.spines["right"].set_visible(False)
    ax2.spines["right"].set_visible(False)
    ax2.spines["left"].set_color(pal["red"])

    if not filas:
        ax1.text(
            0.5, 0.5, "Sin registros en el rango seleccionado",
            ha="center", va="center", fontsize=fs_title, color=pal["muted"],
            transform=ax1.transAxes,
        )
        ax2.text(
            0.5, 0.5, "Usa 'Ultima hora', 'Hoy', 'Ultimos 7 dias' o 'Todo'",
            ha="center", va="center", fontsize=fs_label, color=pal["muted"],
            transform=ax2.transAxes,
        )
        ax1.set_xticks([])
        ax2.set_xticks([])
        ax1.set_yticks([])
        ax2.set_yticks([])
        ax2_hum.set_yticks([])
        ax1.set_ylabel("")
        ax2.set_ylabel("")
        ax2_hum.set_ylabel("")
        ax2.set_xlabel("")
        return

    total_original = len(filas)
    filas_plot = _downsample_inteligente(filas, u_lluvia, max_puntos=320)
    tiempos, luz, lluvia, hum, temp, lluvia_mask, ext_mask = _construir_series_con_gaps(
        filas_plot, u_lluvia
    )

    usar_marcador = total_original <= 15
    mk = "o" if usar_marcador else None
    ms = 6 if modo_proyector else 5

    # ---------- GRAFICA 1: LUZ (LDR) Y LLUVIA (YL-83) EN ESCALA ADC 0-4095 ----------
    ax1.plot(
        tiempos, luz, label="Luz solar (LDR)", color="#d97706",
        linewidth=lw_main, marker=mk, markersize=ms, zorder=3,
    )
    ax1.fill_between(
        tiempos, luz, 0, where=~np.isnan(luz),
        color="#f59e0b", alpha=0.10, zorder=1,
    )
    ax1.plot(
        tiempos, lluvia, label="Sensor lluvia (YL-83)", color=pal["blue"],
        linewidth=lw_main, marker=mk, markersize=ms, zorder=4,
    )

    ax1.axhline(
        u_luz, color="#b45309", linestyle=":", linewidth=lw_ref, alpha=0.88,
        label=f"Umbral luz ({int(u_luz)})",
    )
    ax1.axhline(
        u_lluvia, color="#1d4ed8", linestyle=":", linewidth=lw_ref, alpha=0.88,
        label=f"Umbral lluvia (< {int(u_lluvia)})",
    )

    ax1.fill_between(
        tiempos, 0, 4250, where=lluvia_mask,
        color="#3b82f6", alpha=0.13, step="mid", label="Zona lluvia / hum.", zorder=0,
    )
    ax1.fill_between(
        tiempos, 4120, 4340, where=ext_mask,
        color="#4c1d95", alpha=0.78, step="mid", label="Toldo extendido", zorder=2,
    )

    ax1.set_ylim(0, 4460)
    ax1.set_ylabel("Lectura ADC (0 - 4095)", fontsize=fs_label, fontweight="bold", color=pal["ink"])
    ax1.set_title(
        f"Sensores Optico y de Lluvia + Estado del Toldo  ({total_original} lecturas en MySQL)",
        fontsize=fs_title, fontweight="bold", color=pal["ink"], pad=42 if modo_proyector else 36, loc="left",
    )
    ax1.legend(
        loc="lower left", bbox_to_anchor=(0.0, 1.01), ncol=3, frameon=False,
        fontsize=fs_leg, columnspacing=1.3, handlelength=1.8,
    )
    ax1.tick_params(axis="y", labelsize=fs_tick, colors=pal["ink_soft"])
    ax1.tick_params(axis="x", labelbottom=False)

    # ---------- GRAFICA 2: TEMPERATURA (C) Y HUMEDAD (%) CON DOBLE EJE Y ----------
    l_temp = ax2.plot(
        tiempos, temp, label="Temperatura (C)", color=pal["red"],
        linewidth=lw_main, marker=mk, markersize=ms, zorder=4,
    )
    l_utemp = ax2.axhline(
        u_temp, color="#991b1b", linestyle=":", linewidth=lw_ref, alpha=0.88,
        label=f"Umbral calor ({u_temp:.1f} C)",
    )
    temp_valid = temp[~np.isnan(temp)]
    t_min = min(float(np.min(temp_valid)), u_temp)
    t_max = max(float(np.max(temp_valid)), u_temp)
    margen_t = max(2.5, (t_max - t_min) * 0.22)
    ax2.set_ylim(max(0, t_min - margen_t), min(60, t_max + margen_t))
    ax2.set_ylabel("Temperatura (C)", fontsize=fs_label, fontweight="bold", color=pal["red"], labelpad=8)
    ax2.tick_params(axis="y", labelsize=fs_tick, colors=pal["red"])
    ax2.tick_params(axis="x", labelsize=fs_tick, colors=pal["ink_soft"])

    l_hum = ax2_hum.plot(
        tiempos, hum, label="Humedad relativa (%)", color=pal["green"],
        linewidth=lw_main, linestyle="-", marker=mk, markersize=ms, zorder=3,
    )
    ax2_hum.fill_between(
        tiempos, hum, 0, where=~np.isnan(hum),
        color=pal["green"], alpha=0.07, zorder=1,
    )
    l_uhum = ax2_hum.axhline(
        u_hum, color="#15803d", linestyle="--", linewidth=lw_ref, alpha=0.88,
        label=f"Umbral humedad ({u_hum:.0f}%)",
    )
    ax2_hum.set_ylim(0, 105)
    ax2_hum.set_ylabel("Humedad Relativa (%)", fontsize=fs_label, fontweight="bold", color=pal["green"], labelpad=10)
    ax2_hum.tick_params(axis="y", labelsize=fs_tick, colors=pal["green"])

    ax2.set_title(
        "Condiciones Ambientales DHT11 - Temperatura y Humedad (doble escala)",
        fontsize=fs_title, fontweight="bold", color=pal["ink"], pad=48 if modo_proyector else 40, loc="left",
    )
    lineas_g2 = l_temp + [l_utemp] + l_hum + [l_uhum]
    etiquetas_g2 = [ln.get_label() for ln in lineas_g2]
    ax2.legend(
        lineas_g2, etiquetas_g2, loc="lower left", bbox_to_anchor=(0.0, 1.01), ncol=2,
        frameon=False, fontsize=fs_leg, columnspacing=1.4, handlelength=2.0,
    )

    locator = mdates.AutoDateLocator(minticks=4, maxticks=8)
    formatter = mdates.ConciseDateFormatter(locator)
    ax2.xaxis.set_major_locator(locator)
    ax2.xaxis.set_major_formatter(formatter)
    ax2.set_xlabel("Fecha y hora (registro MySQL)", fontsize=fs_label, fontweight="bold", color=pal["ink_soft"])

    fig.subplots_adjust(
        left=0.08, right=0.91,
        top=0.86 if modo_proyector else 0.87,
        bottom=0.11 if modo_proyector else 0.10,
        hspace=0.56 if modo_proyector else 0.50,
    )


class AplicacionToldo:
    def __init__(self, root):
        self.root = root
        self.root.title("Subsistema Principal PC - Control, Analitica y Auditoria MySQL (ITSON)")
        self.root.geometry("1220x700")
        self.root.minsize(1080, 640)
        self.root.configure(bg=COLORS["bg"])

        self.ip_esp32 = IP_ESP32_DEFAULT
        self.modo_proyector = False
        self.ultimo_id_mostrado = 0
        self.ultima_fila_bd = None
        self.ultimo_estado_esp32 = None
        self.esp32_en_linea = False
        self.pin_activo_esp32 = False
        self.ultimas_filas_hist = []
        self._pin_placeholder_activo = False
        self._auth_dialog_mostrado = False

        self.umbrales_actuales = {
            "umbral_luz": 2000,
            "umbral_lluvia": 2500,
            "umbral_humedad": 60.0,
            "umbral_temp": 30.0,
            "duracion_recorrido": 2000,
            "perfil_auto": "SECADO",
        }
        self._bd_poll_en_curso = False
        self._esp_poll_en_curso = False
        self._after_bd_id = None
        self._after_esp_id = None
        self._after_ui_id = None
        self._ui_queue = queue.Queue()
        self._stats_cargadas = False
        self._cerrado = False

        self._widgets_fuente = []
        self._widgets_bg_surface = []
        self._widgets_bg_alt = []
        self._widgets_bg_root = []

        self.root.protocol("WM_DELETE_WINDOW", self._al_cerrar)

        self.configurar_estilos()
        self.crear_interfaz()
        self._procesar_cola_ui()
        self.cargar_config_esp32(False)
        self.monitorear_esp32()
        self.monitorear_bd()

    def _al_cerrar(self):
        self._cerrado = True
        for timer_id in (self._after_ui_id, self._after_bd_id, self._after_esp_id):
            if timer_id is not None:
                try:
                    self.root.after_cancel(timer_id)
                except tk.TclError:
                    pass
        self._after_ui_id = None
        self._after_bd_id = None
        self._after_esp_id = None
        try:
            plt.close(self.fig)
        except Exception:
            pass
        try:
            self.root.destroy()
        except tk.TclError:
            pass

    def _procesar_cola_ui(self):
        if self._cerrado:
            return
        try:
            while not self._cerrado:
                fn = self._ui_queue.get_nowait()
                if not self._cerrado and self.root.winfo_exists():
                    fn()
        except queue.Empty:
            pass
        except (tk.TclError, RuntimeError):
            return
        if not self._cerrado:
            try:
                if self.root.winfo_exists():
                    self._after_ui_id = self.root.after(40, self._procesar_cola_ui)
            except (tk.TclError, RuntimeError):
                pass

    def _ui_safe(self, fn):
        if self._cerrado:
            return
        self._ui_queue.put(fn)

    def _font(self, base_size, bold=False):
        delta = 2 if self.modo_proyector else 0
        sz = int(base_size + delta)
        return ("Segoe UI", sz, "bold") if bold else ("Segoe UI", sz)

    def _reg_fuente(self, widget, base_size, bold=False):
        self._widgets_fuente.append((widget, int(base_size), bool(bold)))
        return widget

    def configurar_estilos(self):
        pal = COLORS_PROYECTOR if self.modo_proyector else COLORS_NORMAL
        COLORS.clear()
        COLORS.update(pal)

        style = ttk.Style(self.root)
        try:
            style.theme_use("clam")
        except tk.TclError:
            pass

        b = 12 if self.modo_proyector else 10
        s = 11 if self.modo_proyector else 9
        row_h = 30 if self.modo_proyector else 25

        style.configure(".", background=COLORS["bg"], foreground=COLORS["ink"], font=("Segoe UI", b))
        style.configure("TFrame", background=COLORS["bg"])
        style.configure("Card.TFrame", background=COLORS["surface"], relief="solid", borderwidth=1)
        style.configure("TLabel", background=COLORS["bg"], foreground=COLORS["ink"])
        style.configure("Card.TLabel", background=COLORS["surface"], foreground=COLORS["ink"])

        style.configure("TNotebook", background=COLORS["bg"], borderwidth=0)
        style.configure(
            "TNotebook.Tab",
            padding=(14, 7),
            font=("Segoe UI", b, "bold"),
            background="#e6e3db",
            foreground=COLORS["ink_soft"],
        )
        style.map(
            "TNotebook.Tab",
            background=[("selected", COLORS["surface"])],
            foreground=[("selected", COLORS["navy"])],
        )

        style.configure("Primary.TButton", font=("Segoe UI", b, "bold"), padding=(10, 6), background=COLORS["navy"], foreground="#ffffff")
        style.map("Primary.TButton", background=[("active", COLORS["navy_dark"])])

        style.configure("Action.TButton", font=("Segoe UI", b, "bold"), padding=(8, 6), background=COLORS["surface"], foreground=COLORS["ink"])
        style.map("Action.TButton", background=[("active", "#e7e4dc")])

        style.configure("ActiveMode.TButton", font=("Segoe UI", b, "bold"), padding=(8, 6), background=COLORS["navy"], foreground="#ffffff")
        style.map("ActiveMode.TButton", background=[("active", COLORS["navy_dark"])])

        style.configure("Auto.TButton", font=("Segoe UI", b, "bold"), padding=(8, 6), background=COLORS["green"], foreground="#ffffff")
        style.map("Auto.TButton", background=[("active", "#145331")])

        style.configure("Danger.TButton", font=("Segoe UI", b, "bold"), padding=(8, 6), background=COLORS["red"], foreground="#ffffff")
        style.map("Danger.TButton", background=[("active", "#7f1d1d")])

        style.configure("Small.TButton", font=("Segoe UI", s, "bold"), padding=(8, 4))

        style.configure(
            "Treeview",
            background=COLORS["surface"],
            fieldbackground=COLORS["surface"],
            foreground=COLORS["ink"],
            rowheight=row_h,
            font=("Segoe UI", b),
        )
        style.configure(
            "Treeview.Heading",
            font=("Segoe UI", b, "bold"),
            background="#eae6dc",
            foreground=COLORS["ink"],
        )

    def alternar_modo_proyector(self):
        self.modo_proyector = not self.modo_proyector
        self.configurar_estilos()
        self.root.configure(bg=COLORS["bg"])

        for w, base_sz, is_bold in self._widgets_fuente:
            try:
                if w.winfo_exists():
                    w.configure(font=self._font(base_sz, is_bold))
            except tk.TclError:
                pass

        self.btn_proyector.configure(
            text="Modo Proyector: ON" if self.modo_proyector else "Modo Proyector: OFF"
        )
        self.dibujar_escena_toldo()
        configurar_graficas_matplotlib(
            self.fig, self.ax1, self.ax2, self.ax2_hum,
            self.ultimas_filas_hist, self.umbrales_actuales,
            modo_proyector=self.modo_proyector,
        )
        self.canvas_plot.draw_idle()

    def _configurar_placeholder_pin(self):
        if PIN_DEFAULT:
            self._pin_placeholder_activo = False
            self.ent_pin.configure(show="*", foreground=COLORS["ink"])
            self.ent_pin.delete(0, tk.END)
            self.ent_pin.insert(0, PIN_DEFAULT)
        else:
            self._mostrar_placeholder_pin()

        self.ent_pin.bind("<FocusIn>", self._on_pin_focus_in)
        self.ent_pin.bind("<FocusOut>", self._on_pin_focus_out)

    def _mostrar_placeholder_pin(self):
        self._pin_placeholder_activo = True
        self.ent_pin.configure(show="", foreground=COLORS["muted"])
        self.ent_pin.delete(0, tk.END)
        self.ent_pin.insert(0, PIN_PLACEHOLDER)

    def _on_pin_focus_in(self, _event=None):
        if self._pin_placeholder_activo:
            self._pin_placeholder_activo = False
            self.ent_pin.delete(0, tk.END)
            self.ent_pin.configure(show="*", foreground=COLORS["ink"])

    def _on_pin_focus_out(self, _event=None):
        if not self.ent_pin.get().strip():
            self._mostrar_placeholder_pin()

    def obtener_pin_actual(self):
        if not hasattr(self, "ent_pin") or self._pin_placeholder_activo:
            return ""
        return self.ent_pin.get().strip()

    def obtener_url_esp32(self):
        raw = self.ent_ip.get().strip().rstrip("/")
        if raw and not raw.startswith("http://") and not raw.startswith("https://"):
            raw = "http://" + raw
        self.ip_esp32 = raw or IP_ESP32_DEFAULT
        return self.ip_esp32

    def obtener_headers_esp32(self):
        pin = self.obtener_pin_actual()
        headers = {"Connection": "close"}
        if pin:
            headers["X-Toldo-Pin"] = pin
        return headers

    def _manejar_error_auth_mysql(self, exc):
        errno = getattr(exc, "errno", None)
        if errno == 1045 and not self._auth_dialog_mostrado:
            self._auth_dialog_mostrado = True
            self._ui_safe(self._pedir_credenciales_mysql_dialogo)

    def _pedir_credenciales_mysql_dialogo(self):
        if self._cerrado:
            return
        pw = simpledialog.askstring(
            "Autenticacion MySQL",
            "MySQL rechazo las credenciales configuradas.\n"
            f"Usuario: {DB_CONFIG['user']}@{DB_CONFIG['host']} ({DB_CONFIG['database']})\n"
            "Ingresa la contrasena de MySQL para esta sesion (o configura PC_Python/.env.local):",
            show="*",
            parent=self.root,
        )
        if pw is not None:
            DB_CONFIG["password"] = pw
            resetear_pool_db()

    def crear_interfaz(self):
        # ---------------- BARRA SUPERIOR COMPACTA (APTA PARA 1100 px / 720p) ----------------
        topbar = tk.Frame(self.root, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        topbar.pack(fill="x", padx=0, pady=0)

        row1 = tk.Frame(topbar, bg=COLORS["surface"])
        row1.pack(fill="x", padx=12, pady=(8, 3))

        self._reg_fuente(
            tk.Label(
                row1, text="Control de Toldo - Subsistema PC & MySQL",
                bg=COLORS["surface"], fg=COLORS["ink"], font=self._font(12, True),
            ),
            12, True,
        ).pack(side="left")

        self.btn_proyector = ttk.Button(
            row1, text="Modo Proyector: OFF", style="Small.TButton",
            command=self.alternar_modo_proyector,
        )
        self.btn_proyector.pack(side="right", padx=(8, 0))

        self.lbl_ip_pc = self._reg_fuente(
            tk.Label(
                row1, text=f"IP PC (TCP 5000): {obtener_ip_local(self.ip_esp32)}",
                bg=COLORS["blue_bg"], fg=COLORS["navy"], font=self._font(9, True), padx=8, pady=3,
            ),
            9, True,
        )
        self.lbl_ip_pc.pack(side="right", padx=(8, 0))

        self.lbl_conn_esp = self._reg_fuente(
            tk.Label(
                row1, text="ESP32: conectando...",
                bg=COLORS["surface_alt"], fg=COLORS["muted"], font=self._font(9, True), padx=8, pady=3,
            ),
            9, True,
        )
        self.lbl_conn_esp.pack(side="right", padx=(8, 0))

        row2 = tk.Frame(topbar, bg=COLORS["surface"])
        row2.pack(fill="x", padx=12, pady=(2, 8))

        self._reg_fuente(
            tk.Label(row2, text="ESP32:", bg=COLORS["surface"], fg=COLORS["ink_soft"], font=self._font(10, True)),
            10, True,
        ).pack(side="left", padx=(0, 4))
        self.ent_ip = ttk.Entry(row2, width=22, font=self._font(10))
        self._reg_fuente(self.ent_ip, 10, False)
        self.ent_ip.insert(0, self.ip_esp32)
        self.ent_ip.pack(side="left", padx=(0, 8))

        self._reg_fuente(
            tk.Label(row2, text="PIN:", bg=COLORS["surface"], fg=COLORS["ink_soft"], font=self._font(10, True)),
            10, True,
        ).pack(side="left", padx=(2, 4))
        self.ent_pin = ttk.Entry(row2, width=12, font=self._font(10))
        self._reg_fuente(self.ent_pin, 10, False)
        self.ent_pin.pack(side="left", padx=(0, 8))
        self._configurar_placeholder_pin()

        ttk.Button(
            row2, text="Conectar / Sincronizar IP", style="Primary.TButton",
            command=lambda: self.cargar_config_esp32(True),
        ).pack(side="left", padx=(0, 8))

        self.lbl_prealerta = self._reg_fuente(
            tk.Label(
                row2, text="Tendencia: Estable",
                bg=COLORS["green_bg"], fg=COLORS["green"], font=self._font(9, True), padx=8, pady=3,
            ),
            9, True,
        )
        self.lbl_prealerta.pack(side="right")

        self.lbl_modo_badge = self._reg_fuente(
            tk.Label(
                row2, text="MODO: --",
                bg=COLORS["surface_alt"], fg=COLORS["ink"], font=self._font(9, True), padx=8, pady=3,
            ),
            9, True,
        )
        self.lbl_modo_badge.pack(side="right", padx=(0, 8))

        # ---------------- PESTANAS PRINCIPALES ----------------
        self.notebook = ttk.Notebook(self.root)
        self.notebook.pack(fill="both", expand=True, padx=10, pady=(8, 10))
        self.notebook.bind("<<NotebookTabChanged>>", self.on_cambio_pestana)

        self.tab_vivo = ttk.Frame(self.notebook)
        self.tab_stats = ttk.Frame(self.notebook)
        self.tab_audit = ttk.Frame(self.notebook)
        self.notebook.add(self.tab_vivo, text="Monitoreo y Control en Vivo")
        self.notebook.add(self.tab_stats, text="Estadisticas Historicas (MySQL)")
        self.notebook.add(self.tab_audit, text="Auditoria y Resumen Diario (MySQL)")

        self._construir_tab_vivo()
        self._construir_tab_stats()
        self._construir_tab_auditoria()

    def _construir_tab_vivo(self):
        self.tab_vivo.columnconfigure(0, weight=53)
        self.tab_vivo.columnconfigure(1, weight=47)
        self.tab_vivo.rowconfigure(0, weight=1)

        # ---- COLUMNA IZQUIERDA: CANVAS + PROGRESO + CONTROLES + SALUD EMBEBIDA ----
        card_izq = tk.Frame(self.tab_vivo, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        card_izq.grid(row=0, column=0, sticky="nsew", padx=(0, 8), pady=2)
        card_izq.columnconfigure(0, weight=1)
        card_izq.rowconfigure(1, weight=1)

        head_izq = tk.Frame(card_izq, bg=COLORS["surface"])
        head_izq.grid(row=0, column=0, sticky="ew", padx=12, pady=(8, 4))
        self.lbl_fuente_vivo = self._reg_fuente(
            tk.Label(
                head_izq, text="Estado Fisico del Toldo (ESP32 en vivo)",
                bg=COLORS["surface"], fg=COLORS["ink"], font=self._font(11, True),
            ),
            11, True,
        )
        self.lbl_fuente_vivo.pack(side="left")

        self.lbl_bd_salud = self._reg_fuente(
            tk.Label(
                head_izq, text="MySQL: verificando...",
                bg=COLORS["surface_alt"], fg=COLORS["muted"], font=self._font(9, True), padx=8, pady=2,
            ),
            9, True,
        )
        self.lbl_bd_salud.pack(side="right")

        self.canvas = tk.Canvas(card_izq, bg="#dbeafe", highlightthickness=0)
        self.canvas.grid(row=1, column=0, sticky="nsew", padx=12, pady=4)
        self.canvas.bind("<Configure>", lambda _e: self.dibujar_escena_toldo())

        # Barra de progreso 0..100% + regla activa
        prog_row = tk.Frame(card_izq, bg=COLORS["surface"])
        prog_row.grid(row=2, column=0, sticky="ew", padx=12, pady=(4, 2))
        prog_row.columnconfigure(1, weight=1)

        self.lbl_progreso = self._reg_fuente(
            tk.Label(prog_row, text="Progreso: --%", bg=COLORS["surface"], fg=COLORS["ink"], font=self._font(9, True)),
            9, True,
        )
        self.lbl_progreso.grid(row=0, column=0, sticky="w", padx=(0, 8))

        self.pbar_toldo = ttk.Progressbar(prog_row, orient="horizontal", mode="determinate", maximum=100)
        self.pbar_toldo.grid(row=0, column=1, sticky="ew", padx=(0, 8))

        self.lbl_regla_activa = self._reg_fuente(
            tk.Label(prog_row, text="Regla: --", bg=COLORS["surface_alt"], fg=COLORS["navy"], font=self._font(9, True), padx=6, pady=2),
            9, True,
        )
        self.lbl_regla_activa.grid(row=0, column=2, sticky="e")

        # Controles de accion (incluyendo Paro de Emergencia)
        ctrl_wrap = tk.Frame(card_izq, bg=COLORS["surface"])
        ctrl_wrap.grid(row=3, column=0, sticky="ew", padx=12, pady=(6, 4))
        ctrl_wrap.columnconfigure((0, 1, 2, 3), weight=1)

        self.btn_extender = ttk.Button(
            ctrl_wrap, text="Extender Toldo", style="Action.TButton",
            command=lambda: self.enviar_accion("CERRAR"),
        )
        self.btn_extender.grid(row=0, column=0, sticky="ew", padx=(0, 4))

        self.btn_recoger = ttk.Button(
            ctrl_wrap, text="Recoger Toldo", style="Action.TButton",
            command=lambda: self.enviar_accion("ABRIR"),
        )
        self.btn_recoger.grid(row=0, column=1, sticky="ew", padx=3)

        self.btn_auto = ttk.Button(
            ctrl_wrap, text="Modo Automatico", style="Auto.TButton",
            command=lambda: self.enviar_accion("AUTO"),
        )
        self.btn_auto.grid(row=0, column=2, sticky="ew", padx=3)

        self.btn_paro = ttk.Button(
            ctrl_wrap, text="PARO EMERGENCIA", style="Danger.TButton",
            command=self.enviar_paro_emergencia,
        )
        self.btn_paro.grid(row=0, column=3, sticky="ew", padx=(4, 0))

        # Franja compacta de Salud Embebida + Toggle PIN
        salud_box = tk.Frame(card_izq, bg=COLORS["surface_alt"], highlightbackground=COLORS["border"], highlightthickness=1)
        salud_box.grid(row=4, column=0, sticky="ew", padx=12, pady=(4, 10))
        salud_box.columnconfigure(0, weight=1)

        self.lbl_salud_esp = self._reg_fuente(
            tk.Label(
                salud_box,
                text="Salud ESP32: esperando /api/estado (RSSI | RAM | Uptime | Ciclos | Sensores)",
                bg=COLORS["surface_alt"], fg=COLORS["ink_soft"], font=self._font(9), anchor="w", justify="left",
            ),
            9, False,
        )
        self.lbl_salud_esp.grid(row=0, column=0, sticky="ew", padx=8, pady=5)

        self.btn_toggle_pin = ttk.Button(
            salud_box, text="PIN ESP32: --", style="Small.TButton",
            command=self.alternar_pin_esp32,
        )
        self.btn_toggle_pin.grid(row=0, column=1, sticky="e", padx=6, pady=4)

        # ---- COLUMNA DERECHA: 4 KPI GRANDES + PARAMETROS NVS ----
        col_der = ttk.Frame(self.tab_vivo)
        col_der.grid(row=0, column=1, sticky="nsew", pady=2)
        col_der.columnconfigure(0, weight=1)
        col_der.rowconfigure(1, weight=1)

        card_sens = tk.Frame(col_der, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        card_sens.grid(row=0, column=0, sticky="ew", pady=(0, 8))

        head_s = tk.Frame(card_sens, bg=COLORS["surface"])
        head_s.pack(fill="x", padx=12, pady=(8, 4))
        self._reg_fuente(
            tk.Label(head_s, text="Telemetria en Vivo", bg=COLORS["surface"], fg=COLORS["ink"], font=self._font(11, True)),
            11, True,
        ).pack(side="left")
        self.lbl_fecha = self._reg_fuente(
            tk.Label(head_s, text="Ultima lectura: --", bg=COLORS["surface"], fg=COLORS["muted"], font=self._font(9)),
            9, False,
        )
        self.lbl_fecha.pack(side="right")

        grid_kpi = tk.Frame(card_sens, bg=COLORS["surface"])
        grid_kpi.pack(fill="x", padx=10, pady=(2, 10))
        grid_kpi.columnconfigure((0, 1), weight=1)

        self.kpi_luz_val, self.kpi_luz_sub = self._crear_tarjeta_kpi(grid_kpi, 0, 0, "LUMINOSIDAD (LDR)", "-- / 4095", "Sensor fotoresistivo")
        self.kpi_lluvia_val, self.kpi_lluvia_sub = self._crear_tarjeta_kpi(grid_kpi, 0, 1, "SENSOR DE LLUVIA (YL-83)", "--", "Lectura ADC")
        self.kpi_temp_val, self.kpi_temp_sub = self._crear_tarjeta_kpi(grid_kpi, 1, 0, "TEMPERATURA (DHT11)", "-- C", "Ambiente exterior")
        self.kpi_hum_val, self.kpi_hum_sub = self._crear_tarjeta_kpi(grid_kpi, 1, 1, "HUMEDAD RELATIVA", "-- %", "Sensor DHT11")

        # Tarjeta de configuracion NVS + MySQL
        card_cfg = tk.Frame(col_der, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        card_cfg.grid(row=1, column=0, sticky="nsew")

        head_c = tk.Frame(card_cfg, bg=COLORS["surface"])
        head_c.pack(fill="x", padx=12, pady=(8, 4))
        self._reg_fuente(
            tk.Label(head_c, text="Reglas Automaticas (ESP32 NVS + Auditoria MySQL)", bg=COLORS["surface"], fg=COLORS["ink"], font=self._font(11, True)),
            11, True,
        ).pack(side="left")

        form = tk.Frame(card_cfg, bg=COLORS["surface"])
        form.pack(fill="x", padx=10, pady=2)
        form.columnconfigure((0, 1), weight=1)

        self.ent_luz = self._crear_campo(form, 0, 0, "Umbral Luz Recoger (250-3900)", "2000")
        self.ent_lluvia = self._crear_campo(form, 0, 1, "Umbral Lluvia Extender (200-3850)", "2500")
        self.ent_hum = self._crear_campo(form, 1, 0, "Umbral Humedad Extender (15-95%)", "60.0")
        self.ent_temp = self._crear_campo(form, 1, 1, "Umbral Calor Confort (15-50 C)", "30.0")
        self.ent_dur = self._crear_campo(form, 2, 0, "Duracion Motor (500-15000 ms)", "2000")

        f_perf = tk.Frame(form, bg=COLORS["surface"])
        f_perf.grid(row=2, column=1, sticky="ew", padx=6, pady=4)
        self._reg_fuente(
            tk.Label(f_perf, text="Perfil Automatico", bg=COLORS["surface"], fg=COLORS["ink_soft"], font=self._font(9, True)),
            9, True,
        ).pack(anchor="w")
        self.cmb_perfil = ttk.Combobox(f_perf, values=["SECADO", "CONFORT"], state="readonly", font=self._font(10))
        self._reg_fuente(self.cmb_perfil, 10, False)
        self.cmb_perfil.set("SECADO")
        self.cmb_perfil.pack(fill="x", pady=(2, 0))

        btns_cfg = tk.Frame(card_cfg, bg=COLORS["surface"])
        btns_cfg.pack(fill="x", padx=12, pady=(8, 10))
        btns_cfg.columnconfigure((0, 1), weight=1)
        ttk.Button(
            btns_cfg, text="Calibrar Luz del Salon", style="Action.TButton",
            command=self.calibrar_luz_esp32,
        ).grid(row=0, column=0, sticky="ew", padx=(0, 5))
        ttk.Button(
            btns_cfg, text="Guardar en ESP32 y MySQL", style="Primary.TButton",
            command=self.enviar_config_esp32,
        ).grid(row=0, column=1, sticky="ew", padx=(5, 0))

        self.dibujar_escena_toldo()

    def _crear_tarjeta_kpi(self, parent, row, col, titulo, valor_ini, sub_ini):
        box = tk.Frame(parent, bg=COLORS["surface_alt"], highlightbackground=COLORS["border"], highlightthickness=1)
        box.grid(row=row, column=col, sticky="nsew", padx=4, pady=4)
        self._reg_fuente(
            tk.Label(box, text=titulo, bg=COLORS["surface_alt"], fg=COLORS["muted"], font=self._font(9, True)),
            9, True,
        ).pack(anchor="w", padx=10, pady=(6, 1))
        lbl_val = self._reg_fuente(
            tk.Label(box, text=valor_ini, bg=COLORS["surface_alt"], fg=COLORS["ink"], font=self._font(15, True)),
            15, True,
        )
        lbl_val.pack(anchor="w", padx=10)
        lbl_sub = self._reg_fuente(
            tk.Label(box, text=sub_ini, bg=COLORS["surface_alt"], fg=COLORS["ink_soft"], font=self._font(9)),
            9, False,
        )
        lbl_sub.pack(anchor="w", padx=10, pady=(1, 6))
        return lbl_val, lbl_sub

    def _crear_campo(self, parent, row, col, etiqueta, default_val):
        f = tk.Frame(parent, bg=COLORS["surface"])
        f.grid(row=row, column=col, sticky="ew", padx=6, pady=4)
        self._reg_fuente(
            tk.Label(f, text=etiqueta, bg=COLORS["surface"], fg=COLORS["ink_soft"], font=self._font(9, True)),
            9, True,
        ).pack(anchor="w")
        ent = ttk.Entry(f, font=self._font(10))
        self._reg_fuente(ent, 10, False)
        ent.insert(0, default_val)
        ent.pack(fill="x", pady=(2, 0))
        return ent

    def _construir_tab_stats(self):
        # Barra de filtros en 2 filas compactas para no recortarse a 1100 px
        bar = tk.Frame(self.tab_stats, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        bar.pack(fill="x", pady=(2, 6))

        r1 = tk.Frame(bar, bg=COLORS["surface"])
        r1.pack(fill="x", padx=10, pady=(6, 3))

        ahora = datetime.now()
        hace_una_hora = ahora - timedelta(hours=1)

        self._reg_fuente(
            tk.Label(r1, text="Inicio:", bg=COLORS["surface"], fg=COLORS["ink_soft"], font=self._font(10, True)),
            10, True,
        ).pack(side="left", padx=(0, 4))
        self.ent_inicio = ttk.Entry(r1, width=19, font=self._font(10))
        self._reg_fuente(self.ent_inicio, 10, False)
        self.ent_inicio.insert(0, hace_una_hora.strftime("%Y-%m-%d %H:%M:%S"))
        self.ent_inicio.pack(side="left", padx=(0, 8))

        self._reg_fuente(
            tk.Label(r1, text="Fin:", bg=COLORS["surface"], fg=COLORS["ink_soft"], font=self._font(10, True)),
            10, True,
        ).pack(side="left", padx=(0, 4))
        self.ent_fin = ttk.Entry(r1, width=19, font=self._font(10))
        self._reg_fuente(self.ent_fin, 10, False)
        self.ent_fin.insert(0, ahora.strftime("%Y-%m-%d %H:%M:%S"))
        self.ent_fin.pack(side="left", padx=(0, 8))

        ttk.Button(r1, text="Generar Graficas", style="Primary.TButton", command=self.graficar_historial).pack(side="left", padx=(0, 6))
        ttk.Button(r1, text="Exportar CSV", style="Small.TButton", command=self.exportar_csv_mysql).pack(side="right")

        r2 = tk.Frame(bar, bg=COLORS["surface"])
        r2.pack(fill="x", padx=10, pady=(0, 6))
        self._reg_fuente(
            tk.Label(r2, text="Rangos rapidos:", bg=COLORS["surface"], fg=COLORS["muted"], font=self._font(9, True)),
            9, True,
        ).pack(side="left", padx=(0, 6))
        ttk.Button(r2, text="Ultima hora", style="Small.TButton", command=lambda: self.aplicar_rango_rapido("hora")).pack(side="left", padx=2)
        ttk.Button(r2, text="Hoy", style="Small.TButton", command=lambda: self.aplicar_rango_rapido("hoy")).pack(side="left", padx=2)
        ttk.Button(r2, text="Ultimos 7 dias", style="Small.TButton", command=lambda: self.aplicar_rango_rapido("semana")).pack(side="left", padx=2)
        ttk.Button(r2, text="Todo el historial", style="Small.TButton", command=lambda: self.aplicar_rango_rapido("todo")).pack(side="left", padx=2)

        # Franja de 4 KPIs historicos reales
        kpi_strip = tk.Frame(self.tab_stats, bg=COLORS["bg"])
        kpi_strip.pack(fill="x", pady=(0, 6))
        kpi_strip.columnconfigure((0, 1, 2, 3), weight=1)

        self.st_prot_v, self.st_prot_s = self._crear_tarjeta_kpi(kpi_strip, 0, 0, "TIEMPO CUBIERTO (REAL)", "--", "Sin datos cargados")
        self.st_rain_v, self.st_rain_s = self._crear_tarjeta_kpi(kpi_strip, 0, 1, "ALERTAS LLUVIA / HUM.", "--", "Activaciones preventivas")
        self.st_temp_v, self.st_temp_s = self._crear_tarjeta_kpi(kpi_strip, 0, 2, "TEMPERATURA PROMEDIO", "--", "Min / Max del rango")
        self.st_hum_v, self.st_hum_s = self._crear_tarjeta_kpi(kpi_strip, 0, 3, "HUMEDAD Y LUZ MEDIA", "--", "Condicion ambiental")

        # Contenedor Matplotlib con sharex=True
        plot_card = tk.Frame(self.tab_stats, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        plot_card.pack(fill="both", expand=True)

        self.fig, (self.ax1, self.ax2) = plt.subplots(2, 1, figsize=(11.4, 5.1), dpi=100, sharex=True)
        self.ax2_hum = self.ax2.twinx()
        configurar_graficas_matplotlib(
            self.fig, self.ax1, self.ax2, self.ax2_hum, [], self.umbrales_actuales,
            modo_proyector=self.modo_proyector,
        )

        self.canvas_plot = FigureCanvasTkAgg(self.fig, master=plot_card)
        self.canvas_plot.get_tk_widget().pack(fill="both", expand=True, padx=4, pady=(4, 0))

        tb_frame = tk.Frame(plot_card, bg=COLORS["surface"])
        tb_frame.pack(fill="x", padx=4, pady=(0, 2))
        self.toolbar = NavigationToolbar2Tk(self.canvas_plot, tb_frame, pack_toolbar=False)
        self.toolbar.update()
        self.toolbar.pack(side="left")

    def _construir_tab_auditoria(self):
        top = tk.Frame(self.tab_audit, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        top.pack(fill="x", pady=(2, 6))
        inner = tk.Frame(top, bg=COLORS["surface"])
        inner.pack(fill="x", padx=12, pady=8)
        self._reg_fuente(
            tk.Label(
                inner,
                text="Auditoria MySQL: v_resumen_diario + lecturas_toldo + configuracion_historial",
                bg=COLORS["surface"], fg=COLORS["ink"], font=self._font(11, True),
            ),
            11, True,
        ).pack(side="left")
        ttk.Button(inner, text="Actualizar Tablas", style="Primary.TButton", command=self.cargar_auditoria_bd).pack(side="right")

        split = ttk.PanedWindow(self.tab_audit, orient="vertical")
        split.pack(fill="both", expand=True)

        # Tabla 1: Vista analitica v_resumen_diario
        f0 = tk.Frame(split, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        self._reg_fuente(
            tk.Label(f0, text="Resumen Diario Integrado (vista v_resumen_diario - ultimos 30 dias)", bg=COLORS["surface"], fg=COLORS["navy"], font=self._font(10, True)),
            10, True,
        ).pack(anchor="w", padx=10, pady=(6, 3))
        cols0 = (
            "dia", "total_lecturas", "min_extendido", "min_lluvia", "min_activos",
            "alertas_calor_solar", "temp_prom", "hum_prom", "luz_prom",
        )
        self.tree_resumen = ttk.Treeview(f0, columns=cols0, show="headings", height=4)
        headers0 = {
            "dia": ("Dia", 105),
            "total_lecturas": ("Lecturas", 80),
            "min_extendido": ("Min Extendido", 105),
            "min_lluvia": ("Min Lluvia", 90),
            "min_activos": ("Min Activos", 95),
            "alertas_calor_solar": ("Alertas Calor", 100),
            "temp_prom": ("Temp Prom C", 100),
            "hum_prom": ("Hum Prom %", 95),
            "luz_prom": ("Luz Prom", 85),
        }
        for c, (txt, w) in headers0.items():
            self.tree_resumen.heading(c, text=txt)
            self.tree_resumen.column(c, width=w, anchor="center")
        sb0 = ttk.Scrollbar(f0, orient="vertical", command=self.tree_resumen.yview)
        self.tree_resumen.configure(yscrollcommand=sb0.set)
        self.tree_resumen.pack(side="left", fill="both", expand=True, padx=(8, 0), pady=(0, 6))
        sb0.pack(side="right", fill="y", padx=(0, 6), pady=(0, 6))
        split.add(f0, weight=2)

        # Tabla 2: Ultimas 100 lecturas
        f1 = tk.Frame(split, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        self._reg_fuente(
            tk.Label(f1, text="Ultimas 100 lecturas registradas (lecturas_toldo)", bg=COLORS["surface"], fg=COLORS["ink_soft"], font=self._font(10, True)),
            10, True,
        ).pack(anchor="w", padx=10, pady=(6, 3))
        cols1 = ("id", "fecha_hora", "luz", "lluvia", "humedad", "temperatura", "estado_toldo", "motivo_estado", "modo_operacion")
        self.tree_lecturas = ttk.Treeview(f1, columns=cols1, show="headings", height=7)
        headers1 = {
            "id": ("ID", 55), "fecha_hora": ("Fecha y Hora", 150), "luz": ("Luz LDR", 75),
            "lluvia": ("Lluvia ADC", 85), "humedad": ("Hum %", 70), "temperatura": ("Temp C", 75),
            "estado_toldo": ("Estado", 95), "motivo_estado": ("Motivo", 140), "modo_operacion": ("Modo", 80),
        }
        for c, (txt, w) in headers1.items():
            self.tree_lecturas.heading(c, text=txt)
            self.tree_lecturas.column(c, width=w, anchor="center")
        sb1 = ttk.Scrollbar(f1, orient="vertical", command=self.tree_lecturas.yview)
        self.tree_lecturas.configure(yscrollcommand=sb1.set)
        self.tree_lecturas.pack(side="left", fill="both", expand=True, padx=(8, 0), pady=(0, 6))
        sb1.pack(side="right", fill="y", padx=(0, 6), pady=(0, 6))
        split.add(f1, weight=3)

        # Tabla 3: Auditoria de cambios de configuracion (esquema completo)
        f2 = tk.Frame(split, bg=COLORS["surface"], highlightbackground=COLORS["border"], highlightthickness=1)
        self._reg_fuente(
            tk.Label(f2, text="Historial de cambios de configuracion (configuracion_historial)", bg=COLORS["surface"], fg=COLORS["ink_soft"], font=self._font(10, True)),
            10, True,
        ).pack(anchor="w", padx=10, pady=(6, 3))
        cols2 = (
            "id", "fecha_cambio", "umbral_luz", "umbral_lluvia", "umbral_humedad",
            "umbral_temp", "duracion_recorrido", "perfil_auto", "origen",
        )
        self.tree_cfg = ttk.Treeview(f2, columns=cols2, show="headings", height=5)
        headers2 = {
            "id": ("ID", 50),
            "fecha_cambio": ("Fecha de Cambio", 150),
            "umbral_luz": ("U. Luz", 75),
            "umbral_lluvia": ("U. Lluvia", 80),
            "umbral_humedad": ("U. Hum %", 80),
            "umbral_temp": ("U. Temp C", 85),
            "duracion_recorrido": ("Recorrido ms", 95),
            "perfil_auto": ("Perfil", 85),
            "origen": ("Origen", 105),
        }
        for c, (txt, w) in headers2.items():
            self.tree_cfg.heading(c, text=txt)
            self.tree_cfg.column(c, width=w, anchor="center")
        sb2 = ttk.Scrollbar(f2, orient="vertical", command=self.tree_cfg.yview)
        self.tree_cfg.configure(yscrollcommand=sb2.set)
        self.tree_cfg.pack(side="left", fill="both", expand=True, padx=(8, 0), pady=(0, 6))
        sb2.pack(side="right", fill="y", padx=(0, 6), pady=(0, 6))
        split.add(f2, weight=2)

    def _obtener_snapshot_vivo(self):
        """
        Combina la fuente primaria en vivo (ESP32 /api/estado) con el respaldo MySQL.
        Retorna None si todavia no hay datos de ninguna fuente.
        """
        if self.esp32_en_linea and self.ultimo_estado_esp32:
            d = self.ultimo_estado_esp32
            sens = d.get("sensores", {})
            act = d.get("actuadores", {})
            sist = d.get("sistema", {})
            estado = str(act.get("estado_toldo", "CERRADO")).upper()
            motivo = str(act.get("motivo", "INICIO")).upper()
            modo = str(act.get("modo", "AUTO")).upper()
            if motivo == "PARO_EMERGENCIA":
                modo_vis = "PARO"
            else:
                modo_vis = modo
            prog = float(act.get("progreso_toldo", 100.0 if estado != "ABIERTO" else 0.0))
            prog = max(0.0, min(100.0, prog))
            led_color = str(act.get("led_color", "")).upper()
            if led_color not in {"VERDE", "AMBAR", "AZUL", "ROJO"}:
                led_color = self._derivar_led(motivo, estado)
            return {
                "fuente": "ESP32",
                "estado_toldo": estado,
                "motivo": motivo,
                "regla_activa": str(act.get("regla_activa", motivo)),
                "modo": modo_vis,
                "progreso": prog,
                "led_color": led_color,
                "luz": int(sens.get("luz", 0)),
                "lluvia": int(sens.get("lluvia", 4095)),
                "humedad": float(sens.get("humedad", 0.0)),
                "temperatura": float(sens.get("temperatura", 0.0)),
                "lluvia_confirmada": bool(sens.get("lluvia_confirmada", False)),
                "prealerta": bool(sist.get("prealerta_tormenta", False)),
            }

        if self.ultima_fila_bd:
            f = self.ultima_fila_bd
            estado = str(f["estado_toldo"]).upper()
            motivo = str(f["motivo_estado"]).upper()
            modo = "PARO" if motivo == "PARO_EMERGENCIA" else str(f["modo_operacion"]).upper()
            prog = 0.0 if estado == "ABIERTO" else 100.0
            return {
                "fuente": "MYSQL",
                "estado_toldo": estado,
                "motivo": motivo,
                "regla_activa": motivo,
                "modo": modo,
                "progreso": prog,
                "led_color": self._derivar_led(motivo, estado),
                "luz": int(f["luz"]),
                "lluvia": int(f["lluvia"]),
                "humedad": float(f["humedad"]),
                "temperatura": float(f["temperatura"]),
                "lluvia_confirmada": False,
                "prealerta": False,
            }

        return None

    @staticmethod
    def _derivar_led(motivo, estado):
        if motivo == "LLUVIA_HUMEDAD":
            return "AZUL"
        if motivo == "CALOR_SOLAR":
            return "AMBAR"
        if estado in {"ABIERTO", "ABRIENDO"}:
            return "VERDE"
        return "ROJO"

    def dibujar_escena_toldo(self):
        c = self.canvas
        w = max(420, c.winfo_width())
        h = max(260, c.winfo_height())
        c.delete("all")

        snap = self._obtener_snapshot_vivo()

        # Franja inferior adaptable para nunca recortarse en 720p
        bar_h = min(64, max(48, int(h * 0.21)))
        bar_y1 = h - bar_h - 8
        horizon = max(int(h * 0.56), bar_y1 - 14)

        if snap is None:
            c.create_rectangle(0, 0, w, horizon, fill="#cbd5e1", outline="")
            c.create_rectangle(0, horizon, w, h, fill="#e5dfd3", outline="")
            c.create_line(0, horizon, w, horizon, fill="#b8b0a0", width=2)
            c.create_text(
                w // 2, horizon // 2,
                text="Esperando datos...",
                fill=COLORS["ink_soft"],
                font=self._font(14, True),
            )
            c.create_rectangle(12, bar_y1, w - 12, h - 8, fill="#ffffff", outline=COLORS["border"], width=2)
            c.create_text(
                24, bar_y1 + int(bar_h * 0.34), anchor="w",
                text="Esperando datos del ESP32 o MySQL...",
                fill=COLORS["ink"], font=self._font(11, True),
            )
            c.create_text(
                24, bar_y1 + int(bar_h * 0.72), anchor="w",
                text="Verifica conexion a toldo.local, 192.168.4.1 (SoftAP) o recolector TCP",
                fill=COLORS["muted"], font=self._font(9),
            )
            return

        progreso = snap["progreso"]
        extendido = progreso >= 50.0
        motivo = snap["motivo"]
        modo = snap["modo"]
        luz = snap["luz"]
        lluvia_adc = snap["lluvia"]
        hum = snap["humedad"]
        led_color = snap["led_color"]

        u_lluvia = float(self.umbrales_actuales["umbral_lluvia"])
        u_hum = float(self.umbrales_actuales["umbral_humedad"])
        u_luz = float(self.umbrales_actuales["umbral_luz"])

        # Solo dibujar lluvia si el sensor YL-83 realmente detecta agua (lluvia_adc < umbral) o lluvia_confirmada
        hay_lluvia_fisica = snap["lluvia_confirmada"] or (lluvia_adc < u_lluvia)
        hay_humedad_alta = (not hay_lluvia_fisica) and (motivo == "LLUVIA_HUMEDAD" or hum >= u_hum)

        # Cielo segun clima real
        if hay_lluvia_fisica:
            sky_bg = "#334155"
        elif hay_humedad_alta:
            sky_bg = "#64748b"
        elif luz < 400:
            sky_bg = "#1e293b"
        elif luz >= u_luz:
            sky_bg = "#bae6fd"
        else:
            sky_bg = "#cbd5e1"

        c.create_rectangle(0, 0, w, horizon, fill=sky_bg, outline="")
        c.create_rectangle(0, horizon, w, h, fill="#e5dfd3", outline="")
        c.create_line(0, horizon, w, horizon, fill="#b8b0a0", width=2)

        # Sol si hay luz suficiente y no llueve
        if not hay_lluvia_fisica and not hay_humedad_alta and luz >= 500:
            sx, sy = int(w * 0.85), int(horizon * 0.22)
            r_sol = max(18, min(26, int(horizon * 0.11)))
            c.create_oval(sx - r_sol, sy - r_sol, sx + r_sol, sy + r_sol, fill="#fde047", outline="#f59e0b", width=2)

        # Neblina suave si hay humedad alta con YL-83 seco (NUNCA gotas de lluvia)
        if hay_humedad_alta:
            for my in range(int(horizon * 0.16), int(horizon * 0.72), 28):
                c.create_line(int(w * 0.30), my, int(w * 0.94), my, fill="#e2e8f0", width=4, dash=(14, 10))
            c.create_rectangle(int(w * 0.52), 10, w - 12, 34, fill="#1e293b", outline="#94a3b8")
            c.create_text(
                int(w * 0.74), 22,
                text=f"Neblina / Humedad alta ({hum:.0f}%, YL-83 seco)",
                fill="#f8fafc", font=self._font(8, True),
            )

        # Muro izquierdo + techo + ventana
        wall_w = int(w * 0.26)
        roof_top = int(horizon * 0.06)
        wall_top = int(horizon * 0.16)
        c.create_rectangle(0, wall_top, wall_w, horizon + 8, fill="#d6c7b2", outline="#9c8a72", width=2)
        c.create_polygon(0, wall_top, wall_w + 14, wall_top, wall_w, roof_top, 0, roof_top, fill="#64748b", outline="#334155")

        win_fill = "#fde68a" if (luz < 450 or hay_lluvia_fisica) else "#93c5fd"
        wx1, wy1 = int(wall_w * 0.20), int(horizon * 0.40)
        wx2, wy2 = int(wall_w * 0.70), int(horizon * 0.75)
        c.create_rectangle(wx1, wy1, wx2, wy2, fill=win_fill, outline="#5c4033", width=3)
        c.create_line((wx1 + wx2) // 2, wy1, (wx1 + wx2) // 2, wy2, fill="#5c4033", width=2)
        c.create_line(wx1, (wy1 + wy2) // 2, wx2, (wy1 + wy2) // 2, fill="#5c4033", width=2)

        # LED fisico 1:1 con ESP32 (VERDE, AMBAR, AZUL, ROJO)
        led_mapa = {
            "VERDE": ("#16a34a", "LED VERDE (Sol / Recogido)"),
            "AMBAR": ("#d97706", "LED AMBAR (Proteccion Calor)"),
            "AZUL": ("#2563eb", "LED AZUL (Lluvia / Humedad)"),
            "ROJO": ("#dc2626", "LED ROJO (Cerrado / Manual / Paro)"),
        }
        led_hex, led_txt = led_mapa.get(led_color, ("#dc2626", "LED ROJO"))

        lx, ly = int(wall_w * 0.84), int(horizon * 0.30)
        c.create_oval(lx - 13, ly - 13, lx + 13, ly + 13, fill="#475569", outline="#1e293b", width=2)
        c.create_oval(lx - 9, ly - 9, lx + 9, ly + 9, fill=led_hex, outline="#ffffff", width=2)

        # Riel superior y poste derecho
        rail_y = int(horizon * 0.30)
        post_x = int(w * 0.88)
        c.create_line(wall_w, rail_y, post_x, rail_y + 12, fill="#475569", width=5)
        c.create_rectangle(post_x - 4, rail_y + 8, post_x + 4, horizon + 6, fill="#64748b", outline="#334155")

        # Tendedero con 4 prendas
        line_y = int(horizon * 0.56)
        c.create_line(wall_w, line_y, post_x - 6, line_y, fill="#334155", width=2)
        colores_ropa = ["#c2410c", "#f8fafc", "#1d4ed8", "#15803d"]
        span = max(80, post_x - wall_w - 36)
        ropa_h = max(32, min(56, horizon - line_y - 12))
        for i, col_r in enumerate(colores_ropa):
            gx = wall_w + 22 + int((i + 0.35) * (span / len(colores_ropa)))
            c.create_rectangle(gx - 15, line_y + 2, gx + 15, line_y + ropa_h, fill=col_r, outline="#1e293b", width=1)

        # Lona del toldo interpolada por progreso real 0..100%
        min_lona_x = wall_w + 34
        max_lona_x = post_x - 6
        frac = progreso / 100.0
        fin_x = int(min_lona_x + (max_lona_x - min_lona_x) * frac)
        fin_y = int(rail_y + 2 + 10 * frac)

        if led_color == "AZUL":
            lona_color = "#1e3a8a"
        elif led_color == "AMBAR":
            lona_color = "#b45309"
        elif led_color == "VERDE":
            lona_color = "#15803d"
        else:
            lona_color = "#1f4e79"

        c.create_polygon(
            wall_w, rail_y + 2, fin_x, fin_y,
            fin_x, fin_y + 20, wall_w, rail_y + 22,
            fill=lona_color, outline="#0f172a", width=2,
        )
        if progreso >= 25.0:
            ribs = max(2, int(progreso // 18))
            for k in range(1, ribs):
                rx = wall_w + int((fin_x - wall_w) * k / ribs)
                ry = rail_y + int((fin_y - rail_y) * k / ribs)
                c.create_line(rx, ry + 3, rx, ry + 20, fill="#e2e8f0", width=1)

        # Gotas de lluvia UNICAMENTE si YL-83 detecta lluvia fisica
        if hay_lluvia_fisica:
            for rx in range(wall_w + 18, w - 16, 32):
                for ry in range(14, horizon - 16, 42):
                    if wall_w <= rx <= fin_x and ry > rail_y + 12:
                        continue
                    c.create_line(rx, ry, rx - 5, ry + 13, fill="#93c5fd", width=2)

        # Franja inferior sin desborde
        c.create_rectangle(12, bar_y1, w - 12, h - 8, fill="#ffffff", outline=COLORS["border"], width=2)
        if motivo == "PARO_EMERGENCIA":
            estado_txt = f"PARO DE EMERGENCIA ACTIVO ({progreso:.0f}%)"
            estado_col = COLORS["red"]
        elif snap["estado_toldo"] in {"ABRIENDO", "CERRANDO", "FRENANDO"}:
            estado_txt = f"EN MOVIMIENTO: {snap['estado_toldo']} ({progreso:.0f}%)"
            estado_col = COLORS["navy"]
        elif extendido:
            estado_txt = f"TOLDO EXTENDIDO - CUBRIENDO ({progreso:.0f}%)"
            estado_col = COLORS["ink"]
        else:
            estado_txt = f"TOLDO RECOGIDO - AL AIRE LIBRE ({progreso:.0f}%)"
            estado_col = COLORS["green"]

        c.create_text(
            22, bar_y1 + int(bar_h * 0.34), anchor="w",
            text=estado_txt, fill=estado_col, font=self._font(11, True),
        )
        c.create_text(
            22, bar_y1 + int(bar_h * 0.73), anchor="w",
            text=f"{led_txt}  |  Motivo: {motivo}  |  Modo: {modo}  |  Fuente: {snap['fuente']}",
            fill=COLORS["ink_soft"], font=self._font(9),
        )

    def _actualizar_indicadores_modo(self, modo_vis):
        if modo_vis == "PARO":
            self.lbl_modo_badge.config(text="MODO: PARO EMERGENCIA", bg=COLORS["red_bg"], fg=COLORS["red"])
            self.btn_auto.configure(style="Action.TButton")
            self.btn_paro.configure(style="Danger.TButton")
        elif modo_vis == "MANUAL":
            self.lbl_modo_badge.config(text="MODO: MANUAL", bg=COLORS["amber_bg"], fg=COLORS["amber"])
            self.btn_auto.configure(style="Action.TButton")
            self.btn_paro.configure(style="Danger.TButton")
        else:
            self.lbl_modo_badge.config(text="MODO: AUTOMATICO", bg=COLORS["green_bg"], fg=COLORS["green"])
            self.btn_auto.configure(style="Auto.TButton")
            self.btn_paro.configure(style="Danger.TButton")

    def _actualizar_kpis_vivo(self, luz, lluvia, hum, temp, fecha_txt, lluvia_confirmada=False):
        u_luz = float(self.umbrales_actuales["umbral_luz"])
        u_lluvia = float(self.umbrales_actuales["umbral_lluvia"])
        u_hum = float(self.umbrales_actuales["umbral_humedad"])
        u_temp = float(self.umbrales_actuales["umbral_temp"])

        hay_lluvia = lluvia_confirmada or (lluvia < u_lluvia)

        self.lbl_fecha.config(text=f"Ultima lectura: {fecha_txt}")

        self.kpi_luz_val.config(
            text=f"{luz} / 4095",
            fg=COLORS["amber"] if luz >= u_luz else COLORS["ink"],
        )
        self.kpi_luz_sub.config(
            text="Sol intenso (>= umbral)" if luz >= u_luz else f"Luz baja / moderada (umbral {int(u_luz)})"
        )

        self.kpi_lluvia_val.config(
            text="LLUVIA ACTIVA" if hay_lluvia else "Sin lluvia (seco)",
            fg=COLORS["blue"] if hay_lluvia else COLORS["green"],
        )
        self.kpi_lluvia_sub.config(text=f"Lectura YL-83: {lluvia} / 4095 (umbral < {int(u_lluvia)})")

        self.kpi_temp_val.config(
            text=f"{temp:.1f} C",
            fg=COLORS["red"] if temp >= u_temp else COLORS["ink"],
        )
        self.kpi_temp_sub.config(text=f"Umbral confort: {u_temp:.1f} C")

        self.kpi_hum_val.config(
            text=f"{hum:.1f} %",
            fg=COLORS["blue"] if hum >= u_hum else COLORS["ink"],
        )
        self.kpi_hum_sub.config(text=f"Umbral proteccion: {u_hum:.0f}%")

    def _aplicar_estado_esp32(self, data, error):
        if error:
            self.esp32_en_linea = False
            self.lbl_conn_esp.config(text="ESP32: sin respuesta (respaldo SQL)", bg=COLORS["red_bg"], fg=COLORS["red"])
            self.lbl_fuente_vivo.config(text="Estado Fisico del Toldo (Respaldo MySQL)")
            self.dibujar_escena_toldo()
            return

        self.esp32_en_linea = True
        self.ultimo_estado_esp32 = data
        sens = data.get("sensores", {})
        act = data.get("actuadores", {})
        cfg = data.get("config", {})
        sist = data.get("sistema", {})

        # Actualizar umbrales en memoria para consistencia visual
        if cfg:
            self.umbrales_actuales.update({
                "umbral_luz": cfg.get("umbral_luz", self.umbrales_actuales["umbral_luz"]),
                "umbral_lluvia": cfg.get("umbral_lluvia", self.umbrales_actuales["umbral_lluvia"]),
                "umbral_humedad": cfg.get("umbral_humedad", self.umbrales_actuales["umbral_humedad"]),
                "umbral_temp": cfg.get("umbral_temp", self.umbrales_actuales["umbral_temp"]),
                "duracion_recorrido": cfg.get("duracion_recorrido", self.umbrales_actuales["duracion_recorrido"]),
                "perfil_auto": cfg.get("perfil_auto", self.umbrales_actuales["perfil_auto"]),
            })
            self.pin_activo_esp32 = bool(cfg.get("pin_activo", False))
            self.btn_toggle_pin.configure(
                text="PIN ESP32: ACTIVO" if self.pin_activo_esp32 else "PIN ESP32: DESACTIVADO"
            )

        ip_esp = sist.get("ip", "")
        modo_ap = bool(sist.get("modo_ap", False))
        etiqueta_red = f"SoftAP {ip_esp or '192.168.4.1'}" if modo_ap else (ip_esp or "en linea")
        self.lbl_conn_esp.config(text=f"ESP32 OK ({etiqueta_red})", bg=COLORS["green_bg"], fg=COLORS["green"])
        self.lbl_fuente_vivo.config(text=f"Estado Fisico del Toldo (ESP32 en vivo - {etiqueta_red})")

        prog = max(0.0, min(100.0, float(act.get("progreso_toldo", 0.0))))
        self.pbar_toldo["value"] = prog
        self.lbl_progreso.config(text=f"Progreso: {prog:.0f}%")

        regla = str(act.get("regla_activa") or act.get("motivo") or "--")
        self.lbl_regla_activa.config(text=f"Regla: {regla}")

        motivo = str(act.get("motivo", "")).upper()
        modo_vis = "PARO" if motivo == "PARO_EMERGENCIA" else str(act.get("modo", "AUTO")).upper()
        self._actualizar_indicadores_modo(modo_vis)

        prealerta = bool(sist.get("prealerta_tormenta", False))
        if prealerta:
            self.lbl_prealerta.config(text="PRE-ALERTA TORMENTA (dH/dLuz)", bg=COLORS["amber_bg"], fg=COLORS["amber"])
        else:
            self.lbl_prealerta.config(text="Tendencia: Estable", bg=COLORS["green_bg"], fg=COLORS["green"])

        # Salud embebida
        rssi = sist.get("rssi", 0)
        ram_kb = sist.get("free_heap_kb", "--")
        uptime_s = int(sist.get("uptime_s", 0))
        up_min, up_sec = divmod(uptime_s, 60)
        up_hr, up_min = divmod(up_min, 60)
        up_str = f"{up_hr}h{up_min:02d}m" if up_hr > 0 else f"{up_min}m{up_sec:02d}s"
        reset_r = sist.get("reset_reason", "--")
        ciclos = sist.get("ciclos_motor", 0)
        dht_ok = sens.get("dht_ok", sist.get("dht_ok", True))
        ldr_ok = sens.get("ldr_ok", sist.get("ldr_ok", True))
        lluvia_ok = sens.get("lluvia_ok", sist.get("lluvia_ok", True))
        tcp_ok = sist.get("tcp_ok", False)
        tcp_cola = sist.get("tcp_cola", 0)

        sens_diag = (
            f"DHT:{'OK' if dht_ok else 'ERR'} "
            f"LDR:{'OK' if ldr_ok else 'ERR'} "
            f"YL83:{'OK' if lluvia_ok else 'ERR'}"
        )
        tcp_diag = f"TCP:{'OK' if tcp_ok else 'COLA'}({tcp_cola})"
        self.lbl_salud_esp.config(
            text=f"RSSI: {rssi} dBm | RAM: {ram_kb} KB | Up: {up_str} | Reset: {reset_r} | Ciclos: {ciclos} | {sens_diag} | {tcp_diag}"
        )

        self._actualizar_kpis_vivo(
            int(sens.get("luz", 0)),
            int(sens.get("lluvia", 4095)),
            float(sens.get("humedad", 0.0)),
            float(sens.get("temperatura", 0.0)),
            f"{data.get('fecha_hora', '--')} (ESP32)",
            lluvia_confirmada=bool(sens.get("lluvia_confirmada", False)),
        )
        self.dibujar_escena_toldo()

    def monitorear_esp32(self):
        if self._cerrado:
            return
        if not self._esp_poll_en_curso:
            self._esp_poll_en_curso = True
            url = self.obtener_url_esp32()
            headers = self.obtener_headers_esp32()

            def worker():
                try:
                    r = requests.get(f"{url}/api/estado", headers=headers, timeout=1.5)
                    r.raise_for_status()
                    data = r.json()
                    self._ui_safe(lambda: self._aplicar_estado_esp32(data, None))
                except Exception as exc:
                    err_txt = str(exc)
                    self._ui_safe(lambda: self._aplicar_estado_esp32(None, err_txt))
                finally:
                    self._esp_poll_en_curso = False

            threading.Thread(target=worker, daemon=True).start()

        if not self._cerrado and self.root.winfo_exists():
            self._after_esp_id = self.root.after(1000, self.monitorear_esp32)

    def on_cambio_pestana(self, _event):
        idx = self.notebook.index(self.notebook.select())
        if idx == 1 and not self._stats_cargadas:
            self._stats_cargadas = True
            self.aplicar_rango_rapido("hoy", fallback_todo=True)
        elif idx == 2:
            self.cargar_auditoria_bd()

    def cargar_config_esp32(self, notificar=False):
        url = self.obtener_url_esp32()
        headers = self.obtener_headers_esp32()
        ip_pc = obtener_ip_local(url)
        self.lbl_ip_pc.config(text=f"IP PC (TCP 5000): {ip_pc}")
        self.lbl_conn_esp.config(text=f"Consultando {url}...", bg=COLORS["surface_alt"], fg=COLORS["muted"])

        def worker():
            try:
                r = requests.get(f"{url}/api/estado", headers=headers, timeout=2.5)
                r.raise_for_status()
                data = r.json()
                cfg = data.get("config", {})
                sync_estado = "ok"
                sync_msg = ""

                if ip_pc != "127.0.0.1" and cfg.get("ip_pc") != ip_pc:
                    try:
                        rp = requests.post(f"{url}/api/config", data={"ip_pc": ip_pc}, headers=headers, timeout=2.0)
                        if rp.status_code == 200:
                            sync_estado = "ok"
                            sync_msg = " | IP PC sincronizada"
                        elif rp.status_code == 401:
                            sync_estado = "pin_401"
                            sync_msg = " | PIN requerido para sincronizar IP PC"
                        else:
                            sync_estado = "err"
                            sync_msg = f" | Sync IP HTTP {rp.status_code}"
                    except Exception as exc_sync:
                        sync_estado = "err"
                        sync_msg = f" | Error sync IP ({exc_sync})"
                elif ip_pc != "127.0.0.1" and cfg.get("ip_pc") == ip_pc:
                    sync_msg = " | IP PC OK"

                def aplicar_ok():
                    self._aplicar_estado_esp32(data, None)
                    self.ent_luz.delete(0, tk.END)
                    self.ent_luz.insert(0, self.umbrales_actuales["umbral_luz"])
                    self.ent_lluvia.delete(0, tk.END)
                    self.ent_lluvia.insert(0, self.umbrales_actuales["umbral_lluvia"])
                    self.ent_hum.delete(0, tk.END)
                    self.ent_hum.insert(0, self.umbrales_actuales["umbral_humedad"])
                    self.ent_temp.delete(0, tk.END)
                    self.ent_temp.insert(0, self.umbrales_actuales["umbral_temp"])
                    self.ent_dur.delete(0, tk.END)
                    self.ent_dur.insert(0, self.umbrales_actuales["duracion_recorrido"])
                    if cfg.get("perfil_auto") in {"SECADO", "CONFORT"}:
                        self.cmb_perfil.set(cfg["perfil_auto"])

                    if sync_estado == "pin_401":
                        self.lbl_conn_esp.config(
                            text="ESP32 OK (PIN requerido para sincronizar IP PC)",
                            bg=COLORS["amber_bg"], fg=COLORS["amber"],
                        )
                        if notificar:
                            messagebox.showwarning(
                                "PIN requerido",
                                f"Se leyo el estado de {url}, pero el ESP32 respondio HTTP 401:\n"
                                "PIN requerido para sincronizar IP PC.",
                            )
                    elif sync_estado == "ok":
                        self.lbl_conn_esp.config(
                            text=f"ESP32 conectado{sync_msg}",
                            bg=COLORS["green_bg"], fg=COLORS["green"],
                        )
                        if notificar:
                            messagebox.showinfo(
                                "Conectado",
                                f"Lectura exitosa desde {url}\nIP PC para telemetria TCP 5000: {ip_pc}{sync_msg}",
                            )
                    else:
                        self.lbl_conn_esp.config(
                            text=f"ESP32 conectado{sync_msg}",
                            bg=COLORS["amber_bg"], fg=COLORS["amber"],
                        )
                        if notificar:
                            messagebox.showwarning(
                                "Conexion parcial",
                                f"Se leyo el estado desde {url}, pero fallo la sincronizacion de IP PC:{sync_msg}",
                            )

                self._ui_safe(aplicar_ok)
            except Exception as exc:
                err_txt = str(exc)

                def aplicar_err():
                    self.lbl_conn_esp.config(text="ESP32 sin respuesta", bg=COLORS["red_bg"], fg=COLORS["red"])
                    if notificar:
                        messagebox.showwarning("Sin conexion", f"No se pudo conectar a {url}:\n{err_txt}")

                self._ui_safe(aplicar_err)

        threading.Thread(target=worker, daemon=True).start()

    def _insertar_auditoria_config(self, u_luz, u_lluvia, u_hum, u_temp, dur, perfil, origen):
        conexion = None
        cur = None
        try:
            conexion = obtener_conexion_db()
            cur = conexion.cursor()
            cur.execute(
                """
                INSERT INTO configuracion_historial
                (umbral_luz, umbral_lluvia, umbral_humedad, umbral_temp, duracion_recorrido, perfil_auto, origen)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                """,
                (u_luz, u_lluvia, u_hum, u_temp, dur, perfil, origen),
            )
            conexion.commit()
            return "y auditados en MySQL."
        except Exception as exc_bd:
            self._manejar_error_auth_mysql(exc_bd)
            return f"(aviso MySQL: {exc_bd})"
        finally:
            if cur is not None:
                cur.close()
            if conexion is not None:
                conexion.close()

    def calibrar_luz_esp32(self):
        url = self.obtener_url_esp32()
        headers = self.obtener_headers_esp32()

        def worker():
            try:
                r = requests.post(f"{url}/api/calibrar", headers=headers, timeout=3.5)
                if r.status_code == 401:
                    self._ui_safe(
                        lambda: messagebox.showerror(
                            "PIN incorrecto", "El ESP32 requiere PIN valido para calibrar."
                        )
                    )
                    return
                if r.status_code == 409:
                    self._ui_safe(
                        lambda: messagebox.showwarning(
                            "Motor en movimiento",
                            "Espera a que el motor termine su recorrido antes de calibrar la luz.",
                        )
                    )
                    return
                r.raise_for_status()
                resp = r.json()
                cfg = resp.get("config", {})
                nuevo_u = int(cfg.get("umbral_luz", self.umbrales_actuales["umbral_luz"]))
                u_lluvia = int(cfg.get("umbral_lluvia", self.umbrales_actuales["umbral_lluvia"]))
                u_hum = float(cfg.get("umbral_humedad", self.umbrales_actuales["umbral_humedad"]))
                u_temp = float(cfg.get("umbral_temp", self.umbrales_actuales["umbral_temp"]))
                dur = int(cfg.get("duracion_recorrido", self.umbrales_actuales["duracion_recorrido"]))
                perfil = str(cfg.get("perfil_auto", self.umbrales_actuales.get("perfil_auto", "SECADO")))
                saturado = bool(resp.get("saturado", False))
                luz_amb = resp.get("luz_ambiente", None)

                bd_msg = self._insertar_auditoria_config(
                    nuevo_u, u_lluvia, u_hum, u_temp, dur, perfil, "CALIBRACION"
                )

                def ok_ui():
                    self.umbrales_actuales["umbral_luz"] = nuevo_u
                    self.ent_luz.delete(0, tk.END)
                    self.ent_luz.insert(0, nuevo_u)
                    extra_amb = f"\nLuz ambiente medida: {luz_amb}" if luz_amb is not None else ""
                    aviso_sat = "\nAviso: el sensor LDR estaba cerca de saturacion." if saturado else ""
                    messagebox.showinfo(
                        "Calibracion lista",
                        f"Umbral de luz ajustado al salon en NVS: {nuevo_u} {bd_msg}{extra_amb}{aviso_sat}",
                    )

                self._ui_safe(ok_ui)
            except Exception as exc:
                err_txt = str(exc)
                self._ui_safe(
                    lambda: messagebox.showerror("Error", f"No se pudo calibrar el ESP32:\n{err_txt}")
                )

        threading.Thread(target=worker, daemon=True).start()

    def enviar_config_esp32(self):
        url = self.obtener_url_esp32()
        headers = self.obtener_headers_esp32()
        try:
            u_luz = int(self.ent_luz.get().strip())
            u_lluvia = int(self.ent_lluvia.get().strip())
            u_hum = float(self.ent_hum.get().strip())
            u_temp = float(self.ent_temp.get().strip())
            dur = int(self.ent_dur.get().strip())
            perfil = self.cmb_perfil.get().strip() or "SECADO"
            if not (
                250 <= u_luz <= 3900
                and 200 <= u_lluvia <= 3850
                and 15 <= u_hum <= 95
                and 15 <= u_temp <= 50
                and 500 <= dur <= 15000
            ):
                raise ValueError(
                    "Rangos permitidos: Luz 250-3900, Lluvia 200-3850, "
                    "Humedad 15-95%, Calor 15-50 C, Motor 500-15000 ms."
                )
        except ValueError as exc:
            err_txt = str(exc)
            messagebox.showwarning("Datos invalidos", f"Revisa los rangos antes de guardar:\n{err_txt}")
            return

        payload = {
            "umbral_luz": u_luz,
            "umbral_lluvia": u_lluvia,
            "umbral_humedad": u_hum,
            "umbral_temp": u_temp,
            "duracion_recorrido": dur,
            "perfil_auto": perfil,
        }

        def worker():
            try:
                r = requests.post(f"{url}/api/config", data=payload, headers=headers, timeout=2.5)
                if r.status_code == 401:
                    self._ui_safe(
                        lambda: messagebox.showerror(
                            "PIN incorrecto", "El ESP32 rechazo la escritura (verifica el PIN)."
                        )
                    )
                    return
                r.raise_for_status()
            except Exception as exc:
                err_txt = str(exc)
                self._ui_safe(
                    lambda: messagebox.showerror("Error ESP32", f"No se pudo contactar al ESP32:\n{err_txt}")
                )
                return

            bd_msg = self._insertar_auditoria_config(
                u_luz, u_lluvia, u_hum, u_temp, dur, perfil, "PC_PYTHON"
            )

            def ok_ui():
                self.umbrales_actuales.update(payload)
                self.lbl_conn_esp.config(text="ESP32 conectado", bg=COLORS["green_bg"], fg=COLORS["green"])
                messagebox.showinfo("Exito", f"Parametros guardados en NVS del ESP32 {bd_msg}")

            self._ui_safe(ok_ui)

        threading.Thread(target=worker, daemon=True).start()

    def enviar_accion(self, accion):
        url = self.obtener_url_esp32()
        headers = self.obtener_headers_esp32()

        def worker():
            try:
                r = requests.post(f"{url}/api/config", data={"accion": accion}, headers=headers, timeout=2.5)
                if r.status_code == 401:
                    self._ui_safe(
                        lambda: messagebox.showerror(
                            "PIN incorrecto", "El ESP32 requiere PIN valido para accionar el motor."
                        )
                    )
                    return
                r.raise_for_status()
                try:
                    data = r.json()
                    self._ui_safe(lambda: self._aplicar_estado_esp32(data, None))
                except ValueError:
                    pass
            except Exception as exc:
                err_txt = str(exc)
                self._ui_safe(
                    lambda: messagebox.showerror("Error", f"No se pudo enviar comando:\n{err_txt}")
                )

        threading.Thread(target=worker, daemon=True).start()

    def enviar_paro_emergencia(self):
        url = self.obtener_url_esp32()
        headers = self.obtener_headers_esp32()

        def worker():
            try:
                r = requests.post(f"{url}/api/paro", headers=headers, timeout=2.5)
                r.raise_for_status()
                resp = r.json() if r.content else {}
                prog = resp.get("progreso_toldo", "--")

                def ok_ui():
                    self._actualizar_indicadores_modo("PARO")
                    self.lbl_regla_activa.config(text="Regla: PARO_EMERGENCIA")
                    messagebox.showwarning(
                        "Paro de Emergencia",
                        f"Motores detenidos de inmediato en el ESP32 (posicion: {prog}%).\n"
                        "Usa 'Modo Automatico' o control manual para reanudar.",
                    )

                self._ui_safe(ok_ui)
            except Exception as exc:
                err_txt = str(exc)
                self._ui_safe(
                    lambda: messagebox.showerror(
                        "Error Paro de Emergencia", f"No se pudo enviar POST /api/paro:\n{err_txt}"
                    )
                )

        threading.Thread(target=worker, daemon=True).start()

    def alternar_pin_esp32(self):
        url = self.obtener_url_esp32()
        headers = self.obtener_headers_esp32()
        nuevo_estado = not self.pin_activo_esp32
        val_str = "1" if nuevo_estado else "0"

        def worker():
            try:
                r = requests.post(f"{url}/api/config", data={"pin_activo": val_str}, headers=headers, timeout=2.5)
                if r.status_code == 401:
                    self._ui_safe(
                        lambda: messagebox.showerror(
                            "PIN requerido",
                            "El ESP32 respondio HTTP 401. Ingresa el PIN actual para cambiar el estado de pin_activo.",
                        )
                    )
                    return
                r.raise_for_status()
                data = r.json()
                self._ui_safe(lambda: self._aplicar_estado_esp32(data, None))
            except Exception as exc:
                err_txt = str(exc)
                self._ui_safe(
                    lambda: messagebox.showerror(
                        "Error PIN ESP32", f"No se pudo cambiar pin_activo:\n{err_txt}"
                    )
                )

        threading.Thread(target=worker, daemon=True).start()

    def monitorear_bd(self):
        if self._cerrado:
            return
        if not self._bd_poll_en_curso:
            self._bd_poll_en_curso = True

            def worker():
                conexion = None
                cursor = None
                try:
                    conexion = obtener_conexion_db()
                    cursor = conexion.cursor(dictionary=True)
                    cursor.execute("SELECT * FROM lecturas_toldo ORDER BY id DESC LIMIT 1")
                    fila = cursor.fetchone()
                    self._ui_safe(lambda: self._aplicar_fila_bd(fila, None))
                except Exception as exc:
                    err_txt = str(exc)
                    self._manejar_error_auth_mysql(exc)
                    self._ui_safe(lambda: self._aplicar_fila_bd(None, err_txt))
                finally:
                    if cursor is not None:
                        cursor.close()
                    if conexion is not None:
                        conexion.close()
                    self._bd_poll_en_curso = False

            threading.Thread(target=worker, daemon=True).start()

        if not self._cerrado and self.root.winfo_exists():
            self._after_bd_id = self.root.after(1500, self.monitorear_bd)

    def _aplicar_fila_bd(self, fila, error):
        if error:
            self.lbl_bd_salud.config(text="MySQL: sin conexion", bg=COLORS["red_bg"], fg=COLORS["red"])
            return
        if not fila:
            self.lbl_bd_salud.config(text="MySQL activo (0 registros)", bg=COLORS["amber_bg"], fg=COLORS["amber"])
            return

        dt_reg = fila["fecha_hora"]
        if isinstance(dt_reg, datetime):
            edad = max(0, int((datetime.now() - dt_reg).total_seconds()))
            if edad <= 15:
                self.lbl_bd_salud.config(
                    text=f"MySQL en vivo | hace {edad} s (#{fila['id']})",
                    bg=COLORS["green_bg"], fg=COLORS["green"],
                )
            else:
                self.lbl_bd_salud.config(
                    text=f"MySQL OK | ultimo #{fila['id']} ({dt_reg.strftime('%H:%M:%S')})",
                    bg=COLORS["surface_alt"], fg=COLORS["ink_soft"],
                )

        if fila["id"] != self.ultimo_id_mostrado:
            self.ultimo_id_mostrado = fila["id"]
            self.ultima_fila_bd = fila

            # Si el ESP32 no esta respondiendo en vivo, alimentar Pestana 1 desde respaldo MySQL
            if not self.esp32_en_linea:
                self._actualizar_kpis_vivo(
                    int(fila["luz"]),
                    int(fila["lluvia"]),
                    float(fila["humedad"]),
                    float(fila["temperatura"]),
                    f"{fila['fecha_hora']} (SQL)",
                )
                motivo = str(fila["motivo_estado"]).upper()
                modo_vis = "PARO" if motivo == "PARO_EMERGENCIA" else str(fila["modo_operacion"]).upper()
                self._actualizar_indicadores_modo(modo_vis)
                prog = 0.0 if str(fila["estado_toldo"]).upper() == "ABIERTO" else 100.0
                self.pbar_toldo["value"] = prog
                self.lbl_progreso.config(text=f"Progreso: {prog:.0f}%")
                self.lbl_regla_activa.config(text=f"Regla: {motivo}")
                self.dibujar_escena_toldo()

    def aplicar_rango_rapido(self, modo, fallback_todo=False):
        ahora = datetime.now()
        if modo == "hora":
            inicio = ahora - timedelta(hours=1)
        elif modo == "hoy":
            inicio = ahora.replace(hour=0, minute=0, second=0, microsecond=0)
        elif modo == "semana":
            inicio = ahora - timedelta(days=7)
        else:
            inicio = datetime(2020, 1, 1, 0, 0, 0)

        self.ent_inicio.delete(0, tk.END)
        self.ent_inicio.insert(0, inicio.strftime("%Y-%m-%d %H:%M:%S"))
        self.ent_fin.delete(0, tk.END)
        self.ent_fin.insert(0, (ahora + timedelta(minutes=2)).strftime("%Y-%m-%d %H:%M:%S"))
        self.graficar_historial(fallback_todo=fallback_todo)

    def graficar_historial(self, fallback_todo=False):
        inicio_str = self.ent_inicio.get().strip()
        fin_str = self.ent_fin.get().strip()
        try:
            dt_ini = datetime.strptime(inicio_str, "%Y-%m-%d %H:%M:%S")
            dt_fin = datetime.strptime(fin_str, "%Y-%m-%d %H:%M:%S")
        except ValueError:
            messagebox.showwarning("Formato invalido", "Usa formato YYYY-MM-DD HH:MM:SS para inicio y fin.")
            return

        if dt_ini > dt_fin:
            messagebox.showwarning("Rango invalido", "La fecha de inicio debe ser menor o igual a la fecha de fin.")
            return

        def worker():
            conexion = None
            cursor = None
            try:
                conexion = obtener_conexion_db()
                cursor = conexion.cursor(dictionary=True)
                sql = """
                    SELECT fecha_hora, luz, lluvia, humedad, temperatura, estado_toldo, motivo_estado, modo_operacion
                    FROM lecturas_toldo
                    WHERE fecha_hora BETWEEN %s AND %s
                    ORDER BY fecha_hora ASC, id ASC
                """
                cursor.execute(sql, (inicio_str, fin_str))
                filas = cursor.fetchall()
                uso_fallback = False

                if not filas and fallback_todo:
                    cursor.execute(
                        """
                        SELECT fecha_hora, luz, lluvia, humedad, temperatura, estado_toldo, motivo_estado, modo_operacion
                        FROM lecturas_toldo
                        ORDER BY fecha_hora ASC, id ASC
                        """
                    )
                    filas = cursor.fetchall()
                    uso_fallback = bool(filas)

                self._ui_safe(lambda: self._renderizar_graficas(filas, not fallback_todo, uso_fallback))
            except Exception as exc:
                err_txt = str(exc)
                self._manejar_error_auth_mysql(exc)
                self._ui_safe(lambda: messagebox.showerror("Error SQL", f"No se pudo generar la grafica:\n{err_txt}"))
            finally:
                if cursor is not None:
                    cursor.close()
                if conexion is not None:
                    conexion.close()

        threading.Thread(target=worker, daemon=True).start()

    def _resetear_kpis_historicos(self):
        self.st_prot_v.config(text="--", fg=COLORS["muted"])
        self.st_prot_s.config(text="Sin registros en el rango")
        self.st_rain_v.config(text="--", fg=COLORS["muted"])
        self.st_rain_s.config(text="Sin registros en el rango")
        self.st_temp_v.config(text="--", fg=COLORS["muted"])
        self.st_temp_s.config(text="Min -- | Max --")
        self.st_hum_v.config(text="--", fg=COLORS["muted"])
        self.st_hum_s.config(text="Luz media: --")

    def _renderizar_graficas(self, filas, avisar_si_vacio=True, uso_fallback=False):
        self.ultimas_filas_hist = filas or []
        if not filas:
            self._resetear_kpis_historicos()
            configurar_graficas_matplotlib(
                self.fig, self.ax1, self.ax2, self.ax2_hum, [], self.umbrales_actuales,
                modo_proyector=self.modo_proyector,
            )
            self.canvas_plot.draw()
            if avisar_si_vacio:
                messagebox.showwarning(
                    "Sin datos", "No hay registros en el rango indicado. Prueba 'Ultimos 7 dias' o 'Todo el historial'."
                )
            return

        if uso_fallback:
            t_min_real = filas[0]["fecha_hora"]
            t_max_real = filas[-1]["fecha_hora"]
            if isinstance(t_min_real, datetime) and isinstance(t_max_real, datetime):
                self.ent_inicio.delete(0, tk.END)
                self.ent_inicio.insert(0, t_min_real.strftime("%Y-%m-%d %H:%M:%S"))
                self.ent_fin.delete(0, tk.END)
                self.ent_fin.insert(0, t_max_real.strftime("%Y-%m-%d %H:%M:%S"))

        # KPIs reales integrados por tiempo dt <= 60 s, reiniciando prev_lluvia tras gaps > 60 s
        seg_tot = 0.0
        seg_cub = 0.0
        alertas_lluvia = 0
        prev_lluvia = False
        u_lluvia = float(self.umbrales_actuales["umbral_lluvia"])

        for i, f in enumerate(filas):
            if i > 0:
                dt_prev = (f["fecha_hora"] - filas[i - 1]["fecha_hora"]).total_seconds()
                if dt_prev > 60:
                    prev_lluvia = False

            es_lluvia = (f["motivo_estado"] == "LLUVIA_HUMEDAD") or (float(f["lluvia"]) < u_lluvia)
            if es_lluvia and not prev_lluvia:
                alertas_lluvia += 1
            prev_lluvia = es_lluvia

            if i + 1 < len(filas):
                dt = (filas[i + 1]["fecha_hora"] - f["fecha_hora"]).total_seconds()
                if 0 < dt <= 60:
                    seg_tot += dt
                    if f["estado_toldo"] == "CERRADO":
                        seg_cub += dt

        pct_cub = (seg_cub / seg_tot * 100.0) if seg_tot > 0 else (
            sum(1 for f in filas if f["estado_toldo"] == "CERRADO") / len(filas) * 100.0
        )
        temps = [float(f["temperatura"]) for f in filas]
        hums = [float(f["humedad"]) for f in filas]
        luces = [float(f["luz"]) for f in filas]

        self.st_prot_v.config(text=f"{pct_cub:.0f}%", fg=COLORS["navy"])
        if seg_tot > 0:
            self.st_prot_s.config(text=f"{seg_cub / 60.0:.1f} min de {seg_tot / 60.0:.1f} min activos")
        else:
            etq = "1 lectura puntual" if len(filas) == 1 else f"{len(filas)} lecturas aisladas"
            self.st_prot_s.config(text=f"{etq} (sin intervalo continuo)")

        self.st_rain_v.config(text=str(alertas_lluvia), fg=COLORS["blue"])
        self.st_rain_s.config(text=f"De {len(filas)} lecturas analizadas")

        self.st_temp_v.config(text=f"{sum(temps) / len(temps):.1f} C", fg=COLORS["red"])
        self.st_temp_s.config(text=f"Min {min(temps):.1f} C  |  Max {max(temps):.1f} C")

        self.st_hum_v.config(text=f"{sum(hums) / len(hums):.0f}%", fg=COLORS["green"])
        self.st_hum_s.config(text=f"Luz media: {sum(luces) / len(luces):.0f} / 4095")

        configurar_graficas_matplotlib(
            self.fig, self.ax1, self.ax2, self.ax2_hum, filas, self.umbrales_actuales,
            modo_proyector=self.modo_proyector,
        )
        self.canvas_plot.draw()

    def exportar_csv_mysql(self):
        if not self.ultimas_filas_hist:
            messagebox.showinfo("Sin datos", "Primero genera las graficas del rango que deseas exportar.")
            return
        nombre_def = f"toldo_{datetime.now().strftime('%Y%m%d_%H%M')}.csv"
        ruta = filedialog.asksaveasfilename(
            defaultextension=".csv",
            filetypes=[("CSV UTF-8", "*.csv")],
            initialfile=nombre_def,
        )
        if not ruta:
            return
        try:
            with open(ruta, "w", encoding="utf-8-sig", newline="") as f:
                w = csv.writer(f)
                w.writerow(["fecha_hora", "luz", "lluvia", "humedad", "temperatura", "estado_toldo", "motivo_estado", "modo_operacion"])
                for r in self.ultimas_filas_hist:
                    w.writerow([
                        r["fecha_hora"], r["luz"], r["lluvia"], r["humedad"], r["temperatura"],
                        r["estado_toldo"], r["motivo_estado"], r["modo_operacion"],
                    ])
            messagebox.showinfo("Exportado", f"Archivo CSV guardado correctamente:\n{ruta}")
        except OSError as exc:
            err_txt = str(exc)
            messagebox.showerror("Error", f"No se pudo guardar el CSV:\n{err_txt}")

    def cargar_auditoria_bd(self):
        def worker():
            conexion = None
            cursor = None
            try:
                conexion = obtener_conexion_db()
                cursor = conexion.cursor(dictionary=True)
                cursor.execute("SELECT * FROM v_resumen_diario ORDER BY dia DESC LIMIT 30")
                resumen = cursor.fetchall()
                cursor.execute("SELECT * FROM lecturas_toldo ORDER BY id DESC LIMIT 100")
                lects = cursor.fetchall()
                cursor.execute("SELECT * FROM configuracion_historial ORDER BY id DESC LIMIT 50")
                cfgs = cursor.fetchall()
                self._ui_safe(lambda: self._llenar_tablas_auditoria(resumen, lects, cfgs))
            except Exception as exc:
                err_txt = str(exc)
                self._manejar_error_auth_mysql(exc)
                self._ui_safe(lambda: messagebox.showerror("Error MySQL", f"No se pudo leer la auditoria:\n{err_txt}"))
            finally:
                if cursor is not None:
                    cursor.close()
                if conexion is not None:
                    conexion.close()

        threading.Thread(target=worker, daemon=True).start()

    def _llenar_tablas_auditoria(self, resumen, lects, cfgs):
        for item in self.tree_resumen.get_children():
            self.tree_resumen.delete(item)
        for d in resumen:
            self.tree_resumen.insert(
                "", "end",
                values=(
                    d.get("dia", "--"),
                    d.get("total_lecturas", 0),
                    f"{float(d.get('min_extendido') or 0):.1f}",
                    f"{float(d.get('min_lluvia') or 0):.1f}",
                    f"{float(d.get('min_activos') or 0):.1f}",
                    int(d.get("alertas_calor_solar") or 0),
                    f"{float(d.get('temp_prom') or 0):.1f}",
                    f"{float(d.get('hum_prom') or 0):.1f}",
                    int(round(float(d.get("luz_prom") or 0))),
                ),
            )

        for item in self.tree_lecturas.get_children():
            self.tree_lecturas.delete(item)
        for r in lects:
            self.tree_lecturas.insert(
                "", "end",
                values=(
                    r["id"], r["fecha_hora"], r["luz"], r["lluvia"],
                    f"{float(r['humedad']):.1f}", f"{float(r['temperatura']):.1f}",
                    r["estado_toldo"], r["motivo_estado"], r["modo_operacion"],
                ),
            )

        for item in self.tree_cfg.get_children():
            self.tree_cfg.delete(item)
        for c in cfgs:
            u_temp = "--" if c.get("umbral_temp") is None else f"{float(c['umbral_temp']):.1f}"
            perfil = c.get("perfil_auto") or "--"
            origen = c.get("origen") or "PC_PYTHON"
            self.tree_cfg.insert(
                "", "end",
                values=(
                    c["id"], c["fecha_cambio"], c["umbral_luz"], c["umbral_lluvia"],
                    f"{float(c['umbral_humedad']):.1f}", u_temp, c["duracion_recorrido"],
                    perfil, origen,
                ),
            )


if __name__ == "__main__":
    root = tk.Tk()
    app = AplicacionToldo(root)
    root.mainloop()
