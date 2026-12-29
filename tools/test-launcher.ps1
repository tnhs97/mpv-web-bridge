# Exercise junction startup and process isolation without changing autostart.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$deno = Join-Path $root '..\deno.exe'
if (!(Test-Path -LiteralPath $deno)) { $deno = (Get-Command deno.exe).Source }
$fixture = New-Item -ItemType Directory -Path (Join-Path $env:TEMP "mpv bridge $([guid]::NewGuid())")
$junction = Join-Path $fixture.FullName 'mpv-handler'
$previousPort = $env:MPV_BRIDGE_PORT
$socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$socket.Start()
$env:MPV_BRIDGE_PORT = [string]$socket.LocalEndpoint.Port
$socket.Stop()
$url = "http://127.0.0.1:$env:MPV_BRIDGE_PORT"
$launcher = Join-Path $junction 'start-bridge.ps1'
$other = Join-Path $fixture.FullName 'start-bridge.ps1'
$binary = Join-Path $fixture.FullName 'deno.exe'
try {
    Copy-Item -LiteralPath $deno -Destination $binary
    New-Item -ItemType Junction -Path $junction -Target (Join-Path $root 'mpv-handler') | Out-Null
    Copy-Item -LiteralPath $launcher -Destination $other
    & $launcher
    $first = Invoke-RestMethod "$url/health"
    $scriptText = Invoke-RestMethod "$url/mpv-forwarder.user.js"
    if ($scriptText -cne (Get-Content -LiteralPath "$root\userscript\mpv-forwarder.user.js" -Raw -Encoding UTF8)) {
        throw 'Junction served a different userscript'
    }
    try {
        & $other -Action Stop
        throw 'Foreign launcher did not refuse stop'
    } catch {
        if ($_.Exception.Message -notlike '*another process or installation*') { throw }
    }
    if ((Invoke-RestMethod "$url/health").pid -ne $first.pid) { throw 'Foreign stop affected bridge' }
    & $launcher -Action Restart
    if ((Invoke-RestMethod "$url/health").pid -eq $first.pid) { throw 'Restart failed' }
} finally {
    try {
        if (Test-Path -LiteralPath $launcher) { & $launcher -Action Stop }
    } finally {
        $env:MPV_BRIDGE_PORT = $previousPort
        if (Test-Path -LiteralPath $junction) { [IO.Directory]::Delete($junction) }
        Remove-Item -LiteralPath $other,$binary -ErrorAction SilentlyContinue
        [IO.Directory]::Delete($fixture.FullName)
    }
}
