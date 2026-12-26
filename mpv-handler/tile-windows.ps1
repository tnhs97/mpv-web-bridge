param(
    [int]$MpvPid = 0,
    [int]$ChatPid = 0,
    [string]$ChatProcName = 'chatterino',
    [string]$ChatTitle = '',
    [int]$ChatWidthPct = 22,
    [long]$MinMpvStartUtcMs = 0,
    [long]$MinChatStartUtcMs = 0
)

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class WinTile {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("dwmapi.dll")]
    public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

    [DllImport("dwmapi.dll")]
    public static extern int DwmSetWindowAttribute(IntPtr hwnd, int dwAttribute, ref int pvAttribute, int cbAttribute);

    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_SHOWWINDOW = 0x0040;
    public const uint WM_CLOSE = 0x0010;
    public const int SW_RESTORE = 9;
    public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    public const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
}
"@

# Enable Per-Monitor DPI Awareness v2 so coordinates match physical pixels cleanly
[WinTile]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null

# Tile on whichever monitor currently holds the active browser window
$fg = [WinTile]::GetForegroundWindow()
$screen = if ($fg -ne [IntPtr]::Zero) {
    [System.Windows.Forms.Screen]::FromHandle($fg)
} else {
    [System.Windows.Forms.Screen]::PrimaryScreen
}
$wa = $screen.WorkingArea

$chatW = [Math]::Max(340, [Math]::Min(460, [int]([Math]::Round($wa.Width * $ChatWidthPct / 100.0))))
$mpvW = $wa.Width - $chatW

function Find-WindowProcess {
    param(
        [int]$TargetPid,
        [string]$ProcName,
        [string]$TitleHint = '',
        [long]$MinStartUtcMs = 0
    )

    if ($TargetPid -gt 0) {
        $p = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
        if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero -and [WinTile]::IsWindowVisible($p.MainWindowHandle)) {
            if (-not $TitleHint -or $p.MainWindowTitle -like "*$TitleHint*") {
                return $p
            }
        }
    }

    $procs = Get-Process -Name $ProcName -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and [WinTile]::IsWindowVisible($_.MainWindowHandle) }

    if ($MinStartUtcMs -gt 0) {
        $minStartUtc = [DateTimeOffset]::FromUnixTimeMilliseconds($MinStartUtcMs).UtcDateTime
        $procs = $procs | Where-Object {
            try { $_.StartTime.ToUniversalTime() -ge $minStartUtc } catch { $false }
        }
    }

    if ($TitleHint) {
        $matched = $procs | Where-Object { $_.MainWindowTitle -like "*$TitleHint*" } | Sort-Object StartTime -Descending
        if ($matched) {
            return ($matched | Select-Object -First 1)
        }
        return $null
    }

    $candidates = $procs | Sort-Object StartTime -Descending
    if ($candidates) {
        return ($candidates | Select-Object -First 1)
    }
    return $null
}

function Place-WindowFlush {
    param([IntPtr]$Hwnd, [int]$X, [int]$Y, [int]$W, [int]$H, [switch]$DarkTitleBar)

    [WinTile]::ShowWindow($Hwnd, [WinTile]::SW_RESTORE) | Out-Null
    if ($DarkTitleBar) {
        $dark = 1
        [WinTile]::DwmSetWindowAttribute($Hwnd, [WinTile]::DWMWA_USE_IMMERSIVE_DARK_MODE, [ref]$dark, 4) | Out-Null
    }

    # Compensate for Windows 10/11 invisible DWM border shadows so panes sit flush
    $winRect = New-Object WinTile+RECT
    $frameRect = New-Object WinTile+RECT
    $leftPad = 0; $topPad = 0; $rightPad = 0; $bottomPad = 0

    if ([WinTile]::GetWindowRect($Hwnd, [ref]$winRect) -and
        [WinTile]::DwmGetWindowAttribute($Hwnd, [WinTile]::DWMWA_EXTENDED_FRAME_BOUNDS, [ref]$frameRect, [Runtime.InteropServices.Marshal]::SizeOf($frameRect)) -eq 0) {
        $leftPad   = $frameRect.Left   - $winRect.Left
        $topPad    = $frameRect.Top    - $winRect.Top
        $rightPad  = $winRect.Right    - $frameRect.Right
        $bottomPad = $winRect.Bottom   - $frameRect.Bottom
    }

    $adjX = $X - $leftPad
    $adjY = $Y - $topPad
    $adjW = $W + $leftPad + $rightPad
    $adjH = $H + $topPad + $bottomPad

    $flags = [WinTile]::SWP_SHOWWINDOW
    [WinTile]::SetWindowPos($Hwnd, [WinTile]::HWND_TOPMOST, $adjX, $adjY, $adjW, $adjH, $flags) | Out-Null
    [WinTile]::SetWindowPos($Hwnd, [WinTile]::HWND_NOTOPMOST, $adjX, $adjY, $adjW, $adjH, $flags -bor [WinTile]::SWP_NOACTIVATE) | Out-Null
}

$mpvHwnd = [IntPtr]::Zero
$chatHwnd = [IntPtr]::Zero
$chatWasPreExisting = $false
$mpvDone = $false
$chatDone = $false
$waitSeconds = if ($MpvPid -eq 0 -and $MinMpvStartUtcMs -gt 0) { 15 } else { 10 }
$deadline = [DateTime]::UtcNow.AddSeconds($waitSeconds)

while ((-not $mpvDone -or -not $chatDone) -and [DateTime]::UtcNow -lt $deadline) {
    if (-not $mpvDone) {
        $mpvProc = Find-WindowProcess -TargetPid $MpvPid -ProcName 'mpv' -MinStartUtcMs $MinMpvStartUtcMs
        if ($mpvProc -and $mpvProc.MainWindowHandle -ne [IntPtr]::Zero) {
            $mpvHwnd = $mpvProc.MainWindowHandle
            Place-WindowFlush -Hwnd $mpvHwnd -X $wa.Left -Y $wa.Top -W $mpvW -H $wa.Height
            $mpvDone = $true
        }
    }
    if (-not $chatDone) {
        $chatProc = Find-WindowProcess -TargetPid $ChatPid -ProcName $ChatProcName -TitleHint $ChatTitle
        if ($chatProc -and $chatProc.MainWindowHandle -ne [IntPtr]::Zero) {
            $chatHwnd = $chatProc.MainWindowHandle
            if ($ChatProcName -eq 'chatterino' -and $MinChatStartUtcMs -gt 0) {
                try {
                    $minChatUtc = [DateTimeOffset]::FromUnixTimeMilliseconds($MinChatStartUtcMs).UtcDateTime
                    if ($chatProc.StartTime.ToUniversalTime() -lt $minChatUtc) {
                        $chatWasPreExisting = $true
                    }
                } catch {}
            }
            Place-WindowFlush -Hwnd $chatHwnd -X ($wa.Left + $mpvW) -Y $wa.Top -W $chatW -H $wa.Height -DarkTitleBar:($ChatProcName -eq 'msedge')
            $chatDone = $true
        }
    }
    if (-not $mpvDone -or -not $chatDone) {
        Start-Sleep -Milliseconds 100
    }
}

# Stay alive silently and close the paired comment/chat window when mpv exits
# (unless Chatterino was already running before this launch and may hold other tabs)
if ($mpvHwnd -ne [IntPtr]::Zero -and $chatHwnd -ne [IntPtr]::Zero -and -not $chatWasPreExisting) {
    while ([WinTile]::IsWindow($chatHwnd)) {
        if (-not [WinTile]::IsWindow($mpvHwnd)) {
            [WinTile]::PostMessage($chatHwnd, [WinTile]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
            break
        }
        Start-Sleep -Milliseconds 400
    }
}
