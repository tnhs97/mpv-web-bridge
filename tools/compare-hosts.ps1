# Run from the repository root on an unlocked Windows desktop.
# Compares the baseline egui executable against the consolidated GPUI native-host release build.
param(
    [string]$BaselineExe = 'mpv-handler\mpv-host.egui.bak',
    [string]$OutputDirectory = (Join-Path $env:TEMP ("mpv-ui-" + (Get-Date -Format yyyyMMdd-HHmmss)))
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $BaselineExe)) {
    throw "Baseline executable not found at $BaselineExe"
}
# Inspect the baseline without executing it. Old egui raises its window on startup.
$bytes = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $BaselineExe).Path)
if (-not [Text.Encoding]::ASCII.GetString($bytes).Contains('--background-benchmark-v1')) {
    Write-Warning 'Comparison skipped. The baseline lacks background launch support.'
    return
}
$before = $env:MPV_BENCH_HOST_DIR
$runDir = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
try {
    cargo +1.101.0 build --release --locked --manifest-path native-host/Cargo.toml
    if ($LASTEXITCODE) { throw 'GPUI build failed' }
    foreach ($hostName in 'eg','gp') {
        $exe = if ($hostName -eq 'eg') { $BaselineExe } else { 'native-host/target/release/mpv-host.exe' }
        $dir = New-Item -ItemType Directory -Path (Join-Path $runDir $hostName)
        Copy-Item -LiteralPath $exe -Destination (Join-Path $dir.FullName 'mpv-host.exe')
    }
    # Reverse the order in each successive pair to balance CDN warmup.
    foreach ($site in 'twitch','youtube') {
        foreach ($monitor in 'wide','tall') {
            $order = if (($site -eq 'twitch') -eq ($monitor -eq 'wide')) { 'eg','gp' } else { 'gp','eg' }
            foreach ($hostName in $order) {
                $env:MPV_BENCH_HOST_DIR = Join-Path $runDir $hostName
                $out = Join-Path $runDir "ui-$hostName-$site-$monitor.csv"
                python tools/scroll-benchmark.py $site $monitor $out
                if ($LASTEXITCODE -eq 77) {
                    Write-Warning 'Comparison skipped. Background wheel delivery unavailable.'
                    return
                }
                if ($LASTEXITCODE) { throw "Check incomplete trace at $out" }
            }
        }
    }
    Write-Output "Traces and screenshots in $runDir"
} finally {
    $env:MPV_BENCH_HOST_DIR = $before
}
