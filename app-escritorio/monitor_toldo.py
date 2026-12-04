import csv
import math
import os
import queue
import random
import threading
import tkinter as tk
from datetime import datetime
from tkinter import messagebox, ttk
from urllib.parse import urlparse
import webbrowser

import requests

URL_LOCAL = "http://127.0.0.1:8080"
URL_ESP32 = "http://192.168.1.100"

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ARCHIVO_CSV = os.path.join(BASE_DIR, "historial_monitor_pc.csv")
ENCABEZADOS_CSV = ["Fecha_Hora", "Luz_LDR", "Temperatura_C", "Lluvia", "Estado_Toldo", "Nodo_Estado"]

INTERVALO_CONSULTA_MS = 2000
INTERVALO_ANIMACION_MS = 60
MAX_FILAS_TABLA = 500
MAX_COLA_CSV_PENDIENTE = 5000

PERFIL_A_CODIGO = {
    "Protección Total": "PROTECCION_TOTAL",
    "Secado Solar": "SECADO_SOLAR",
}
CODIGO_A_PERFIL = {codigo: nombre for nombre, codigo in PERFIL_A_CODIGO.items()}

PALETA = {
    "bg": "#0f172a",
    "card": "#1e293b",
    "surface": "#273549",
    "border": "#334155",
    "text": "#f8fafc",
    "muted": "#94a3b8",
    "accent": "#38bdf8",
    "primary": "#2563eb",
    "primary_hover": "#1d4ed8",
    "success": "#22c55e",
    "warning": "#f59e0b",
    "danger": "#ef4444",
    "danger_dark": "#dc2626",
}


def validar_url(url_raw: str) -> tuple[bool, str]:
    """Valida que la URL tenga esquema http/https y host válido."""
    url = url_raw.strip().rstrip("/")
    if not url or " " in url:
        return False, "Ingresa una URL válida sin espacios (ej. http://127.0.0.1:8080)."
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False, "La URL debe comenzar con http:// o https:// e incluir un host válido."
    return True, url


def validar_parametros(luz_raw: str, temp_raw: str, perfil_label: str) -> tuple[bool, dict | str]:
    """Valida umbrales y perfil antes de enviarlos al dispositivo."""
    try:
        umbral_luz = int(luz_raw.strip())
    except ValueError:
        return False, "El umbral de luz debe ser un número entero entre 0 y 4095."

    if not (0 <= umbral_luz <= 4095):
        return False, "El umbral de luz debe estar en el rango de 0 a 4095."

    try:
        umbral_temp = float(temp_raw.strip().replace(",", "."))
    except ValueError:
        return False, "El umbral de temperatura debe ser un número válido (ej. 30.0)."

    if not math.isfinite(umbral_temp) or not (0.0 <= umbral_temp <= 60.0):
        return False, "El umbral de temperatura debe estar entre 0.0 y 60.0 °C."

    perfil_codigo = PERFIL_A_CODIGO.get(perfil_label)
    if not perfil_codigo:
        return False, "Selecciona un perfil automático válido."

    return True, {
        "umbral_luz": umbral_luz,
        "umbral_temp": round(umbral_temp, 1),
        "perfil": perfil_codigo,
    }


def derivar_motivo(data: dict, lluvia: bool, toldo: str, nodo: str, modo_auto: bool) -> str:
    """Obtiene el motivo desde el payload o lo deduce del estado actual."""
    motivo_api = data.get("motivo")
    if isinstance(motivo_api, str) and motivo_api.strip():
        return motivo_api.strip()
    if not modo_auto:
        return "Control manual activo por el usuario"
    if lluvia:
        if toldo == "EXTENDIDO":
            return "Lluvia detectada: toldo extendido para proteger la ropa"
        return "Lluvia detectada: protección contra lluvia activa"
    if nodo == "CONFORT_SOLAR":
        return "Luz y temperatura sobre umbral: sombra solar activa"
    return "Condiciones ambientales estables"


class AppToldo:
    """Aplicación de escritorio Tkinter para monitoreo, control e historial del toldo."""

    def __init__(self, root: tk.Tk):
        self.root = root
        self.root.title("Sistema Toldo Inteligente - Monitor PC")
        self.root.geometry("860x640")
        self.root.minsize(760, 560)
        self.root.configure(bg=PALETA["bg"])

        self._cerrando = False
        self._consultando = False
        self._config_sincronizada = False

        # Cola y estado seguro para persistencia en CSV
        self._cola_csv: queue.Queue[list] = queue.Queue()
        self._csv_pendientes: list[list] = []
        self._csv_lock = threading.Lock()
        self._csv_bloqueado = False

        # Estado de la escena gráfica
        self._estado_visual = {
            "conectado": False,
            "luz": 0,
            "lluvia": False,
            "toldo": "EN_REPOSO",
            "nodo": "DESCONECTADO",
            "progreso_objetivo": 0.0,
            "progreso_actual": 0.0,
            "fase_sol": 0.0,
        }
        self._gotas = [
            [random.random(), random.random(), random.uniform(0.025, 0.055), random.uniform(8, 15)]
            for _ in range(38)
        ]

        # Acumuladores de sesión para reportes
        self._stats = {
            "total": 0,
            "lluvias": 0,
            "cubierto": 0,
            "suma_temp": 0.0,
            "max_temp": None,
            "suma_luz": 0,
        }

        self._configurar_estilos()
        self._inicializar_variables()
        self._crear_interfaz()
        self._inicializar_csv_async()

        self.root.protocol("WM_DELETE_WINDOW", self._al_cerrar)
        self.root.after(150, self._ciclo_consulta)
        self.root.after(INTERVALO_ANIMACION_MS, self._animar_escena)

    def _configurar_estilos(self) -> None:
        style = ttk.Style(self.root)
        style.theme_use("clam")

        style.configure(".", background=PALETA["bg"], foreground=PALETA["text"], font=("Segoe UI", 10))
        style.configure("TFrame", background=PALETA["bg"])
        style.configure("Card.TFrame", background=PALETA["card"])

        style.configure(
            "TNotebook",
            background=PALETA["bg"],
            borderwidth=0,
            tabmargins=[4, 4, 4, 0],
        )
        style.configure(
            "TNotebook.Tab",
            background=PALETA["card"],
            foreground=PALETA["muted"],
            padding=[16, 8],
            font=("Segoe UI", 10, "bold"),
            borderwidth=0,
        )
        style.map(
            "TNotebook.Tab",
            background=[("selected", PALETA["surface"]), ("active", PALETA["border"])],
            foreground=[("selected", PALETA["accent"]), ("active", PALETA["text"])],
        )

        style.configure(
            "Card.TLabelframe",
            background=PALETA["card"],
            bordercolor=PALETA["border"],
            borderwidth=1,
            relief="solid",
            padding=10,
        )
        style.configure(
            "Card.TLabelframe.Label",
            background=PALETA["card"],
            foreground=PALETA["accent"],
            font=("Segoe UI", 10, "bold"),
        )

        style.configure("TLabel", background=PALETA["card"], foreground=PALETA["text"])
        style.configure("Bg.TLabel", background=PALETA["bg"], foreground=PALETA["text"])
        style.configure("Muted.TLabel", background=PALETA["card"], foreground=PALETA["muted"], font=("Segoe UI", 9))
        style.configure("MutedBg.TLabel", background=PALETA["bg"], foreground=PALETA["muted"], font=("Segoe UI", 9))
        style.configure("Value.TLabel", background=PALETA["card"], foreground=PALETA["text"], font=("Segoe UI", 10, "bold"))
        style.configure("StatTitle.TLabel", background=PALETA["card"], foreground=PALETA["muted"], font=("Segoe UI", 9))
        style.configure("StatValue.TLabel", background=PALETA["card"], foreground=PALETA["accent"], font=("Segoe UI", 14, "bold"))

        style.configure(
            "TEntry",
            fieldbackground=PALETA["bg"],
            foreground=PALETA["text"],
            insertcolor=PALETA["text"],
            bordercolor=PALETA["border"],
            lightcolor=PALETA["accent"],
            darkcolor=PALETA["border"],
            padding=5,
        )
        style.configure(
            "TCombobox",
            fieldbackground=PALETA["bg"],
            background=PALETA["surface"],
            foreground=PALETA["text"],
            arrowcolor=PALETA["text"],
            bordercolor=PALETA["border"],
            padding=4,
        )
        style.map(
            "TCombobox",
            fieldbackground=[("readonly", PALETA["bg"])],
            selectbackground=[("readonly", PALETA["bg"])],
            selectforeground=[("readonly", PALETA["text"])],
        )

        style.configure(
            "TButton",
            background=PALETA["surface"],
            foreground=PALETA["text"],
            bordercolor=PALETA["border"],
            padding=[10, 6],
            font=("Segoe UI", 9, "bold"),
        )
        style.map(
            "TButton",
            background=[("active", PALETA["border"]), ("pressed", PALETA["bg"])],
        )

        style.configure(
            "Primary.TButton",
            background=PALETA["primary"],
            foreground=PALETA["text"],
            bordercolor=PALETA["primary"],
            padding=[10, 7],
            font=("Segoe UI", 9, "bold"),
        )
        style.map(
            "Primary.TButton",
            background=[("active", PALETA["primary_hover"])],
        )

        style.configure(
            "Danger.TButton",
            background=PALETA["danger_dark"],
            foreground=PALETA["text"],
            bordercolor=PALETA["danger_dark"],
            padding=[10, 7],
            font=("Segoe UI", 9, "bold"),
        )
        style.map(
            "Danger.TButton",
            background=[("active", "#b91c1c")],
        )

        style.configure(
            "Success.TButton",
            background="#15803d",
            foreground=PALETA["text"],
            bordercolor="#15803d",
            padding=[10, 7],
            font=("Segoe UI", 9, "bold"),
        )
        style.map(
            "Success.TButton",
            background=[("active", "#166534")],
        )

        style.configure(
            "Treeview",
            background=PALETA["card"],
            fieldbackground=PALETA["card"],
            foreground=PALETA["text"],
            bordercolor=PALETA["border"],
            rowheight=26,
            font=("Segoe UI", 9),
        )
        style.configure(
            "Treeview.Heading",
            background=PALETA["surface"],
            foreground=PALETA["accent"],
            bordercolor=PALETA["border"],
            font=("Segoe UI", 9, "bold"),
            padding=6,
        )
        style.map(
            "Treeview",
            background=[("selected", PALETA["primary"])],
            foreground=[("selected", PALETA["text"])],
        )
        style.configure(
            "Vertical.TScrollbar",
            background=PALETA["surface"],
            troughcolor=PALETA["bg"],
            bordercolor=PALETA["border"],
            arrowcolor=PALETA["text"],
        )

    def _inicializar_variables(self) -> None:
        self.var_url = tk.StringVar(value=URL_LOCAL)
        self.var_btn_toggle_url = tk.StringVar(value="Usar ESP32 (192.168.1.100)")
        self.var_conexion = tk.StringVar(value="Conectando...")

        self.var_luz = tk.StringVar(value="-- / 4095")
        self.var_temp = tk.StringVar(value="-- °C")
        self.var_lluvia = tk.StringVar(value="--")
        self.var_toldo = tk.StringVar(value="--")
        self.var_modo = tk.StringVar(value="--")
        self.var_motivo = tk.StringVar(value="Esperando datos del sistema...")
        self.var_perfil_activo = tk.StringVar(value="Protección Total")

        self.var_umbral_luz = tk.StringVar(value="600")
        self.var_umbral_temp = tk.StringVar(value="30.0")
        self.var_perfil_sel = tk.StringVar(value="Protección Total")

        self.var_stat_total = tk.StringVar(value="0")
        self.var_stat_lluvia = tk.StringVar(value="0")
        self.var_stat_cubierto = tk.StringVar(value="0.0%")
        self.var_stat_temp = tk.StringVar(value="-- / -- °C")
        self.var_stat_luz = tk.StringVar(value="-- / 4095")
        self.var_csv_estado = tk.StringVar(value=f"CSV: {ARCHIVO_CSV}")

    def _crear_interfaz(self) -> None:
        contenedor = ttk.Frame(self.root, padding=10)
        contenedor.pack(fill="both", expand=True)

        self.notebook = ttk.Notebook(contenedor)
        self.notebook.pack(fill="both", expand=True)

        self.tab_vivo = ttk.Frame(self.notebook, padding=10)
        self.tab_reportes = ttk.Frame(self.notebook, padding=10)

        self.notebook.add(self.tab_vivo, text="  Monitoreo y Control en Vivo  ")
        self.notebook.add(self.tab_reportes, text="  Reportes e Historial  ")

        self._construir_tab_vivo()
        self._construir_tab_reportes()

    def _construir_tab_vivo(self) -> None:
        self.tab_vivo.columnconfigure(0, weight=11, uniform="col")
        self.tab_vivo.columnconfigure(1, weight=10, uniform="col")
        self.tab_vivo.rowconfigure(1, weight=1)

        # Barra superior de conexión
        frame_conn = ttk.LabelFrame(self.tab_vivo, text="Conexión con Sistema", style="Card.TLabelframe")
        frame_conn.grid(row=0, column=0, columnspan=2, sticky="ew", pady=(0, 10))

        ttk.Label(frame_conn, text="URL:").pack(side="left", padx=(0, 6))
        self.entry_url = ttk.Entry(frame_conn, textvariable=self.var_url, width=26)
        self.entry_url.pack(side="left", padx=(0, 6))

        ttk.Button(
            frame_conn,
            textvariable=self.var_btn_toggle_url,
            command=self._alternar_url,
        ).pack(side="left", padx=(0, 6))

        ttk.Button(
            frame_conn,
            text="Abrir Dashboard Web",
            style="Primary.TButton",
            command=self._abrir_dashboard_web,
        ).pack(side="left", padx=(0, 8))

        self.lbl_estado_conn = tk.Label(
            frame_conn,
            textvariable=self.var_conexion,
            bg=PALETA["surface"],
            fg=PALETA["warning"],
            font=("Segoe UI", 9, "bold"),
            padx=10,
            pady=4,
        )
        self.lbl_estado_conn.pack(side="right")

        # Columna izquierda: Escena gráfica en Canvas
        frame_escena = ttk.LabelFrame(self.tab_vivo, text="Escena en Vivo (Tendedero, Toldo y Clima)", style="Card.TLabelframe")
        frame_escena.grid(row=1, column=0, sticky="nsew", padx=(0, 6), pady=(0, 10))
        frame_escena.rowconfigure(0, weight=1)
        frame_escena.columnconfigure(0, weight=1)

        self.canvas = tk.Canvas(
            frame_escena,
            bg=PALETA["bg"],
            highlightthickness=1,
            highlightbackground=PALETA["border"],
        )
        self.canvas.grid(row=0, column=0, sticky="nsew")
        self.canvas.bind("<Configure>", lambda _e: self._dibujar_escena())

        # Columna derecha: Telemetría clara
        frame_tel = ttk.LabelFrame(self.tab_vivo, text="Telemetría en Tiempo Real", style="Card.TLabelframe")
        frame_tel.grid(row=1, column=1, sticky="nsew", padx=(6, 0), pady=(0, 10))
        frame_tel.columnconfigure(1, weight=1)

        filas_tel = [
            ("Luz Solar (LDR):", self.var_luz, "lbl_tel_luz"),
            ("Temperatura (DHT11):", self.var_temp, "lbl_tel_temp"),
            ("Sensor de Lluvia:", self.var_lluvia, "lbl_tel_lluvia"),
            ("Estado del Toldo:", self.var_toldo, "lbl_tel_toldo"),
            ("Modo de Operación:", self.var_modo, "lbl_tel_modo"),
            ("Perfil Automático:", self.var_perfil_activo, "lbl_tel_perfil"),
        ]
        for idx, (etiqueta, var, attr) in enumerate(filas_tel):
            ttk.Label(frame_tel, text=etiqueta, style="Muted.TLabel").grid(
                row=idx, column=0, sticky="w", pady=5, padx=(0, 8)
            )
            lbl = ttk.Label(frame_tel, textvariable=var, style="Value.TLabel")
            lbl.grid(row=idx, column=1, sticky="e", pady=5)
            setattr(self, attr, lbl)

        ttk.Separator(frame_tel, orient="horizontal").grid(row=6, column=0, columnspan=2, sticky="ew", pady=8)
        ttk.Label(frame_tel, text="Motivo actual:", style="Muted.TLabel").grid(row=7, column=0, columnspan=2, sticky="w")
        self.lbl_tel_motivo = ttk.Label(
            frame_tel,
            textvariable=self.var_motivo,
            foreground=PALETA["accent"],
            background=PALETA["card"],
            font=("Segoe UI", 9, "italic"),
            wraplength=310,
            justify="left",
        )
        self.lbl_tel_motivo.grid(row=8, column=0, columnspan=2, sticky="ew", pady=(3, 0))

        # Fila inferior izquierda: Parámetros configurables
        frame_cfg = ttk.LabelFrame(self.tab_vivo, text="Parámetros Configurables", style="Card.TLabelframe")
        frame_cfg.grid(row=2, column=0, sticky="nsew", padx=(0, 6))
        frame_cfg.columnconfigure(1, weight=1)
        frame_cfg.columnconfigure(3, weight=1)

        ttk.Label(frame_cfg, text="Umbral Luz (0-4095):").grid(row=0, column=0, sticky="w", padx=(0, 6), pady=4)
        ttk.Entry(frame_cfg, textvariable=self.var_umbral_luz, width=9).grid(row=0, column=1, sticky="ew", padx=(0, 10), pady=4)

        ttk.Label(frame_cfg, text="Umbral Temp (°C):").grid(row=0, column=2, sticky="w", padx=(0, 6), pady=4)
        ttk.Entry(frame_cfg, textvariable=self.var_umbral_temp, width=9).grid(row=0, column=3, sticky="ew", pady=4)

        ttk.Label(frame_cfg, text="Perfil Automático:").grid(row=1, column=0, sticky="w", padx=(0, 6), pady=6)
        self.combo_perfil = ttk.Combobox(
            frame_cfg,
            textvariable=self.var_perfil_sel,
            values=list(PERFIL_A_CODIGO.keys()),
            state="readonly",
        )
        self.combo_perfil.grid(row=1, column=1, columnspan=2, sticky="ew", padx=(0, 10), pady=6)

        ttk.Button(
            frame_cfg,
            text="Guardar",
            style="Primary.TButton",
            command=self._enviar_config,
        ).grid(row=1, column=3, sticky="ew", pady=6)

        # Fila inferior derecha: Control de Operación
        frame_ctrl = ttk.LabelFrame(self.tab_vivo, text="Control de Operación", style="Card.TLabelframe")
        frame_ctrl.grid(row=2, column=1, sticky="nsew", padx=(6, 0))
        frame_ctrl.columnconfigure((0, 1, 2), weight=1)
        frame_ctrl.rowconfigure(0, weight=1)

        ttk.Button(
            frame_ctrl,
            text="Extender Toldo",
            style="Primary.TButton",
            command=lambda: self._enviar_control("EXTENDER"),
        ).grid(row=0, column=0, sticky="ew", padx=(0, 5), pady=10)

        ttk.Button(
            frame_ctrl,
            text="Retraer Toldo",
            style="Danger.TButton",
            command=lambda: self._enviar_control("RETRAER"),
        ).grid(row=0, column=1, sticky="ew", padx=5, pady=10)

        ttk.Button(
            frame_ctrl,
            text="Modo Automático",
            style="Success.TButton",
            command=lambda: self._enviar_control("AUTO"),
        ).grid(row=0, column=2, sticky="ew", padx=(5, 0), pady=10)

    def _construir_tab_reportes(self) -> None:
        self.tab_reportes.columnconfigure(0, weight=1)
        self.tab_reportes.rowconfigure(1, weight=1)

        # Tarjetas resumen de sesión
        frame_cards = ttk.Frame(self.tab_reportes)
        frame_cards.grid(row=0, column=0, sticky="ew", pady=(0, 10))
        for i in range(5):
            frame_cards.columnconfigure(i, weight=1, uniform="stat")

        tarjetas = [
            ("Total lecturas", self.var_stat_total, PALETA["accent"]),
            ("Alertas de lluvia", self.var_stat_lluvia, PALETA["danger"]),
            ("% Tiempo cubierto", self.var_stat_cubierto, PALETA["success"]),
            ("Temp prom / máx", self.var_stat_temp, PALETA["warning"]),
            ("Luz promedio", self.var_stat_luz, PALETA["text"]),
        ]
        for idx, (titulo, var, color) in enumerate(tarjetas):
            card = ttk.Frame(frame_cards, style="Card.TFrame", padding=10)
            card.grid(row=0, column=idx, sticky="nsew", padx=(0 if idx == 0 else 4, 0 if idx == 4 else 4))
            ttk.Label(card, text=titulo, style="StatTitle.TLabel").pack(anchor="w")
            ttk.Label(card, textvariable=var, style="StatValue.TLabel", foreground=color).pack(anchor="w", pady=(4, 0))

        # Tabla Treeview + Scrollbar
        frame_tabla = ttk.LabelFrame(self.tab_reportes, text="Registros Recientes de Sesión", style="Card.TLabelframe")
        frame_tabla.grid(row=1, column=0, sticky="nsew", pady=(0, 10))
        frame_tabla.rowconfigure(0, weight=1)
        frame_tabla.columnconfigure(0, weight=1)

        columnas = ("hora", "luz", "temp", "lluvia", "toldo", "nodo")
        self.tree = ttk.Treeview(frame_tabla, columns=columnas, show="headings", selectmode="browse")

        encabezados = [
            ("hora", "Hora", 110, "center"),
            ("luz", "Luz (LDR)", 100, "center"),
            ("temp", "Temp (°C)", 95, "center"),
            ("lluvia", "Lluvia", 110, "center"),
            ("toldo", "Toldo", 170, "center"),
            ("nodo", "Estado / Nodo", 170, "center"),
        ]
        for col, texto, ancho, anchor in encabezados:
            self.tree.heading(col, text=texto)
            self.tree.column(col, width=ancho, minwidth=80, anchor=anchor)

        self.tree.tag_configure("lluvia", foreground="#fca5a5")
        self.tree.tag_configure("confort", foreground="#7dd3fc")
        self.tree.tag_configure("estable", foreground="#e2e8f0")

        scroll_y = ttk.Scrollbar(frame_tabla, orient="vertical", command=self.tree.yview)
        self.tree.configure(yscrollcommand=scroll_y.set)
        self.tree.grid(row=0, column=0, sticky="nsew")
        scroll_y.grid(row=0, column=1, sticky="ns")

        # Barra inferior de acciones CSV
        frame_acciones = ttk.Frame(self.tab_reportes)
        frame_acciones.grid(row=2, column=0, sticky="ew")

        ttk.Button(
            frame_acciones,
            text="Exportar / Abrir CSV",
            style="Primary.TButton",
            command=self._exportar_abrir_csv,
        ).pack(side="left", padx=(0, 8))

        ttk.Button(
            frame_acciones,
            text="Limpiar tabla local",
            command=self._limpiar_tabla_local,
        ).pack(side="left")

        ttk.Label(
            frame_acciones,
            textvariable=self.var_csv_estado,
            style="MutedBg.TLabel",
        ).pack(side="right")

    # ------------------------------------------------------------------
    # Lógica de red y threading sin congelamiento de UI
    # ------------------------------------------------------------------

    def _ejecutar_en_ui(self, func, *args) -> None:
        if self._cerrando:
            return
        try:
            self.root.after(0, lambda: func(*args))
        except (tk.TclError, RuntimeError):
            pass

    def _alternar_url(self) -> None:
        actual = self.var_url.get().strip().rstrip("/")
        if actual == URL_LOCAL:
            self.var_url.set(URL_ESP32)
            self.var_btn_toggle_url.set("Usar Local (127.0.0.1:8080)")
        else:
            self.var_url.set(URL_LOCAL)
            self.var_btn_toggle_url.set("Usar ESP32 (192.168.1.100)")
        self._config_sincronizada = False
        self.var_conexion.set("Conectando...")
        self.lbl_estado_conn.config(fg=PALETA["warning"])

    def _abrir_dashboard_web(self) -> None:
        valido, resultado = validar_url(self.var_url.get())
        if not valido:
            messagebox.showwarning("URL inválida", resultado)
            return
        webbrowser.open(resultado)

    def _ciclo_consulta(self) -> None:
        if self._cerrando:
            return
        self._lanzar_consulta_unica()
        self.root.after(INTERVALO_CONSULTA_MS, self._ciclo_consulta)

    def _lanzar_consulta_unica(self) -> None:
        if self._cerrando or self._consultando:
            return
        valido, url_o_err = validar_url(self.var_url.get())
        if not valido:
            self._aplicar_desconexion("URL inválida")
            return

        self._consultando = True
        hilo = threading.Thread(target=self._worker_consultar, args=(url_o_err,), daemon=True)
        hilo.start()

    def _worker_consultar(self, url_base: str) -> None:
        try:
            resp = requests.get(f"{url_base}/api/estado", timeout=1.5)
            if resp.status_code == 200:
                data = resp.json()
                self._ejecutar_en_ui(self._procesar_estado, data)
            else:
                self._ejecutar_en_ui(self._aplicar_desconexion, f"Error HTTP {resp.status_code}")
        except requests.RequestException:
            self._ejecutar_en_ui(self._aplicar_desconexion, "Desconectado")
        except Exception:
            self._ejecutar_en_ui(self._aplicar_desconexion, "Sin respuesta")
        finally:
            self._ejecutar_en_ui(self._finalizar_consulta)

    def _finalizar_consulta(self) -> None:
        self._consultando = False

    def _aplicar_desconexion(self, texto: str) -> None:
        self.var_conexion.set(texto)
        self.lbl_estado_conn.config(fg=PALETA["danger"])
        self._estado_visual["conectado"] = False
        self._estado_visual["nodo"] = "DESCONECTADO"

    def _procesar_estado(self, data: dict) -> None:
        try:
            sensores = data["sensores"]
            actuadores = data["actuadores"]
            luz = int(sensores["luz"])
            temp = float(sensores["temperatura"])
            lluvia = bool(sensores["lluvia"])
            toldo = str(actuadores.get("toldo", "EN_REPOSO"))
            nodo = str(data.get("nodo", "SISTEMA_ESTABLE"))
            modo_auto = bool(data.get("modo_automatico", True))

            progreso_raw = actuadores.get("progreso_toldo")
            if progreso_raw is not None:
                progreso = max(0.0, min(100.0, float(progreso_raw)))
            else:
                progreso = 100.0 if toldo == "EXTENDIDO" else 0.0

            config = data.get("config", {})
            perfil_codigo = str(config.get("perfil", "PROTECCION_TOTAL"))
            perfil_nombre = CODIGO_A_PERFIL.get(perfil_codigo, "Protección Total")

            if not self._config_sincronizada and config:
                if "umbral_luz" in config:
                    self.var_umbral_luz.set(str(int(config["umbral_luz"])))
                if "umbral_temp" in config:
                    self.var_umbral_temp.set(f"{float(config['umbral_temp']):.1f}")
                self.var_perfil_sel.set(perfil_nombre)
                self._config_sincronizada = True

            self.var_conexion.set("Conectado")
            self.lbl_estado_conn.config(fg=PALETA["success"])

            self.var_luz.set(f"{luz} / 4095")
            self.var_temp.set(f"{temp:.1f} °C")

            if lluvia:
                self.var_lluvia.set("¡LLUVIA DETECTADA!")
                self.lbl_tel_lluvia.config(foreground=PALETA["danger"])
            else:
                self.var_lluvia.set("Seco (Sin lluvia)")
                self.lbl_tel_lluvia.config(foreground=PALETA["success"])

            if toldo == "EXTENDIDO":
                texto_toldo = "EXTENDIDO (Protegiendo ropa)"
                self.lbl_tel_toldo.config(foreground=PALETA["accent"])
            else:
                texto_toldo = "EN REPOSO (Recogido)"
                self.lbl_tel_toldo.config(foreground=PALETA["text"])
            if 0 < progreso < 100:
                texto_toldo = f"{texto_toldo} ({progreso:.0f}%)"
            self.var_toldo.set(texto_toldo)

            self.var_modo.set("Automático" if modo_auto else "Manual")
            self.lbl_tel_modo.config(foreground=PALETA["success"] if modo_auto else PALETA["warning"])
            self.var_perfil_activo.set(perfil_nombre)
            self.var_motivo.set(derivar_motivo(data, lluvia, toldo, nodo, modo_auto))

            self._estado_visual["conectado"] = True
            self._estado_visual["luz"] = luz
            self._estado_visual["lluvia"] = lluvia
            self._estado_visual["toldo"] = toldo
            self._estado_visual["nodo"] = nodo
            self._estado_visual["progreso_objetivo"] = progreso

            ahora = datetime.now()
            fecha_hora = ahora.strftime("%Y-%m-%d %H:%M:%S")
            hora_corta = ahora.strftime("%H:%M:%S")

            self._registrar_lectura_ui(hora_corta, luz, temp, lluvia, toldo, progreso, nodo)
            self._encolar_csv([fecha_hora, luz, f"{temp:.1f}", lluvia, toldo, nodo])
        except (KeyError, TypeError, ValueError):
            self._aplicar_desconexion("Datos inválidos")

    def _enviar_config(self) -> None:
        valido_url, url_o_err = validar_url(self.var_url.get())
        if not valido_url:
            messagebox.showwarning("URL inválida", url_o_err)
            return

        valido_cfg, payload_o_err = validar_parametros(
            self.var_umbral_luz.get(),
            self.var_umbral_temp.get(),
            self.var_perfil_sel.get(),
        )
        if not valido_cfg:
            messagebox.showwarning("Parámetros inválidos", payload_o_err)
            return

        threading.Thread(
            target=self._worker_post,
            args=(f"{url_o_err}/api/config", payload_o_err, "Parámetros actualizados en el sistema."),
            daemon=True,
        ).start()

    def _enviar_control(self, accion: str) -> None:
        valido_url, url_o_err = validar_url(self.var_url.get())
        if not valido_url:
            messagebox.showwarning("URL inválida", url_o_err)
            return

        threading.Thread(
            target=self._worker_post,
            args=(f"{url_o_err}/api/control", {"accion": accion}, None),
            daemon=True,
        ).start()

    def _worker_post(self, endpoint: str, payload: dict, mensaje_ok: str | None) -> None:
        try:
            resp = requests.post(endpoint, json=payload, timeout=2.0)
            if resp.status_code == 200:
                if mensaje_ok:
                    self._ejecutar_en_ui(messagebox.showinfo, "Configuración", mensaje_ok)
                self._ejecutar_en_ui(self._lanzar_consulta_unica)
            else:
                self._ejecutar_en_ui(
                    messagebox.showerror,
                    "Error de comunicación",
                    f"El servidor respondió con código HTTP {resp.status_code}.",
                )
        except requests.RequestException as err:
            self._ejecutar_en_ui(
                messagebox.showerror,
                "Error de conexión",
                f"No se pudo conectar con el sistema:\n{err}",
            )

    # ------------------------------------------------------------------
    # Persistencia segura en CSV e historial en sesión
    # ------------------------------------------------------------------

    def _inicializar_csv_async(self) -> None:
        threading.Thread(target=self._flushear_cola_csv, daemon=True).start()

    def _encolar_csv(self, fila: list) -> None:
        self._cola_csv.put(fila)
        threading.Thread(target=self._flushear_cola_csv, daemon=True).start()

    def _flushear_cola_csv(self) -> bool:
        with self._csv_lock:
            nuevos: list[list] = []
            while True:
                try:
                    nuevos.append(self._cola_csv.get_nowait())
                except queue.Empty:
                    break

            lote = self._csv_pendientes + nuevos
            if len(lote) > MAX_COLA_CSV_PENDIENTE:
                lote = lote[-MAX_COLA_CSV_PENDIENTE:]

            necesita_encabezado = (not os.path.exists(ARCHIVO_CSV)) or os.path.getsize(ARCHIVO_CSV) == 0
            if not lote and not necesita_encabezado:
                return True

            try:
                with open(ARCHIVO_CSV, mode="a", newline="", encoding="utf-8") as archivo:
                    writer = csv.writer(archivo)
                    if necesita_encabezado:
                        writer.writerow(ENCABEZADOS_CSV)
                    if lote:
                        writer.writerows(lote)
                self._csv_pendientes = []
                if self._csv_bloqueado:
                    self._csv_bloqueado = False
                self._ejecutar_en_ui(self.var_csv_estado.set, f"CSV activo: {os.path.basename(ARCHIVO_CSV)}")
                return True
            except OSError:
                self._csv_pendientes = lote
                self._csv_bloqueado = True
                self._ejecutar_en_ui(
                    self.var_csv_estado.set,
                    f"CSV abierto en otro programa (en cola: {len(lote)})",
                )
                return False

    def _registrar_lectura_ui(
        self,
        hora: str,
        luz: int,
        temp: float,
        lluvia: bool,
        toldo: str,
        progreso: float,
        nodo: str,
    ) -> None:
        self._stats["total"] += 1
        if lluvia:
            self._stats["lluvias"] += 1
        if toldo == "EXTENDIDO" or progreso > 0:
            self._stats["cubierto"] += 1
        self._stats["suma_temp"] += temp
        if self._stats["max_temp"] is None or temp > self._stats["max_temp"]:
            self._stats["max_temp"] = temp
        self._stats["suma_luz"] += luz

        total = self._stats["total"]
        pct_cubierto = (self._stats["cubierto"] / total) * 100.0
        temp_prom = self._stats["suma_temp"] / total
        luz_prom = self._stats["suma_luz"] / total

        self.var_stat_total.set(str(total))
        self.var_stat_lluvia.set(str(self._stats["lluvias"]))
        self.var_stat_cubierto.set(f"{pct_cubierto:.1f}%")
        self.var_stat_temp.set(f"{temp_prom:.1f} / {self._stats['max_temp']:.1f} °C")
        self.var_stat_luz.set(f"{luz_prom:.0f} / 4095")

        texto_lluvia = "Sí (Alerta)" if lluvia else "No (Seco)"
        texto_toldo = "EXTENDIDO" if toldo == "EXTENDIDO" else "EN REPOSO"
        tag = "lluvia" if lluvia else ("confort" if nodo == "CONFORT_SOLAR" else "estable")

        self.tree.insert("", 0, values=(hora, luz, f"{temp:.1f}", texto_lluvia, texto_toldo, nodo), tags=(tag,))
        hijos = self.tree.get_children()
        if len(hijos) > MAX_FILAS_TABLA:
            for item in hijos[MAX_FILAS_TABLA:]:
                self.tree.delete(item)

    def _limpiar_tabla_local(self) -> None:
        for item in self.tree.get_children():
            self.tree.delete(item)
        self._stats = {
            "total": 0,
            "lluvias": 0,
            "cubierto": 0,
            "suma_temp": 0.0,
            "max_temp": None,
            "suma_luz": 0,
        }
        self.var_stat_total.set("0")
        self.var_stat_lluvia.set("0")
        self.var_stat_cubierto.set("0.0%")
        self.var_stat_temp.set("-- / -- °C")
        self.var_stat_luz.set("-- / 4095")

    def _exportar_abrir_csv(self) -> None:
        ok = self._flushear_cola_csv()
        if not ok and not os.path.exists(ARCHIVO_CSV):
            messagebox.showwarning(
                "Archivo bloqueado",
                "El archivo CSV está bloqueado por otro programa y aún no se pudo crear.",
            )
            return
        try:
            if hasattr(os, "startfile"):
                os.startfile(ARCHIVO_CSV)
            else:
                webbrowser.open(f"file:///{ARCHIVO_CSV}")
        except OSError as err:
            messagebox.showinfo(
                "Ubicación del CSV",
                f"Archivo guardado en:\n{ARCHIVO_CSV}\n\nNo se pudo abrir automáticamente: {err}",
            )

    # ------------------------------------------------------------------
    # Escena gráfica animada en tk.Canvas
    # ------------------------------------------------------------------

    def _animar_escena(self) -> None:
        if self._cerrando:
            return

        objetivo = self._estado_visual["progreso_objetivo"]
        actual = self._estado_visual["progreso_actual"]
        if abs(objetivo - actual) < 0.8:
            self._estado_visual["progreso_actual"] = objetivo
        else:
            self._estado_visual["progreso_actual"] += (objetivo - actual) * 0.22

        self._estado_visual["fase_sol"] = (self._estado_visual["fase_sol"] + 0.12) % (2 * math.pi)

        if self._estado_visual["lluvia"]:
            for gota in self._gotas:
                gota[1] += gota[2]
                gota[0] -= gota[2] * 0.18
                if gota[1] > 0.82 or gota[0] < 0.0:
                    gota[0] = random.uniform(0.05, 1.0)
                    gota[1] = random.uniform(-0.15, 0.05)

        self._dibujar_escena()
        self.root.after(INTERVALO_ANIMACION_MS, self._animar_escena)

    def _dibujar_escena(self) -> None:
        c = self.canvas
        w = c.winfo_width()
        h = c.winfo_height()
        if w < 40 or h < 40:
            return

        c.delete("all")

        lluvia = self._estado_visual["lluvia"]
        luz = self._estado_visual["luz"]
        conectado = self._estado_visual["conectado"]
        progreso = self._estado_visual["progreso_actual"]
        nodo = self._estado_visual["nodo"]

        # 1. Cielo según clima / luz
        if lluvia:
            cielo_top, cielo_mid, cielo_bot = "#0f172a", "#1e293b", "#334155"
        elif conectado and luz >= 500:
            cielo_top, cielo_mid, cielo_bot = "#0369a1", "#0284c7", "#38bdf8"
        else:
            cielo_top, cielo_mid, cielo_bot = "#0f172a", "#1e3a5f", "#27496d"

        y_suelo = h * 0.82
        c.create_rectangle(0, 0, w, y_suelo * 0.4, fill=cielo_top, outline="")
        c.create_rectangle(0, y_suelo * 0.4, w, y_suelo * 0.75, fill=cielo_mid, outline="")
        c.create_rectangle(0, y_suelo * 0.75, w, y_suelo, fill=cielo_bot, outline="")

        # 2. Suelo / jardín
        c.create_rectangle(0, y_suelo, w, y_suelo + 8, fill="#15803d", outline="")
        c.create_rectangle(0, y_suelo + 8, w, h, fill="#1e293b", outline="")

        # 3. Sol radiante o nubes + gotas de lluvia
        if lluvia:
            for cx_r, cy_r, rx, ry in ((0.55, 0.14, 0.12, 0.06), (0.72, 0.17, 0.14, 0.07)):
                c.create_oval(
                    w * (cx_r - rx), h * (cy_r - ry),
                    w * (cx_r + rx), h * (cy_r + ry),
                    fill="#475569", outline="",
                )
        else:
            sun_x, sun_y = w * 0.85, h * 0.17
            radio = max(12, min(w, h) * 0.065)
            pulso = 1.0 + 0.08 * math.sin(self._estado_visual["fase_sol"])
            c.create_oval(
                sun_x - radio * 1.45 * pulso, sun_y - radio * 1.45 * pulso,
                sun_x + radio * 1.45 * pulso, sun_y + radio * 1.45 * pulso,
                fill="#fde047", stipple="gray25", outline="",
            )
            for i in range(8):
                ang = i * (math.pi / 4) + self._estado_visual["fase_sol"] * 0.25
                x1 = sun_x + math.cos(ang) * radio * 1.15
                y1 = sun_y + math.sin(ang) * radio * 1.15
                x2 = sun_x + math.cos(ang) * radio * 1.65 * pulso
                y2 = sun_y + math.sin(ang) * radio * 1.65 * pulso
                c.create_line(x1, y1, x2, y2, fill="#facc15", width=2)
            c.create_oval(
                sun_x - radio, sun_y - radio,
                sun_x + radio, sun_y + radio,
                fill="#facc15", outline="#fef08a", width=2,
            )

        # 4. Pared de la casa (izquierda)
        x_casa_izq = w * 0.04
        x_casa_der = w * 0.25
        y_techo = h * 0.20
        c.create_rectangle(x_casa_izq, y_techo, x_casa_der, y_suelo, fill="#334155", outline="#475569", width=2)
        c.create_polygon(
            x_casa_izq - 8, y_techo,
            (x_casa_izq + x_casa_der) / 2, y_techo - h * 0.09,
            x_casa_der + 12, y_techo,
            fill="#991b1b", outline="#7f1d1d", width=2,
        )
        # Ventana iluminada
        win_x1, win_y1 = w * 0.08, h * 0.50
        win_x2, win_y2 = w * 0.17, h * 0.66
        c.create_rectangle(win_x1, win_y1, win_x2, win_y2, fill="#fef08a", outline="#94a3b8", width=2)
        c.create_line((win_x1 + win_x2) / 2, win_y1, (win_x1 + win_x2) / 2, win_y2, fill="#475569", width=2)
        c.create_line(win_x1, (win_y1 + win_y2) / 2, win_x2, (win_y1 + win_y2) / 2, fill="#475569", width=2)

        # 5. Poste derecho y tendedero con ropa colorida
        x_poste = w * 0.89
        y_cuerda = h * 0.51
        c.create_rectangle(x_poste - 4, y_cuerda - 8, x_poste + 4, y_suelo, fill="#64748b", outline="#94a3b8")
        c.create_line(x_casa_der, y_cuerda, x_poste, y_cuerda, fill="#cbd5e1", width=2)

        prendas = [
            (0.35, "#f43f5e", "camisa"),
            (0.49, "#f59e0b", "toalla"),
            (0.63, "#06b6d4", "pantalon"),
            (0.77, "#a855f7", "camisa"),
        ]
        for pos_x, color, tipo in prendas:
            px = w * pos_x
            py = y_cuerda + 3
            # Pinza
            c.create_rectangle(px - 2, y_cuerda - 5, px + 2, py, fill="#e2e8f0", outline="")
            if tipo == "camisa":
                c.create_polygon(
                    px - 16, py, px + 16, py,
                    px + 22, py + 12, px + 14, py + 16, px + 12, py + 10,
                    px + 12, py + 34, px - 12, py + 34, px - 12, py + 10,
                    px - 14, py + 16, px - 22, py + 12,
                    fill=color, outline="#0f172a", width=1,
                )
            elif tipo == "toalla":
                c.create_rectangle(px - 13, py, px + 13, py + 36, fill=color, outline="#0f172a", width=1)
                c.create_line(px - 12, py + 28, px + 12, py + 28, fill="#fef3c7", width=2)
            else:
                c.create_polygon(
                    px - 13, py, px + 13, py,
                    px + 14, py + 36, px + 3, py + 36,
                    px, py + 16,
                    px - 3, py + 36, px - 14, py + 36,
                    fill=color, outline="#0f172a", width=1,
                )

        # 6. Toldo retráctil según progreso_toldo (0-100%)
        y_toldo_base = h * 0.29
        alcance_max = w * 0.61
        alcance = alcance_max * (progreso / 100.0)
        x_punta = x_casa_der + alcance
        y_punta = y_toldo_base + (h * 0.11) * (progreso / 100.0)

        # Caja enrolladora en la pared
        c.create_rectangle(x_casa_der - 6, y_toldo_base - 8, x_casa_der + 8, y_toldo_base + 8, fill="#94a3b8", outline="#0f172a")

        if progreso > 1.5:
            # Brazo articulado de soporte
            c.create_line(x_casa_der + 2, y_toldo_base + 24, x_punta - 6, y_punta + 2, fill="#94a3b8", width=3)

            # Lona rayada del toldo
            num_franjas = 8
            for i in range(num_franjas):
                t0 = i / num_franjas
                t1 = (i + 1) / num_franjas
                fx0 = x_casa_der + alcance * t0
                fy0 = y_toldo_base + (y_punta - y_toldo_base) * t0
                fx1 = x_casa_der + alcance * t1
                fy1 = y_toldo_base + (y_punta - y_toldo_base) * t1
                color_franja = "#2563eb" if i % 2 == 0 else "#f1f5f9"
                c.create_polygon(
                    fx0, fy0 - 4,
                    fx1, fy1 - 4,
                    fx1, fy1 + 6,
                    fx0, fy0 + 6,
                    fill=color_franja, outline="",
                )
            # Cenefa frontal del toldo
            c.create_rectangle(x_punta - 4, y_punta - 4, x_punta + 3, y_punta + 14, fill="#1d4ed8", outline="#0f172a")

        # 7. Indicador LED RGB en la pared
        led_cx, led_cy = w * 0.205, h * 0.36
        if not conectado:
            led_color, led_halo = "#64748b", "#334155"
        elif nodo == "PROTECCION_LLUVIA":
            led_color, led_halo = "#ef4444", "#7f1d1d"
        elif nodo == "CONFORT_SOLAR":
            led_color, led_halo = "#3b82f6", "#1e3a8a"
        else:
            led_color, led_halo = "#22c55e", "#14532d"

        c.create_rectangle(led_cx - 12, led_cy - 12, led_cx + 12, led_cy + 16, fill="#0f172a", outline="#64748b")
        c.create_oval(led_cx - 9, led_cy - 9, led_cx + 9, led_cy + 9, fill=led_halo, outline="")
        c.create_oval(led_cx - 5, led_cy - 5, led_cx + 5, led_cy + 5, fill=led_color, outline="#ffffff")
        c.create_text(led_cx, led_cy + 11, text="LED", fill="#cbd5e1", font=("Segoe UI", 6, "bold"))

        # 8. Gotas de lluvia animadas (en primer plano)
        if lluvia:
            for gx, gy, _vel, largo in self._gotas:
                x1 = gx * w
                y1 = gy * h
                if y1 < y_suelo:
                    c.create_line(x1, y1, x1 - 3, y1 + largo, fill="#7dd3fc", width=1.6)

        # 9. Etiqueta de progreso sobre la escena
        c.create_rectangle(8, 8, 178, 32, fill="#0f172a", outline="#334155")
        c.create_text(
            93,
            20,
            text=f"Extensión Toldo: {progreso:.0f}%",
            fill=PALETA["text"],
            font=("Segoe UI", 9, "bold"),
        )

    def _al_cerrar(self) -> None:
        self._cerrando = True
        self._flushear_cola_csv()
        self.root.destroy()


if __name__ == "__main__":
    root = tk.Tk()
    app = AppToldo(root)
    root.mainloop()
