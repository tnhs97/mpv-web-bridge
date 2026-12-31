# Emote Cache & Predictive Prefetching Benchmark Report

These historical measurements predate the background-only benchmark runner. See the [individual runs](emote-cache-benchmark.csv).

## 1. Architecture & Cache Locations

The emote caching and loading subsystem is split across Rust (`native-host/`) and Deno (`mpv-handler/`):

### Multi-Level Emote Lookup Order
1. **Bounded Decoded RAM/GPU Cache**: 256 entries / 64 MiB LRU cache. Preserved across recording switches while channel catalogs isolate mappings.
2. **Shared In-Flight Request Deduplication**: Dynamic priority/mode upgrade (`Visible` upgrades queued prefetch/warm-only jobs).
3. **Native Persistent Disk Cache**:
   - Path: `%LOCALAPPDATA%\mpv-web-bridge\cache\emotes\<shard>\<sha256>.mwb`
   - Structure: 256 two-hex-char shard buckets, single framed `MWBEC1\0\0` file containing JSON metadata + raw original compressed WebP/GIF/PNG/JPEG/AVIF bytes.
   - Concurrency & Safety: Atomic temp writes + Windows `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)`, shared-read multi-process concurrency, corruption/truncation auto-recovery, HTTP `Cache-Control` / `Expires` / `ETag` / `Last-Modified` 304 conditional revalidation, offline stale fallback, background bounded LRU + 30-day max-age maintenance with exclusive `maintenance.lock`.
   - Defaults: 512 MiB max size, 30 days max age.
4. **Optional Read-Only Chatterino Disk Cache**:
   - Paths: `<mpvDir>\chatterino\Cache`, `%APPDATA%\Chatterino2\Cache`, `%LOCALAPPDATA%\Chatterino2\Cache`.
   - Never modified, never duplicated into native disk cache.
5. **Remote Allowlisted HTTPS CDN**:
   - Domains: `cdn.7tv.app`, `static-cdn.jtvnw.net`, `files.kick.com`.
   - Validates decode before persisting; never stores cookies, auth headers, query-string/signed URLs, `Cache-Control: no-store`, or HTTP error responses.

### Persistent Emote Catalog Cache (`mpv-handler/seventv.ts`)
- Default dir: `%LOCALAPPDATA%\mpv-web-bridge\cache\catalogs\` (`global.json`, `twitch-<id>.json`, `kick-<slug>.json`, `kick-channel-map.json`).
- Stale-while-revalidate (SWR): 15-minute freshness, 7-day immediate non-blocking stale fallback (background refresh with `refreshing: true` + deterministic `revision` hash so `ipc.rs`/`replay.rs` updates active chat automatically for renamed, removed, and replaced emotes), 30-day offline network-error fallback, strict channel isolation.

### Predictive Emote Loading (`mpv-handler/replay.ts`, `native-host/src/replay.rs`, `native-host/src/emotes.rs`)
- 4-tier priority queue (`Visible > Imminent > NearViewport > Frequent`) over 6 worker threads.
- Uses upcoming messages already buffered in `replay.ts` (`(time, time + 30s]`, default Rust lookahead 25s) as deduplicated token/native-ID hints without leaking future rows or making extra replay API calls.
- Imminent `<= 8s` emotes decode early into RAM (bounded below 75% RAM threshold); further-ahead and frequent emotes use `WarmDiskOnly` (compressed bytes only, avoiding speculative animation decoding).
- Seek/switch cancels obsolete prefetch jobs immediately via monotonic `prefetch_epoch`.

### Configuration (env vars override `host-settings.json` `emote_cache` block)
- `MPV_EMOTE_CACHE` (`0`/`1`, default `1`), `MPV_EMOTE_CACHE_DIR`, `MPV_EMOTE_CACHE_MAX_MB` (default `512`, `16..=8192`), `MPV_EMOTE_CACHE_MAX_AGE_DAYS` (default `30`, `1..=365`)
- `MPV_CHATTERINO_CACHE` (`0`/`1`, default `1`), `MPV_CHATTERINO_CACHE_DIR`
- `MPV_EMOTE_PREFETCH` (`0`/`1`, default `1`), `MPV_EMOTE_PREFETCH_SECS` (default `25`, `5..=60`)
- `MPV_EMOTE_CATALOG_CACHE` (`0`/`1`, default `1`), `MPV_EMOTE_CATALOG_CACHE_DIR`
- `MPV_EMOTE_DIAG` (optional JSON path or `stderr` for opt-in diagnostics)

### Cache Management & Diagnostics
- `.\tools\emote-cache.ps1 -Action stats` / `-Action clear` (with `-EmotesOnly`; explicitly refuses to touch Chatterino paths)
- `.\mpv-handler\mpv-host.exe --cache-stats` / `--clear-cache`
- `GET http://127.0.0.1:47832/health` includes `emoteCatalogCache` stats.
- Rollback backups preserved: `mpv-handler\mpv-host.pre-emote-cache.bak` (pre-cache GPUI) and `mpv-handler\mpv-host.egui.bak` (historical egui).

---

## 2. Chatterino 2.5.6 Compatibility Findings

- `NetworkData::getHash()` hashes lowercase hex `SHA-256(url + concat(request.rawHeaderList()))` — header **names** only, not values.
- `NetworkRequest::initializeDefaultValues()` sets `"User-Agent"`. Qt 6 (`chatterino.exe` 2.5.6) lowercases header names in `rawHeaderList()`, yielding `SHA-256(url + "user-agent")` (Qt 5 fallback: `"User-Agent"`).
- Flat directory of raw compressed image bytes, no metadata/envelopes, 14-day mtime cleanup in `RunGui.cpp`.
- **Verified exact hits in installed `chatterino\Cache`**: Twitch native emotes match exact keys (e.g., Kappa 2.0 `https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0` -> `d5bdda6644e3...`, 1,621 bytes PNG; `caedALLO` 1.0 GIF).
- **Verified Chatterino7 AVIF reuse (`zenavif` / `rav1d-safe`)**: Upstream `chatterino2-2.5.6` (`SeventvEmotes.cpp`) caches 7TV emotes as `.webp` (`1x.webp`–`4x.webp`), while the installed **Chatterino7 fork** caches them as **AVIF** (`avif` static / `avis` animated: 45/45 global at `1x.avif`, 13/45 at `2x.avif`, 18/21 VOD 2973002131 emotes as `.avif`). Using pure-Rust `zenavif 0.2.0` (`rav1d-safe` SIMD decoding), `lookup_chatterino()` checks exact URL (`2x.webp`) first and then equal-or-higher resolution Chatterino7 AVIF equivalents (`2x.avif` → `4x.avif` → `3x.avif`), decoding both static and animated AVIFs directly (~5 ms in unit benchmarks for `Clap` 2-frame `[58, 64]` and `LO` `[256, 128]`) without downgrading to `1x` or duplicating into the native disk cache. Chatterino's own cache remains strictly read-only (`3,888` files, `104,207,004` bytes unchanged).

---

## 3. Benchmark Results (1 January 2027, Windows, CUA Driver, 2560×1440 144 Hz landscape & 1080×1920 60 Hz portrait)

- **Test Assets**: Twitch VOD `https://www.twitch.tv/videos/2973002131` (Caedrel, `t=70s`, 8–9 animated 7TV emotes); Kick VODs `https://kick.com/xqc/videos/01a2c408-c5d8-7399-a5ae-94aa744f8f2f` (`t=1800s`) and `01a2b92f-fe60-71f0-b530-fa732e241249` (same-channel switch).

### Gate 1 Untouched Baseline (3 trials/monitor avg)
- **Wide 144 Hz**: CPU 11.73%, Private 104.68 MiB, First Move 4.10 ms, Settle 139.90 ms, Redraw Med/p95/p99 6.90 / 8.14 / 8.90 ms, 8 anim emotes / 1,782–1,840 frame changes; 4–8 gray placeholders visible at `00:01:14`.
- **Tall 60 Hz**: CPU 10.63%, Private 104.36 MiB, First Move 4.05 ms, Settle 146.14 ms, Redraw Med/p95/p99 16.59 / 16.79 / 17.18 ms, 8 anim emotes / 1,549–1,704 frame changes.

### Gate 3 Paired Trials on Twitch VOD `2973002131` (3 trials/cell medians, link to [emote-cache-benchmark.csv](emote-cache-benchmark.csv))
- **Wide 144 Hz (A-diag cache off → B-cold native → C-warm native)**:
  - `first_emote_ready_ms`: `2,722 → 2,567 → 27 ms` (−99.0%)
  - `all_visible_emotes_ready_ms`: `2,722 → 2,567 → 66 ms` (−97.6%)
  - `first_animated_frame_ms`: `2,722 → 2,567 → 27 ms` (−99.0%)
  - `placeholder_duration_ms`: `4,695 → 4,293 → 40 ms` (−99.1%); `placeholder_render_frames`: `103 → 130 → 5` (−95.1%)
  - `network_downloads`: `19 → 31 → 0` (−100%); `downloaded_bytes`: `1,769,749 → 2,252,157 → 0 B`; `avoided_network_bytes`: `0 → 1,816,236 → 4,968,197 B`
  - `disk_read_us_avg`: `0 → 413 → 529 µs` vs `network_fetch_us_avg`: `977,962 → 838,658 → 0 µs`; `decode_us_avg`: `9,059 → 7,220 → 8,810 µs`; `gpu_prepare_us_avg`: `178 → 214 → 270 µs`
  - CPU / Private MiB: `8.56% / 105.39 → 12.45% / 112.94 → 9.72% / 115.22`
  - Scroll redraw med/p95/p99: `6.87/7.85/8.22 → 6.91/7.71/8.19 → 6.93/7.77/8.00 ms`; animated 7TV emotes/changes: `8/1,737 → 8/1,732 → 9/2,679`

- **Tall 60 Hz (A-diag → B-cold → C-warm)**:
  - `first_emote_ready_ms`: `2,619 → 2,512 → 18 ms` (−99.3%)
  - `all_visible_emotes_ready_ms`: `2,619 → 2,512 → 59 ms` (−97.7%)
  - `first_animated_frame_ms`: `2,619 → 2,512 → 18 ms` (−99.3%)
  - `placeholder_duration_ms`: `4,673 → 3,819 → 31 ms` (−99.3%); `placeholder_render_frames`: `87 → 104 → 5` (−94.3%)
  - `network_downloads`: `18 → 31 → 0` (−100%); `downloaded_bytes`: `1,257,517 → 2,252,157 → 0 B`; `avoided_network_bytes`: `0 → 1,816,236 → 4,672,333 B`
  - `disk_read_us_avg`: `0 → 515 → 477 µs` vs `network_fetch_us_avg`: `910,465 → 810,658 → 0 µs`; `decode_us_avg`: `6,101 → 7,155 → 8,644 µs`; `gpu_prepare_us_avg`: `130 → 207 → 213 µs`
  - CPU / Private MiB: `9.73% / 105.24 → 10.70% / 117.90 → 7.58% / 120.21`
  - Scroll redraw med/p95/p99: `16.62/16.73/16.79 → 16.60/16.73/16.78 → 16.60/16.75/16.79 ms`; animated 7TV changes: `1,639 → 1,693 → 2,415`

### Additional Scenarios
- **Kick B-cold → C-warm**: Wide `all_vis_ms 261 → 33 ms`, Tall `1,714 → 29 ms`; `network_downloads 12 (799,548 B) → 0 (0 B)`; `placeholder_render_frames 62/49 → 4/4`; 0 placeholders in screenshots.
- **D1 (Real Chatterino7 cache with `zenavif` AVIF decoding)**: `chatterino_hits = 7` across VOD 2973002131 (`Clap`, `LO`, `LOL`, `OOOO`, `dwerk`, `o`, `xdding`, `0` decode failures, `chatterino_read_us_avg = 614 µs`), cutting first-run cold CDN downloads from `2,252,157 B` (B-cold) to `1,136,690 B` (**−49.5%**), with `0` duplication of Chatterino-served emotes into the native disk cache and `0` modifications to `chatterino\Cache` (`3,888` files, `104,207,004` bytes unchanged). (Prior to adding `zenavif`, the same run recorded `chatterino_avif_mismatches = 5` and `0` AVIF hits.)
- **D2 (Chatterino2 WebP+PNG+GIF fixture)**: `chatterino_hits = 35`, `network_downloads = 0`, `avoided_network_bytes = 1,856,563`, `native disk_entries = 0`, `all_vis_ms = 94 ms`.
- **E (Repeated Seeking 70→180→300→70→180s)**: `125` disk hits, `12,187` RAM hits, `2,600,630 B` avoided, `prefetch_hits = 16`, 0 placeholders on revisit.
- **F (Same-channel Kick xQc VOD1→VOD2)**: `0` network downloads, `29 ms` all visible ready, `693,542 B` avoided.
- **G (Cross-channel Twitch Caedrel → Kick xQc)**: Clean channel isolation, `0` corruptions.
- **H (Simultaneous Dual Players sharing cache)**: Wide (`9.68%` CPU, `88.50 MiB`) + Tall (`11.55%` CPU, `92.06 MiB`), `0` corruptions.
- **I (CDN Unavailable via `HTTPS_PROXY=http://127.0.0.1:1`)**: `38` disk hits, `0` network downloads, `1,876,635 B` avoided, `64 ms` all visible ready, 0 placeholders in screenshot.
- **J (Extended 45s Animated Playback)**: `29,685` RAM hits, `238` disk hits, `10,653,865 B` avoided, Private MiB plateaued at `145.52 MiB` (max `145.77 MiB`), disk `60` entries (`2.97 MB`), `0` corruptions.

### Automated Tests
33 Rust unit tests (`cargo +1.101.0 test`, including real Chatterino7 static + animated AVIF decode verification), 53 Deno tests (`deno task test`), `cargo fmt --check`, `cargo clippy`, `deno task check`, `deno task lint` all pass with zero warnings on release build.

### Remaining Limitations
- Chatterino7 entries cached only at `1x.avif` (lower resolution than `2x.webp`) are intentionally not downgraded from `2x`, falling back once to our native `2x.webp` cache to preserve HiDPI/zoom crispness (`2x.avif`, `4x.avif`, and `3x.avif` reuse directly).
- First cold run with prefetch enabled downloads ~31 emotes (`2.25 MB`, or `1.14 MB` with Chatterino7 AVIF reuse) vs ~19 (`1.77 MB`) without prefetch because upcoming 25s lookahead emotes are warmed proactively.
- Slightly higher warm private RAM (~10–15 MiB) due to holding ~26 decoded animated emotes instead of ~18–19.
- Redraw intervals measure host update timing rather than display scanout.
