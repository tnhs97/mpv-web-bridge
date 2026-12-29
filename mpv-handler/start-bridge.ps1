param([ValidateSet('Start','Stop','Restart')][string]$Action = 'Start')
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


$port = 47832
if ($env:MPV_BRIDGE_PORT) {
    if ($env:MPV_BRIDGE_PORT.Trim() -notmatch '^[0-9]+$' -or
        ![int]::TryParse($env:MPV_BRIDGE_PORT, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
        throw 'MPV_BRIDGE_PORT must be an integer from 1 to 65535.'
    }
}

function Get-BridgeDirectory([string]$Directory) {
    $item = Get-Item -LiteralPath $Directory
    if ($item.LinkType -eq 'Junction') { return [string](@($item.Target)[0]) }
    return $item.FullName
}

function Wait-BridgeHealth([System.Diagnostics.Process]$Process) {
    $url = "http://127.0.0.1:$port/health"
    for ($i = 0; $i -lt 40; $i++) {
        if ($Process.HasExited) { break }
        try {
            $status = Invoke-RestMethod -Uri $url -TimeoutSec 1 -MaximumRedirection 0
            if ($status.ok -and $status.pid -eq $Process.Id -and $status.version) {
                Write-Host "Bridge $($status.version) running at $url (PID $($Process.Id))"
                if (!$status.exists) { Write-Warning 'mpv.exe missing. Check the portable directory.' }
                return
            }
        } catch { }
        Start-Sleep -Milliseconds 250
    }
    throw "Could not verify $url for PID $($Process.Id). Check bridge.log and the port. Use Restart to upgrade a legacy bridge."
}

$reconnect = @()
# Match the listener AND the launcher entry point. Never stop another checkout.
$listener = Get-NetTCPConnection -State Listen | Where-Object {
    $_.LocalPort -eq $port -and $_.LocalAddress -eq '127.0.0.1'
}
if ($listener) {
    $proc = Get-Process -Id $listener.OwningProcess
    $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.Id)").CommandLine
    if ($proc.ProcessName -ne 'deno' -or
        $cmd -notmatch '^(?:"[^"]+"|\S+)\s+run\s+(?:--allow-[a-z-]+\s+)*"([^"]+\\mpv-bridge\.ts)"\s*$' -or
        (Get-BridgeDirectory (Split-Path -Parent $Matches[1])) -ne (Get-BridgeDirectory $scriptDir)) {
        throw "Port $port belongs to another process or installation. Left PID $($proc.Id) running."
    }
    if ($Action -eq 'Start') {
        Wait-BridgeHealth $proc
        return
    }
    if ($Action -eq 'Restart') {
        # Only regular YouTube players launched by this particular bridge.
        $reconnect = @(Get-CimInstance Win32_Process -Filter "Name='mpv.exe' AND ParentProcessId=$($proc.Id)" |
            Sort-Object CreationDate | ForEach-Object {
                if ($_.CommandLine -match '--input-ipc-server=\\\\\.\\pipe\\mpv-bridge-(yt_[a-f0-9]{8})(?=\s|"|$)') {
                    "$($Matches[1]):$($_.ProcessId)"
                }
            })
    }
    $proc.Kill()
    if (!$proc.WaitForExit(5000)) { throw 'Bridge did not exit.' }
    Write-Host "Stopped bridge PID $($proc.Id)."
}
if ($Action -eq 'Stop') { return }

$oldReconnect = $env:MPV_BRIDGE_RECONNECT
try {
    $env:MPV_BRIDGE_RECONNECT = $reconnect -join ','
    $child = Start-Process -FilePath $denoExe -ArgumentList $argString -WorkingDirectory $scriptDir -WindowStyle Hidden -PassThru
} finally {
    $env:MPV_BRIDGE_RECONNECT = $oldReconnect
}
Wait-BridgeHealth $child
