import json
import os
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from urllib.parse import urlparse
import mysql.connector
from mysql.connector import pooling

HOST_TCP = "0.0.0.0"
PUERTO_TCP = 5000
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SPOOL_PATH = os.path.join(BASE_DIR, "cola_pendiente_tcp.jsonl")
SPOOL_BAD_PATH = os.path.join(BASE_DIR, "cola_pendiente_tcp.bad.jsonl")
SPOOL_MAX_LINES = 5000
MAX_HIST_AGE_SECONDS = 86400  # 24 horas para paquetes historicos validos

SPOOL_LOCK = threading.Lock()
SPOOL_DRAIN_LOCK = threading.Lock()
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
    """Detecta subredes tipicas de adaptadores virtuales WSL/Hyper-V/Docker en Windows."""
    if not ip:
        return False
    partes = ip.split(".")
    if len(partes) != 4:
        return False
    try:
        a, b = int(partes[0]), int(partes[1])
    except ValueError:
        return False
    # WSL2 / Hyper-V Default Switch suele asignar 172.17.x.x - 172.31.x.x
    if a == 172 and 17 <= b <= 31:
        return True
    return False


def obtener_ip_local(host_objetivo=None):
    """
    Obtiene la IPv4 local en la interfaz que realmente alcanza al ESP32.
    Prioridad:
      1) Socket UDP hacia host_objetivo (puerto 80) si se proporciona y resuelve.
      2) Socket UDP hacia 192.168.4.1 (SoftAP ESP32 / ruta por defecto).
      3) Socket UDP hacia 8.8.8.8 (salida LAN/Wi-Fi).
      4) Fallback filtrado por gethostbyname_ex evitando adaptadores virtuales WSL/Hyper-V.
    """
    destinos = []
    host = _extraer_host(host_objetivo)
    if host:
        try:
            infos = socket.getaddrinfo(host, 80, socket.AF_INET, socket.SOCK_DGRAM)
            if infos:
                destinos.append(infos[0][4][0])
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
                # Si el destino fue el ESP32 explicito o SoftAP 192.168.4.x, confiar directamente
                if destino == (destinos[0] if host else None) or ip.startswith("192.168.4."):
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


def normalizar_fecha_hora(raw_ts, ahora=None):
    """
    Normaliza la marca de tiempo del paquete TCP.
    Acepta timestamps historicos validos de hasta 24 h (86400 s) en el pasado
    y hasta 60 s de desfase futuro; rechaza 'SIN_NTP' o fechas invalidas.
    """
    ref = ahora if isinstance(ahora, datetime) else datetime.now()
    if raw_ts is not None:
        texto = str(raw_ts).strip()
        if texto and texto.upper() != "SIN_NTP":
            try:
                dt = datetime.strptime(texto, "%Y-%m-%d %H:%M:%S")
                edad_seg = (ref - dt).total_seconds()
                if -60 <= edad_seg <= MAX_HIST_AGE_SECONDS:
                    return dt.strftime("%Y-%m-%d %H:%M:%S")
            except ValueError:
                pass
    return ref.strftime("%Y-%m-%d %H:%M:%S")


def obtener_conexion_db():
    global DB_POOL
    if DB_POOL is None:
        with DB_POOL_LOCK:
            if DB_POOL is None:
                DB_POOL = pooling.MySQLConnectionPool(
                    pool_name="toldo_tcp_pool",
                    pool_size=6,
                    pool_reset_session=True,
                    **DB_CONFIG,
                )
    return DB_POOL.get_connection()


def validar_y_normalizar_paquete(datos):
    if not isinstance(datos, dict):
        raise ValueError("El paquete JSON debe ser un objeto.")
    luz = max(0, min(4095, int(round(float(datos["luz"])))))
    lluvia = max(0, min(4095, int(round(float(datos["lluvia"])))))
    humedad = round(max(0.0, min(100.0, float(datos["humedad"]))), 1)
    temperatura = round(max(-10.0, min(70.0, float(datos["temperatura"]))), 1)

    estado = str(datos.get("estado_toldo", "CERRADO")).strip().upper()[:20]
    if estado not in {"ABIERTO", "CERRADO", "ABRIENDO", "CERRANDO", "FRENANDO", "PARO_EMERGENCIA"}:
        estado = "CERRADO"
    motivo = str(datos.get("motivo_estado", "SIN_MOTIVO")).strip().upper()[:30]
    modo = str(datos.get("modo_operacion", "AUTO")).strip().upper()[:15]
    if modo not in {"AUTO", "MANUAL", "PARO"}:
        modo = "AUTO"

    return {
        "fecha_hora": normalizar_fecha_hora(datos.get("fecha_hora")),
        "luz": luz,
        "lluvia": lluvia,
        "humedad": humedad,
        "temperatura": temperatura,
        "estado_toldo": estado,
        "motivo_estado": motivo,
        "modo_operacion": modo,
    }


def insertar_en_mysql(reg):
    conexion = None
    cursor = None
    try:
        conexion = obtener_conexion_db()
        cursor = conexion.cursor()
        sql = """
            INSERT INTO lecturas_toldo
            (fecha_hora, luz, lluvia, humedad, temperatura, estado_toldo, motivo_estado, modo_operacion)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        """
        valores = (
            reg["fecha_hora"],
            reg["luz"],
            reg["lluvia"],
            reg["humedad"],
            reg["temperatura"],
            reg["estado_toldo"],
            reg["motivo_estado"],
            reg["modo_operacion"],
        )
        cursor.execute(sql, valores)
        conexion.commit()
    finally:
        if cursor is not None:
            cursor.close()
        if conexion is not None:
            conexion.close()


def _reemplazo_atomico_spool(lineas_restantes):
    """
    Reescribe SPOOL_PATH de forma atomica (archivo.tmp + fsync + os.replace)
    con reintentos cortos para tolerar bloqueos transitorios en Windows.
    Debe invocarse manteniendo SPOOL_LOCK.
    """
    if lineas_restantes:
        if len(lineas_restantes) > SPOOL_MAX_LINES:
            lineas_restantes = lineas_restantes[-SPOOL_MAX_LINES:]
        tmp_path = f"{SPOOL_PATH}.{os.getpid()}.{threading.get_ident()}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            f.write("\n".join(lineas_restantes) + "\n")
            f.flush()
            os.fsync(f.fileno())
        ultimo_err = None
        for intento in range(6):
            try:
                os.replace(tmp_path, SPOOL_PATH)
                return True
            except PermissionError as exc:
                ultimo_err = exc
                time.sleep(0.03 * (intento + 1))
        # Si Windows mantuvo bloqueado el archivo destino, evitar dejar .tmp huerfano
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        if ultimo_err is not None:
            raise ultimo_err
        return False

    # No quedan lineas pendientes: eliminar archivo de spool
    for intento in range(6):
        try:
            if os.path.exists(SPOOL_PATH):
                os.remove(SPOOL_PATH)
            return True
        except PermissionError:
            time.sleep(0.03 * (intento + 1))
        except FileNotFoundError:
            return True
    # Fallback seguro si un lector externo bloquea unlink: truncar para evitar duplicados
    try:
        with open(SPOOL_PATH, "w", encoding="utf-8") as f:
            f.truncate(0)
            f.flush()
            os.fsync(f.fileno())
        return True
    except OSError:
        return False


def _enviar_a_bad_spool(lineas_corruptas):
    """Mueve lineas corruptas (poison pills) a cola_pendiente_tcp.bad.jsonl. Requiere SPOOL_LOCK."""
    if not lineas_corruptas:
        return
    try:
        with open(SPOOL_BAD_PATH, "a", encoding="utf-8") as f:
            for ln in lineas_corruptas:
                f.write(ln + "\n")
            f.flush()
            os.fsync(f.fileno())
    except OSError:
        pass


def guardar_en_spool(reg):
    linea = json.dumps(reg, ensure_ascii=False)
    with SPOOL_LOCK:
        try:
            lineas_existentes = []
            if os.path.isfile(SPOOL_PATH):
                with open(SPOOL_PATH, "r", encoding="utf-8") as f:
                    lineas_existentes = [ln.strip() for ln in f if ln.strip()]
            # Solo recortar por tope cuando no hay drenaje en curso para no desplazar indices
            if len(lineas_existentes) >= SPOOL_MAX_LINES and not SPOOL_DRAIN_LOCK.locked():
                lineas_existentes.append(linea)
                _reemplazo_atomico_spool(lineas_existentes[-SPOOL_MAX_LINES:])
            else:
                with open(SPOOL_PATH, "a", encoding="utf-8") as f:
                    f.write(linea + "\n")
                    f.flush()
        except OSError as exc:
            print(f"[AVISO SPOOL] No se pudo escribir en cola local: {exc}")


def vaciar_spool_pendiente():
    """
    Drena cola_pendiente_tcp.jsonl en orden cronologico SIN mantener SPOOL_LOCK
    durante las llamadas de red a MySQL.
    - Errores de JSON/esquema se mueven a cola_pendiente_tcp.bad.jsonl (anti poison-pill).
    - Errores de MySQL detienen el drenaje conservando el remanente intacto.
    - Reescribe el remanente de forma atomica preservando nuevas lineas concurrentes.
    Retorna True si el spool quedo limpio (o no existia), False si fallo MySQL.
    """
    with SPOOL_DRAIN_LOCK:
        with SPOOL_LOCK:
            if not os.path.isfile(SPOOL_PATH):
                return True
            try:
                with open(SPOOL_PATH, "r", encoding="utf-8") as f:
                    lineas_snapshot = [ln.strip() for ln in f if ln.strip()]
            except OSError:
                return False

            if not lineas_snapshot:
                _reemplazo_atomico_spool([])
                return True

        total_snapshot = len(lineas_snapshot)
        insertadas = 0
        corruptas = []
        fallo_mysql_idx = None

        # Fase de red a MySQL FUERA de SPOOL_LOCK
        for idx, ln in enumerate(lineas_snapshot):
            try:
                obj = json.loads(ln)
                reg = validar_y_normalizar_paquete(obj)
            except (json.JSONDecodeError, ValueError, KeyError, TypeError):
                corruptas.append(ln)
                continue

            try:
                insertar_en_mysql(reg)
                insertadas += 1
            except Exception:
                fallo_mysql_idx = idx
                break

        remanente_snapshot = (
            lineas_snapshot[fallo_mysql_idx:] if fallo_mysql_idx is not None else []
        )

        # Fase atomica de cierre bajo SPOOL_LOCK
        with SPOOL_LOCK:
            if corruptas:
                _enviar_a_bad_spool(corruptas)

            nuevas_concurrentes = []
            try:
                if os.path.isfile(SPOOL_PATH):
                    with open(SPOOL_PATH, "r", encoding="utf-8") as f:
                        actuales = [ln.strip() for ln in f if ln.strip()]
                    if len(actuales) > total_snapshot:
                        nuevas_concurrentes = actuales[total_snapshot:]
            except OSError:
                pass

            remanentes_finales = remanente_snapshot + nuevas_concurrentes
            try:
                _reemplazo_atomico_spool(remanentes_finales)
            except OSError as exc:
                print(f"[AVISO SPOOL] No se pudo actualizar spool tras drenaje: {exc}")
                return False

        if corruptas:
            print(
                f"[RECOLECTOR TCP] {len(corruptas)} linea(s) corrupta(s) aisladas en "
                f"{os.path.basename(SPOOL_BAD_PATH)}."
            )
        if insertadas > 0:
            pend = len(remanentes_finales)
            extra = f" ({pend} pendientes)" if pend else ""
            print(
                f"[RECOLECTOR TCP] Respaldo local recuperado en MySQL: "
                f"{insertadas} registro(s){extra}."
            )

        return fallo_mysql_idx is None


def guardar_lectura(datos):
    """
    Valida el paquete, drena primero cualquier spool pendiente para preservar
    el orden cronologico y luego inserta el paquete nuevo en MySQL.
    """
    reg = validar_y_normalizar_paquete(datos)
    spool_ok = vaciar_spool_pendiente()
    if not spool_ok:
        guardar_en_spool(reg)
        print("[AVISO BD] MySQL no disponible durante recuperacion de spool; lectura encolada localmente.")
        return reg, False

    try:
        insertar_en_mysql(reg)
        return reg, True
    except Exception as exc:
        guardar_en_spool(reg)
        print(f"[AVISO BD] MySQL no disponible ({exc}); lectura respaldada en cola local.")
        return reg, False


def atender_cliente(conn, addr):
    try:
        conn.settimeout(3.0)
        fragmentos = []
        while True:
            chunk = conn.recv(1024)
            if not chunk:
                break
            fragmentos.append(chunk)
            if b"\n" in chunk or sum(len(c) for c in fragmentos) >= 4096:
                break
        mensaje = b"".join(fragmentos).decode("utf-8", errors="ignore").strip()
        if mensaje:
            for linea in mensaje.splitlines():
                linea = linea.strip()
                if not linea:
                    continue
                datos = json.loads(linea)
                reg, ok_bd = guardar_lectura(datos)
                destino = "MySQL" if ok_bd else "Cola local"
                print(
                    f"[{reg['fecha_hora']}] {destino} -> Toldo: {reg['estado_toldo']} "
                    f"| Luz: {reg['luz']} | Lluvia: {reg['lluvia']} | Hum: {reg['humedad']}% | Temp: {reg['temperatura']} C"
                )
    except Exception as e:
        print(f"[ERROR] No se pudo procesar paquete de {addr}: {e}")
    finally:
        try:
            conn.close()
        except OSError:
            pass


def iniciar_servidor():
    ip_pc = obtener_ip_local()
    # Intentar recuperar cualquier spool previo al arrancar
    vaciar_spool_pendiente()

    servidor = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    servidor.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    servidor.bind((HOST_TCP, PUERTO_TCP))
    servidor.listen(10)
    print(f"[RECOLECTOR TCP] IP actual de esta PC: {ip_pc}")
    print(f"[RECOLECTOR TCP] Escuchando conexiones del ESP32 en puerto {PUERTO_TCP} (multihilo + pool MySQL)...")

    with ThreadPoolExecutor(max_workers=6) as pool:
        while True:
            conn, addr = servidor.accept()
            pool.submit(atender_cliente, conn, addr)


if __name__ == "__main__":
    iniciar_servidor()
