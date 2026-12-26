@echo off
setlocal
echo Restarting mpv localhost bridge...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='deno.exe'\" | Where-Object { $_.CommandLine -like '*mpv-bridge.ts*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-bridge.ps1"
powershell -NoProfile -Command "$port = if ($env:MPV_BRIDGE_PORT) { [int]$env:MPV_BRIDGE_PORT } else { 47832 }; $ok = $false; for ($i = 0; $i -lt 25; $i++) { try { $c = New-Object System.Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $port); $c.Close(); $ok = $true; break } catch { Start-Sleep -Milliseconds 200 } }; if ($ok) { Write-Host ('Bridge restarted on 127.0.0.1:' + $port + '!') -ForegroundColor Green } else { Write-Host 'Bridge did not respond. Check mpv-handler\bridge.log' -ForegroundColor Red }"
pause
