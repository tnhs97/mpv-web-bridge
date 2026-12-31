# mpv-web-bridge

[![Windows CI](https://github.com/tnhs97/mpv-web-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/tnhs97/mpv-web-bridge/actions/workflows/ci.yml) · [v2.9.3 changes](CHANGELOG.md) · [MIT](LICENSE)

Play browser video in **mpv on Windows**. Click **▶ mpv** to pause YouTube or a Twitch VOD and continue at the same position. Use a thumbnail button to open another video without interrupting playback.

The userscript sends URLs to a local Deno bridge on `127.0.0.1:47832`. The bridge launches portable mpv and can embed it in a single Rust window with YouTube comments or Twitch and Kick replay. For live Twitch channels, the same window can embed Chatterino.

[Quick start](#quick-start) · [Install](#install) · [Use](#use) · [YouTube startup](#youtube-startup) · [Configuration](#configuration) · [Architecture](#how-it-works) · [Troubleshooting](#troubleshooting) · [Development](#development)

## Quick start

For a fresh setup, put `mpv.exe`, `deno.exe` (Deno 2) and `yt-dlp.exe` in a writable folder. Open PowerShell there. If you already have `portable_config`, follow the [merge instructions](#1-place-the-repository-beside-mpv). For an existing bridge, see [Update, stop or roll back](#update-stop-or-roll-back).

```powershell
git clone https://github.com/tnhs97/mpv-web-bridge.git
New-Item -ItemType Junction -Path .\portable_config -Target (Resolve-Path .\mpv-web-bridge\portable_config).Path
Set-Location .\mpv-web-bridge
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\mpv-handler\start-bridge.ps1
```

With Tampermonkey or Violentmonkey enabled, [install the userscript](http://127.0.0.1:47832/mpv-forwarder.user.js). Reload a YouTube video and click **▶ mpv**. For sign-in startup, run `.\mpv-handler\install-autostart.bat` from the checkout.

| Feature | YouTube | Twitch | Kick | Other enabled sites |
| --- | --- | --- | --- | --- |
| Player button | Watch, Shorts, live | Channels, VODs, clips | Channels and videos | [Supported pages or detected streams](#use) |
| Thumbnail button | Yes | Yes | Yes | — |
| Resume position | Recorded video | VODs and clips | When readable | When readable |
| Streamlink live | — | Yes | Yes | — |
| Companion window | Comments and translation | Live chat and VOD replay | VOD replay | — |
| Extraction prefetch | Watch pages and next queued video | — | — | — |

## Install

### Requirements

- **Portable mpv** with `mpv.exe`, `deno.exe` and `yt-dlp.exe` in one writable directory. Keep `ffmpeg.exe` there for yt-dlp operations that require it. Executables are supplied separately.
- **Tampermonkey or Violentmonkey** in your browser.
- **Windows PowerShell** for startup, window placement and seeking. Only the legacy VBS launcher requires Windows Script Host.

<details>
<summary>Optional components for faster startup, comments, chat and live streams</summary>

| Component | Enables |
| --- | --- |
| Rust for Windows (`rustc` and a linker) | Build the optional YouTube cache adapter or native window tiler. |
| Rust with Cargo and MSVC build tools | Build the native Windows sidebar |
| Microsoft Edge | Separate fallback panel if the native host is absent, disabled or unavailable at startup |
| BlinkTranslate CLI and a configured translation provider | On-demand English translation of comments and replies |
| Streamlink on `PATH` | Twitch and Kick live channel playback at `best` quality |
| Chatterino or Chatterino7 | Live Twitch chat inside the native host |

</details>

### 1. Place the repository beside mpv

Follow the [quick start](#quick-start) through `Set-Location`, or extract the checkout into `mpv-web-bridge` beside `mpv.exe`.

**Already have `portable_config`?** Back it up, skip the junction command and merge the supplied configuration and Lua scripts. Repeat the merge when those files change.

Only `portable_config` needs a junction. The launcher and bridge find executables one or two levels above `mpv-handler`.

```text
mpv/
├── mpv.exe, deno.exe, yt-dlp.exe, ffmpeg.exe
├── portable_config/             → mpv-web-bridge/portable_config/
└── mpv-web-bridge/
    ├── mpv-handler/
    ├── portable_config/
    └── userscript/
```

For a copy-only setup, place the complete `mpv-handler`, `portable_config` and `userscript` folders directly beside `mpv.exe`. Run the setup commands from that directory.

### 2. Start the bridge

Run the remaining commands from the repository root unless otherwise stated. For [faster YouTube startup](#youtube-startup), build the optional adapter with Rust **before** starting the bridge. Skip this command for basic playback.

```powershell
rustc -O mpv-handler/youtube_cache.rs -o mpv-handler/youtube-cache.exe
```

To install the native sidebar (GPUI 0.3.0), close hosted players and run `.\native-host\install.ps1` from the repository root. It builds the release host with Rust `1.101.0` (`native-host/rust-toolchain.toml`), backs up any previous egui executable to `mpv-handler\mpv-host.egui.bak`, and copies `mpv-host.exe` into `mpv-handler`. Restart the bridge after upgrading its code.

For video launches with comments or replay, the host embeds your existing mpv.exe with `--wid`. **Ctrl+B** toggles chat. **F** toggles fullscreen, which starts with chat hidden. Drag the 3 px divider to resize. Chat moves below the video in tall windows. Use **Ctrl+Wheel**, **Ctrl++**, **Ctrl+-**, or **Ctrl+0** over the sidebar to zoom comments or replay separately (`70–200%` in 10% steps). Select text and press **Ctrl+C** to copy. The host remembers window bounds, sidebar width, visibility, zoom, and timestamp setting. Set `MPV_BRIDGE_PANEL=edge` before starting the bridge to use separate panels. Audio-only launches use the separate panel path.

For separate window placement, run `..\deno.exe task build-tiler` in the recommended layout. The bridge uses `mpv-handler\tile-windows.exe` when present and PowerShell when absent.

Choose a startup method.

| Method | Command | Behavior |
| --- | --- | --- |
| Start once | `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\mpv-handler\start-bridge.ps1` | Starts a hidden bridge or verifies the existing instance |
| Legacy startup | `wscript.exe //nologo .\mpv-handler\start-bridge.vbs` | Starts in the background without checking health |
| Start at sign-in | `.\mpv-handler\install-autostart.bat` | Starts it now and adds `MpvLocalBridge` to the current user's Windows Run key |

Check the [health endpoint](http://127.0.0.1:47832/health) before installing the userscript.

```powershell
Invoke-RestMethod http://127.0.0.1:47832/health | ConvertTo-Json
```

Look for `"version": "2.9.3"`, the process ID (`pid`), `"ok": true`, `"exists": true` and the expected path to `mpv.exe`. The `youtube` object reports cache availability, prefetch mode and whether a matching unpacked extractor was found. The packed extractor can also use the cache.

### 3. Install the userscript

1. Open [the local userscript](http://127.0.0.1:47832/mpv-forwarder.user.js) with the extension enabled. If it returns 404, import [the script](userscript/mpv-forwarder.user.js) from disk.
2. Confirm the install or update and allow requests to `127.0.0.1` if prompted. Verify **2.9.3** in the extension dashboard. The local link serves your checkout, while automatic updates follow GitHub `main`.
3. Reload YouTube, play a video and click **▶ mpv**. The browser should pause and mpv should resume near the same frame.

## Use

| Action | Result |
| --- | --- |
| Click the player button | Pause the selected browser video and send its current position when available. The button shows launch progress and errors. |
| Hover a YouTube, Twitch or Kick thumbnail and click its mpv button | Open the linked item independently. YouTube inline previews also work. |
| Press `Alt+M` | Send the hovered HTTP(S) link first. Otherwise send the detected stream or current page. Move off links to transfer playback. The shortcut ignores editable fields. |
| Choose **Play detected stream / page in mpv** in the extension menu | Transfer the current player without relying on hover or keyboard focus. |
| Right-click an mpv button | Play, append, select videos, open a separate player or play audio only. |
| Shift + click | Append a supported video to the most recent regular queue player. The first append starts a player. |
| Ctrl + click | Start a separate player even during the duplicate-launch cooldown. This player stays separate from the queue. |
| Alt + click | Play audio only. |
| Press `F8` in mpv | Show the current playlist briefly. |
| Press `g` then `p` in mpv | Open the playlist selector. Choose an entry with the arrow keys and press Enter. |

### Drag a video to mpv

On YouTube, drag a thumbnail **down** to queue it without leaving the page. To pick several videos first, drag each one **left**, then click **Play selected** or **Append**.

Use the left mouse button without modifier keys. Drag at least 32 pixels in one direction and release over the page. The preview shows what will happen. Press Esc to cancel.

| Drag | Action | Other way to do it |
|---|---|---|
| ↑ Up | Play in mpv | Click the mpv button |
| ↓ Down | Append to the mixed queue | Shift + click the mpv button |
| → Right | Play audio only | Alt + click the mpv button |
| ← Left | Select or deselect a video | Right-click the mpv button and choose **Select video** or **Deselect video** |

You can start on an **mpv button** or drag a recognized media link directly, including a YouTube title, thumbnail or inline preview. Dragging a link leaves the current browser video alone. To continue from your current position, use the **player button**.

Hover over an mpv button for about half a second or focus it with Tab to see the shortcut guide. Hold Shift, Alt or Ctrl to highlight the matching click. Right-click for the menu. Ctrl + click opens a separate player.

**Mixed playlists** — Shift-click or drag down to append YouTube videos and Shorts, Twitch and Kick recordings and clips, Reddit video posts and X/Twitter video posts. You can switch tabs or sites between appends. Each page keeps its own selection of up to 50 links. **Play selected** starts a new playlist in selection order. **Append** adds the batch to the most recent regular queue player or starts one. Ctrl-click players stay separate. Live Twitch and Kick channels and captured streams use direct playback outside this queue.

**Chat replay** — opening a Twitch or Kick VOD starts a replay panel that follows mpv's time, including pauses and seeks. Kick requires the recording to appear in the channel's recent videos. A missing replay or API error can leave the panel empty while playback continues. YouTube comments and replay can switch within the same panel. Twitch live chat still uses Chatterino.

Click the clock icon in the replay header to hide or show message timestamps. The panel remembers your choice for both sites. The playback clock stays visible.

While media opens, a ring marks the video area and animated placeholder rows mark the sidebar. Each clears independently. The arrow in the top-right corner of YouTube comments opens the video on YouTube.

Scroll up in Twitch or Kick replay to read earlier messages. **Jump to latest** resumes following chat at the current playback time without seeking the video. Replay retains up to 300 messages in the native panel.

With comments or replay, mpv holds the last frame when the queue ends so you can keep reading. Press **Q** or close the window when you're done. Earlier queue entries still advance automatically.

The panel renders native Twitch and Kick emotes plus global and channel 7TV emotes, including aliases, animation and zero-width overlays. Hover for the name and provider. The bridge uses public APIs without Firefox cookies and persists 7TV catalogs (`%LOCALAPPDATA%\mpv-web-bridge\cache\catalogs\`) with a 15-minute stale-while-revalidate window and bounded offline fallback. The native host caches emote images across a bounded 64 MiB RAM/GPU cache, a sharded persistent disk cache (`%LOCALAPPDATA%\mpv-web-bridge\cache\emotes\`, default 512 MiB / 30 days LRU), and optional read-only Chatterino cache reuse (`chatterino\Cache`), plus 25-second predictive prefetching from buffered replay messages. See [emote cache benchmarks and architecture](docs/emote-cache-benchmark.md). Missing images fall back to text.

### Finding the button

Move the pointer over the video. The button appears near the right edge and fades after about 2.5 seconds without movement. It hides sooner when you leave the player or scroll it out of view. If the script has a stream but can't locate the player, look in the bottom-right corner of the page.

On YouTube, large thumbnails and players get a larger button. On Shorts, look above **Like**. When the action buttons sit outside the video, mpv stays visible in that column. When they overlap the video, move the pointer over the picture to reveal mpv.

On small thumbnails the button shrinks. On YouTube it moves around Watch later and other preview controls as they appear.

### In-player controls

Move the mouse over mpv to reveal its stock controls. Press `F8` to see the queue or `g` then `p` to select a video. Press Esc to close the selector. During playback, `>` skips to the next item and `<` goes back.

If you copied an earlier configuration, remove `portable_config/scripts/bridge-player` and set `osc=yes` in `mpv.conf`. Restart mpv to pick up the change.

**Video and audio** — mpv automatically requests the best available video and audio from yt-dlp, with a combined stream as fallback. Streamlink requests best quality for Twitch and Kick live channels. Direct links and captured streams depend on the source. Alt-click still launches audio only. A combined source may transfer video data even with the picture disabled.

On Windows, the bridge requests keyboard focus once when the new mpv window appears, so you can use playback shortcuts immediately. This requires an mpv build with LuaJIT. You can switch back to the browser normally.

**Player buttons** appear on recognized YouTube watch, Shorts and live pages, Twitch and Kick channel or video paths, Reddit comments with video and X/Twitter video posts. These five platforms are enabled by default.

**For other sites**, select **Enable ▶ mpv on** the current domain in the extension menu. After the page reloads, play the video to detect its stream. Repeat after switching embed servers. The extension stores allowed domains locally, including their subdomains. To remove a rule, disable it on the domain where you added it.

**Seeking** uses the click-time position, even for a paused video. The script removes stale YouTube and Twitch link timestamps when it can read a valid position. The bridge passes `--start` and `--no-resume-playback`. Recognized live streams, ads and videos without finite duration skip the seek. Cross-origin frames may expose a stream without allowing pause or position transfer.

### Comments and chat

- **YouTube** shows comments in the native sidebar or the Edge fallback. Sort by **Top** or **Newest**, load more comments, expand replies, select **Load more replies** when available and click timestamps to seek the paired player. The panel shows likes, highlights creator names and displays pin and heart badges when available. It uses InnerTube with a yt-dlp fallback for the initial page. Sorting and replies depend on YouTube's response. Live chat is unavailable here.
- **Translate to English** appears for comments and replies detected as non-English when the BlinkTranslate CLI is available. Detection runs locally using script checks and ELD, downloaded by Deno on first use. Only a click sends the selected text through BlinkTranslate and its configured provider. **Show original** and **Show English** reuse the result. Short or mixed-language text can be misclassified.
- **Twitch live** uses Chatterino's built-in split embedding on Windows. Chat sits beside mpv in wide windows and below it in tall windows. Drag the divider to resize. Click the video before using **Ctrl+B** or **F** so typing stays in chat. The bridge launches a dedicated split and leaves existing Chatterino windows alone. If the host is disabled or embedding fails, it tries standalone Chatterino. The bridge looks for `chatterino.exe` in the `chatterino` folder beside mpv, `Chatterino` or `Chatterino7` under `C:\Program Files`, then `%LOCALAPPDATA%\Programs\Chatterino`.
- **Separate window placement** uses the foreground monitor's work area. The helper places mpv on the left and the companion on the right, targeting 22% of the width within 340–460 pixels. It waits up to 10 seconds for both windows, or 15 seconds when locating a Streamlink player. Once paired, closing mpv requests that the companion close too. The mpv fronting script clears always-on-top after 0.5 seconds.

## YouTube startup

| Trigger | Behavior |
| --- | --- |
| Visible YouTube `/watch` page for 650 ms | Send a prefetch hint for the current video ID. This follows playlist changes and in-page navigation. |
| Hover over the **mpv button** for 180 ms | Request the watch video under the player or thumbnail button. Hovering over the image alone is insufficient. |
| Final 30 seconds of playback | Prepare the next queued YouTube watch URL. Reordering or appending updates the prediction. Pausing or seeking away cancels the pending selection. |
| Click | Join the pending extraction, claim a cached result or start extraction immediately. Player-button clicks read the position at this point. |

The bridge holds up to **four full yt-dlp results** in memory for **90 seconds**, expiring them 60 seconds before a known signed URL expiry if sooner. The adapter checks mpv's arguments before passing the result to mpv's own hook, preserving audio, video, subtitles, chapters and headers.

Only one background extraction runs at a time, with at least five seconds between starts. The bridge may drop hints while busy. Duplicate launches are suppressed for up to 12 seconds per YouTube video ID or six seconds per other URL. The guard ends early when the launched process exits. Failed extraction falls back to stock yt-dlp. If cached media fails during opening, mpv retries once in the same window.

In the native host, mpv events switch the sidebar at playback start. Local VOD clock samples advance chat during playback. Pausing stops the samples and seeking resynchronizes chat even while paused. Edge fallback panels retain their previous polling behavior.

The [native scrolling benchmark](docs/render-benchmark.md) measured 21% less time per median YouTube comment redraw and 34% less for Twitch replay. Redraw intervals stayed about the same.

Native comments and replay now move 180 points per wheel notch with a 140 ms animation. VSync paces redraws on the active display. See the [two-monitor wheel tests](docs/scroll-benchmark.md).

Normal launches now use the consolidated GPUI native host with per-monitor refresh pacing and lower CPU/memory. See the [GPUI benchmark and migration summary](docs/gpui-benchmark.md).

The [real-video queue benchmark](docs/queue-benchmark.md) measured a median gap of **374 ms**, down from **6,281 ms** across six transitions per build. Prefetch prepares extraction metadata. Buffering the streams still takes time.

### Measured click-to-playback time

In the [original 36-launch benchmark](docs/youtube-startup.md#before-and-after), median cold startup fell from **7.34 s to 6.35 s**. After ten seconds on a watch page, it fell from **6.49 s to 0.96 s**. The tests used two public videos and excluded the comments panel and tiler. An unused prefetch cost about five HTTP requests in separate diagnostics.

See the [benchmark method, resource measurements and recovery tests](docs/youtube-startup.md) and [individual trials](docs/youtube-startup.csv). Live, age-restricted and private results are excluded from reuse. Real restricted accounts and scheduled premieres were not part of the playback trials.

## Configuration

### mpv

[The supplied configuration](portable_config/mpv.conf) opens a window immediately, uses `hwdec=auto-safe` and enables caching. It requests 20 seconds of read-ahead with forward and backward limits of 150 MiB and 75 MiB. The default format is `bestvideo+bestaudio/best` with no resolution cap.

Put machine-specific overrides in `portable_config\mpv.local.conf`. This file is ignored by Git and included last. For example, to use Firefox cookies for videos your account can access, use the following settings.

```ini
ytdl-raw-options=cookies-from-browser=firefox
```

Cookie access is optional. Background extraction uses the same configured browser identity. The cache recognizes the portable format setting and a simple `cookies-from-browser` override. Additional raw options, including custom automatic subtitle settings, can send playback through direct extraction instead. Restart the bridge after changing extraction settings.

### Bridge

Set environment variables before starting the bridge. Defaults apply when unset.

| Variable | Default | Effect |
| --- | --- | --- |
| `MPV_YT_PREFETCH` | `watch` when caching is available | Only the default `watch` mode prepares queued entries. `hover` prefetches only on button hover. `0` extracts only on click and still allows reuse. |
| `MPV_YT_CACHE` | Enabled when prerequisites are present | `0` disables speculation, the cache adapter and the unpacked extractor override. |
| `BLINK_TRANSLATE_EXE` | Automatic | The bridge checks this override, `PATH`, `BlinkTranslate\blink-translate.exe` beside mpv, then `%USERPROFILE%\Documents\softs\BlinkTranslate\blink-translate.exe`. The first existing file wins. |
| `MPV_BRIDGE_DEBUG_LOG` | Off | `1` logs full URLs, which may contain signed tokens. |
| `MPV_BRIDGE_PORT` | `47832` | Stop the old instance first. Set a port from 1 to 65535, edit `BRIDGE_ORIGIN` in the userscript and reinstall it. Use the new port for local links and recheck the edit after updates. |
| `MPV_EMOTE_CACHE` | `1` (enabled) | `0` disables the native persistent emote disk cache (in-memory RAM cache remains active). Override location, size and age with `MPV_EMOTE_CACHE_DIR`, `MPV_EMOTE_CACHE_MAX_MB` (default `512`) and `MPV_EMOTE_CACHE_MAX_AGE_DAYS` (default `30`). |
| `MPV_CHATTERINO_CACHE` | `1` (enabled) | `0` disables optional read-only Chatterino cache lookup (`MPV_CHATTERINO_CACHE_DIR` overrides discovery). Chatterino's cache is never modified; supports both Chatterino2 WebP/PNG/GIF and Chatterino7 static/animated AVIF (`2x`/`4x`/`3x`). |
| `MPV_EMOTE_PREFETCH` | `1` (enabled) | `0` disables predictive VOD emote prefetching (`MPV_EMOTE_PREFETCH_SECS`, default `25`, range `5–60`). |
| `MPV_EMOTE_CATALOG_CACHE` | `1` (enabled) | `0` disables persistent Deno 7TV catalog caching (`MPV_EMOTE_CATALOG_CACHE_DIR` overrides `%LOCALAPPDATA%\mpv-web-bridge\cache\catalogs`). |
| `MPV_EMOTE_DIAG` | Off | Optional JSON output path (or `stderr`) for opt-in emote cache and startup timeline diagnostics. |

Inspect or clear only the native emote and catalog caches without touching Chatterino:

```powershell
.\tools\emote-cache.ps1 -Action stats
.\tools\emote-cache.ps1 -Action clear
.\mpv-handler\mpv-host.exe --cache-stats
```

For hover only, [stop the current bridge](#update-stop-or-roll-back) and run both commands in the same PowerShell session. Set user-level variables for sign-in startup.

```powershell
$env:MPV_YT_PREFETCH = 'hover'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\mpv-handler\start-bridge.ps1
```

An existing unpacked yt-dlp installation is recognized at `yt-dlp-fast\<size>-<mtime>\yt-dlp.exe` under the portable directory. The key uses the packed executable's byte length and last modification time in Unix milliseconds. Use trusted binaries. The bridge falls back to the packed executable if there is no match.

## How it works

```mermaid
flowchart TD
    U["Browser userscript"] -->|"POST /play"| B["Deno bridge on loopback"]
    U -.->|"POST /yt/prefetch"| B
    B -.->|"YouTube watch ID"| C["In-memory extraction cache"]
    B -->|"Page or media URL"| M["mpv"]
    B -->|"Twitch or Kick live"| S["Streamlink if installed"]
    S --> M
    B -->|"Disguised HLS"| H["Local playlist and segment proxy"]
    H --> M
    M --> Y["mpv yt-dlp hook"]
    Y -->|"Eligible YouTube watch URL"| A["Local Rust adapter"]
    A -->|"One-use claim"| C
    C -->|"Cache miss"| D["yt-dlp"]
    Y -->|"Direct extraction"| D
    B -->|"YouTube"| E["Native comments or Edge fallback"]
    E -->|"Seek via bridge and named pipe"| M
    B -->|"Twitch live"| T["Chatterino"]
```

- **Live routing.** The bridge checks for Streamlink on `PATH` and adds `--twitch-low-latency` for Twitch. Without Streamlink it launches mpv directly. A separate [Lua hook](portable_config/scripts/streamlink-hook.lua) handles Twitch and Kick channel URLs opened directly in mpv. VODs and clips stay on the normal extraction path.
- **Stream detection.** On enabled non-native sites the script inspects resource entries, video and source elements, and fetch/XHR responses. It recognizes HLS, DASH, MP4, WebM and some extensionless manifests. It prefers master playlists and filters likely audio-only HLS tracks, previews and beacons. Detection is heuristic. Blob-only players, DRM and changing site markup can prevent playback.
- **Proxying.** For captured streams the bridge can forward the referring page, origin, user agent and language headers. If its probe detects junk before MPEG-TS packets, it rewrites HLS playlists and strips the prefix while streaming segments. Cached playlists can become stale on live feeds. The bridge prunes sessions older than six hours when creating new ones. Restarting the bridge clears proxy sessions and interrupts dependent streams.

### Local API and privacy

The bridge binds to IPv4 loopback. `POST /play`, `POST /yt/prefetch` and `GET /yt/comments/api` require `X-MPV-Bridge: 1`, and `POST /yt/seek` and `POST /yt/comments/translate` require a same-origin `Origin` header. Local programs can set these headers. Keep the service local. The launcher grants Deno network, subprocess, environment and filesystem access.

<details>
<summary>HTTP routes and request fields</summary>

| Routes | Purpose |
| --- | --- |
| `GET /health`, `GET /mpv-forwarder.user.js` | Inspect the active setup or load the local userscript |
| `GET /replay`, `GET /replay/state` | Local chat window and messages up to the paired player's current position |
| `GET /replay/emotes` | Global and channel 7TV emotes for the paired recording |
| `GET /yt/current` | Same-origin comments panel lookup for the paired queue. |
| `POST /play` | Send JSON with `url` and optional `startSeconds`, `referer`, `ua`, `quality` (default, best or audio as strings), `action` (play, append or new) and `items` (additional supported recording or video links). A successful response can mean a process started or a duplicate was suppressed. |
| `POST /yt/prefetch`, `POST /yt/claim` | Prefetch accepts `videoId` and optional `hover`. The player inherits a random token for its initial one-use claim and, in predictive mode, a separate one-use claim for the next URL and exact extraction options. Closing the player revokes it. |
| `GET /yt/comments`, `GET /yt/comments/api` | Render the panel and fetch comments, sorting and reply pages |
| `POST /yt/seek`, `POST /yt/comments/translate` | Seek the paired player or translate selected text |
| `GET /hls/master`, `GET /hls/media`, `GET /hls/asset`, `GET /hls/seg` | Serve session-specific playlists, keys/init maps and segments |

</details>

The userscript matches HTTP(S) pages so it can offer per-site controls. Embedded frames stay idle when no custom domains are whitelisted (and when the top-level origin is known not to be whitelisted). Only enable forwarding on sites you trust. `mpv-handler\bridge.log` rotates at 512 KiB and redacts URL query strings by default (set `MPV_BRIDGE_DEBUG_LOG=1` to log full URLs). Still review logs before sharing.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Bridge offline or wrong version | Check `/health` and `mpv-handler\bridge.log`. Compare `version` with the extension dashboard. A missing version indicates an older bridge. Restart after updating files. The userscript waits ten seconds for a launch response. |
| No button | Move the pointer over the visible part of the player or press Tab. Check the bottom-right corner. On an embedded site, enable the domain, reload and start the video. |
| Dragging right plays video instead of audio | [Reinstall the local copy](#3-install-the-userscript), reload the tab and check that the guide shows ↑ for Play. If the drag column is missing, enable gestures in the userscript menu. |
| Starts at zero | Update both components and reload the page. Use the player button. Check the latest launch in the log for `--start=`. A thumbnail or hovered link has no current-player position. |
| No prefetch gain | Check `youtube.cache`, `youtube.reason` and `youtube.prefetch` in health, the installed script version, the adapter build and raw options. A cold click, explicit timestamp link or non-watch URL may need fresh extraction. |
| No comments, chat or translation | Check mpv-host.exe, Edge or Chatterino discovery, whether the video has comments, and the CLI path and provider. Test BlinkTranslate separately. Multiple open players can complicate window matching. |
| Video fails after changing servers | Play the new embed before forwarding. Expired URLs, unsupported manifests and browser-only authentication can require a fresh capture. |

When `youtube.cache` is false, use `youtube.reason` to identify the cause.

| Reason | Action |
| --- | --- |
| `disabled-by-env` | Remove `MPV_YT_CACHE=0` to enable caching. |
| `yt-dlp-missing` | Place `yt-dlp.exe` beside mpv. |
| `adapter-missing` | [Build the optional Rust adapter](#2-start-the-bridge). |
| `retry-script-missing` | Restore `mpv-handler\youtube-retry.lua`. |
| `unsupported-ytdl-raw-options` | Review [mpv overrides](#mpv) or keep direct extraction. |

### Update, stop or roll back

Run these commands from the checkout. Set `MPV_BRIDGE_PORT` to the running port first if you changed it. Stopping the bridge interrupts proxied streams and disconnects existing comments panels.

| Task | Command |
| --- | --- |
| Stop this instance | `.\mpv-handler\stop-bridge.bat` |
| Restart and verify HTTP health | `.\mpv-handler\restart-bridge.bat` |
| Remove sign-in startup and leave the current instance running | `.\mpv-handler\uninstall-autostart.bat` |

The launcher checks the loopback listener, Deno command line and handler directory before stopping a process. If it refuses a different checkout or a manually launched command, stop that instance from its original checkout or console.

**Upgrading from 2.9.0 or earlier**

1. Update the checkout or copy the updated folders. Rebuild any optional Rust helpers whose source changed.
2. Run `.\mpv-handler\restart-bridge.bat`. Check [health](http://127.0.0.1:47832/health) for version **2.9.3**. Existing `mpv-handler` junctions can stay in place. The bridge now looks for the userscript beside the junction target.
3. If your sign-in entry still uses VBS, run `.\mpv-handler\install-autostart.bat` once from the checkout to replace it with the PowerShell launcher.
4. [Update the userscript](#3-install-the-userscript) and reload open tabs. For a 404, check that the checkout includes `userscript\mpv-forwarder.user.js` and that you restarted the intended installation.

For direct yt-dlp playback, set `MPV_YT_CACHE=0` and restart. To roll back the native host to the pre-emote-cache GPUI build, copy `mpv-handler\mpv-host.pre-emote-cache.bak` back to `mpv-handler\mpv-host.exe` (or `mpv-handler\mpv-host.egui.bak` for the earlier egui host). See [rollback instructions](docs/youtube-startup.md#setup-and-rollback) for restoring the earlier files.

## Development

[Userscript](userscript/mpv-forwarder.user.js) · [HTTP bridge](mpv-handler/mpv-bridge.ts) · [HLS proxy](mpv-handler/hls-proxy.ts) · [YouTube cache](mpv-handler/youtube-cache.ts) · [Adapter](mpv-handler/youtube_cache.rs) · [Retry hook](mpv-handler/youtube-retry.lua) · [Comments](mpv-handler/yt-comments.ts) · [Translation](mpv-handler/comment-translation.ts) · [Window placement (Rust)](mpv-handler/tile_windows.rs) · [Window placement (PowerShell fallback)](mpv-handler/tile-windows.ps1)

From the repository root in the recommended layout, run the checks below. The first language-detection test may download ELD. Node is needed for JavaScript checks, replay tests and browser tools.

```powershell
..\deno.exe task check
..\deno.exe task lint
..\deno.exe task test
node --check userscript/mpv-forwarder.user.js
node --test .agents/skills/fix-stream/scripts/replay.test.mjs
```

[Windows CI](.github/workflows/ci.yml) also checks Rust warnings, PowerShell syntax and the launcher. Run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\test-launcher.ps1` to test junction startup, isolation, restart and stop on a temporary port.

With Edge and Playwright available, run `node --test tools/handoff.test.cjs`. Set `PLAYWRIGHT_PATH` to the Playwright package directory if needed. For just the simulated browser tests covering playback position, menus, button placement and direct drags on YouTube, Twitch and Reddit, run `node --test --test-name-pattern="^(thumbnail|browser actions|pill styling|VOZ-style)" tools/handoff.test.cjs`. This leaves out the Windows append test that starts mpv.

[Reproduce the benchmarks and recovery tests](docs/youtube-startup.md#reproduce) with Edge, Playwright, Node, Python and psutil. These tests contact YouTube and open short muted mpv windows.

### Repair a custom stream with Codex, Claude Code or Antigravity CLI

Open this checkout and give the [fix-stream skill](.agents/skills/fix-stream/SKILL.md) a watch page URL and an optional symptom. Use a public page link without credentials or signed media parameters.

In Claude Code or Antigravity CLI, type `/fix-stream https://example.com/watch/123`. Antigravity discovers the shared skill directly. [Claude Code's entry point](.claude/skills/fix-stream/SKILL.md) loads the same instructions.

In Codex, use `$fix-stream`.

```text
$fix-stream https://example.com/watch/123
$fix-stream https://example.com/watch/123 — detects audio only
$fix-stream https://example.com/watch/123 — stopped working after switching servers
$fix-stream https://example.com/watch/123 — browser plays fine but mpv fails
```

The skill traces custom-site playback, applies a targeted repair and runs regression checks. Live verification requires access to the player, installed userscript, bridge and mpv. [Offline replay](.agents/skills/fix-stream/references/detection-workflow.md#offline-replay) uses synthetic events and Node without launching mpv.

[MIT license](LICENSE)
