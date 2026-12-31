<#
.SYNOPSIS
  Inspect or safely clear mpv-web-bridge local emote and catalog caches.

.DESCRIPTION
  Supports:
    -Action stats  (default): Prints JSON stats for native emote disk cache,
                              catalog cache, and read-only Chatterino cache detection.
    -Action clear           : Safely clears ONLY mpv-web-bridge emote/catalog cache
                              directories. Explicitly refuses to touch any Chatterino path.

.EXAMPLE
  .\tools\emote-cache.ps1 -Action stats
  .\tools\emote-cache.ps1 -Action clear
  .\tools\emote-cache.ps1 -Action clear -EmotesOnly
#>
[CmdletBinding()]
param(
  [ValidateSet("stats", "clear")]
  [string]$Action = "stats",

  [bool]$IncludeCatalogs = $true,

  [switch]$EmotesOnly
)

$ErrorActionPreference = "Stop"

$localAppData = $env:LOCALAPPDATA
$appData = $env:APPDATA

$nativeEmoteDir = if ($env:MPV_EMOTE_CACHE_DIR) {
  $env:MPV_EMOTE_CACHE_DIR
} elseif ($localAppData) {
  Join-Path $localAppData "mpv-web-bridge\cache\emotes"
} else {
  ""
}

$catalogDir = if ($env:MPV_EMOTE_CATALOG_CACHE_DIR) {
  $env:MPV_EMOTE_CATALOG_CACHE_DIR
} elseif ($localAppData) {
  Join-Path $localAppData "mpv-web-bridge\cache\catalogs"
} else {
  ""
}

$chatterinoCandidates = @()
if ($env:MPV_CHATTERINO_CACHE_DIR) {
  $chatterinoCandidates += $env:MPV_CHATTERINO_CACHE_DIR
} else {
  $curr = $PSScriptRoot
  for ($i = 0; $i -lt 5 -and $curr; $i++) {
    $chatterinoCandidates += (Join-Path $curr "chatterino\Cache")
    $curr = Split-Path -Parent $curr
  }
  if ($appData) { $chatterinoCandidates += (Join-Path $appData "Chatterino2\Cache") }
  if ($localAppData) { $chatterinoCandidates += (Join-Path $localAppData "Chatterino2\Cache") }
}
$chatterinoCandidates = $chatterinoCandidates | Select-Object -Unique

function Get-DirStats([string]$Path) {
  if (-not $Path) {
    return [ordered]@{ path = ""; exists = $false; files = 0; bytes = 0 }
  }
  $full = [System.IO.Path]::GetFullPath($Path)
  if (-not (Test-Path -LiteralPath $full -PathType Container)) {
    return [ordered]@{ path = $full; exists = $false; files = 0; bytes = 0 }
  }
  $items = Get-ChildItem -LiteralPath $full -File -Recurse -ErrorAction SilentlyContinue
  $count = 0
  $bytes = [int64]0
  foreach ($f in $items) {
    $count++
    $bytes += $f.Length
  }
  return [ordered]@{ path = $full; exists = $true; files = $count; bytes = $bytes }
}

function Test-SafeClearTarget([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    return $false
  }
  $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
  if ($full -match '(?i)chatterino') {
    throw "Refusing to modify Chatterino cache path: $full"
  }
  $root = [System.IO.Path]::GetPathRoot($full).TrimEnd('\', '/')
  if ($full -ieq $root) {
    throw "Refusing to clear drive root: $full"
  }
  if ($env:USERPROFILE -and $full -ieq ([System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\', '/'))) {
    throw "Refusing to clear user profile root: $full"
  }
  if ($localAppData -and $full -ieq ([System.IO.Path]::GetFullPath($localAppData).TrimEnd('\', '/'))) {
    throw "Refusing to clear LOCALAPPDATA root: $full"
  }
  return $true
}

function Clear-CacheDir([string]$Path, [switch]$Catalog) {
  if (-not (Test-SafeClearTarget $Path)) {
    return [ordered]@{ path = ""; cleared = $false; removedFiles = 0; reason = "Path not configured" }
  }
  $full = [System.IO.Path]::GetFullPath($Path)
  if (-not (Test-Path -LiteralPath $full -PathType Container)) {
    return [ordered]@{ path = $full; cleared = $true; removedFiles = 0; reason = "Directory did not exist" }
  }
  # Overrides may point at a shared directory. Only remove our known files.
  if ((Get-Item -LiteralPath $full).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "Refusing to clear a linked directory: $full"
  }
  $files = if ($Catalog) {
    Get-ChildItem -LiteralPath $full -File | Where-Object {
      $_.Name -match '^(global|kick-channel-map|twitch-[0-9]+|kick-[a-z0-9_-]+)\.json$'
    }
  } else {
    Get-ChildItem -LiteralPath $full -Directory | Where-Object {
      $_.Name -match '^[0-9a-f]{2}$' -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
    } | ForEach-Object {
      Get-ChildItem -LiteralPath $_.FullName -File | Where-Object {
        $_.Name -match '^[0-9a-f]{64}\.mwb$'
      }
    }
  }
  $removed = 0
  foreach ($file in $files) {
    $filePath = [System.IO.Path]::GetFullPath($file.FullName)
    if ($filePath -match '(?i)chatterino') {
      throw "Refusing to delete file under Chatterino path: $filePath"
    }
    Remove-Item -LiteralPath $filePath -Force -ErrorAction Stop
    $removed++
  }
  return [ordered]@{ path = $full; cleared = $true; removedFiles = $removed }
}

if ($Action -eq "stats") {
  $chatterinoDetected = @()
  foreach ($cand in $chatterinoCandidates) {
    $st = Get-DirStats $cand
    if ($st.exists) {
      $chatterinoDetected += [ordered]@{
        path     = $st.path
        exists   = $true
        files    = $st.files
        bytes    = $st.bytes
        readOnly = $true
        note     = "Detected read-only; mpv-web-bridge never modifies Chatterino cache."
      }
    }
  }

  $result = [ordered]@{
    action          = "stats"
    nativeEmotes    = Get-DirStats $nativeEmoteDir
    catalogs        = Get-DirStats $catalogDir
    chatterinoCache = $chatterinoDetected
  }
  $result | ConvertTo-Json -Depth 4
  exit 0
}

if ($Action -eq "clear") {
  $shouldClearCatalogs = $IncludeCatalogs -and (-not $EmotesOnly)
  $cleared = [ordered]@{
    action       = "clear"
    nativeEmotes = Clear-CacheDir $nativeEmoteDir
    catalogs     = if ($shouldClearCatalogs) {
      Clear-CacheDir $catalogDir -Catalog
    } else {
      [ordered]@{ path = $catalogDir; cleared = $false; removedFiles = 0; reason = "Skipped (-EmotesOnly or -IncludeCatalogs:`$false)" }
    }
    chatterinoCache = [ordered]@{ touched = $false; note = "Chatterino cache is strictly read-only and never modified." }
  }
  $cleared | ConvertTo-Json -Depth 4
  exit 0
}
