@echo off
setlocal
echo Restarting mpv localhost bridge...
taskkill /F /IM deno.exe >nul 2>&1
timeout /t 1 /nobreak >nul
wscript.exe //nologo "%~dp0start-bridge.vbs"
timeout /t 1 /nobreak >nul
powershell -NoProfile -Command "try { $port = if ($env:MPV_BRIDGE_PORT) { [int]$env:MPV_BRIDGE_PORT } else { 47832 }; $c = New-Object System.Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $port); $c.Close(); Write-Host ('Bridge restarted on 127.0.0.1:' + $port + '!') -ForegroundColor Green } catch { Write-Host 'Bridge did not respond. Check mpv-handler\bridge.log' -ForegroundColor Red }"
pause
