@echo off
setlocal
set "DIR=%~dp0"
set "VBS=%DIR%start-bridge.vbs"

echo Adding MpvLocalBridge to Windows startup (current user)...
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "MpvLocalBridge" /t REG_SZ /d "wscript.exe //nologo \"%VBS%\"" /f >nul

echo Starting mpv localhost bridge on 127.0.0.1:47832 ...
wscript.exe //nologo "%VBS%"

timeout /t 1 /nobreak >nul
powershell -NoProfile -Command "$c = New-Object System.Net.Sockets.TcpClient; try { $c.Connect('127.0.0.1', 47832); $c.Close(); Write-Host 'Bridge is running on 127.0.0.1:47832!' -ForegroundColor Green } catch { Write-Host 'Bridge did not respond yet.' -ForegroundColor Yellow }"
pause
