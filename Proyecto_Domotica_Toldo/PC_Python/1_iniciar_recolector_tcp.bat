@echo off
title Recolector TCP ESP32 -> MySQL (Puerto 5000)
cd /d "%~dp0"
echo ============================================================
echo   RECOLECTOR TCP DEL TOLDO INTELIGENTE (PUERTO 5000)
echo   Guardando lecturas del ESP32 en MySQL (domotica_toldo)
echo ============================================================
".venv\Scripts\python.exe" recolector_tcp.py
pause
