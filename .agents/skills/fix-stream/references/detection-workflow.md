# Reproduce and locate the failure

## Browser trace

1. Compare installed script and checkout in the extension dashboard. Check the domain menu (Enable means currently disabled), document-start execution in each frame, extension access, grants and loopback permission. Preserve existing permissions. If blocked, use an isolated authorized test profile or request enablement when necessary. A missing pill alone cannot diagnose injection.
2. Start observation before reload. Use available browser network and runtime tools within documented capabilities. Where unavailable, use accessible DevTools views or an authorized isolated Edge test with temporary instrumentation. Label fresh profiles and substituted GM transports. Never export a raw HAR or dump a page. Assign local IDs to distinct exact URLs and frames in memory. Record relative times, initiator, resource class, status, redirects, MIME, length and structural flags only.
3. Start normal playback. Confirm increasing currentTime, visible moving picture, dimensions and expected audio. Identify the selected episode, server, nested iframe chain, visible video and source elements. Correlate player initialization, fetch/XHR final URLs, Resource Timing and DOM events. Follow blob/MSE back to network inputs. Respect origin boundaries. Missing cross-origin timing details cannot rule out a request.
4. Match active segments to HLS media and master variants, EXT-X-MEDIA audio groups, CODECS and RESOLUTION, or DASH MPD audio/video AdaptationSets. Check MP4/WebM range traffic, extensionless bodies and dynamic paths. Distinguish ad/preview traffic by frame, timing and subsequent segment use. A key tag alone cannot establish DRM.
5. Observe top CustomEvent and message reports, then use userscript-world breakpoints at reportStream, handleIncomingStream and sendToMpv if available. The IIFE locals are private. Compare candidate ID, kind, priority, source frame, origin, acceptance and final POST ID at click. Use the pill or extension Play command with pointer off links. Repeat across the reported switch or SPA transition, keeping delayed old reports in order.

## First mismatch

| Observation | Check next |
|---|---|
| Inactive site or absent listeners | Domain gate, injection timing, manager grants and frame coverage |
| Wrong anchor or frame | Player discovery, direct vs nested message source and largest iframe tracking |
| Browser media absent from hooks | Stream capture, page world, early requests, fetch clone and XHR response type |
| Hook sees data without report | Manifest recognition, MIME, length, sniff window, filters and per-frame dedup |
| Correct report loses or persists | Ranking, stale invalidation, href tick, iframe replacement, same-origin reuse and late events |
| Selection differs from POST or no response | Hover overrides, page fallback, GM transport, header, port, timeout and bridge log |
| Correct target fails upstream | Compare referer source frame, derived Origin, UA, language, redirects and fresh vs expired URL |
| Playlist opens but playback stalls | Proxy rewriting, variant/audio URIs, media sequence, segment status, container and TS offset |
| Valid media reaches player | mpv demux, enabled tracks, decoder, VO/AO, local overrides and seek position |

From repository root check the running port and both userscript endpoints if customized.

```powershell
$port = if ($env:MPV_BRIDGE_PORT) { [int]$env:MPV_BRIDGE_PORT } else { 47832 }
$health = Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 5 -MaximumRedirection 0
$health | Select-Object ok,exists
Get-Content mpv-handler/bridge.log -Tail 80 | ForEach-Object {
  if ($_ -match 'Disguised HLS detected|Launching mpv:|Launching streamlink|Launch failed:') { $Matches[0] }
}
```

Compare health.mpv locally with the intended executable. Scope logs to this attempt. The bridge discards child stdout/stderr. See the regression checklist for output evidence. Check for a late spawn before retrying a timeout.

## Offline replay

Run from the repository root against a trusted checkout. Pipe a synthetic JSON array to [replay.mjs](../scripts/replay.mjs) or use Get-Content -Raw on a sanitized JSON fixture. Use reserved .invalid URLs, fake query values and invented manifest excerpts only.

```powershell
@'
[
  {"frame":"embed","via":"resource","url":"https://cdn.invalid/index.m3u8"},
  {"frame":"embed","via":"manifest","url":"https://cdn.invalid/index.m3u8","type":"text/plain","head":"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1"},
  {"frame":"embed","via":"video","url":"https://cdn.invalid/watch"}
]
'@ | node .agents/skills/fix-stream/scripts/replay.mjs
```

Each id is a 1-based event number. selectedId identifies the winner at a simulated menu handoff, null means page fallback. Compare with the known playable event. Here event 1 stays selected because event 2 duplicates its URL and event 3 ranks lower. Missing-report reasons are hints. Frame labels (default top) model separate origins and documents. Replay uses in-memory hooks into the checkout, stubbed DOM and GM, synchronous delivery and no network. It starts after fetch/XHR gating and omits timing, real frame matching, navigation resets and playback. Use browser tests for those. Update hooks on source drift. See [test cases](../scripts/replay.test.mjs) for assertions.
