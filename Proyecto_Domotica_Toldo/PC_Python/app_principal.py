import os
import socket
import tkinter as tk
from tkinter import ttk, messagebox
import mysql.connector
import requests
from datetime import datetime, timedelta
import matplotlib.pyplot as plt
from matplotlib.backends.backend_tkagg import FigureCanvasTkAgg

IP_ESP32_DEFAULT = "http://10.175.6.49"


def obtener_ip_local():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def cargar_password_db():
    env_pw = os.environ.get("TOLDO_DB_PASSWORD")
    if env_pw is not None:
        return env_pw
    ruta_env = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env.local")
    if os.path.isfile(ruta_env):
        with open(ruta_env, "r", encoding="utf-8-sig") as f:
            for linea in f:
                linea = linea.strip()
                if linea.startswith("TOLDO_DB_PASSWORD="):
                    return linea.split("=", 1)[1].strip()
    return "ITSON"


DB_CONFIG = {
    "host": "localhost",
    "user": "root",
    "password": cargar_password_db(),
    "database": "domotica_toldo"
}

class AplicacionToldo:
    def __init__(self, root):
        self.root = root
        self.root.title("Subsistema Principal - Control y Monitoreo de Toldo (ITSON)")
        self.root.geometry("1050x700")
        self.ip_esp32 = IP_ESP32_DEFAULT
        self.ultimo_id_mostrado = 0

        self.crear_interfaz()
        self.cargar_config_esp32()
        self.monitorear_bd()

    def obtener_url_esp32(self):
        raw = self.ent_ip.get().strip().rstrip("/")
        if raw and not raw.startswith("http://") and not raw.startswith("https://"):
            raw = "http://" + raw
        self.ip_esp32 = raw or IP_ESP32_DEFAULT
        return self.ip_esp32

    def crear_interfaz(self):
        barra_ip = ttk.Frame(self.root)
        barra_ip.pack(fill="x", padx=12, pady=(8, 0))
        ttk.Label(barra_ip, text="Dirección IP del ESP32:", font=("Arial", 9, "bold")).pack(side="left", padx=(0, 6))
        self.ent_ip = ttk.Entry(barra_ip, width=28)
        self.ent_ip.insert(0, self.ip_esp32)
        self.ent_ip.pack(side="left", padx=(0, 6))
        ttk.Button(barra_ip, text="Conectar / Leer ESP32", command=lambda: self.cargar_config_esp32(True)).pack(side="left")
        self.lbl_conn_esp = ttk.Label(barra_ip, text="Esperando conexión con ESP32...", foreground="#475569")
        self.lbl_conn_esp.pack(side="left", padx=12)
        self.lbl_ip_pc = ttk.Label(barra_ip, text=f"IP de esta PC: {obtener_ip_local()}", font=("Arial", 9, "bold"), foreground="#1d4ed8")
        self.lbl_ip_pc.pack(side="right", padx=6)

        notebook = ttk.Notebook(self.root)
        notebook.pack(fill="both", expand=True, padx=10, pady=10)

        tab_vivo = ttk.Frame(notebook)
        notebook.add(tab_vivo, text="Monitoreo y Control en Vivo")

        frame_graf = ttk.LabelFrame(tab_vivo, text="Representación Gráfica del Toldo")
        frame_graf.grid(row=0, column=0, padx=10, pady=10, sticky="nsew")

        self.canvas = tk.Canvas(frame_graf, width=420, height=340, bg="#e2e8f0")
        self.canvas.pack(padx=10, pady=10)

        self.canvas.create_rectangle(60, 70, 360, 310, fill="#cbd5e1", outline="#475569", width=2)
        self.canvas.create_polygon(40, 70, 210, 20, 380, 70, fill="#94a3b8", outline="#334155", width=2)
        self.canvas.create_rectangle(130, 120, 290, 250, fill="#fef08a", outline="#334155", width=2)
        self.rect_lona = self.canvas.create_rectangle(115, 110, 305, 135, fill="#16a34a", outline="#0f172a", width=2)
        self.txt_estado_canvas = self.canvas.create_text(210, 285, text="ESPERANDO DATOS...", font=("Arial", 11, "bold"))

        frame_der = ttk.Frame(tab_vivo)
        frame_der.grid(row=0, column=1, padx=10, pady=10, sticky="nsew")

        frame_sensores = ttk.LabelFrame(frame_der, text="Último Registro en Base de Datos Local (MySQL)")
        frame_sensores.pack(fill="x", pady=5)

        self.lbl_fecha = ttk.Label(frame_sensores, text="Última lectura: --", font=("Arial", 10, "bold"))
        self.lbl_fecha.pack(anchor="w", padx=10, pady=3)
        self.lbl_luz = ttk.Label(frame_sensores, text="Luminosidad (LDR): --", font=("Arial", 11))
        self.lbl_luz.pack(anchor="w", padx=10, pady=3)
        self.lbl_lluvia = ttk.Label(frame_sensores, text="Sensor de Lluvia: --", font=("Arial", 11))
        self.lbl_lluvia.pack(anchor="w", padx=10, pady=3)
        self.lbl_hum = ttk.Label(frame_sensores, text="Humedad Relativa: -- %", font=("Arial", 11))
        self.lbl_hum.pack(anchor="w", padx=10, pady=3)
        self.lbl_temp = ttk.Label(frame_sensores, text="Temperatura: -- °C", font=("Arial", 11))
        self.lbl_temp.pack(anchor="w", padx=10, pady=3)

        frame_cfg = ttk.LabelFrame(frame_der, text="Parámetros Configurables (API-REST ESP32)")
        frame_cfg.pack(fill="x", pady=10)

        ttk.Label(frame_cfg, text="Umbral Luz Abrir (>=):").grid(row=0, column=0, padx=8, pady=5, sticky="w")
        self.ent_luz = ttk.Entry(frame_cfg, width=12)
        self.ent_luz.grid(row=0, column=1, padx=8, pady=5)

        ttk.Label(frame_cfg, text="Umbral Lluvia Cerrar (<):").grid(row=1, column=0, padx=8, pady=5, sticky="w")
        self.ent_lluvia = ttk.Entry(frame_cfg, width=12)
        self.ent_lluvia.grid(row=1, column=1, padx=8, pady=5)

        ttk.Label(frame_cfg, text="Umbral Humedad Cerrar (%):").grid(row=2, column=0, padx=8, pady=5, sticky="w")
        self.ent_hum = ttk.Entry(frame_cfg, width=12)
        self.ent_hum.grid(row=2, column=1, padx=8, pady=5)

        ttk.Label(frame_cfg, text="Duración Recorrido (ms):").grid(row=3, column=0, padx=8, pady=5, sticky="w")
        self.ent_dur = ttk.Entry(frame_cfg, width=12)
        self.ent_dur.grid(row=3, column=1, padx=8, pady=5)

        ttk.Button(frame_cfg, text="Guardar Parámetros en ESP32", command=self.enviar_config_esp32).grid(
            row=4, column=0, columnspan=2, pady=8, padx=8, sticky="ew"
        )

        # Botones de control manual/automático
        frame_ctrl = ttk.LabelFrame(frame_der, text="Control Directo (API-REST)")
        frame_ctrl.pack(fill="x", pady=5)
        ttk.Button(frame_ctrl, text="Abrir Toldo", command=lambda: self.enviar_accion("ABRIR")).pack(side="left", expand=True, fill="x", padx=4, pady=6)
        ttk.Button(frame_ctrl, text="Cerrar Toldo", command=lambda: self.enviar_accion("CERRAR")).pack(side="left", expand=True, fill="x", padx=4, pady=6)
        ttk.Button(frame_ctrl, text="Modo AUTO", command=lambda: self.enviar_accion("AUTO")).pack(side="left", expand=True, fill="x", padx=4, pady=6)

        # --- ESTADÍSTICAS HISTÓRICAS ---
        tab_stats = ttk.Frame(notebook)
        notebook.add(tab_stats, text="Estadísticas Históricas (BD Local)")

        frame_filtro = ttk.Frame(tab_stats)
        frame_filtro.pack(fill="x", padx=10, pady=8)

        ahora = datetime.now()
        hace_una_hora = ahora - timedelta(hours=1)

        ttk.Label(frame_filtro, text="Inicio (YYYY-MM-DD HH:MM:SS):").pack(side="left", padx=4)
        self.ent_inicio = ttk.Entry(frame_filtro, width=20)
        self.ent_inicio.insert(0, hace_una_hora.strftime("%Y-%m-%d %H:%M:%S"))
        self.ent_inicio.pack(side="left", padx=4)

        ttk.Label(frame_filtro, text="Fin (YYYY-MM-DD HH:MM:SS):").pack(side="left", padx=4)
        self.ent_fin = ttk.Entry(frame_filtro, width=20)
        self.ent_fin.insert(0, ahora.strftime("%Y-%m-%d %H:%M:%S"))
        self.ent_fin.pack(side="left", padx=4)

        ttk.Button(frame_filtro, text="Generar Gráficas", command=self.graficar_historial).pack(side="left", padx=6)
        ttk.Button(frame_filtro, text="Última hora", command=lambda: self.aplicar_rango_rapido("hora")).pack(side="left", padx=3)
        ttk.Button(frame_filtro, text="Hoy", command=lambda: self.aplicar_rango_rapido("hoy")).pack(side="left", padx=3)

        self.fig, (self.ax1, self.ax2) = plt.subplots(2, 1, figsize=(9, 5), dpi=95)
        self.fig.tight_layout(pad=3.0)
        self.canvas_plot = FigureCanvasTkAgg(self.fig, master=tab_stats)
        self.canvas_plot.get_tk_widget().pack(fill="both", expand=True, padx=10, pady=5)

    def cargar_config_esp32(self, notificar=False):
        url = self.obtener_url_esp32()
        ip_pc = obtener_ip_local()
        if hasattr(self, "lbl_ip_pc"):
            self.lbl_ip_pc.config(text=f"IP de esta PC: {ip_pc}")
        try:
            r = requests.get(f"{url}/api/estado", timeout=2.5)
            if r.status_code == 200:
                cfg = r.json()["config"]
                self.ent_luz.delete(0, tk.END); self.ent_luz.insert(0, cfg["umbral_luz"])
                self.ent_lluvia.delete(0, tk.END); self.ent_lluvia.insert(0, cfg["umbral_lluvia"])
                self.ent_hum.delete(0, tk.END); self.ent_hum.insert(0, cfg["umbral_humedad"])
                self.ent_dur.delete(0, tk.END); self.ent_dur.insert(0, cfg["duracion_recorrido"])

                # Sincronizar automaticamente la IP actual de esta PC al ESP32 (util si DHCP cambia el lunes)
                sync_msg = ""
                if ip_pc != "127.0.0.1" and cfg.get("ip_pc") != ip_pc:
                    try:
                        requests.post(f"{url}/api/config", data={"ip_pc": ip_pc}, timeout=2)
                        sync_msg = f" · TCP->PC sincronizado ({ip_pc})"
                    except Exception:
                        pass

                self.lbl_conn_esp.config(text=f"ESP32 conectado ({url}){sync_msg}", foreground="#15803d")
                if notificar:
                    messagebox.showinfo("Conectado", f"Lectura exitosa desde {url}\nIP PC sincronizada para MySQL: {ip_pc}")
        except Exception as e:
            self.lbl_conn_esp.config(text=f"Sin respuesta en {url}", foreground="#b91c1c")
            if notificar:
                messagebox.showwarning("Sin conexión", f"No se pudo conectar a {url}:\n{e}")

    def aplicar_rango_rapido(self, modo):
        ahora = datetime.now()
        if modo == "hoy":
            inicio = ahora.replace(hour=0, minute=0, second=0, microsecond=0)
        else:
            inicio = ahora - timedelta(hours=1)
        self.ent_inicio.delete(0, tk.END)
        self.ent_inicio.insert(0, inicio.strftime("%Y-%m-%d %H:%M:%S"))
        self.ent_fin.delete(0, tk.END)
        self.ent_fin.insert(0, ahora.strftime("%Y-%m-%d %H:%M:%S"))
        self.graficar_historial()

    def enviar_config_esp32(self):
        url = self.obtener_url_esp32()
        try:
            payload = {
                "umbral_luz": self.ent_luz.get(),
                "umbral_lluvia": self.ent_lluvia.get(),
                "umbral_humedad": self.ent_hum.get(),
                "duracion_recorrido": self.ent_dur.get()
            }
            r = requests.post(f"{url}/api/config", data=payload, timeout=2)
            if r.status_code == 200:
                conexion = mysql.connector.connect(**DB_CONFIG)
                cur = conexion.cursor()
                cur.execute(
                    "INSERT INTO configuracion_historial (umbral_luz, umbral_lluvia, umbral_humedad, duracion_recorrido) VALUES (%s,%s,%s,%s)",
                    (payload["umbral_luz"], payload["umbral_lluvia"], payload["umbral_humedad"], payload["duracion_recorrido"])
                )
                conexion.commit()
                cur.close(); conexion.close()
                self.lbl_conn_esp.config(text=f"ESP32 conectado ({url})", foreground="#15803d")
                messagebox.showinfo("Éxito", "Parámetros actualizados en el ESP32 y guardados en MySQL.")
        except Exception as e:
            messagebox.showerror("Error de conexión", f"No se pudo contactar al ESP32:\n{e}")

    def enviar_accion(self, accion):
        url = self.obtener_url_esp32()
        try:
            requests.post(f"{url}/api/config", data={"accion": accion}, timeout=2)
        except Exception as e:
            messagebox.showerror("Error", f"No se pudo enviar comando:\n{e}")

    def monitorear_bd(self):
        try:
            conexion = mysql.connector.connect(**DB_CONFIG)
            cursor = conexion.cursor(dictionary=True)
            cursor.execute("SELECT * FROM lecturas_toldo ORDER BY id DESC LIMIT 1")
            fila = cursor.fetchone()
            cursor.close()
            conexion.close()

            if fila and fila["id"] != self.ultimo_id_mostrado:
                self.ultimo_id_mostrado = fila["id"]
                self.lbl_fecha.config(text=f"Última lectura: {fila['fecha_hora']}")
                self.lbl_luz.config(text=f"Luminosidad (LDR): {fila['luz']}")
                self.lbl_lluvia.config(text=f"Sensor de Lluvia: {fila['lluvia']}")
                self.lbl_hum.config(text=f"Humedad Relativa: {fila['humedad']} %")
                self.lbl_temp.config(text=f"Temperatura: {fila['temperatura']} °C")

                if fila["estado_toldo"] == "ABIERTO":
                    self.canvas.coords(self.rect_lona, 115, 110, 305, 132)
                    self.canvas.itemconfig(self.rect_lona, fill="#16a34a")
                else:
                    self.canvas.coords(self.rect_lona, 115, 110, 305, 235)
                    color = "#2563eb" if fila["motivo_estado"] == "LLUVIA_HUMEDAD" else "#dc2626"
                    self.canvas.itemconfig(self.rect_lona, fill=color)

                self.canvas.itemconfig(
                    self.txt_estado_canvas,
                    text=f"TOLDO {fila['estado_toldo']} ({fila['motivo_estado']} - {fila['modo_operacion']})"
                )
        except Exception:
            pass

        self.root.after(1000, self.monitorear_bd)

    def graficar_historial(self):
        try:
            conexion = mysql.connector.connect(**DB_CONFIG)
            cursor = conexion.cursor(dictionary=True)
            sql = """
                SELECT fecha_hora, luz, lluvia, humedad, temperatura
                FROM lecturas_toldo
                WHERE fecha_hora BETWEEN %s AND %s
                ORDER BY fecha_hora ASC
            """
            cursor.execute(sql, (self.ent_inicio.get(), self.ent_fin.get()))
            filas = cursor.fetchall()
            cursor.close(); conexion.close()

            if not filas:
                messagebox.showwarning("Sin datos", "No hay registros en el rango indicado.")
                return

            tiempos = [f["fecha_hora"].strftime("%H:%M:%S") for f in filas]
            luz = [f["luz"] for f in filas]
            lluvia = [f["lluvia"] for f in filas]
            hum = [f["humedad"] for f in filas]
            temp = [f["temperatura"] for f in filas]

            self.ax1.clear()
            self.ax1.plot(tiempos, luz, label="Luz (LDR)", color="#eab308", marker="o")
            self.ax1.plot(tiempos, lluvia, label="Lluvia (YL-83)", color="#0284c7", marker="s")
            self.ax1.set_title("Histórico de Luz y Lluvia")
            self.ax1.legend()
            self.ax1.tick_params(axis="x", rotation=30)

            self.ax2.clear()
            self.ax2.plot(tiempos, hum, label="Humedad (%)", color="#2563eb", marker="^")
            self.ax2.plot(tiempos, temp, label="Temperatura (°C)", color="#dc2626", marker="d")
            self.ax2.set_title("Histórico de Humedad y Temperatura")
            self.ax2.legend()
            self.ax2.tick_params(axis="x", rotation=30)

            self.fig.tight_layout()
            self.canvas_plot.draw()
        except Exception as e:
            messagebox.showerror("Error SQL", f"No se pudo generar la gráfica:\n{e}")

if __name__ == "__main__":
    root = tk.Tk()
    app = AplicacionToldo(root)
    root.mainloop()