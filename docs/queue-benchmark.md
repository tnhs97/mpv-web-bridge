# Queue transitions and native sidebar traffic

Windows, 31 December 2026. The [individual runs](queue-benchmark.csv) compare the local v2.9.3 build before and after queue prediction and native playback events. Each run started a fresh bridge and player, with the native sidebar and the normal best-available format selection. No browser watch-page prefetch was involved.

## YouTube queue

| Metric | Before | After |
|---|---:|---:|
| Median end-of-file to next playback | 6,281 ms | 373.5 ms |
| Range of six gaps | 6,089–7,131 ms | 317–506 ms |
| Cache hits on subsequent entries | 0/6 | 6/6 |
| Native sidebar state requests across three runs | 150 | 9 |
| State responses with HTTP 503 during startup or transition | 72 | 0 |

Each of three runs per build played [M7lc1UVf-VE](https://www.youtube.com/watch?v=M7lc1UVf-VE), [jNQXAC9IVRw](https://www.youtube.com/watch?v=jNQXAC9IVRw) and [YE7VzlLtp-4](https://www.youtube.com/watch?v=YE7VzlLtp-4) in that order. The harness sought to the last 19 seconds of the first video, played the short second video through and let the third run for about four seconds. All transitions used natural EOF. The bridge logged claims and the video ID returned for each sidebar state. The CSV counts all successful claims, including the initial one.

Timing uses one monotonic clock in the IPC client, from mpv's `end-file` event to the next `playback-restart`. This measures player readiness, not a display flip. Initial startup is excluded from the gap summary. The first-playback column includes launching the isolated bridge. These were consecutive trials against public servers, with no control over CDN caching or bandwidth. They measure the combined change on this PC.

## Twitch replay

The same [Twitch recording](https://www.twitch.tv/videos/2973002131) ran once per build. At 4.5 seconds of playback the harness paused for eight seconds, sought to 70 seconds while paused, waited 3.2 seconds and resumed for another 4.5 seconds.

| Metric | Before | After |
|---|---:|---:|
| State requests during the eight-second pause before seeking | 13 | 0 |
| Total state requests | 36 | 18 |
| Seek command to first state response at 70 seconds | 747 ms | 242 ms |
| Messages returned at 70 seconds | 22 | 22 |

The request counts cover `/replay/state`, not every IPC message. During playback, the native VOD panel still requests snapshots when mpv's clock advances. YouTube needs only the initial state for each file. The Edge fallback keeps its own polling. The VOD timing is a single sample and depends on Twitch availability.

## Repeating the test

Run from the repository root with Node.js, the installed native host, the cache adapter and the portable player. Leave `MPV_YT_PREFETCH` and `MPV_YT_CACHE` at their defaults. The harness opens a muted, nonactivating player on a separate loopback bridge. It requires a background-capable native host and skips unsupported builds. Each mode starts a new process. Public recordings may expire.

```powershell
node tools/queue-benchmark.mjs youtube
node tools/queue-benchmark.mjs vod
node tools/queue-benchmark.mjs reorder
node tools/queue-benchmark.mjs mixed
node tools/queue-benchmark.mjs append
```

The last three modes are extra checks, excluded from the six-gap median. Reorder promotes the third item during the prediction window. Mixed begins with the Twitch recording. Append starts a single video and adds the other two after 44 seconds, beyond the first 35-second claim window.

| Additional check | First gap | Second gap | Observed behavior |
|---|---:|---:|---|
| Reorder | 367 ms | 367 ms | Playback and sidebar followed the order 1, 3, 2. |
| Mixed | 465 ms | 389 ms | Twitch replay switched to YouTube comments. Both YouTube claims succeeded. |
| Late append | 309 ms | 409 ms | Both items appended at 50.9 seconds from launch. The player claimed them at 71.8 and 91.0 seconds. |
