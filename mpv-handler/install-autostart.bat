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

if errorlevel 1 (
    pause
    exit /b 1
)
pause
