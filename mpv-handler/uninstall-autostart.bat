@echo off
setlocal
echo Removing MpvLocalBridge from Windows startup...
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "MpvLocalBridge" /f >nul 2>&1
echo Run stop-bridge.bat to stop the current instance.
pause
