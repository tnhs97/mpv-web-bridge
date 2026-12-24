# mpv-web-bridge

Lightweight Windows companion setup for streaming YouTube, Twitch, Kick, 15+ native sites, and embedded web video players directly in portable **mpv** with **yt-dlp**, **Deno**, optional **Streamlink**, and optional side-by-side **Chatterino 7TV** chat—without browser protocol popups.

## What's Included

- `portable_config/mpv.conf` — Hardware decoding, `force-window=immediate`, 1080p stream cap, network cache defaults, and `include=~~/mpv.local.conf` for gitignored machine-specific overrides.
- `portable_config/scripts/streamlink-hook.lua` — Routes Twitch live channel URLs opened directly in `mpv` to Streamlink (`--twitch-low-latency`), falling back to `yt-dlp` for VODs and clips.
- `portable_config/scripts/bring-to-front.lua` — One-shot bring-to-front helper so bridge-launched `mpv` windows appear above the browser without staying permanently always-on-top.
- `mpv-handler/mpv-bridge.ts` — Localhost HTTP bridge (`127.0.0.1:47832`) powered by the bundled `deno.exe`. Accepts `POST /play` from the userscript, spawns `mpv.exe` (or `streamlink` for Twitch/Kick), transparently proxies disguised HLS streams (stripping fake BMP/PNG/GIF/JPEG headers prepended before MPEG-TS `0x47` sync bytes), and auto-launches Chatterino7 on Twitch live streams.
- `mpv-handler/tile-windows.ps1` — Per-Monitor DPI-aware helper that tiles `mpv` (left) and Chatterino7 (right) flush side-by-side on whichever monitor the browser is on.
- `mpv-handler/start-bridge.vbs` / `restart-bridge.bat` — Runs or restarts the Deno bridge silently in the background.
- `mpv-handler/install-autostart.bat` / `uninstall-autostart.bat` — Registers or removes the current-user startup entry (`HKCU\...\Run`, no Administrator rights required).
- `userscript/mpv-forwarder.user.js` — Tampermonkey / Violentmonkey userscript (v2.5.0) featuring:
  - Per-site whitelist (built-in native sites enabled automatically; all other top-level sites stay idle until enabled locally via the userscript menu).
  - Player-anchored **▶ mpv** pill with launch spinner, server-switch detection, and `Alt+M` hotkey.
  - Thumbnail hover **▶ mpv** buttons on YouTube (including Home inline previews), Twitch, and Kick.
  - Cross-origin iframe stream sniffer (`PerformanceObserver`, `<video>`/`<source>`, and `fetch`/`XHR` inspection for disguised/extensionless `#EXTM3U` and `<MPD` manifests).

## Prerequisites

- Portable Windows `mpv` build containing `mpv.exe`, `yt-dlp.exe`, `deno.exe`, and `ffmpeg.exe` in the same folder.
- *(Optional)* **Streamlink** (`winget install Streamlink.Streamlink`) for low-latency Twitch/Kick livestreams.
- *(Optional)* **Chatterino 7TV** (`chatterino\chatterino.exe` inside your portable `mpv` folder, or a standard Windows install) for automatic side-by-side Twitch chat with 7TV/BTTV/FFZ emotes.
- **Tampermonkey** or **Violentmonkey** in your browser.

## Setup

1. Either copy `portable_config/` and `mpv-handler/` into your portable `mpv` folder (next to `mpv.exe` and `deno.exe`), or clone this repo inside your portable `mpv` folder and link them with NTFS directory junctions so there are no duplicate files:
   ```powershell
   New-Item -ItemType Junction -Path .\mpv-handler -Target .\mpv-web-bridge\mpv-handler
   New-Item -ItemType Junction -Path .\portable_config -Target .\mpv-web-bridge\portable_config
   ```
2. *(Optional)* Create `portable_config\mpv.local.conf` (gitignored) for machine-specific settings such as browser cookies:
   ```ini
   ytdl-raw-options=cookies-from-browser=firefox
   ```
3. Run `mpv-handler\install-autostart.bat` (or `start-bridge.vbs` for manual start; use `restart-bridge.bat` after updating bridge files).
4. Install `userscript/mpv-forwarder.user.js` in Tampermonkey or Violentmonkey (via the raw GitHub URL for automatic updates).
5. On the first click, allow `@connect 127.0.0.1` in your userscript manager.

## Usage

### YouTube comment translation

With BlinkTranslate installed at `%USERPROFILE%\Documents\softs\BlinkTranslate\blink-translate.exe`, the comments panel offers **Translate to English** on comments and replies detected as non-English. For another location, set `BLINK_TRANSLATE_EXE` to the full CLI path and restart the bridge.

Deno downloads and caches the ELD language detector on first use. Detection runs locally and can miss short or mixed-language comments. Clicking the button sends only the selected text through BlinkTranslate using its saved model and proxy settings. **Show original** and **Show English** switch between versions without another request.

### Playback

Click the player pill to pause the browser video and continue in mpv at the current position. This also works with `Alt+M` on the current player. YouTube and Twitch VOD links use the player's position even if the URL contains an earlier timestamp. Live streams open without a seek. Thumbnail launches leave the current player alone. Embedded iframe players may open without pausing or transferring their position.

- **Built-in native sites** *(YouTube, Twitch, Kick, Reddit, X/Twitter, Vimeo, Bilibili, NicoNico, Dailymotion, TikTok, Instagram, Facebook, SoundCloud, Rumble, Odysee)*: Click the player-anchored **▶ mpv** pill, hover any YouTube/Twitch/Kick thumbnail and click **▶ mpv**, or press `Alt+M`.
- **Twitch + Chatterino7:** If Chatterino7 is installed, opening a Twitch live stream automatically opens that channel's chat and tiles video (left) and chat (right) side-by-side. Open Chatterino7 directly once first to sign in and save your theme/font settings.
- **Other sites & embedded iframe players:** Open the Tampermonkey/Violentmonkey toolbar menu on the site and click **Enable ▶ mpv on `<domain>`** (stored locally in extension storage). Click Play inside the embedded player so the stream loads; once detected, click **▶ mpv (HLS)** / **▶ mpv (DASH)** / **▶ mpv (MP4)** or press `Alt+M`.
