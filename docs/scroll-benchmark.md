# Wheel travel and pacing on both monitors

31 December 2026, Windows, release builds. The native sidebar moved **180 points per notch** in all 16 post-change measurements. The previous median was 76. The new host requests VSync and animates toward one destination over 140 ms. Additional wheel input carries forward unfinished travel and velocity. Reversing discards the old tail.

| Video and display | Travel before → after | Time to settle, ms | First offset change, ms | Redraw interval, ms |
| --- | --- | --- | --- | --- |
| YouTube 144 Hz | 76 → 180 | 178.5 → 139.6 | 4.8 → 0.9 | 6.37 → 6.91 |
| Twitch 144 Hz | 76 → 180 | 180.0 → 139.1 | 5.2 → 1.0 | 6.23 → 6.94 |
| YouTube 60 Hz | 76 → 180 | 181.1 → 142.9 | 5.2 → 1.0 | 1.66 → 16.57 |
| Twitch 60 Hz | 76 → 180 | 179.6 → 149.7 | 5.3 → 16.8 | 6.40 → 16.66 |

Each row compares four separate wheel events per build. [Per-event results](scroll-benchmark.csv) include the first baseline Twitch landscape movement of 74 points during chat updates. The baseline sometimes redrew in bursts, including 118 updates during the first portrait YouTube notch. The new cadence closely followed the expected 6.94 ms and 16.67 ms refresh intervals. Twitch on the portrait screen took one refresh to start moving. All four cases finished sooner.

## How it was measured

CUA Driver placed the real host window entirely on the selected monitor, confirmed the frame bounds, captured the panel and delivered individual foreground wheel inputs after background delivery was refused. The bridge played [Big Buck Bunny](https://www.youtube.com/watch?v=YE7VzlLtp-4&t=8s) from 8 seconds and [Twitch VOD 2973002131](https://www.twitch.tv/videos/2973002131?t=0h1m10s) from 70 seconds. The player clock was checked over IPC. The right panel was 364 × 734 points on the 2560 × 1440 monitor. The bottom panel was 694 × 580 points on the 1080 × 1920 monitor.

Each trace contains two steps away from the initial edge and two back. The host records the wheel event and panel offset on each update. Travel is the absolute change within 300 ms. First movement and settling use a 0.1-point threshold from the initial and final offsets. The table uses medians across the four events. Redraw interval pools update intervals during motion. Timing starts inside the host and excludes OS input delivery and display scanout. These are small samples, with no direct browser comparison. An interrupted locked-screen run was repeated. Burst and fractional handling were tested separately in Rust.

## Repeat

Use an unlocked Windows desktop, Python with psutil and pywin32, CUA Driver, Node and the installed release host. The results above used the old input method. Current runs use only background wheel delivery to the test window. If placement or delivery fails, skip the run. The tool writes a CSV, screenshots and isolated window settings beside the requested output file.

```powershell
.\native-host\install.ps1
foreach ($site in 'youtube','twitch') {
    foreach ($screen in 'wide','tall') {
        python tools/scroll-benchmark.py $site $screen "$env:TEMP\wheel-$site-$screen.csv"
    }
}
```

The [earlier rendering benchmark](render-benchmark.md) timed panel work with a fixed input sequence. It predates the wheel-distance change.
