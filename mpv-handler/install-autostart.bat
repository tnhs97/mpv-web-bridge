@echo off
setlocal
set "DIR=%~dp0"
set "LAUNCHER=%DIR%start-bridge.ps1"
set "PORT=%MPV_BRIDGE_PORT%"
if not defined PORT set "PORT=47832"

echo Adding MpvLocalBridge to Windows startup (current user)...
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "MpvLocalBridge" /t REG_SZ /d "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"%LAUNCHER%\"" /f >nul

echo Starting mpv localhost bridge on 127.0.0.1:%PORT% ...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%LAUNCHER%"

powershell -NoProfile -Command "$port = if ($env:MPV_BRIDGE_PORT) { [int]$env:MPV_BRIDGE_PORT } else { 47832 }; $ok = $false; for ($i = 0; $i -lt 25; $i++) { try { $c = New-Object System.Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $port); $c.Close(); $ok = $true; break } catch { Start-Sleep -Milliseconds 200 } }; if ($ok) { Write-Host ('Bridge is running on 127.0.0.1:' + $port + '!') -ForegroundColor Green } else { Write-Host 'Bridge did not respond yet.' -ForegroundColor Yellow }"
pause
