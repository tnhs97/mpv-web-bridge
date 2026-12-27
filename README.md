# mpv-web-bridge

Play browser video in **mpv on Windows**. Click **▶ mpv** to pause YouTube or a Twitch VOD and continue at the same position. Use a thumbnail button to open another video without interrupting playback.

The userscript sends URLs to a local Deno bridge on `127.0.0.1:47832`. The bridge launches portable mpv and can tile YouTube comments or Twitch chat beside it.

[Install](#install) · [Use](#use) · [YouTube startup](#youtube-startup) · [Configuration](#configuration) · [Architecture](#how-it-works) · [Troubleshooting](#troubleshooting) · [Development](#development)

## Install

### Requirements

- **Portable mpv** with `mpv.exe`, `deno.exe` and `yt-dlp.exe` in one writable directory. Keep `ffmpeg.exe` there for yt-dlp operations that require it. Executables are supplied separately.
- **Tampermonkey or Violentmonkey** in your browser.
- **Windows Script Host** for background startup and **Windows PowerShell** for window placement and the seek fallback.

<details>
<summary>Optional components for faster startup, comments, chat and live streams</summary>

| Component | Enables |
| --- | --- |
| Rust for Windows (`rustc` and a linker) | Build the YouTube cache adapter once. Playback works without it. |
| Microsoft Edge | YouTube comments in a separate app window, even if you browse in Firefox |
| BlinkTranslate CLI and a configured translation provider | On-demand English translation of comments and replies |
| Streamlink on `PATH` | Twitch and Kick live channel playback at `best` quality |
| Chatterino or Chatterino7 | Twitch channel chat beside mpv |

</details>

### 1. Place the repository beside mpv

Open PowerShell in the folder containing `mpv.exe`. Use Git to clone the project, or extract a checkout into `mpv-web-bridge` and skip the clone command.

**Already have `portable_config`?** Back it up, merge the supplied settings and Lua scripts, and skip the junction command.

```powershell
git clone https://github.com/tnhs97/mpv-web-bridge.git
New-Item -ItemType Junction -Path .\portable_config -Target (Resolve-Path .\mpv-web-bridge\portable_config).Path
Set-Location .\mpv-web-bridge
```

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

Choose **one** startup method.

| Method | Command | Behavior |
| --- | --- | --- |
| Start once | `wscript.exe //nologo .\mpv-handler\start-bridge.vbs` | Runs the bridge in the background |
| Start at sign-in | `.\mpv-handler\install-autostart.bat` | Starts it now and adds `MpvLocalBridge` to the current user's Windows Run key |

Check the [health endpoint](http://127.0.0.1:47832/health) before installing the userscript.

```powershell
Invoke-RestMethod http://127.0.0.1:47832/health | ConvertTo-Json
```

Look for `"ok": true`, `"exists": true` and the expected path to `mpv.exe`. The `youtube` object reports cache availability, prefetch mode and whether a matching unpacked extractor was found. The packed extractor can also use the cache.

### 3. Install the userscript

1. Open [the local userscript](http://127.0.0.1:47832/mpv-forwarder.user.js) with the extension enabled. If it returns 404, import [the script](userscript/mpv-forwarder.user.js) from disk.
2. Confirm the install or update and allow requests to `127.0.0.1` if prompted. Verify **2.8.0** in the extension dashboard. The local link serves your checkout, while automatic updates follow GitHub `main`.
3. Reload YouTube, play a video and click **▶ mpv**. The browser should pause and mpv should resume near the same frame.

## Use

| Action | Result |
| --- | --- |
| Click the player button | Pause the selected browser video and send its current position when available. The button shows launch progress and errors. |
| Hover a YouTube, Twitch or Kick thumbnail and click its mpv button | Open the linked item independently. YouTube inline previews also work. |
| Press `Alt+M` | Send the hovered HTTP(S) link first. Otherwise send the detected stream or current page. Move off links to transfer playback. The shortcut ignores editable fields. |
| Choose **Play detected stream / page in mpv** in the extension menu | Transfer the current player without relying on hover or keyboard focus. |

On Windows, the bridge requests keyboard focus once when the new mpv window appears, so you can use playback shortcuts immediately. This requires an mpv build with LuaJIT. You can switch back to the browser normally.

**Player buttons** appear on recognized YouTube watch, Shorts and live pages, Twitch and Kick channel or video paths, Reddit comments, X/Twitter posts and video pages on Vimeo, Bilibili, NicoNico, Dailymotion and TikTok. Instagram, Facebook, SoundCloud, Rumble and Odysee also support URL forwarding via the menu or hotkey. Playback depends on the site's extractor.

**For other sites**, select **Enable ▶ mpv on** the current domain in the extension menu. After the page reloads, play the video to detect its stream. Repeat after switching embed servers. The extension stores allowed domains locally, including their subdomains. To remove a rule, disable it on the domain where you added it.

**Seeking** uses the click-time position, even for a paused video. The script removes stale YouTube and Twitch link timestamps when it can read a valid position. The bridge passes `--start` and `--no-resume-playback`. Recognized live streams, ads and videos without finite duration skip the seek. Cross-origin frames may expose a stream without allowing pause or position transfer.

### Comments and chat

- **YouTube** opens a dark Edge panel when Edge is detected. Sort by **Top** or **Newest**, load more comments, expand replies and click timestamps to seek the paired player. The panel shows likes, highlights creator names and displays pin and heart badges when available. It uses InnerTube with a yt-dlp fallback for the initial page. Sorting and replies depend on YouTube's response. Live chat is unavailable here.
- **Translate to English** appears for comments and replies detected as non-English when the BlinkTranslate CLI is available. Detection runs locally using script checks and ELD, downloaded by Deno on first use. Only a click sends the selected text through BlinkTranslate and its configured provider. **Show original** and **Show English** reuse the result. Short or mixed-language text can be misclassified.
- **Twitch live** opens the channel in Chatterino when detected. The bridge looks for `chatterino.exe` in the `chatterino` folder beside mpv, `Chatterino` or `Chatterino7` under `C:\Program Files`, then `%LOCALAPPDATA%\Programs\Chatterino`.
- **Window placement** uses the foreground monitor's work area. The helper places mpv on the left and the companion on the right, targeting 22% of the width within 340–460 pixels. It waits up to 10 seconds for both windows. Once paired, closing mpv requests that the companion close too. The mpv fronting script clears always-on-top after 0.5 seconds.

## YouTube startup

| Trigger | Behavior |
| --- | --- |
| Visible YouTube `/watch` page for 650 ms | Send a prefetch hint for the current video ID. This follows playlist changes and in-page navigation. |
| Hover over the **mpv button** for 180 ms | Request the watch video under the player or thumbnail button. Hovering over the image alone is insufficient. |
| Click | Join the pending extraction, claim a cached result or start extraction immediately. Player-button clicks read the position at this point. |

The bridge holds up to **four full yt-dlp results** in memory for **90 seconds**, expiring them 60 seconds before a known signed URL expiry if sooner. The adapter checks mpv's arguments before passing the result to mpv's own hook, preserving audio, video, subtitles, chapters and headers.

Only one background extraction runs at a time, with at least five seconds between starts. The bridge may drop hints while busy. It suppresses duplicate YouTube launches for 12 seconds or until the player exits. Failed extraction falls back to stock yt-dlp. If cached media fails during opening, mpv retries once in the same window.

### Measured click-to-playback time

**Median / worst** in seconds across three trials per scenario, 36 launches total. Tests used two public videos in isolated Edge with a test transport for the userscript and GPU rendering in mpv. The timing required a video flip and a playback-start notification. The comments window and tiler were excluded.

| Scenario | Original (s) | Optimized (s) |
| --- | ---: | ---: |
| Cold bridge, empty cache | 7.34 / 8.36 | 6.35 / 7.23 |
| Warm bridge, different video | 7.00 / 7.23 | 6.26 / 6.30 |
| Click as soon as the button appears | 7.26 / 7.38 | 6.45 / 6.72 |
| Click after 3 seconds | 6.88 / 6.91 | 3.93 / 3.96 |
| Click after 10 seconds | 6.49 / 7.51 | 0.96 / 1.04 |
| Reopen the same video | 6.77 / 7.14 | 0.92 / 0.95 |

Prefetch moves extraction before the click. Cold launches still pay for YouTube requests and JavaScript challenges. An unused prefetch cost about five HTTP requests in separate diagnostics. On repeat launches, median CPU time fell from 5.66 to 1.00 processor seconds and peak working set from 571 to 269 MiB.

See the [benchmark method, resource measurements and recovery tests](docs/youtube-startup.md) and [individual trials](docs/youtube-startup.csv). Live, age-restricted and private results are excluded from reuse. Real restricted accounts and scheduled premieres were not part of the playback trials.

## Configuration

### mpv

[The supplied configuration](portable_config/mpv.conf) opens a window immediately, uses `hwdec=auto-safe` and enables caching. It requests 20 seconds of read-ahead with forward and backward limits of 150 MiB and 75 MiB. The default format is `bestvideo[height<=?1080]+bestaudio/best`. It permits unknown heights and falls back to a combined format, so 1080p is a preference.

Put machine-specific overrides in `portable_config\mpv.local.conf`. This file is ignored by Git and included last. For example, to use Firefox cookies for videos your account can access and prefer video up to 1440p, use the following settings.

```ini
ytdl-raw-options=cookies-from-browser=firefox
ytdl-format=bestvideo[height<=?1440]+bestaudio/best
```

Cookie access is optional. Background extraction uses the same configured browser identity. The cache recognizes the portable format setting and a simple `cookies-from-browser` override. Additional raw options, including custom automatic subtitle settings, can send playback through direct extraction instead. Restart the bridge after changing extraction settings.

### Bridge

Set environment variables before starting the bridge. Defaults apply when unset.

| Variable | Default | Effect |
| --- | --- | --- |
| `MPV_YT_PREFETCH` | `watch` when caching is available | `hover` prefetches only on button hover. `0` extracts only on click and still allows reuse. |
| `MPV_YT_CACHE` | Enabled when prerequisites are present | `0` disables speculation, the cache adapter and the unpacked extractor override. |
| `BLINK_TRANSLATE_EXE` | `%USERPROFILE%\Documents\softs\BlinkTranslate\blink-translate.exe` | Full path to the CLI executable. The bridge passes UTF-8 input through stdin and requests English. |
| `MPV_BRIDGE_PORT` | `47832` | A custom port requires editing both userscript URLs and reinstalling the script. |

For hover only, [stop the current bridge](#update-stop-or-roll-back) and run both commands in the same PowerShell session. Set user-level variables for sign-in startup.

```powershell
$env:MPV_YT_PREFETCH = 'hover'
wscript.exe //nologo .\mpv-handler\start-bridge.vbs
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
    B -->|"YouTube"| E["Edge comments"]
    E -->|"Seek via bridge and named pipe"| M
    B -->|"Twitch live"| T["Chatterino"]
```

- **Live routing.** The bridge checks for Streamlink on `PATH` and adds `--twitch-low-latency` for Twitch. Without Streamlink it launches mpv directly. A separate [Lua hook](portable_config/scripts/streamlink-hook.lua) handles Twitch channel URLs opened directly in mpv. VODs and clips stay on the normal extraction path.
- **Stream detection.** On enabled non-native sites the script inspects resource entries, video and source elements, and fetch/XHR responses. It recognizes HLS, DASH, MP4, WebM and some extensionless manifests. It prefers master playlists and filters likely audio-only HLS tracks, previews and beacons. Detection is heuristic. Blob-only players, DRM and changing site markup can prevent playback.
- **Proxying.** For captured streams the bridge can forward the referring page, origin, user agent and language headers. If its probe detects junk before MPEG-TS packets, it rewrites HLS playlists and strips the prefix while streaming segments. Cached playlists can become stale on live feeds. The bridge prunes sessions older than six hours when creating new ones. Restarting the bridge clears proxy sessions and interrupts dependent streams.

### Local API and privacy

The bridge binds to IPv4 loopback. `POST /play`, `POST /yt/prefetch` and `GET /yt/comments/api` require `X-MPV-Bridge: 1`, and `POST /yt/seek` and `POST /yt/comments/translate` require a same-origin `Origin` header. Local programs can set these headers. Keep the service local. The launcher grants Deno network, subprocess, environment and filesystem access.

<details>
<summary>HTTP routes and request fields</summary>

| Routes | Purpose |
| --- | --- |
| `GET /health`, `GET /mpv-forwarder.user.js` | Inspect the active setup or load the local userscript |
| `POST /play` | Send JSON with `url` and optional `startSeconds`, `referer` and `ua`. A successful response can mean a process started or a duplicate was suppressed. |
| `POST /yt/prefetch`, `POST /yt/claim` | Prefetch accepts `videoId` and optional `hover`. The player inherits a one-use ticket for the adapter to claim extraction data. |
| `GET /yt/comments`, `GET /yt/comments/api` | Render the panel and fetch comments, sorting and reply pages |
| `POST /yt/seek`, `POST /yt/comments/translate` | Seek the paired player or translate selected text |
| `GET /hls/master`, `GET /hls/media`, `GET /hls/asset`, `GET /hls/seg` | Serve session-specific playlists, keys/init maps and segments |

</details>

The userscript matches HTTP(S) pages so it can offer per-site controls. Embedded frames stay idle when no custom domains are whitelisted (and when the top-level origin is known not to be whitelisted). Only enable forwarding on sites you trust. `mpv-handler\bridge.log` rotates at 512 KiB and redacts URL query strings by default (set `MPV_BRIDGE_DEBUG_LOG=1` to log full URLs). Still review logs before sharing.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Bridge offline or wrong version | Check `/health` and `mpv-handler\bridge.log`. Updating files does not reload a running Deno process. The userscript waits ten seconds for a launch response. |
| No button | Confirm the userscript is enabled, reload the tab and check the page types above. On an embedded site, enable the domain and start playback. Try the extension menu. |
| Starts at zero | Update both components and reload the page. Use the player button. Check the latest launch in the log for `--start=`. A thumbnail or hovered link has no current-player position. |
| No prefetch gain | Check `youtube.cache` and `youtube.prefetch` in health, the installed script version, the adapter build and raw options. A cold click, explicit timestamp link or non-watch URL may need fresh extraction. |
| No comments, chat or translation | Check Edge or Chatterino discovery, whether the video has comments, and the CLI path and provider. Test BlinkTranslate separately. Multiple open players can complicate window matching. |
| Video fails after changing servers | Play the new embed before forwarding. Expired URLs, unsupported manifests and browser-only authentication can require a fresh capture. |

### Update, stop or roll back

After updating the checkout, rebuild the adapter if its source changed, run `.\mpv-handler\restart-bridge.bat` (which stops only the `mpv-bridge.ts` Deno process), update the userscript and reload the relevant tabs.

Run `.\mpv-handler\uninstall-autostart.bat` to remove the sign-in entry. It leaves the current process running. To return to direct yt-dlp playback, set `MPV_YT_CACHE=0` and restart. See the [rollback instructions](docs/youtube-startup.md#setup-and-rollback) for restoring the earlier files.

## Development

[Userscript](userscript/mpv-forwarder.user.js) · [HTTP bridge](mpv-handler/mpv-bridge.ts) · [HLS proxy](mpv-handler/hls-proxy.ts) · [YouTube cache](mpv-handler/youtube-cache.ts) · [Adapter](mpv-handler/youtube_cache.rs) · [Retry hook](mpv-handler/youtube-retry.lua) · [Comments](mpv-handler/yt-comments.ts) · [Translation](mpv-handler/comment-translation.ts) · [Window placement (Rust)](mpv-handler/tile_windows.rs) · [Window placement (PowerShell fallback)](mpv-handler/tile-windows.ps1)

From the repository root in the recommended layout, run the checks below. The first language-detection test may download ELD. Node is only needed for the JavaScript syntax check, offline replay tests and browser benchmark.

```powershell
..\deno.exe task check
..\deno.exe task lint
..\deno.exe task test
node --check userscript/mpv-forwarder.user.js
node --test .agents/skills/fix-stream/scripts/replay.test.mjs
```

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
