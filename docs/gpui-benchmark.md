# GPUI native host compared with egui

## Full-parity GPUI production host (1 January 2027)

The consolidated GPUI 0.3.0 implementation in [`native-host/`](../native-host/Cargo.toml) (Rust `1.101.0`) replaced egui/eframe and is installed at `mpv-handler\mpv-host.exe`. The prior egui executable is retained at `mpv-handler\mpv-host.egui.bak` for rollback (`Copy-Item mpv-handler\mpv-host.egui.bak mpv-handler\mpv-host.exe -Force`).

Setting `inactive_frame_interval: None` resolved the 30 FPS inactive-window throttle during Twitch scroll traces, and `VBlankPacer` (DXGI `WaitForVBlank` + timer fallback) aligns the 60 Hz portrait display to its native refresh interval.

### Paired alternating CUA Driver benchmarks (2 trials per cell, 16 runs)

| Panel | Display | Target ms | egui → GPUI CPU (% 1 core) | egui → GPUI Private MiB | Travel pt | First move ms (egui → GPUI) | Settle ms (egui → GPUI) | Median interval ms (egui → GPUI) | Animated 7TV (GPUI) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| YouTube | 144 Hz landscape | 6.94 | 6.41 → **5.73** | 211.9 → **82.3** | 180.0 | 0.95 → 5.11 | 140.62 → 142.25 | 6.91 → **6.84** | — |
| YouTube | 60 Hz portrait | 16.67 | 7.68 → **3.79** | 210.7 → **84.8** | 180.0 | 0.96 → 4.38 | 146.44 → 145.84 | 16.57 → **16.59** | — |
| Twitch | 144 Hz landscape | 6.94 | 22.37 → **8.85** | 232.6 → **104.3** | 180.0 | 0.96 → 4.44 | 141.27 → 141.64 | 6.92 → **6.92** | 8 emotes / 1,729–1,771 changes |
| Twitch | 60 Hz portrait | 16.67 | 51.35 → **8.85** | 232.9 → **108.6** | 180.0 | 16.71 → **3.46** | 149.89 → **141.54** | 16.65 → **16.58** | 8 emotes / 1,678–1,720 changes |

- **Twitch 60 Hz CPU dropped 5.8×** (`51.35% → 8.85%`) and **Twitch 144 Hz CPU dropped 2.5×** (`22.37% → 8.85%`).
- **Private memory dropped 53–61%** across every scenario (`211–233 MiB → 82–109 MiB`).
- **Pacing locked to each monitor's refresh interval** (`6.84–6.92 ms` on 144 Hz, `16.58–16.59 ms` on 60 Hz).
- `node tools/queue-benchmark.mjs vod` passed (`ok: true`, 0 `/replay/state` requests during the 8-second pause, 265 ms seek sync at 70 s). `node tools/queue-benchmark.mjs mixed` passed (`ok: true`, 557 ms Twitch→YouTube gap, 477 ms YouTube→YouTube gap, both `/yt/claim` 200 cache hits).
- **Kick VOD replay** (`xqc` VOD `01a2c408-c5d8-7399-a5ae-94aa744f8f2f`, `t=1800s`): verified on both physical monitors (`95.2–102.2 MiB` private memory), green `Kick` header, real messages, native Kick & 7TV emotes, clean `WM_CLOSE` shutdown.
- **Live Twitch embedded Chatterino** (`eslcs`): verified child attachment (`chatterino.exe`) and resize on both physical monitors (`63.5–66.4 MiB` host private memory). Note: `PrintWindow` screenshot capture shows black inside the embedded Qt child HWND region (a known `PrintWindow` limitation with DirectComposition child surfaces).

These redraw intervals measure host updates rather than final display scanout.

## Historical prototype measurements (31 December 2026)

Windows · 31 December 2026 · CUA Driver · release builds

Historical comparison from the initial GPUI prototype before consolidation into `native-host/`. At that time, the prototype used less private memory and host CPU in each short run, while still refreshing faster than the 60 Hz portrait monitor could display.

## Measurements

CPU is process CPU time as a percentage of one logical core. Memory is median private process memory. Both exclude mpv, Deno, CUA Driver and dedicated GPU memory. Each cell shows egui → GPUI.

| Panel | Display | CPU | Private MiB | First movement ms | Settled ms | Median interval ms | p95 interval ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Twitch | 144 Hz | 25.08 → 12.64 | 234 → 105 | 1.99 → 3.81 | 143.14 → 142.28 | 6.92 → 6.90 | 7.22 → 7.74 |
| Twitch | 60 Hz | 49.39 → 10.11 | 229 → 99 | 16.87 → 3.41 | 150.03 → 141.28 | 16.67 → 6.96 | 17.54 → 8.07 |
| YouTube | 144 Hz | 8.36 → 5.25 | 213 → 82 | 0.97 → 2.49 | 140.55 → 140.24 | 6.92 → 6.88 | 7.36 → 8.04 |
| YouTube | 60 Hz | 7.78 → 5.44 | 213 → 83 | 0.90 → 3.84 | 145.75 → 142.16 | 16.62 → 6.87 | 17.00 → 8.16 |

[Full results](gpui-benchmark.csv) include the number of changed 7TV frame IDs. All eight runs measured a median of 180 logical points per notch. First movement was later in GPUI in three of four comparisons. The large portrait Twitch CPU difference needs replication. The 60 Hz display refreshes every 16.67 ms, so an application update every 7 ms cannot establish smoother presentation. These measurements stop at the host update. They do not measure GPU completion, scanout, dropped display frames or input-to-photon latency.

## Method

- Played [Twitch recording 2973002131](https://www.twitch.tv/videos/2973002131?t=0h1m10s) from 70 seconds and [Big Buck Bunny](https://www.youtube.com/watch?v=YE7VzlLtp-4&t=8s) from eight seconds. The runner checked mpv playback time over IPC. Each Twitch trace went from 31 to 63 messages, each YouTube trace had 20 comments. Both hosts use the same [bridge IPC and replay requests](../native-host/src/ipc.rs) and [wheel interpolation](../native-host/src/motion.rs).
- CUA Driver placed the window on the 2560 × 1440 landscape monitor or 1080 × 1920 portrait monitor, confirmed its bounds and took screenshots. It sent two one-notch wheel inputs away from the initial edge and two back. One run per combination, alternating host order across pairs. The desktop was unlocked. Only complete traces were included. Earlier development runs during compilation were excluded.
- The [shared trace](../native-host/src/trace.rs) warmed up for four seconds after playback and at least five rows were ready. Each wheel event was compared with the previous offset. First change and settling use a 0.1-point threshold and the final position within 300 ms. Timing summaries are medians over four notches, with intervals pooled during motion. CPU and private memory are sampled over roughly eight seconds including still periods.
- The [animation counter](../native-host/src/frame_trace.rs) tracks frame changes per visible 7TV URL at draw time. All four Twitch traces contained the same eight changing URLs. Counts for egui and GPUI were 2,030 and 1,861 on landscape and 1,385 and 1,320 on portrait. Counts cover initial painting through trace completion and depend on visibility, start time and frame scheduling. They are not display FPS.
- The prototype embeds the actual mpv video child and renders a first page of comments with avatars, or a bounded Twitch replay with native and animated 7TV images. The title, controls, text wrapping and emote stacking differ. Replies, translations, clickable timestamps, interactive sidebar controls, live Chatterino integration, complete fullscreen handling and long-list virtualization are outside this prototype. GPUI checks worker results every 25 ms. The comparison measures two implementations with different features and render backends, not an isolated framework cost.

## Repeat

Use the Windows setup from the [wheel tests](scroll-benchmark.md) with the Rust 1.101.0 toolchain installed alongside the regular Rust toolchain. Run from the repository root with both displays attached. Both binaries must support background startup. The original egui backup lacks that support, so the default comparison skips before launching either player. Use a compatible baseline with `-BaselineExe` or run the [single-host wheel test](scroll-benchmark.md).

The host starts hidden and appears at the bottom of the window stack without activation. Placement preserves z-order. The runner targets that window for background scrolling and stops if delivery is unavailable or unconfirmed. Keep the historical measurements above separate from runs under these conditions.

```powershell
.\tools\compare-hosts.ps1
```

The [runner](../tools/compare-hosts.ps1) builds `native-host` (GPUI), places it alongside the baseline executable (`-BaselineExe`, default `mpv-handler\mpv-host.egui.bak`) in its own test directory, and launches isolated Deno bridges. The production executable is left in place. A new temporary folder contains the traces, resource measurements, animation counters and CUA screenshots. Twitch VODs can expire.
