$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$mpvDir = Split-Path -Parent $scriptDir
$denoExe = Join-Path $mpvDir 'deno.exe'
if (-not (Test-Path -LiteralPath $denoExe -PathType Leaf)) {
    $grandParent = Split-Path -Parent $mpvDir
    $denoExe = Join-Path $grandParent 'deno.exe'
}
$bridgeScript = Join-Path $scriptDir 'mpv-bridge.ts'

$argString = "run --allow-net --allow-run --allow-env --allow-read --allow-write `"$bridgeScript`""

Start-Process -FilePath $denoExe -ArgumentList $argString -WorkingDirectory $scriptDir -WindowStyle Hidden
