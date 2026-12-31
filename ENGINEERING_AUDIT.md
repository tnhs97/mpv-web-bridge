# Engineering audit at 7cc8a01

**Historical reference.** Use the [personal playback roadmap](docs/playback-roadmap.md) to decide what to build. This audit predates the launcher, comments, proxy and testing changes. Its rankings and proposed fixes describe the checkout on the audit date.

<details>
<summary>Read the original audit and test results</summary>


**Audit date:** 2026-12-27\
**Audited commit:** `7cc8a01` (with uncommitted local `.gitignore` change adding `.zed/` preserved untouched)\
**Scope:** Full repository (`mpv-handler/`, `userscript/`, `portable_config/`, `tools/latency/`, `.agents/skills/fix-stream/`, docs, and launcher scripts)

---

## 1. Executive Summary

`mpv-web-bridge` is a focused, thoughtfully engineered Windows utility that bridges browser video playback to portable `mpv` via a loopback Deno HTTP server (`127.0.0.1:47832`), a browser userscript (`v2.7.0`), an optional stdlib-only Rust `yt-dlp` cache adapter (`youtube_cache.rs`), and companion side-by-side panels (Edge YouTube comments and Chatterino Twitch chat).

**Overall project health is strong.** The codebase is small (~3,650 LOC across all languages), has almost zero third-party dependencies (only `npm:eld@2.1.1/large`, lazily loaded), passes all static checks (`deno check`, `deno lint`, `deno test`, `node --check`, `node --test`, `rustc -D warnings`) cleanly, and demonstrates disciplined engineering in its YouTube prefetch cache (`v2.7.0`), benchmark harness, and security awareness around `X-MPV-Bridge` and one-use claim tickets.

However, a deep audit uncovered **one critical security/DoS gap (P0)**, **six high-value improvements (P1)** across performance, correctness, and UX, and **ten meaningful P2/P3 improvements** in maintainability, testing, modernization, and reliability:

- **Most urgent risk (P0):** `POST /yt/seek` and `GET /yt/comments/api` lack cross-origin request protection (`Origin` / custom header checks). Any website visited in the user's browser can trigger unbounded `powershell.exe` and `yt-dlp.exe` process spawning on the local machine via simple `no-cors` fetches or `<img>` tags.
- **Biggest measured resource waste (P1):** Window tiling (`tile-windows.ps1`) spawns Windows PowerShell, loads `System.Windows.Forms`, compiles inline C# via `Add-Type` (`csc.exe`), and stays resident polling every 400 ms until `mpv` exits. Measured on this machine: **1,988 ms** startup/compilation overhead and **75.7 MiB** resident working set **per paired video/stream**.
- **Biggest browser-wide performance/memory bug (P1):** The userscript's `fetch` sniffer bypasses its 512 KiB size guard whenever `Content-Length` is absent (`cl === 0`), buffering arbitrarily large chunked/CORS responses in memory via `res.clone().text()`. Worse, because the whitelist exit only runs in `window.top`, every cross-origin iframe on every non-whitelisted site runs `fetch`/`XHR` hooks and an unthrottled `MutationObserver` on `document.documentElement`, even when the user's custom whitelist is empty.
- **Key reliability/UX gaps (P1):** The disguised HLS proxy can take up to 15 s to probe (exceeding the userscript's 5 s `/play` timeout and lacking dedup), fails to proxy `#EXT-X-KEY`/`#EXT-X-MAP`/`#EXT-X-MEDIA` URIs, Streamlink + Chatterino tiling passes `MpvPid = 0` (grabbing an unrelated open `mpv` window), and `restart-bridge.bat` kills every `deno.exe` process globally even though the userscript's offline toast tells users to run it.

---

## 2. Current Architecture and Project Health

### Architecture Overview

| Component | Path | LOC | Role |
| --- | --- | ---: | --- |
| Userscript | `userscript/mpv-forwarder.user.js` | 995 | In-page player button, thumbnail hover button, `Alt+M` hotkey, iframe stream sniffer, YouTube prefetch hints, handoff pause/seek |
| HTTP Bridge | `mpv-handler/mpv-bridge.ts` | 737 | Loopback server (`127.0.0.1:47832`), URL routing, Streamlink/mpv/Edge/Chatterino launching, disguised HLS proxy |
| Comments & IPC | `mpv-handler/yt-comments.ts` | 858 | InnerTube API client + `yt-dlp` fallback, named-pipe mpv seeking, inline HTML/CSS/JS dark comments viewer |
| YouTube Cache | `mpv-handler/youtube-cache.ts` | 256 | In-memory extraction cache (4 entries, 90 s TTL), single-flight prefetch, one-use tickets |
| Rust Adapter | `mpv-handler/youtube_cache.rs` | 45 | Zero-dependency native binary acting as `ytdl_hook-ytdl_path` to claim cached JSON or fall back to `yt-dlp.exe` |
| Retry Hook | `mpv-handler/youtube-retry.lua` | 20 | Retries once in the same mpv window if cached signed URLs fail during open |
| Translation | `mpv-handler/comment-translation.ts` | 46 | Lazy `eld@2.1.1/large` non-English detection + BlinkTranslate CLI wrapper |
| Window Tiler | `mpv-handler/tile-windows.ps1` | 149 | Per-monitor DPI-aware flush side-by-side tiling + lifecycle watcher closing companion window on mpv exit |
| mpv Config & Lua | `portable_config/` | 80 | `mpv.conf`, `bring-to-front.lua`, `streamlink-hook.lua` |
| Launchers | `mpv-handler/*.bat`, `start-bridge.vbs` | 39 | Background startup, Registry Run key autostart, restart |
| Tooling & Tests | `tools/latency/*`, `*_test.ts`, `replay.mjs` | 679 | Playwright/Edge startup benchmarks, recovery smoke test, offline sniffer replay, 7 unit tests |

### Baseline Verification Results (All Passing)

Run against Deno `2.9.9` (TypeScript `6.0.3`), Node `v26.9.0`, `rustc 1.99.1`, `yt-dlp 2026.12.12`:

- `..\deno.exe check mpv-handler/mpv-bridge.ts mpv-handler/youtube-cache.ts mpv-handler/yt-comments.ts mpv-handler/comment-translation.ts` — **Pass (0 errors)**
- `..\deno.exe lint mpv-handler` — **Pass (6 files, 0 warnings)**
- `..\deno.exe test mpv-handler` — **Pass (4/4 tests)**
- `node --check userscript/mpv-forwarder.user.js` — **Pass**
- `node --test .agents/skills/fix-stream/scripts/replay.test.mjs` — **Pass (3/3 tests)**
- `rustc --crate-type bin --emit=metadata -D warnings mpv-handler/youtube_cache.rs` — **Pass (0 warnings)**

### Key Health Observations

- **Strengths:** Clean type safety, zero lint debt, minimal external dependency surface, disciplined YouTube cache design with real benchmark evidence (`docs/youtube-startup.md`), and thoughtful offline replay testing for the stream sniffer.
- **Weaknesses:** Top-level `Deno.serve` prevents unit testing `mpv-bridge.ts`; no `deno.json`/`deno.lock` or CI workflow; inconsistent CSRF/origin protection across bridge endpoints; heavy PowerShell runtime overhead on every paired launch; and several subtle browser-side performance and HLS proxy edge cases.

---

## 3. Top 10 Recommended Improvements

1. **[SEC-01] Lock down `/yt/seek` and `/yt/comments/api` against cross-origin process-spawn DoS** — Prevents any website from spawning unbounded `powershell.exe` and `yt-dlp.exe` processes.
2. **[PERF-01] Replace per-launch PowerShell `Add-Type` tiler + resident watcher with a compiled helper or Deno-managed lifecycle** — Saves ~2.0 s tiling delay and ~75.7 MiB RAM per open video/stream.
3. **[PERF-02] Cap userscript `fetch` sniffing to a 4 KiB stream read and short-circuit iframe hooks when whitelist is empty** — Eliminates unbounded RAM buffering on chunked binary fetches and browser-wide iframe overhead.
4. **[UX-01] Make `restart-bridge.bat` target only `mpv-bridge.ts` instead of `taskkill /F /IM deno.exe`** — Eliminates a footgun actively promoted by the userscript's offline toast.
5. **[CORR-01] Fix disguised HLS probe timeout mismatch (15 s vs 5 s) and extend launch deduplication** — Eliminates false timeout errors and duplicate `mpv` launches on slow custom CDNs.
6. **[CORR-02] Fix Streamlink + Chatterino tiling grabbing an unrelated existing `mpv` window (`MpvPid = 0`)** — Prevents tiling and closing the wrong `mpv`/Chatterino pair.
7. **[CORR-03] Proxy `#EXT-X-KEY`/`#EXT-X-MAP`/`#EXT-X-MEDIA` URIs in disguised HLS sessions and add segment fetch timeouts** — Fixes 403 failures on referer-gated encrypted or split-audio disguised HLS streams and prevents hung segment requests.
8. **[CORR-04] Unify Twitch reserved paths and native extractor host lists across bridge, userscript, and Lua hook** — Stops `twitch.tv/following` and `twitch.tv/browse` from launching Streamlink + Chatterino.
9. **[UX-02] Fix YouTube comments panel state bugs (reply toggle label, double-click duplication, sort race condition)** — Eliminates visible UI glitches in the companion panel.
10. **[ARCH-01 / TEST-01] Guard `Deno.serve` with `import.meta.main`, add `deno.json`/`deno.lock`, and expand unit tests + CI** — Unlocks unit testing for the bridge, HLS proxy, and InnerTube parser without live process spawning.

---

## 4. Prioritized Findings Table

| ID | Improvement | Category | Priority | Impact | Effort | Risk | Confidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SEC-01 | Protect `/yt/seek` & `/yt/comments/api` from cross-origin process-spawn DoS | Security | P0 | High | Low | Low | High confidence |
| PERF-01 | Replace per-launch PowerShell `Add-Type` tiler & 75 MiB resident watcher | Performance | P1 | High | Medium | Medium | Confirmed |
| PERF-02 | Bound `fetch` sniffer read to 4 KiB & skip iframe hooks on empty whitelist | Performance / Privacy | P1 | High | Low | Low | High confidence |
| UX-01 | Target only `mpv-bridge.ts` in `restart-bridge.bat` | UX / Reliability | P1 | Medium | Low | Low | Confirmed |
| CORR-01 | Align HLS probe budget with `/play` timeout & dedup non-YouTube launches | Correctness / UX | P1 | Medium | Low | Low | High confidence |
| CORR-02 | Fix Streamlink tiling `MpvPid = 0` matching existing `mpv` windows | Correctness | P1 | Medium | Low | Low | High confidence |
| CORR-03 | Proxy HLS tag URIs (`KEY`/`MAP`/`MEDIA`) & add `/hls/seg` timeout | Correctness | P1 | Medium | Medium | Low | High confidence |
| CORR-04 | Sync Twitch reserved paths & native host lists across all 3 runtimes | Correctness | P2 | Medium | Low | Low | Confirmed |
| UX-02 | Fix comments panel reply toggle, double-click duplication & sort race | UX / Correctness | P2 | Medium | Low | Low | Confirmed |
| PERF-03 | Throttle/scope top-window `MutationObserver` & skip hidden-tab polling | Performance | P2 | Medium | Low | Low | High confidence |
| ARCH-01 | Guard `Deno.serve` with `import.meta.main` & split monolithic modules | Architecture | P2 | Medium | Medium | Low | Confirmed |
| SEC-02 | Rotate/bound `bridge.log`, redact query strings, strip CRLF from `referer` | Security / Hygiene | P2 | Low-Med | Low | Low | Confirmed |
| TEST-01 | Add `deno.json`, `deno.lock`, CI workflow & bridge/parser unit tests | Testing / Workflow | P2 | Medium | Medium | Low | Confirmed |
| DEP-01 | Plan replacement for deprecated VBScript launcher & generalize BlinkTranslate discovery | Modernization | P2 | Low-Med | Low | Low | Confirmed |
| OBS-01 | Report cache-disable reasons in `/health` & deduplicate `BRIDGE_ORIGIN` | Observability / DX | P3 | Low | Low | Low | Confirmed |
| PERF-04 | Cache Streamlink PATH lookup & use unpacked `yt-dlp` in comment fallback | Performance | P3 | Low | Low | Low | High confidence |
| FEAT-01 | Add Kick live support to `streamlink-hook.lua` & reply pagination in comments | Features | P3 | Low | Low-Med | Low | High confidence |

### Quick Wins (High Value, Low Effort, Low Risk)

- **SEC-01:** Add `Origin` / `X-MPV-Bridge` checks, body limits, `yt-dlp` timeout, and `NotFound` check before PowerShell fallback (~30 lines).
- **UX-01:** Replace `taskkill /F /IM deno.exe` in `restart-bridge.bat` with a `Get-CimInstance Win32_Process` filter on `mpv-bridge.ts` (~3 lines).
- **PERF-02:** Early-return in iframes when `getUserWhitelist().length === 0`, and read at most 4 KiB via `res.clone().body.getReader()` (~15 lines).
- **CORR-04:** Sync `RESERVED_TWITCH` (`following`, `browse`, `u`, `messages`, `friends`) and native hosts (`v.redd.it`, `fb.watch`) (~10 lines).
- **UX-02:** Fix reply toggle label, disable button while loading replies, and add a request sequence counter to `loadComments()` (~15 lines).
- **SEC-02:** Strip `[\r\n]` from `referer`, redact URL query strings in `bridge.log`, and cap log file size (~20 lines).

---

## 5. Detailed Findings Grouped by Category

### Security and Privacy Hygiene

#### [SEC-01] Unauthenticated cross-origin `/yt/seek` and `/yt/comments/api` allow local process-spawn DoS

- **Priority:** P0
- **Confidence:** High confidence
- **Affected files:** `mpv-handler/mpv-bridge.ts` (L650–L663, L681–L689), `mpv-handler/yt-comments.ts` (L249–L375)
- **Current behavior:**
  - `POST /yt/seek` does not check `Origin`, does not require a custom header, and has no request body size limit. When `seekMpvViaPipe` fails to open `\\.\pipe\mpv-bridge-<ipcId>` (which always happens for an invalid/guessed `ipcId`), it unconditionally falls back to spawning `powershell.exe` to execute `NamedPipeClientStream.Connect(600)`.
  - `GET /yt/comments/api` does not require a custom header (`X-MPV-Bridge: 1`) and accepts arbitrary 11-character `v` IDs and unbounded `c` continuation tokens. If InnerTube returns no comment token (e.g., for a nonexistent ID like `aaaaaaaaaaa` or a video with comments disabled), `fetchYouTubeComments` falls through to `fetchViaYtDlpFallback`, spawning `yt-dlp.exe` with no `AbortSignal.timeout` and no concurrency cap.
- **Evidence:**
  - `mpv-bridge.ts:666-668` already enforces `req.headers.get("origin") !== LOCAL_BASE || reqUrl.origin !== LOCAL_BASE` and a `65536`-byte limit on `POST /yt/comments/translate`, proving the pattern is intended for comments-panel endpoints, but `POST /yt/seek` (L681–L689) omits both checks.
  - Any webpage can fire `fetch("http://127.0.0.1:47832/yt/seek", { method: "POST", mode: "no-cors", body: '{"ipc":"a","seconds":1}' })` or `new Image().src = "http://127.0.0.1:47832/yt/comments/api?v=aaaaaaaaaaa"` in a loop, bypassing CORS preflight and spawning dozens of `powershell.exe` (~75 MiB each) or `yt-dlp.exe` processes.
- **Recommended solution:**
  1. Require `Origin === LOCAL_BASE` (and a small body size cap, e.g. 1 KiB) on `POST /yt/seek`, and track active `ytIpcId` values in an in-memory `Set<string>` in `mpv-bridge.ts` (cleaned up on `child.status`), rejecting unknown IDs before touching the filesystem or PowerShell.
  2. In `seekMpvViaPipe`, only fall back to PowerShell if `Deno.open` fails with an error other than `Deno.errors.NotFound`.
  3. Require a custom header (e.g. `X-MPV-Bridge: 1`) on `GET /yt/comments/api` (sent by `fetch()` from the same-origin `/yt/comments` page, which simple cross-origin requests cannot set without a blocked CORS preflight).
  4. Add `AbortSignal.timeout(15_000)` and a single-flight / concurrency limit (e.g. max 1–2 concurrent fallback processes) to `fetchViaYtDlpFallback`.
- **Expected benefits:** Completely closes cross-site local process-spawning DoS vectors and avoids wasted PowerShell spawns when clicking timestamps after `mpv` has closed.
- **Trade-offs:** Direct manual `curl` calls to `/yt/comments/api` will need `-H "X-MPV-Bridge: 1"`. No impact on the comments UI or userscript.
- **Implementation effort:** Low (~1 hour).
- **Verification method:** Unit test `/yt/seek` and `/yt/comments/api` rejecting missing/foreign `Origin` or missing `X-MPV-Bridge` with `403`, and rejecting unknown `ipcId` without spawning PowerShell. Verify timestamp seeking still works in an active YouTube comments window.

#### [SEC-02] Unbounded synchronous `bridge.log` with raw signed URLs/tokens and unstripped CRLF in `referer`

- **Priority:** P2
- **Confidence:** Confirmed
- **Affected files:** `mpv-handler/mpv-bridge.ts` (L43–L50, L721–L725, L775)
- **Current behavior:** `logLine()` appends synchronously via `Deno.writeTextFileSync` on every request with no size cap or rotation, logging full launch command lines including signed CDN URLs and query tokens. Additionally, `ua` strips `[\r\n]` (L725), while `referer` (L721–L723) does not.
- **Evidence:** Direct inspection of `mpv-handler/bridge.log` shows 55 lines (16.1 KB) containing full signed media URLs with query tokens (`?t=...&s=...&e=...&rq=...`) and full page titles/referrers persisted on disk indefinitely.
- **Recommended solution:**
  1. Strip `[\r\n]` from `referer` just like `ua` (and validate via `new URL(referer)`).
  2. Redact query strings in logged URLs (e.g., log `origin + pathname + (search ? "?<redacted>" : "")` unless `MPV_BRIDGE_DEBUG_LOG=1` is set).
  3. Rotate or truncate `bridge.log` on startup (or when exceeding ~512 KiB) so it cannot grow unboundedly, and use async `Deno.writeTextFile` (or a small queued writer) to avoid blocking the event loop.
- **Expected benefits:** Prevents accidental credential/token leakage when sharing logs and caps disk growth.
- **Trade-offs:** Debugging signed query-parameter issues requires enabling `MPV_BRIDGE_DEBUG_LOG=1`.
- **Implementation effort:** Low (~30–60 minutes).
- **Verification method:** Unit test URL redaction and CRLF stripping; verify log rotation triggers above threshold.

---

### Performance and Resource Efficiency

#### [PERF-01] Per-launch PowerShell `Add-Type` C# compilation (~2.0 s) and ~75 MiB resident watcher per paired video

- **Priority:** P1
- **Confidence:** Confirmed
- **Affected files:** `mpv-handler/tile-windows.ps1` (L1–L180), `mpv-handler/mpv-bridge.ts` (L130–L152, L749, L797–L801)
- **Current behavior:** Every YouTube (with Edge comments) or Twitch (with Chatterino) launch spawns `powershell.exe -File tile-windows.ps1`. The script loads `System.Windows.Forms`, invokes `Add-Type -TypeDefinition` (which shells out to `csc.exe` to compile C# to a temp DLL on every run), polls up to 10 s to tile the windows, and then stays alive polling `IsWindow()` every 400 ms until `mpv` exits so it can post `WM_CLOSE` to the companion window.
- **Evidence:** Benchmarked directly on this machine (`powershell.exe -NoProfile` loading `System.Windows.Forms` + minimal `Add-Type` P/Invoke):
  - **Elapsed startup + compilation time:** `1,988 ms`
  - **Resident working set:** `75.7 MiB` per active paired video (3 open YouTube/Twitch windows = ~225 MiB and 7.5 wakeups/sec solely to watch for `mpv` exit).
  - Meanwhile, `mpv-bridge.ts:793` already awaits `child.status` on `mpv`, so the bridge already knows the exact moment `mpv` exits without polling!
- **Recommended solution:**
  - **Option A (Recommended, matches existing architecture):** Compile a small stdlib-only Rust helper (e.g. `tile-windows.rs` -> `tile-windows.exe`, using raw Win32 `extern "system"` FFI for `user32.dll`/`dwmapi.dll`/`kernel32.dll`, ~150 lines, zero crates — identical build story to `youtube_cache.rs`). Better yet, have it use `WaitForSingleObject(mpvProcessHandle, INFINITE)` instead of a 400 ms polling loop! Startup drops from ~2,000 ms to ~15 ms and RAM from ~75.7 MiB to ~2–3 MiB with 0% idle CPU. Keep `tile-windows.ps1` as automatic fallback when `tile-windows.exe` is not built.
  - **Option B (Zero extra build step):** Use `Deno.dlopen` (`--allow-ffi` in `start-bridge.vbs`) directly inside `mpv-bridge.ts` to call `SetWindowPos`/`DwmGetWindowAttribute`/`DwmSetWindowAttribute`/`PostMessage` and close the companion window in `child.status.then(...)`. Zero extra processes, zero resident RAM.
- **Expected benefits:** ~1.9 s faster window tiling on every YouTube/Twitch launch, ~73 MiB less RAM per open player, no `%TEMP%` C# compilation churn, and zero 400 ms polling wakeups.
- **Trade-offs:** Option A adds a second optional `rustc` binary (or one combined helper); Option B requires `--allow-ffi` in `start-bridge.vbs` and writing Win32 struct layouts in JS.
- **Implementation effort:** Medium (~3–5 hours).
- **Verification method:** Benchmark tiling time and process working set before/after on a YouTube video + Edge comments panel and verify multi-monitor DPI scaling and close-on-exit behavior.

#### [PERF-02] Unbounded memory buffering in `fetch` sniffer (missing `Content-Length`) and browser-wide iframe overhead

- **Priority:** P1
- **Confidence:** High confidence
- **Affected files:** `userscript/mpv-forwarder.user.js` (L68–L86, L126–L267)
- **Current behavior:**
  1. In the `fetch` wrapper (L186–L195), responses with `octet-stream`, `text/plain`, `application/xml`, `text/xml`, or empty `content-type` are checked against `cl > 0 && cl > 512 * 1024`, then cloned and fully read via `res.clone().text()`. When `Content-Length` is omitted (chunked responses or cross-origin fetches where `Content-Length` is not exposed by CORS), `cl` is `0`, so the entire response body (potentially tens or hundreds of MiB for video segments/downloads) is buffered in RAM as a JS string.
  2. The whitelist check (`if (!isAllowed) return;`, L85) only runs in `IS_TOP`. Every cross-origin iframe on **every** non-whitelisted website still monkey-patches `fetch` and `XMLHttpRequest`, attaches a `PerformanceObserver`, and attaches an unthrottled `MutationObserver` on `document.documentElement` (`subtree: true`, calling `querySelectorAll("video, video source")` on every DOM mutation), and broadcasts `postMessage(payload, "*")` with `window.location.href`.
- **Evidence:** Direct code inspection of `userscript/mpv-forwarder.user.js:68-86` and `186-267`.
- **Recommended solution:**
  1. Replace `res.clone().text()` with a bounded stream read of at most 4 KiB using `res.clone().body.getReader()`, decoding the first chunk(s) and immediately calling `reader.cancel()` (since `inspectManifestContent` only inspects the first 512 chars anyway!).
  2. In non-top frames (`!IS_TOP`), check `getUserWhitelist().length === 0` immediately at startup — if the user has no custom whitelisted domains, return immediately with zero hooks installed.
  3. When the whitelist is non-empty, also check `location.ancestorOrigins?.[0]` (Chromium/Edge) or `document.referrer` (when available) to skip iframes embedded inside non-whitelisted/native top-level pages (with a safe fallback when referrer is stripped).
  4. Throttle/debounce `scanVideoTags` in the iframe `MutationObserver` (e.g., `setTimeout` / `requestAnimationFrame` coalescing) and skip mutations that don't add/modify `<video>` or `<source>` elements.
- **Expected benefits:** Eliminates a major memory-spike vector on chunked binary fetches, eliminates browser-wide iframe overhead for users who only use native sites (YouTube/Twitch/Kick), and reduces unnecessary URL broadcasts via `postMessage("*")`.
- **Trade-offs:** Very minor added complexity (~20 lines) in the userscript; keep `replay.mjs` anchor lines intact.
- **Implementation effort:** Low (~1–2 hours).
- **Verification method:** Run `node --test .agents/skills/fix-stream/scripts/replay.test.mjs`, add a test verifying bounded stream reading on a large chunked `fetch` response without `Content-Length`, and verify custom-site iframe detection still works when whitelisted.

#### [PERF-03] Unthrottled top-window `MutationObserver` and 800 ms background-tab polling

- **Priority:** P2
- **Confidence:** High confidence
- **Affected files:** `userscript/mpv-forwarder.user.js` (L511–L530, L900–L935, L1065–L1091)
- **Current behavior:**
  - `DOMContentLoaded` attaches a `MutationObserver` on `document.documentElement` (`childList: true, subtree: true, attributes: true, attributeFilter: ["src"]`) calling `checkPlayerServerSwitch()` on **all** allowed sites — including native hosts like YouTube and Twitch where `checkPlayerServerSwitch()` immediately returns on line 512. On whitelisted custom sites, every single DOM mutation runs `findLargestPlayerIframe()`, calling `getBoundingClientRect()` on every `<iframe>` (forcing synchronous layout).
  - `setInterval(..., 800)` runs continuously even when `document.hidden` is true, calling `positionButton()` -> `findPlayerAnchor()` -> `getBoundingClientRect()` and unconditionally writing `btn.style.top`/`btn.style.left` on every tick.
- **Evidence:** Direct code inspection of lines 1068–1091.
- **Recommended solution:**
  1. Only attach the `checkPlayerServerSwitch` `MutationObserver` when `!isNativeExtractorHost(window.location.hostname)`, and debounce it (e.g., 150 ms).
  2. In the 800 ms `setInterval`, skip `positionButton()` and `checkPlayerServerSwitch()` when `document.hidden` is true.
  3. Cache the last applied `top`/`left` in `positionButton()` and only mutate `btn.style` when coordinates actually change.
- **Expected benefits:** Eliminates needless MutationObserver callbacks on heavy SPAs (YouTube/Twitch) and reduces layout thrashing and background CPU wakeups across open tabs.
- **Trade-offs:** None.
- **Implementation effort:** Low (~30 minutes).
- **Verification method:** Verify button positioning on YouTube/Twitch/custom sites during scroll, resize, fullscreen exit, and server switch; check Chrome/Edge Performance trace for reduced forced reflows.

#### [PERF-04] Uncached `where streamlink` subprocess and packed `yt-dlp.exe` in comment fallback

- **Priority:** P3
- **Confidence:** High confidence
- **Affected files:** `mpv-handler/mpv-bridge.ts` (L154–L164), `mpv-handler/yt-comments.ts` (L253)
- **Current behavior:** `hasStreamlink()` spawns `where streamlink` on every Twitch/Kick live `/play` request. `fetchViaYtDlpFallback` hardcodes `${mpvDir}\\yt-dlp.exe` (packed, ~568 ms slower startup per `docs/youtube-startup.md`) instead of calling `youtubeExtractor(mpvDir)`.
- **Evidence:** Direct code inspection of `mpv-bridge.ts:154-164` and `yt-comments.ts:253`.
- **Recommended solution:** Check `PATH` entries directly in Deno (or cache `hasStreamlink()` with a short TTL/refresh on miss) and pass `youtubeExtractor(mpvDir)` to `fetchViaYtDlpFallback`.
- **Expected benefits:** Slightly faster Twitch/Kick launch and ~0.5 s faster comment fallback when InnerTube fails.
- **Trade-offs:** If a user installs Streamlink while the bridge is running, a cached negative result should either expire (e.g., 60 s) or only cache positive hits.
- **Implementation effort:** Low (~20 minutes).
- **Verification method:** Unit test `PATH` lookup and verify fallback uses unpacked extractor when present.

---

### Correctness and Reliability

#### [CORR-01] Disguised HLS probe (up to 15 s) exceeds userscript `/play` timeout (5 s) and lacks launch deduplication

- **Priority:** P1
- **Confidence:** High confidence
- **Affected files:** `mpv-handler/mpv-bridge.ts` (L304, L323, L381–L434, L728–L757), `userscript/mpv-forwarder.user.js` (L461)
- **Current behavior:** On custom sites, `POST /play` awaits `maybeCreateDisguisedHlsProxy()`, which executes up to three sequential `fetch()` calls (master playlist, variant playlist, first segment range probe), each with a 5,000 ms timeout (up to 15 s total) before returning HTTP 200. Meanwhile, the userscript's `GM_xmlhttpRequest` has a hard `timeout: 5000`. Additionally, the `launching` deduplication map only keys on `ytVideoId`.
- **Evidence:** `mpv-bridge.ts:304` (`AbortSignal.timeout(5000)`), `mpv-bridge.ts:323` (`AbortSignal.timeout(5000)`), `mpv-bridge.ts:381-434`, and `userscript/mpv-forwarder.user.js:461` (`timeout: 5000`). If probing takes 5.5 s, the userscript displays `"mpv bridge timed out"`, prompting the user to click again while the first request still spawns `mpv`, resulting in two `mpv` windows.
- **Recommended solution:**
  1. Apply a single shared `AbortSignal.timeout(4000)` budget across the entire `maybeCreateDisguisedHlsProxy()` probe (or raise userscript `/play` timeout to 10–12 s while keeping probe budget <= 6 s).
  2. Extend the `launching` deduplication map (with a shorter cooldown, e.g. 5–8 s) to non-YouTube URLs keyed by normalized target URL so rapid double-clicks or retries cannot spawn duplicate `mpv` instances.
- **Expected benefits:** Eliminates false timeout errors and duplicate `mpv` launches on slower custom HLS CDNs.
- **Trade-offs:** A very slow disguised HLS CDN (>6 s to return 3 tiny responses) would fall back to direct `mpv` instead of proxying, which is still preferable to timing out and spawning duplicate players.
- **Implementation effort:** Low (~1 hour).
- **Verification method:** Simulate a 2.5 s/step mock HLS server in a Deno test and verify `/play` completes within the shared budget and coalesces concurrent identical `/play` requests.

#### [CORR-02] Streamlink + Chatterino tiling passes `MpvPid = 0` and pairs with an unrelated existing `mpv` window

- **Priority:** P1
- **Confidence:** High confidence
- **Affected files:** `mpv-handler/mpv-bridge.ts` (L749), `mpv-handler/tile-windows.ps1` (L75–L103, L146–L179)
- **Current behavior:** When launching Twitch live via Streamlink with Chatterino, `mpv-bridge.ts:749` calls `tileSideBySide(0, chatPid, "chatterino", "")`. Because `MpvPid` is `0`, `Find-WindowHandle` immediately selects the most recently started existing `mpv` process on loop iteration 1 (before Streamlink has even resolved the stream and launched the new `mpv`), tiles the wrong `mpv` window, and later closes Chatterino when that older `mpv` window exits.
- **Evidence:** Direct code inspection of `mpv-bridge.ts:741-750` and `tile-windows.ps1:75-103, 146-179`.
- **Recommended solution:**
  - Record the set of existing `mpv` PIDs (or the launch timestamp `DateTime.UtcNow` / `streamlinkPid`) before spawning Streamlink and pass `-MinStartTime` (or `-ParentPid $streamlinkPid` / `-ExcludePids`) to the tiler so it only matches a **newly created** `mpv` window (or the child of the `streamlink` process).
  - Also consider a configurable flag or only auto-closing Chatterino if Chatterino was not already running before launch (single-instance Chatterino may have other user tabs open).
- **Expected benefits:** Reliable Twitch + Chatterino tiling even when another `mpv` window is already open, and prevents accidentally closing the user's pre-existing multi-tab Chatterino window.
- **Trade-offs:** Slightly more specific process matching logic in the tiler.
- **Implementation effort:** Low (~1 hour).
- **Verification method:** Open one `mpv` window, then launch a Twitch live stream via Streamlink + Chatterino; verify the new `mpv` window (not the existing one) is tiled alongside Chatterino.

#### [CORR-03] Disguised HLS proxy does not proxy `#EXT-X-KEY`/`#EXT-X-MAP`/`#EXT-X-MEDIA` URIs and lacks segment timeout

- **Priority:** P1
- **Confidence:** High confidence
- **Affected files:** `mpv-handler/mpv-bridge.ts` (L281–L283, L387–L395, L466–L468, L764–L773)
- **Current behavior:**
  - `rewriteTagUris()` resolves `URI="..."` in HLS tags (`#EXT-X-KEY`, `#EXT-X-MAP`, `#EXT-X-MEDIA`) to raw upstream URLs instead of local proxy URLs.
  - When `proxiedUrl` is used, `mpv-bridge.ts:764` (`if (!proxiedUrl)`) intentionally omits `--referrer`, `--http-header-fields-append` (`Origin`, `Accept-Language`), and `--user-agent` from `mpv`'s args.
  - Consequently, if a disguised HLS stream uses AES-128 encryption (`#EXT-X-KEY`) or separate audio/subtitle tracks (`#EXT-X-MEDIA`) hosted on the same referer-gated CDN, `mpv` requests them directly without headers and fails with HTTP 403.
  - Additionally, `/hls/seg` calls `fetch(segUrl, ...)` (L466) with no `AbortSignal.timeout`, allowing stalled upstream connections to hang indefinitely.
- **Evidence:** Direct code inspection of `mpv-bridge.ts:281-283, 466-468, 764-773`.
- **Recommended solution:**
  1. Either keep forwarding `--referrer`/`--http-header-fields-append`/`--user-agent` to `mpv` (or better, add a `/hls/asset?sid=...&k=...` passthrough endpoint in `handleHlsProxy` for `#EXT-X-KEY` and `#EXT-X-MAP` URIs, and proxy `#EXT-X-MEDIA` playlists through `/hls/media`).
  2. Add `AbortSignal.timeout(15_000)` to the upstream `fetch()` in `/hls/seg` (and abort upstream fetch cleanly if the downstream client cancels).
- **Expected benefits:** Encrypted and split-audio disguised HLS streams play reliably without 403 errors; hung CDN connections fail cleanly instead of stalling `mpv` and leaking sockets.
- **Trade-offs:** Slightly larger HLS session state (a small array of key/map URLs per session).
- **Implementation effort:** Medium (~2 hours).
- **Verification method:** Unit test `rewriteMediaPlaylist` with `#EXT-X-KEY:METHOD=AES-128,URI="key.bin"` and `#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8"` against a local mock HTTP server that rejects requests missing `Referer`/`Origin`.

#### [CORR-04] Out-of-sync Twitch reserved paths and native extractor host lists

- **Priority:** P2
- **Confidence:** Confirmed
- **Affected files:** `mpv-handler/mpv-bridge.ts` (L55–L59, L290), `portable_config/scripts/streamlink-hook.lua` (L7–L12), `userscript/mpv-forwarder.user.js` (L43, L625–L629)
- **Current behavior:**
  - `TWITCH_RESERVED` in `userscript/mpv-forwarder.user.js:625-629` contains 21 paths including `following`, `browse`, `u`, `messages`, `friends`.
  - `RESERVED_TWITCH` in `mpv-bridge.ts:55-59` and `reserved_paths` in `streamlink-hook.lua:7-12` contain only 16 paths and omit `following`, `browse`, `u`, `messages`, `friends`.
  - `isNativeExtractorHost` in `userscript:43` includes `v.redd.it` and `fb.watch`, which are missing from `looksLikeHlsCandidate` in `mpv-bridge.ts:290`.
- **Evidence:** Direct side-by-side comparison of the three files. Pressing `Alt+M` on `https://www.twitch.tv/following` or `https://www.twitch.tv/browse` causes `getTwitchChannel()` to return `"following"` / `"browse"`, launching Chatterino for `#following` and invoking Streamlink.
- **Recommended solution:** Synchronize all three Twitch reserved-path lists and both native host lists, and add a unit test covering reserved Twitch paths (`following`, `browse`, `directory`, `videos`, etc.).
- **Expected benefits:** Prevents bogus Streamlink + Chatterino launches on non-channel Twitch pages and avoids needless HLS probes on `v.redd.it`/`fb.watch`.
- **Trade-offs:** None.
- **Implementation effort:** Low (~20 minutes).
- **Verification method:** Unit test `getTwitchChannel` against all reserved paths and valid channel names.

---

### User Experience

#### [UX-01] `restart-bridge.bat` kills all `deno.exe` processes globally while userscript tells users to run it

- **Priority:** P1
- **Confidence:** Confirmed
- **Affected files:** `mpv-handler/restart-bridge.bat` (L4), `userscript/mpv-forwarder.user.js` (L486), `README.md` (L232–L233)
- **Current behavior:** `restart-bridge.bat` executes `taskkill /F /IM deno.exe`, forcefully terminating every unrelated Deno process on the user's machine. `README.md` explicitly warns against using it if other Deno jobs are running, yet `userscript/mpv-forwarder.user.js:486` displays `"mpv bridge offline — run mpv-handler\\restart-bridge.bat"` whenever the bridge is unreachable.
- **Evidence:** Direct inspection of `restart-bridge.bat:4` and `mpv-forwarder.user.js:486`.
- **Recommended solution:** Replace `taskkill /F /IM deno.exe` in `restart-bridge.bat` with a surgical PowerShell one-liner that stops only `deno.exe` processes whose command line matches `mpv-bridge.ts`:
  ```bat
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='deno.exe'\" | Where-Object { $_.CommandLine -like '*mpv-bridge.ts*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
  ```
  Then remove the scary warning from `README.md` and `docs/youtube-startup.md`.
- **Expected benefits:** Makes restarting the bridge safe for developers and users running other Deno tools, aligning the script with the userscript's error prompt.
- **Trade-offs:** Adds ~200 ms to `restart-bridge.bat` execution time (negligible for an interactive restart script).
- **Implementation effort:** Low (~15 minutes).
- **Verification method:** Run a dummy `deno.exe` process alongside the bridge, run `restart-bridge.bat`, and confirm only `mpv-bridge.ts` is restarted while the unrelated `deno.exe` remains running.

#### [UX-02] YouTube comments panel UI state bugs (reply toggle, double-click duplication, sort race)

- **Priority:** P2
- **Confidence:** Confirmed
- **Affected files:** `mpv-handler/yt-comments.ts` (L810–L895)
- **Current behavior:**
  1. Clicking "Hide replies" hides `repliesBox`, but leaves the button text stuck on `"Hide replies"` forever (L817–L820).
  2. Double-clicking `"View N replies"` while `"Loading replies..."` is in flight triggers two concurrent fetches and appends two duplicate `.replies` containers (button is never disabled during fetch).
  3. Switching sort (`Top` <-> `Newest`) while an earlier `loadComments()` request is still in flight has no `AbortController` or sequence counter, so a slower earlier response can overwrite the newer sort's results.
- **Evidence:** Direct code inspection of `yt-comments.ts:815-895`.
- **Recommended solution:**
  1. Toggle button text between `"Hide replies"` and `"View N reply/replies"` when collapsing/expanding.
  2. Disable `toggle` (or guard with a `loading` boolean) while fetching replies.
  3. Add an `AbortController` (or monotonic `loadSeq` counter) in `loadComments()` so stale sort/page responses are discarded.
- **Expected benefits:** Cleaner, bug-free interaction in the comments side panel.
- **Trade-offs:** None.
- **Implementation effort:** Low (~30 minutes).
- **Verification method:** Open a YouTube video's comments panel, expand/collapse replies, rapid-click a reply toggle, and rapidly toggle Top/Newest sorting.

---

### Architecture, Code Quality, and Maintainability

#### [ARCH-01] Monolithic `mpv-bridge.ts` / `yt-comments.ts` and top-level `Deno.serve` hinder testability

- **Priority:** P2
- **Confidence:** Confirmed
- **Affected files:** `mpv-handler/mpv-bridge.ts` (L604–L818), `mpv-handler/yt-comments.ts` (L377–L916), `tools/latency/runner.js`, `tools/latency/recovery.js`
- **Current behavior:**
  - `mpv-bridge.ts` (818 lines) combines URL classification, process discovery/spawning, disguised HLS proxy logic (~300 lines), and HTTP route handling, and calls `Deno.serve(...)` unconditionally at top level. As a result, `mpv-bridge.ts` cannot be imported in unit tests without starting a live socket (which forced `tools/latency/runner.js` and `recovery.js` to monkey-patch `Deno.serve`, `Deno.Command`, and `Deno.writeTextFileSync` before dynamic import).
  - `yt-comments.ts` (916 lines) embeds ~540 lines of raw HTML, CSS, and client-side JS inside a template literal string (`renderYouTubeCommentsHtml`), depriving the client JS of syntax checking, linting, and clean formatting.
- **Evidence:** Direct code inspection and `deno test` output (0 tests covering `mpv-bridge.ts` or `yt-comments.ts`).
- **Recommended solution:**
  1. Extract the HLS proxy into `mpv-handler/hls-proxy.ts` (pure helpers like `findMpegTsSyncOffset`, `rewriteMediaPlaylist`, `looksLikeHlsCandidate` exported for unit testing).
  2. Export `createBridgeHandler(...)` from `mpv-bridge.ts` and wrap `Deno.serve(...)` in `if (import.meta.main) { ... }`.
  3. Optionally split the comments viewer HTML/JS into a static asset (or at least keep `yt-comments-ui.ts` separate from the InnerTube API parser `yt-comments.ts`).
- **Expected benefits:** Makes the entire bridge testable with fast in-memory `Request`/`Response` unit tests and improves readability without adding unnecessary abstraction layers.
- **Trade-offs:** `tools/latency/runner.js` and `recovery.js` will need a small 1-line adjustment (or keep a tiny exported `startBridge()` helper they can call).
- **Implementation effort:** Medium (~2–3 hours).
- **Verification method:** All existing checks plus new unit tests importing `createBridgeHandler` and `hls-proxy.ts` without binding a TCP port; verify `tools/latency/recovery.js` still runs cleanly.

---

### Testing and Development Workflow

#### [TEST-01] Missing `deno.json`, `deno.lock`, CI workflow, and unit test coverage for core logic

- **Priority:** P2
- **Confidence:** Confirmed
- **Affected files:** Repository root, `mpv-handler/*_test.ts`
- **Current behavior:**
  - There is no `deno.json` or `deno.lock`. `npm:eld@2.1.1/large` is referenced inline in `comment-translation.ts`, so integrity hashes are not locked in Git.
  - There is no `.github/workflows/` CI configuration.
  - Automated tests only cover `isNonEnglish` (2 tests), `validUntil` (2 tests), and the offline userscript sniffer replay (3 tests). Zero automated tests cover `/play` validation/auth, HLS TS sync-byte stripping (`findMpegTsSyncOffset`), HLS playlist rewriting, InnerTube comment parsing (`parseInnerTubeCommentsPage`, `extractYouTubeVideoId`), or `expectedOptions` config parsing.
- **Evidence:** Directory listing and `deno test` / `node --test` outputs.
- **Recommended solution:**
  1. Add a minimal `deno.json` with `tasks` (`check`, `lint`, `test`, `build-adapter`) and a committed `deno.lock` for `npm:eld@2.1.1`.
  2. Add a GitHub Actions workflow (`.github/workflows/ci.yml` on `windows-latest` or `ubuntu-latest` for pure tests + `windows-latest` for `rustc`) running `deno check`, `deno lint`, `deno test`, `node --check`, `node --test`, and `rustc -D warnings`.
  3. Add unit tests for `findMpegTsSyncOffset`, `rewriteMediaPlaylist`, `extractYouTubeVideoId`, `parseInnerTubeCommentsPage` (with fixture JSON for modern `commentEntityPayload` + creator heart + legacy fallback), `getTwitchChannel`, `isKickLiveUrl`, and `expectedOptions`.
- **Expected benefits:** Reproducible dependency resolution, automated regression catching on every commit, and one-command local verification (`..\deno.exe task check`).
- **Trade-offs:** Small maintenance of `deno.lock` when updating `eld`.
- **Implementation effort:** Medium (~2–3 hours).
- **Verification method:** Run `..\deno.exe task test`, `..\deno.exe task lint`, `..\deno.exe task check`, and push to a branch to verify CI passes.

---

### Dependencies and Modernization

#### [DEP-01] Deprecated Windows Script Host VBScript launcher and personal default path for BlinkTranslate

- **Priority:** P2
- **Confidence:** Confirmed
- **Affected files:** `mpv-handler/start-bridge.vbs`, `mpv-handler/install-autostart.bat`, `mpv-handler/comment-translation.ts` (L22–L24)
- **Current behavior:**
  - Background startup relies on `wscript.exe //nologo start-bridge.vbs`. Microsoft has deprecated VBScript in Windows 11 (converted to an optional Feature on Demand in 24H2 and scheduled for future removal).
  - `comment-translation.ts:23` defaults `BLINK_TRANSLATE_EXE` to `${home}\\Documents\\softs\\BlinkTranslate\\blink-translate.exe` (an author-specific directory) and does not check `PATH`.
- **Evidence:** Direct inspection of `start-bridge.vbs`, `install-autostart.bat`, and `comment-translation.ts:22-24`.
- **Recommended solution:**
  - Keep `start-bridge.vbs` for backward compatibility if desired, or replace it with a tiny JScript `.js` launcher (still WSH, though also legacy) or a hidden PowerShell/Scheduled Task (`powershell.exe -WindowStyle Hidden` via `conhost --headless` or a ~25-line Rust `bridge-launcher.exe` / Windows subsystem binary with `CREATE_NO_WINDOW`). Even simpler: `install-autostart.bat` can register a per-user Scheduled Task or use `mshta`/no — avoid `mshta`; a tiny Rust `#![windows_subsystem = "windows"]` launcher or `CREATE_NO_WINDOW` wrapper is clean, zero-flash, and future-proof.
  - In `blinkExecutable()`, check `Deno.env.get("BLINK_TRANSLATE_EXE")`, then `PATH` (`blink-translate.exe`), then `${mpvDir}\\BlinkTranslate\\blink-translate.exe`, then the existing fallback path.
- **Expected benefits:** Future-proofs Windows 11/12 startup without console window flash, and makes BlinkTranslate work out-of-the-box for any user who installs it on `PATH`.
- **Trade-offs:** Replacing `.vbs` with a compiled launcher requires building it (or shipping a fallback); a Scheduled Task avoids any compiled binary.
- **Implementation effort:** Low (~1 hour).
- **Verification method:** Test launching the bridge without a visible console window and test `blinkExecutable()` discovery via `PATH`.

---

### Observability, Configuration, and Feature Refinements

#### [OBS-01] Silent YouTube cache disablement and duplicated `127.0.0.1:47832` port literals

- **Priority:** P3
- **Confidence:** Confirmed
- **Affected files:** `mpv-handler/youtube-cache.ts` (L27–L62, L116–L123, L189–L197), `mpv-handler/mpv-bridge.ts` (L15), `userscript/mpv-forwarder.user.js` (L22, L369, L494)
- **Current behavior:**
  - When `YoutubeCache` disables caching (missing `youtube-cache.exe`, missing `youtube-retry.lua`, unsupported `ytdl-raw-options`, or `MPV_YT_CACHE=0`), `/health` only reports `youtube: { cache: false, prefetch: "off", unpacked: false }` with no reason, and nothing is logged to `bridge.log`.
  - `userscript/mpv-forwarder.user.js` hardcodes `127.0.0.1:47832` in 3 separate places (L22, L369, L494).
  - `mpv-bridge.ts:15` does not validate `PORT` (invalid `MPV_BRIDGE_PORT` produces `NaN`).
- **Evidence:** Direct code inspection.
- **Recommended solution:** Add a `reason?: string` field to `youtube.status()` (e.g. `"adapter-missing"`, `"unsupported-ytdl-raw-options"`, `"disabled-by-env"`), log it on bridge startup, validate `PORT` is an integer in `1..65535`, and consolidate the userscript's 3 hardcoded URLs into one `const BRIDGE_ORIGIN = "http://127.0.0.1:47832";`.
- **Expected benefits:** Dramatically easier troubleshooting when prefetching isn't engaging, and single-line port customization in the userscript.
- **Trade-offs:** None.
- **Implementation effort:** Low (~30 minutes).
- **Verification method:** Check `GET /health` with `MPV_YT_CACHE=0` and with an extra `ytdl-raw-options` line in `mpv.local.conf`.

#### [FEAT-01] Targeted feature parity: Kick live in `streamlink-hook.lua` and reply pagination in comments

- **Priority:** P3
- **Confidence:** High confidence
- **Affected files:** `portable_config/scripts/streamlink-hook.lua`, `mpv-handler/yt-comments.ts` (L823–L833)
- **Current behavior:**
  - `streamlink-hook.lua` routes direct `mpv` launches of Twitch live channels to Streamlink, but omits Kick live channels (which `mpv-bridge.ts` already routes to Streamlink).
  - In `yt-comments.ts`, when a comment has more replies than fit in the first page, `data.nextContinuation` from the reply fetch is ignored, so users cannot load remaining replies.
- **Evidence:** Direct code inspection of `streamlink-hook.lua` and `yt-comments.ts:823-833`.
- **Recommended solution:** Add `is_kick_live_url` to `streamlink-hook.lua` (matching `RESERVED_KICK`), and render a `"Load more replies"` button inside `.replies` when `data.nextContinuation` is returned by a reply fetch.
- **Expected benefits:** Consistent behavior whether Kick streams are opened from the browser or pasted into `mpv`, and complete reply browsing on active YouTube threads.
- **Trade-offs:** Minor (~25 lines across both files); stays squarely within existing scope.
- **Implementation effort:** Low (~1 hour).
- **Verification method:** Open a Kick live URL directly in `mpv` and expand a YouTube comment with >20 replies.

---

## 6. Performance and Resource Optimization Opportunities

| Area | Current State | Measured / Estimated Impact | Recommendation |
| --- | --- | --- | --- |
| **Window tiling & exit watcher** | Spawns `powershell.exe` + `WinForms` + `Add-Type` (`csc.exe`) and polls every 400 ms until `mpv` exits | **Measured:** `1,988 ms` startup + `75.7 MiB` RAM per open paired player | **[PERF-01]** Replace with compiled Rust helper using `WaitForSingleObject` (~15 ms, ~2 MiB, 0 polling) or Deno FFI |
| **Userscript `fetch` sniffer** | `res.clone().text()` with `cl > 0 && cl > 512KB` guard bypassed when `Content-Length` is missing | High RAM spikes on chunked binary/video fetches across all iframes | **[PERF-02]** Read max 4 KiB via `res.clone().body.getReader()` and `reader.cancel()` |
| **Userscript iframe hooks** | Runs `fetch`/`XHR` hooks + unthrottled `MutationObserver` in every cross-origin iframe on every site | Continuous browser-wide CPU/memory overhead even with empty whitelist | **[PERF-02]** Early-exit in iframes when `getUserWhitelist().length === 0`; debounce `scanVideoTags` |
| **Userscript top-window polling** | `MutationObserver` active on native hosts + `setInterval(800)` runs on hidden tabs and writes styles unconditionally | Avoidable layout/reflows and background wakeups | **[PERF-03]** Scope observer to non-native hosts; skip when `document.hidden`; diff `top`/`left` |
| **Streamlink lookup & comment fallback** | Spawns `where streamlink` per Twitch/Kick play; comment fallback uses packed `yt-dlp.exe` | ~30–60 ms per Twitch/Kick play; ~500 ms per fallback comment fetch | **[PERF-04]** Check `PATH` directly in Deno; use `youtubeExtractor(mpvDir)` in comment fallback |

*Note:* YouTube cold/warm/cached startup latency is already thoroughly measured and optimized in `v2.7.0` (`docs/youtube-startup.md`: 6.49 s -> 0.96 s after 10 s on page, 6.77 s -> 0.92 s on repeat). No further speculative optimization is recommended on the YouTube extraction path.

---

## 7. Dependency Modernization Opportunities

This project has an admirably lean dependency footprint:

| Dependency | Current Version / Mechanism | Status | Recommendation |
| --- | --- | --- | --- |
| `npm:eld` (`eld/large`) | `2.1.1` (inline specifier, 0 transitive deps, 8.7 MB) | Current v2 major, zero transitive dependencies, lazily loaded | **Keep `2.1.1`**, add `deno.json` + `deno.lock` to pin integrity hashes (**[TEST-01]**). Do not swap libraries; `eld` is well-suited here. |
| Deno runtime | `2.9.9` (bundled `deno.exe`) | Current stable | Fully compatible; `deno check` / `deno lint` / `deno test` pass cleanly. |
| Rust (`youtube_cache.rs`) | `rustc 1.99.1`, stdlib-only (0 crates) | Clean (`-D warnings` passes) | Keep zero-crate stdlib-only approach; optionally extend or add a sibling helper for window tiling (**[PERF-01]**). |
| Windows Script Host (`start-bridge.vbs`) | VBScript | **Deprecated in Windows 11 24H2+** (Feature on Demand, slated for removal) | Plan a future-proof replacement launcher (**[DEP-01]**). |
| YouTube InnerTube `INNERTUBE_CLIENT` | Hardcoded `clientVersion: "2.20261201.00.00"` & `Firefox/132.0` UA | Works today, will age over time | No urgent change; consider documenting or deriving `clientVersion` cleanly if InnerTube starts rejecting it. |

---

## 8. Feature and UX Opportunities

1. **Safe one-click bridge restart (`UX-01`)**: Fixing `restart-bridge.bat` turns a dangerous developer footgun into a safe recovery action matching the userscript's own error message.
2. **Smooth comments panel interactions (`UX-02` & `FEAT-01`)**: Fixing the reply toggle label, preventing double-click duplicate replies, eliminating sort-switch races, and adding `"Load more replies"` finishes the polish of the already-great side-by-side comments viewer.
3. **Diagnostic clarity in `/health` (`OBS-01`)**: Adding a `youtube.reason` string (and bridge version) to `/health` directly answers the most common troubleshooting question ("why isn't prefetching active?").
4. **Kick parity in `streamlink-hook.lua` (`FEAT-01`)**: Brings direct-in-mpv Kick live URLs to parity with bridge-launched Kick streams.
5. **What NOT to add**: Avoid adding a web settings UI, persistent Python `yt-dlp` daemon, or multi-browser extension packaging — the current single-file userscript + loopback Deno bridge + `mpv.local.conf` architecture is well-calibrated to the project's audience and scale.

---

## 9. Technical Debt and Simplification Opportunities

1. **Single source of truth for `BRIDGE_ORIGIN` in userscript (`OBS-01`)**: Replace 3 hardcoded `127.0.0.1:47832` occurrences with one constant.
2. **Eliminate monkey-patching in `tools/latency/` (`ARCH-01`)**: Guarding `Deno.serve` with `import.meta.main` and exporting a small factory allows both unit tests and latency tools to interact cleanly with the bridge instead of overwriting global `Deno.serve`.
3. **Extract `hls-proxy.ts` from `mpv-bridge.ts` (`ARCH-01`)**: Removes ~300 lines of self-contained HLS parsing/rewriting/streaming from the HTTP router file and makes it directly unit-testable.
4. **Remove redundant PowerShell fallback on `NotFound` in `seekMpvViaPipe` (`SEC-01`)**: Avoids spawning PowerShell every time a user clicks a timestamp after closing `mpv`.
5. **Preserve `replay.mjs` hook stability**: Note that `.agents/skills/fix-stream/scripts/replay.mjs` relies on two exact anchor strings in `userscript/mpv-forwarder.user.js` (`document.addEventListener("loadstart", scanVideoTags, true);` and `let detectedStream = null;`). Any userscript refactor should preserve those anchors or update `replay.mjs` in lockstep.

---

## 10. Recommended Implementation Roadmap

### Phase 1 — Security & Quick Wins (Low effort, zero architectural churn)
1. **[SEC-01]** Add `Origin` + body limit + active `ipcId` tracking to `/yt/seek`; skip PowerShell fallback on `NotFound`; require `X-MPV-Bridge: 1` on `/yt/comments/api`; add timeout + concurrency cap to `fetchViaYtDlpFallback`.
2. **[UX-01]** Update `restart-bridge.bat` to stop only `mpv-bridge.ts` via `Get-CimInstance Win32_Process`.
3. **[PERF-02]** Bound userscript `fetch` sniffer to a 4 KiB stream read and skip iframe hooks when `getUserWhitelist().length === 0`.
4. **[CORR-04]** Sync `RESERVED_TWITCH` and native host lists across `mpv-bridge.ts`, `streamlink-hook.lua`, and `mpv-forwarder.user.js`.
5. **[SEC-02]** Strip CRLF from `referer`, redact query strings in `bridge.log`, and cap/rotate the log file.

### Phase 2 — Playback Reliability & Browser Polish
6. **[CORR-01]** Share a single timeout budget across `maybeCreateDisguisedHlsProxy()` aligned with `/play`, and extend `launching` deduplication to non-YouTube URLs.
7. **[CORR-02]** Fix Streamlink + Chatterino tiling so it only matches newly spawned `mpv` windows rather than `MpvPid = 0`.
8. **[CORR-03]** Proxy `#EXT-X-KEY`/`#EXT-X-MAP`/`#EXT-X-MEDIA` URIs in disguised HLS sessions and add `AbortSignal.timeout` to `/hls/seg`.
9. **[UX-02]** Fix comments panel reply toggle label, disable button during fetch, and add request sequencing to `loadComments()`.
10. **[PERF-03]** Scope top-window `MutationObserver` to non-native sites, pause 800 ms polling on hidden tabs, and diff button coordinates.

### Phase 3 — Architecture, Testing & CI
11. **[ARCH-01]** Extract `mpv-handler/hls-proxy.ts`, guard `Deno.serve` with `import.meta.main`, and expose `createBridgeHandler`.
12. **[TEST-01]** Add `deno.json`, `deno.lock`, GitHub Actions CI, and unit tests for bridge auth/routing, HLS proxy, InnerTube parser, and `expectedOptions`.
13. **[OBS-01]** Add `youtube.reason` to `/health`, validate `MPV_BRIDGE_PORT`, and deduplicate `BRIDGE_ORIGIN` in the userscript.

### Phase 4 — Native Resource Efficiency & Modernization
14. **[PERF-01]** Replace per-launch PowerShell `Add-Type` tiler + 400 ms polling loop with a tiny stdlib-only Rust helper (using `WaitForSingleObject`) or Deno FFI, keeping `tile-windows.ps1` as fallback.
15. **[DEP-01]** Add a non-VBScript hidden launcher option for Windows 11 24H2+ longevity and add `PATH` discovery for `blink-translate.exe`.
16. **[PERF-04 / FEAT-01]** Cache Streamlink `PATH` lookup, use unpacked `yt-dlp` in comment fallback, add Kick live to `streamlink-hook.lua`, and add `"Load more replies"` pagination.

---

## 11. Areas Already Well Implemented (Leave Unchanged)

- **YouTube prefetch & cache architecture (`youtube-cache.ts`, `youtube_cache.rs`, `youtube-retry.lua`)**: Keeping `mpv`'s native `ytdl_hook.lua` in charge of format/subtitle/chapter/header handling, validating exact `argv` equality, using one-use inherited tickets, excluding live/age-gated/private videos from reuse, and retrying once in-window on open failure is a textbook-clean design.
- **Lazy language detection (`comment-translation.ts`)**: Fast Unicode script short-circuiting before lazily importing `eld@2.1.1/large` keeps startup overhead at zero when comments/translation aren't used.
- **Benchmark & recovery methodology (`docs/youtube-startup.md`, `tools/latency/*`)**: Measuring real GPU frame presentation (`end video-flip` + `READY`) alongside CPU seconds and process-tree working set, and documenting limitations transparently, is exemplary.
- **Offline stream-sniffer replay harness (`.agents/skills/fix-stream/scripts/replay.mjs`)**: Fast, deterministic, zero-network verification of userscript ranking/filtering logic.
- **mpv configuration split (`portable_config/mpv.conf` + gitignored `mpv.local.conf`)** and **one-shot `bring-to-front.lua`**: Simple, idiomatic, and maintainable.

---

## 12. Unverified Assumptions and Investigation Limitations

- **No live network/browser playback or desktop window tests were executed** during this audit to avoid opening `mpv`/Edge windows on the user's desktop, hitting external YouTube/Twitch/custom CDNs, or modifying runtime state. Findings from live playback paths (`CORR-01`, `CORR-02`, `CORR-03`, `PERF-02`) are classified as **High confidence** based on direct code inspection rather than **Confirmed** via live reproduction.
- **PowerShell `Add-Type` benchmark** (`PERF-01`: `1,988 ms`, `75.7 MiB`) was measured directly on this host using `powershell.exe -NoProfile` with `System.Windows.Forms` and a minimal P/Invoke class; the full `tile-windows.ps1` script compiles slightly more P/Invoke signatures, so real-world cost is at least as high as measured.
- **`eld@2.1.1` security advisory check**: `deno info` confirmed `eld@2.1.1/large` has zero transitive dependencies; no automated CVE database query (e.g., `npm audit`) was run because there is no `package.json`/`package-lock.json`.
- **Single-instance Chatterino behavior** under `WM_CLOSE` (`CORR-02`) was inferred from standard Chatterino behavior and `tile-windows.ps1` code; it was not tested against a live Chatterino installation on this machine.

---

## What I Would Do First

If I were executing this roadmap myself, I would start with these four changes in exact order:

1. **Patch `SEC-01` (`/yt/seek` and `/yt/comments/api` cross-origin guards + `NotFound` check + `yt-dlp` timeout).**\
   *Why first:* It is the only P0 security/availability issue in the repo, takes under an hour, touches ~30 lines, and eliminates a trivial drive-by local DoS vector from any webpage.
2. **Fix `PERF-02` (4 KiB bounded stream read in `fetch` sniffer + early exit in iframes when whitelist is empty).**\
   *Why second:* The userscript runs with `@match *://*/*` at `document-start` on every site the user visits. Fixing the missing-`Content-Length` RAM bug and eliminating idle iframe hooks yields immediate browser-wide memory and CPU relief for every user.
3. **Fix `UX-01` (`restart-bridge.bat` surgical process stop) and `CORR-04` (sync Twitch reserved paths).**\
   *Why third:* Combined ~15 lines of code, zero risk, immediately eliminates a real data-loss footgun (`taskkill /F /IM deno.exe`) and a confirmed routing bug (`twitch.tv/following`).
4. **Refactor `ARCH-01` + `TEST-01` (extract `hls-proxy.ts`, guard `Deno.serve` with `import.meta.main`, add `deno.json`/`deno.lock` + unit tests) before tackling `CORR-01`/`CORR-03`/`PERF-01`.**\
   *Why fourth:* Once the bridge handler and HLS proxy are unit-testable, fixing HLS proxy tag rewriting (`CORR-03`), probe timeouts (`CORR-01`), and replacing the PowerShell tiler (`PERF-01`) can all be verified with fast, deterministic regression tests instead of manual trial-and-error.

</details>
