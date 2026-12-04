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
    -- 'ABIERTO' o 'CERRADO'
    motivo_estado VARCHAR(30) NOT NULL,
    -- 'LUZ', 'OSCURIDAD', 'LLUVIA_HUMEDAD', 'MANUAL'
    modo_operacion VARCHAR(15) NOT NULL -- 'AUTO' o 'MANUAL'
);

CREATE TABLE IF NOT EXISTS configuracion_historial (
    id INT AUTO_INCREMENT PRIMARY KEY,
    fecha_cambio DATETIME DEFAULT CURRENT_TIMESTAMP,
    umbral_luz INT NOT NULL,
    umbral_lluvia INT NOT NULL,
    umbral_humedad FLOAT NOT NULL,
    duracion_recorrido INT NOT NULL
);