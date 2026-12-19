# mpv-web-bridge

Lightweight Windows companion setup for streaming YouTube, Twitch, and embedded web video players directly in portable **mpv** with **yt-dlp**, **Deno**, and **Streamlink**—without browser protocol popups.

## What's Included

- `portable_config/mpv.conf` — Hardware decoding, `force-window=immediate`, 1080p stream cap, and network cache defaults.
- `portable_config/scripts/streamlink-hook.lua` — Routes Twitch live channel URLs opened directly in `mpv` to Streamlink (`--twitch-low-latency`), falling back to `yt-dlp` for VODs/clips.
- `mpv-handler/mpv-bridge.ts` — Localhost HTTP bridge (`127.0.0.1:47832`) powered by the bundled `deno.exe`. Accepts `POST /play` from the userscript and spawns `mpv.exe` (or `streamlink`) with `--referrer` and `--user-agent`.
- `mpv-handler/start-bridge.vbs` — Runs the Deno bridge silently in the background.
- `mpv-handler/install-autostart.bat` / `uninstall-autostart.bat` — Registers or removes the current-user startup entry (`HKCU\...\Run`, no Administrator rights required).
- `userscript/mpv-forwarder.user.js` — Tampermonkey / Violentmonkey userscript with an IDM-style player-anchored pill, launch spinner, `Alt+M` hotkey (hovered link or current page), and cross-origin iframe `.m3u8`/`.mpd`/`.mp4` stream sniffer.

## Prerequisites

- Portable Windows `mpv` build containing `mpv.exe`, `yt-dlp.exe`, `deno.exe`, and `ffmpeg.exe` in the same folder.
- *(Optional)* **Streamlink** (`winget install Streamlink.Streamlink`) for low-latency Twitch livestreams.
- **Tampermonkey** or **Violentmonkey** in your browser.

## Setup

1. Copy `portable_config/` and `mpv-handler/` into your portable `mpv` folder (next to `mpv.exe` and `deno.exe`).
2. Run `mpv-handler\install-autostart.bat` (or `start-bridge.vbs` for manual start).
3. Install `userscript/mpv-forwarder.user.js` in Tampermonkey or Violentmonkey (via raw GitHub URL for automatic updates).
4. On the first click, allow `@connect 127.0.0.1` in your userscript manager.

## Usage

- **YouTube / Twitch:** Click the player-anchored **▶ mpv** pill or press `Alt+M`.
- **Any link on any page:** Hover a link and press `Alt+M`.
- **Embedded iframe players:** Click Play inside the player so the stream loads; once detected, click **▶ mpv (HLS)** / **▶ mpv (MP4)** or press `Alt+M`.
