import os
import socket
import json
from datetime import datetime
import mysql.connector

HOST_TCP = "0.0.0.0"
PUERTO_TCP = 5000


def obtener_ip_local():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def normalizar_fecha_hora(raw_ts):
    ahora = datetime.now()
    if raw_ts:
        try:
            dt = datetime.strptime(str(raw_ts).strip(), "%Y-%m-%d %H:%M:%S")
            # Si el ESP32 aun no sincronizo NTP (fecha vieja o desfase > 10 min), usar hora real de la PC
            if abs((ahora - dt).total_seconds()) <= 600:
                return dt.strftime("%Y-%m-%d %H:%M:%S")
        except ValueError:
            pass
    return ahora.strftime("%Y-%m-%d %H:%M:%S")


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

def guardar_lectura(datos):
    fecha_valida = normalizar_fecha_hora(datos.get("fecha_hora"))
    datos["fecha_hora"] = fecha_valida
    conexion = mysql.connector.connect(**DB_CONFIG)
    cursor = conexion.cursor()
    sql = """
        INSERT INTO lecturas_toldo
        (fecha_hora, luz, lluvia, humedad, temperatura, estado_toldo, motivo_estado, modo_operacion)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
    """
    valores = (
        fecha_valida,
        datos["luz"],
        datos["lluvia"],
        datos["humedad"],
        datos["temperatura"],
        datos["estado_toldo"],
        datos["motivo_estado"],
        datos["modo_operacion"]
    )
    cursor.execute(sql, valores)
    conexion.commit()
    cursor.close()
    conexion.close()

def iniciar_servidor():
    ip_pc = obtener_ip_local()
    servidor = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    servidor.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    servidor.bind((HOST_TCP, PUERTO_TCP))
    servidor.listen(5)
    print(f"[RECOLECTOR TCP] IP actual de esta PC: {ip_pc}")
    print(f"[RECOLECTOR TCP] Escuchando conexiones del ESP32 en puerto {PUERTO_TCP}...")

    while True:
        conn, addr = servidor.accept()
        try:
            mensaje = conn.recv(1024).decode("utf-8").strip()
            if mensaje:
                datos = json.loads(mensaje)
                guardar_lectura(datos)
                print(f"[{datos['fecha_hora']}] Guardado -> Toldo: {datos['estado_toldo']} | Luz: {datos['luz']} | Lluvia: {datos['lluvia']} | Hum: {datos['humedad']}%")
        except Exception as e:
            print(f"[ERROR] No se pudo procesar paquete de {addr}: {e}")
        finally:
            conn.close()

if __name__ == "__main__":
    iniciar_servidor()