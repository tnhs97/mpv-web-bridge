$ErrorActionPreference = 'Stop'
$manifest = Join-Path $PSScriptRoot 'Cargo.toml'
cargo +1.101.0 build --release --locked --manifest-path $manifest
if ($LASTEXITCODE -ne 0) { throw 'Host build failed' }
$dest = Join-Path (Split-Path -Parent $PSScriptRoot) 'mpv-handler\mpv-host.exe'
$backup = Join-Path (Split-Path -Parent $PSScriptRoot) 'mpv-handler\mpv-host.egui.bak'
if ((Test-Path -LiteralPath $dest) -and -not (Test-Path -LiteralPath $backup)) {
    Copy-Item -LiteralPath $dest -Destination $backup -Force
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'target\release\mpv-host.exe') -Destination $dest -Force
Write-Host "Installed $dest"
