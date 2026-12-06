CREATE DATABASE IF NOT EXISTS domotica_toldo CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

USE domotica_toldo;

CREATE TABLE IF NOT EXISTS lecturas_toldo (
    id INT AUTO_INCREMENT PRIMARY KEY,
    fecha_hora DATETIME NOT NULL,
    luz INT NOT NULL,
    lluvia INT NOT NULL,
    humedad FLOAT NOT NULL,
    temperatura FLOAT NOT NULL,
    estado_toldo VARCHAR(20) NOT NULL,
    -- 'ABIERTO', 'CERRADO', 'ABRIENDO', 'CERRANDO', 'FRENANDO', 'PARO_EMERGENCIA'
    motivo_estado VARCHAR(30) NOT NULL,
    -- 'LUZ', 'OSCURIDAD', 'LLUVIA_HUMEDAD', 'CALOR_SOLAR', 'MANUAL', 'PARO_EMERGENCIA'
    modo_operacion VARCHAR(15) NOT NULL,
    -- 'AUTO', 'MANUAL', 'PARO'
    INDEX idx_lecturas_fecha (fecha_hora),
    INDEX idx_lecturas_estado_fecha (estado_toldo, fecha_hora)
);

CREATE TABLE IF NOT EXISTS configuracion_historial (
    id INT AUTO_INCREMENT PRIMARY KEY,
    fecha_cambio DATETIME DEFAULT CURRENT_TIMESTAMP,
    umbral_luz INT NOT NULL,
    umbral_lluvia INT NOT NULL,
    umbral_humedad FLOAT NOT NULL,
    umbral_temp DECIMAL(4,1) NULL,
    duracion_recorrido INT NOT NULL,
    perfil_auto VARCHAR(20) NULL,
    origen VARCHAR(20) DEFAULT 'PC_PYTHON'
);

-- Migracion idempotente segura para bases existentes (sin tocar filas ni datos)
SET @col_temp := (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'configuracion_historial'
      AND COLUMN_NAME = 'umbral_temp'
);
SET @sql_temp := IF(
    @col_temp = 0,
    'ALTER TABLE configuracion_historial ADD COLUMN umbral_temp DECIMAL(4,1) NULL AFTER umbral_humedad',
    'SELECT 1'
);
PREPARE stmt_temp FROM @sql_temp;
EXECUTE stmt_temp;
DEALLOCATE PREPARE stmt_temp;

SET @col_perfil := (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'configuracion_historial'
      AND COLUMN_NAME = 'perfil_auto'
);
SET @sql_perfil := IF(
    @col_perfil = 0,
    'ALTER TABLE configuracion_historial ADD COLUMN perfil_auto VARCHAR(20) NULL AFTER duracion_recorrido',
    'SELECT 1'
);
PREPARE stmt_perfil FROM @sql_perfil;
EXECUTE stmt_perfil;
DEALLOCATE PREPARE stmt_perfil;

SET @col_origen := (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'configuracion_historial'
      AND COLUMN_NAME = 'origen'
);
SET @sql_origen := IF(
    @col_origen = 0,
    "ALTER TABLE configuracion_historial ADD COLUMN origen VARCHAR(20) DEFAULT 'PC_PYTHON' AFTER perfil_auto",
    'SELECT 1'
);
PREPARE stmt_origen FROM @sql_origen;
EXECUTE stmt_origen;
DEALLOCATE PREPARE stmt_origen;

CREATE OR REPLACE VIEW v_resumen_diario AS
SELECT
    DATE(fecha_hora) AS dia,
    COUNT(*) AS total_lecturas,
    SUM(CASE WHEN estado_toldo = 'CERRADO' THEN 1 ELSE 0 END) AS lecturas_protegido,
    SUM(CASE WHEN motivo_estado = 'LLUVIA_HUMEDAD' THEN 1 ELSE 0 END) AS lecturas_lluvia_hum,
    SUM(CASE WHEN motivo_estado = 'CALOR_SOLAR' THEN 1 ELSE 0 END) AS alertas_calor_solar,
    ROUND(
        SUM(CASE WHEN estado_toldo = 'CERRADO' AND dt_seg > 0 AND dt_seg <= 60 THEN dt_seg ELSE 0 END) / 60.0,
        1
    ) AS min_extendido,
    ROUND(
        SUM(CASE WHEN motivo_estado = 'LLUVIA_HUMEDAD' AND dt_seg > 0 AND dt_seg <= 60 THEN dt_seg ELSE 0 END) / 60.0,
        1
    ) AS min_lluvia,
    ROUND(
        SUM(CASE WHEN dt_seg > 0 AND dt_seg <= 60 THEN dt_seg ELSE 0 END) / 60.0,
        1
    ) AS min_activos,
    ROUND(AVG(temperatura), 1) AS temp_prom,
    ROUND(AVG(humedad), 1) AS hum_prom,
    ROUND(AVG(luz), 0) AS luz_prom
FROM (
    SELECT
        fecha_hora,
        luz,
        lluvia,
        humedad,
        temperatura,
        estado_toldo,
        motivo_estado,
        TIMESTAMPDIFF(
            SECOND,
            fecha_hora,
            LEAD(fecha_hora) OVER (ORDER BY fecha_hora, id)
        ) AS dt_seg
    FROM lecturas_toldo
) AS lecturas_con_dt
GROUP BY DATE(fecha_hora);
