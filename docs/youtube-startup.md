# YouTube startup on Windows

The fastest path is to finish extraction while the watch page is open. After 10 seconds on the page the median click-to-frame time was **0.96 s**. A cold click still took **6.35 s**. The optimization moves extraction earlier and shares its result. The video, audio and subtitle streams still come from mpv's usual selection.

## Setup and rollback

1. Keep the portable mpv directory, including yt-dlp.exe and deno.exe. The bridge recognizes the existing unpacked build at `yt-dlp-fast/<size>-<mtime>/yt-dlp.exe` under that directory. Size is the packed file's byte length and mtime is its Unix modification time in milliseconds. Use only trusted local binaries. The name is a version match, not an integrity check. When absent, the packed executable works too.
2. From the repository root run `rustc -O mpv-handler/youtube_cache.rs -o mpv-handler/youtube-cache.exe` with Rust for Windows. This helper uses only the standard library. It is built locally and ignored by Git. Without it or the retry script, mpv runs yt-dlp directly.
3. Restart just the bridge. The existing restart batch file stops **all** Deno processes, so avoid it if other Deno tasks are running. The normal entry point for a stopped bridge is `mpv-handler/start-bridge.vbs`. Check [health](http://127.0.0.1:47832/health) for `youtube.cache`, `youtube.unpacked` and `youtube.prefetch`.
4. Open [the local userscript](http://127.0.0.1:47832/mpv-forwarder.user.js) in the browser with Tampermonkey or Violentmonkey. Update to 2.7.0 and refresh existing YouTube tabs. The link serves the repository copy. Version 2.6.0 benefits from click-time extraction and repeat caching only.

Settings are environment variables read by the bridge. Restart it after any change or after editing mpv's extraction options.

| Setting | Effect |
| --- | --- |
| MPV_YT_PREFETCH=hover | Require a deliberate hover over the mpv button before background extraction |
| MPV_YT_PREFETCH=0 | Only extract on a click, with short-term reuse |
| MPV_YT_CACHE=0 | Disable the adapter, unpacked override and speculation. Use mpv's original extractor |
| Unset both | Default visible watch-page and hover prefetch |

For a full rollback, restore the userscript and bridge files from commit `f9e0726`, remove the optional generated helper if desired, restart the bridge and reload YouTube. No mpv.conf, credentials, Firefox preferences, yt-dlp installation or challenge settings were changed.

## Before and after

Three trials per cell on the same PC with Edge, mpv 0.42 git af46702b0, yt-dlp 2026.12.12, Deno 2.9.9 and Firefox cookies. Each pair is **median / worst**. CPU is total processor seconds across cores, including work done before the click. Memory is peak sampled process-tree working set in MiB. [Individual trials](youtube-startup.csv).

| Scenario | Before (s) | After (s) | CPU before | CPU after | MiB before | MiB after | Extraction HTTP before → after | Extra loopback POSTs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Cold | 7.34 / 8.36 | 6.35 / 7.23 | 6.45 / 6.70 | 6.05 / 6.91 | 552 / 591 | 579 / 590 | 5 → 5 | 1 |
| Warm, different video | 7.00 / 7.23 | 6.26 / 6.30 | 6.13 / 6.53 | 5.86 / 6.45 | 562 / 570 | 545 / 562 | 5 → 5 | 1 |
| Immediate | 7.26 / 7.38 | 6.45 / 6.72 | 6.11 / 6.20 | 6.61 / 7.19 | 582 / 588 | 565 / 573 | 5 → 5 | 1 |
| After 3 s | 6.88 / 6.91 | 3.93 / 3.96 | 6.22 / 6.56 | 6.47 / 6.94 | 573 / 596 | 558 / 578 | 5 → 5 | 2 |
| After 10 s | 6.49 / 7.51 | 0.96 / 1.04 | 5.67 / 6.91 | 5.67 / 7.17 | 565 / 573 | 490 / 493 | 5 → 5 | 2 |
| Same video reopened | 6.77 / 7.14 | 0.92 / 0.95 | 5.66 / 6.39 | 1.00 / 1.30 | 571 / 580 | 269 / 282 | 5 → 0 | 1 |

HTTP estimates use the observed extraction count times five requests. Separate traffic diagnostics counted five requests and five responses in **each of six** yt-dlp runs. These exclude media downloads, page loads and comments. They are not a packet capture of the 36 launches. An unused prefetch cost about five extra requests in this sample. A local claim adds one POST per optimized launch. A navigation or hover hint adds another local POST. Failed opens can require a fresh extraction.

## Method and limits

The two real pages were [Me at the zoo](https://www.youtube.com/watch?v=jNQXAC9IVRw) and [the YouTube developer demo](https://www.youtube.com/watch?v=M7lc1UVf-VE). The harness injected the repository userscript into isolated headless Edge and forwarded its GM requests to a dedicated localhost bridge. It used real network streams and the GPU video output with a muted 480×270 window for six frames. The window size does not change the yt-dlp format. The comments window and PowerShell tiler were suppressed for repeatability. Extension overhead, the browser and those companion windows are outside the CPU and memory totals. Actual desktop results can vary.

Cold means a fresh bridge and empty memory cache, without flushing OS or yt-dlp disk caches. Warm reuses the bridge with a different video. Both suppress speculative hints. Immediate uses the normal script as soon as the pill is visible. Delays begin at pill visibility. Repeat reopens the last item after the prior player exits. CPU and RSS sampling starts before page navigation and ends at player exit, approximately every 55 ms. Brief child processes may be missed and shared memory can be counted more than once.

Timing begins at the userscript's request dispatch. A trial requires an mpv video flip after a frame-duration record. The reported value is the later of the first flip estimate and the wall-clock playback notification. This includes Windows executable loading omitted by mpv's internal clock. This is a presentation proxy, not optical measurement of the monitor. The initial cold trial included a larger process startup delay. Three samples per scenario are descriptive, not a guarantee.

## Where the time goes

* Baseline cold median was 5 ms to spawn, 402 ms to reach mpv's hook, 6.27 s in extraction and 581 ms from JSON to playback. A cached repeat took 2 ms to spawn, 314 ms to the hook, 43 ms for the handoff and 565 ms to open streams, buffer, decode and present. Component medians need not sum to the end-to-end median.
* Separate verbose unpacked diagnostics placed the first yt-dlp initialization message at 400 ms, the webpage at 637 ms, and challenge processing at 2.15 s. The median from the challenge message to format selection was 2.47 s, including about 2.29 s of Deno runtime activity. JSON followed selection within 7–19 ms. The packed build's first message was at 968 ms. Diagnostic timings include instrumentation and vary with the network.
* A persistent worker would save some Python initialization. The installed standalone executables expose a per-command CLI. Keeping a Python service would require a separate matching library environment, account and option isolation, refresh logic and resident memory. Even subtracting the entire 400 ms initialization from the cold result misses 4 seconds. The existing bridge instead shares one in-flight extraction and caches its output. No custom challenge implementation, skipped requests, quality downgrade or disabled authentication. See [yt-dlp's EJS guide](https://github.com/yt-dlp/yt-dlp/wiki/EJS).
* The adapter preserves the [matching mpv hook](https://github.com/mpv-player/mpv/blob/af46702b0/player/lua/ytdl_hook.lua). It forwards the full JSON only for matching arguments and URL with a one-use random ticket inherited by the launched player. Signed URLs and extraction JSON stay in memory. The userscript gets no stream data. The bridge reads the portable format and optional simple cookies-from-browser override. More complicated raw options use direct extraction. Mismatches and timeouts fall back to the original command.

## Behavior and verification

A visible watch page waits 650 ms. Hovering over the player or thumbnail **mpv button** waits 180 ms. The bridge starts at most one speculative extraction at once and no more than one every five seconds. Busy hints may be dropped. A click on another video starts its own job. The current position is captured at click time. The launch guard coalesces duplicate clicks for up to 12 seconds or until mpv exits.

The cache holds four entries for up to 90 seconds, with a 60-second safety margin before signed URL expiry. Only public non-age-gated VOD results are eligible for reuse. Live, upcoming and restricted streams are excluded from reuse. Explicit time links and non-watch URLs use direct extraction. A failed prefetch has a 10-second cooldown. If cached media fails during opening, a Lua hook retries the original URL once in the same player. Later playback failures are left to mpv.

A real three-item Python tutorial playlist confirmed SPA navigation, hover signaling and timestamp handoff. Three simultaneous prefetch hints and two launches produced one extraction and one player. Forced HTTP 403s on both tracks recovered at 6.533 s for a 6.500 s request. mpv reported the earlier error in its eventual exit code despite rendering the retry. A separate forced extraction failure also recovered. Live and upcoming exclusions were unit-tested. Private, age-restricted and scheduled premiere playback were not tested with real accounts.

## Reproduce

From this repository directly inside the portable directory, use Node with Playwright and installed Edge, Python with psutil, and the bundled Deno. Set PLAYWRIGHT_PATH if Playwright is outside Node's normal module lookup. The harness uses ports 49732 and 49739. Each benchmark opens short muted mpv windows. The diagnostic script assumes the tested Firefox cookie override and keeps traffic details out of its output.

```powershell
..\deno.exe test mpv-handler
node tools/latency/run.cjs 3
python tools/latency/profile.py
..\deno.exe run -A tools/latency/recovery.js
..\deno.exe run -A tools/latency/recovery.js --fail-extraction
```

For the baseline use the same tools in a separate checkout of f9e0726 under the portable directory with the same portable configuration. The original hook spawns yt-dlp inside mpv, outside the harness's bridge extraction counter. Count one per successful original hook call.
