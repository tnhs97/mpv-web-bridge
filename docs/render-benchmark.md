# Native sidebar scrolling on Windows

31 December 2026 · Rust release builds · 364 × 1,345 point sidebar

| Panel | Median work per redraw | Change | 95th percentile | Median interval | 95th percentile interval |
| --- | --- | --- | --- | --- | --- |
| YouTube comments | 134.7 → 106.9 µs | −20.6% | 391.7 → 364.4 µs | 6.566 → 6.568 ms | 7.275 → 7.354 ms |
| Twitch replay | 174.6 → 114.9 µs | −34.2% | 316.5 → 236.0 µs | 6.502 → 6.502 ms | 6.845 → 6.883 ms |

The panels did less work during scrolling. The typical delay between redraws stayed essentially the same and the 95th percentile interval increased slightly. These measurements give no evidence of smoother presentation. They exclude GPU rendering, desktop composition and the mpv video surface.

## What changed

- The replay panel keeps parsed chat tokens, sender labels and timestamps with the last 300 messages. Late 7TV catalogs refresh those tokens. Plain messages use one selectable label. Inline emotes still use the animated image renderer.
- Ordinary comment headers use a single styled label. The panel skips more offscreen rows, parses each timestamp line once per draw and remeasures only the affected thread after a reply or translation changes. Width and scale changes still trigger reflow.

## Method

The baseline was the local host before these rendering edits, with the same timer and input hook. Both builds played [Big Buck Bunny](https://www.youtube.com/watch?v=YE7VzlLtp-4&t=8s) from 8 seconds and [Twitch VOD 2973002131](https://www.twitch.tv/videos/2973002131?t=0h1m10s) from 70 seconds in mpv. The panels fetched real data on each launch. YouTube loaded 20 comments. Twitch grew from 31 to 50 messages. Comment order and network timing can vary.

An isolated bridge starts each player and observes playback over IPC. Once the player is ready and five rows are available, the host warms up for four seconds. It sends 80 one-notch impulses into the existing scroll smoother at 100 ms intervals, reversing every ten. The host times each sidebar draw with a monotonic clock and records start-to-start intervals. The trace is written once after the last impulse. The tool checks that video time advanced and the panel moved.

[Individual runs](render-benchmark.csv) include one shorter Twitch run with only 185 points of movement. Its cause was unconfirmed. We repeated it and excluded it from the comparison because both baseline runs moved 425 points. The table pools two matched runs per panel per build using nearest-rank percentiles, covering 10,121 redraw intervals. YouTube moved 741–745 points. The Twitch results apply to the shared replay renderer. Kick and embedded live Chatterino were not benchmarked.

## Repeat on the installed build

Run from the project root with fresh output paths and the sidebar visible. Leave the window size unchanged. Twitch recordings can expire.

```powershell
.\native-host\install.ps1
node tools/render-benchmark.mjs youtube "$env:TEMP\render-yt.csv"
node tools/render-benchmark.mjs twitch "$env:TEMP\render-twitch.csv"
```

The [runner](../tools/render-benchmark.mjs) sets `MPV_RENDER_BENCH` only on its private bridge process. Normal playback has no automated scrolling or trace output.
