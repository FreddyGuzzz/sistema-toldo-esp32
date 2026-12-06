@echo off
setlocal enabledelayedexpansion
title Verificacion Pre-Vuelo Demo - Toldo ESP32 (ITSON)
cd /d "%~dp0"

set "CUSTOM_IP="
set "NO_PAUSE=0"
for %%A in (%*) do (
    if /I "%%~A"=="--no-pause" (
        set "NO_PAUSE=1"
    ) else (
        if "!CUSTOM_IP!"=="" set "CUSTOM_IP=%%~A"
    )
)

echo ======================================================================
echo   VERIFICACION PRE-VUELO DEMO - SISTEMA TOLDO INTELIGENTE ESP32
echo ======================================================================
echo.

echo [1/6] Entorno Python (.venv)
if exist ".venv\Scripts\python.exe" (
    echo   [OK] Python venv detectado: %CD%\.venv\Scripts\python.exe
) else (
    echo   [FALLO] No se encontro .venv\Scripts\python.exe
    goto :fin
)
echo.

echo [2/6] Servicio MySQL y base de datos domotica_toldo
powershell -NoProfile -Command "$svcs = Get-Service | Where-Object { $_.Name -match 'mysql' -or $_.DisplayName -match 'mysql' }; if ($svcs) { foreach ($s in $svcs) { Write-Host ('  [INFO] Servicio ' + $s.Name + ' : ' + $s.Status) } } else { Write-Host '  [AVISO] No se detecto servicio Windows llamado MySQL*' }"
".venv\Scripts\python.exe" -c "import recolector_tcp as rt; c=rt.obtener_conexion_db(); cur=c.cursor(); cur.execute('SELECT COUNT(*) FROM lecturas_toldo'); n=cur.fetchone()[0]; cur.execute('SELECT COUNT(*) FROM v_resumen_diario'); v=cur.fetchone()[0]; cur.close(); c.close(); print(f'  [OK] MySQL conectado (lecturas_toldo={n} filas, v_resumen_diario={v} dia(s))')" 2>nul
if errorlevel 1 (
    echo   [FALLO] No se pudo conectar a MySQL domotica_toldo.
    echo           Verifica servicio MySQL y credenciales en PC_Python\.env.local o variables MYSQL_*.
)
echo.

echo [3/6] Regla de Firewall de Windows para TCP 5000 (Telemetria ESP32)
powershell -NoProfile -Command "$found = $false; try { $pfs = Get-NetFirewallPortFilter -Protocol TCP -ErrorAction Stop | Where-Object { $_.LocalPort -contains '5000' -or $_.LocalPort -eq '5000' }; foreach ($pf in $pfs) { $r = Get-NetFirewallRule -AssociatedNetFirewallPortFilter $pf -ErrorAction SilentlyContinue | Where-Object { $_.Direction -eq 'Inbound' -and $_.Enabled -eq 'True' }; foreach ($rule in $r) { $af = $rule | Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue; $prog = if ($af -and $af.Program -and $af.Program -ne 'Any') { $af.Program } else { 'Cualquier programa' }; Write-Host ('  [INFO] Regla TCP 5000: ' + $rule.DisplayName + ' (' + $rule.Action + ' | ' + $prog + ')'); if ($rule.Action -eq 'Allow' -and ($prog -eq 'Cualquier programa' -or $prog -match 'python')) { $found = $true } } } } catch { }; if ($found) { Write-Host '  [OK] Hay regla entrante valida para TCP 5000.' } else { Write-Host '  [AVISO] No se detecto regla entrante general/Python para TCP 5000.'; Write-Host '          Ejecuta en CMD/PowerShell como Administrador:'; Write-Host '          netsh advfirewall firewall add rule name=\"Toldo ESP32 TCP 5000\" dir=in action=allow protocol=TCP localport=5000' }"
echo.

echo [4/6] Estado del puerto TCP 5000 y direccion IP local de esta PC
set "PORT5000_BUSY=0"
for /f "tokens=1,2,3,4,5" %%a in ('netstat -ano ^| findstr /R /C:":5000 .*LISTENING"') do (
    echo   [OK] Puerto TCP 5000 ESCUCHANDO ^(%%b, PID %%e^) - Recolector activo
    set "PORT5000_BUSY=1"
)
if "!PORT5000_BUSY!"=="0" (
    echo   [OK] Puerto TCP 5000 LIBRE ^(listo para ejecutar 1_iniciar_recolector_tcp.bat^)
)
".venv\Scripts\python.exe" -c "import recolector_tcp as rt; print('  [INFO] IP local recomendada (LAN/ESP32):', rt.obtener_ip_local('toldo.local')); print('  [INFO] IP local hacia SoftAP 192.168.4.1:', rt.obtener_ip_local('192.168.4.1'))"
echo.

echo [5/6] Resolucion mDNS (toldo.local)
ping -n 1 -w 1500 toldo.local >nul 2>&1
if errorlevel 1 (
    echo   [AVISO] toldo.local no respondio a ping ^(normal si ESP32 esta apagado o en SoftAP 192.168.4.1^)
) else (
    echo   [OK] toldo.local resuelve y responde a ping
)
echo.

echo [6/6] Conectividad HTTP /api/estado hacia el ESP32
".venv\Scripts\python.exe" -c "import sys, requests; targets=['http://toldo.local', 'http://192.168.4.1']; c=(sys.argv[1].strip() if sys.argv[1:] else ''); c and targets.append(c if c.startswith('http') else 'http://'+c); exec('for t in targets:\n try:\n  r=requests.get(t+\"/api/estado\", timeout=1.5)\n  if r.status_code==200:\n   d=r.json()\n   a=d.get(\"actuadores\",{}); s=d.get(\"sistema\",{})\n   print(f\"  [OK]    {t} : estado={a.get(\x27estado_toldo\x27)}, led={a.get(\x27led_color\x27)}, ip={s.get(\x27ip\x27)}, ap={s.get(\x27modo_ap\x27)}\")\n  else:\n   print(f\"  [AVISO] {t} : HTTP {r.status_code}\")\n except Exception:\n  print(f\"  [AVISO] {t} : sin respuesta\")')" "!CUSTOM_IP!"
echo.
echo   Uso con IP personalizada: 0_verificar_demo.bat 192.168.1.50
echo ======================================================================
echo   PRE-VUELO COMPLETADO
echo ======================================================================

:fin
if "!NO_PAUSE!"=="0" pause
endlocal
