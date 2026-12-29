@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-bridge.ps1" -Action Restart
if errorlevel 1 (
    pause
    exit /b 1
)
