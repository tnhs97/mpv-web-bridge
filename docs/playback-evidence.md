# Playback evidence at d14c865

## What happened in actual use?

The local bridge log contained 66 mpv launches and two Streamlink launches. On December 26–27 UTC, six master playlists triggered disguised HLS detection, one with a 32-byte prefix and five with 58 bytes. These were launch records. They identify neither live status nor playback outcome. A repository-wide GitHub issue search returned no issues. There is no basis here for calling the stall common or attributing it to a particular site. Private URLs and session IDs are omitted.

## Playback experiment

Run from the repository root on Windows using the bundled executables.

~~~powershell
..\deno.exe run -A tools/hls-evidence.ts
node tools/manifest-evidence.mjs
~~~

[Playback harness](../tools/hls-evidence.ts) · [Recorded player results](hls-evidence.jsonl) · [Manifest harness](../tools/manifest-evidence.mjs) · [Recorded detector results](manifest-evidence.jsonl)

FFmpeg N-130238-gbd505dec2 encoded a 10-second H.264 test pattern at 10 fps into one-second MPEG-TS segments. Six localhost servers ran in parallel. The rolling ones exposed four segments initially and advanced once per second until ENDLIST. The test used the checkout's HlsProxy and bundled mpv v0.42.0-289-gaf46702b0 with null outputs, no user scripts, cache enabled and 20 seconds of readahead. It bypassed browser and /play launch logic. Durations below are last reported player positions. A 14-second watchdog terminated stalled players.

| Case | Observation |
| --- | --- |
| Clean rolling stream, direct | 9.9 s, exit 0 |
| Rolling stream with 32 bytes prepended, stock proxy | 2.2 s, 25 local media playlist requests, zero upstream playlist reads after probe, no segment beyond index 3. Watchdog terminated playback. |
| Same rolling input, test clears only cachedMediaText before media requests | 9.9 s, seven upstream refreshes, segment 9 reached, exit 0 |
| Static 58-byte disguised VOD alone | 9.9 s, one local playlist read, exit 0 |
| First variant HTTP 503, same disguised VOD second | Proxy skipped, mpv tried the second rendition and exited 2 |
| First variant clean, same disguised VOD second | Proxy skipped, invalid packet errors, exit 2 |

The live comparison isolates the cache. Clearing it on every request is a diagnostic control only. Index reuse could misroute late segment requests. The variant comparison proves the high rendition plays alone and fails in these masters. It does not prove fallback probing by itself repairs a master that still advertises a dead rendition. Test the repaired path before release. These examples use generated media with the observed prefix lengths, not captured customer streams.

## Real playlists

The [Apple examples](https://developer.apple.com/streaming/examples/) supplied public manifest text. Only playlist text was fetched. The repository replay harness simulated a master response followed by its first child resource in the same frame. This tests selection, not browser event ordering or audiovisual playback.

| Example | First EXT-X-MEDIA offset | First EXT-X-STREAM-INF offset | Selected |
| --- | ---: | ---: | --- |
| [HEVC](https://developer.apple.com/streaming/examples/advanced-stream-hevc.html) | 55 | 1410 | Master via filename |
| [Dolby Vision](https://developer.apple.com/streaming/examples/advanced-stream-dv-atmos.html) | 53 | 6237 | Child wins priority 2 tie |
| [AV1](https://developer.apple.com/streaming/examples/tv-trailer-av1.html) | 8 | 6070 | Child wins priority 2 tie |

A child URL can narrow available quality and audio choices. Reading 4096 bytes alone misses both failing cases. Match the exact master-only MEDIA tag early. Reversing event order to resource then body for the same master suppressed the second report in all three cases. The HEVC master stayed at 4 instead of 5, with no demonstrated playback loss from that alone.

## How the behavior entered the repository

Commit subjects establish the original feature goals. Where authors did not document a specific choice, the trade-off below is inferred from the diff.

| Commit | Purpose and consequence |
| --- | --- |
| [f254693](https://github.com/tnhs97/mpv-web-bridge/commit/f254693), [bba3483](https://github.com/tnhs97/mpv-web-bridge/commit/bba3483) | Initial resource and DOM detection suppressed duplicate URLs. Server switching later let a new frame origin override the previous selection. Same-origin priority ties still favor the latest report. |
| [5b717cc](https://github.com/tnhs97/mpv-web-bridge/commit/5b717cc), [916fed2](https://github.com/tnhs97/mpv-web-bridge/commit/916fed2), [0c5a6a8](https://github.com/tnhs97/mpv-web-bridge/commit/0c5a6a8) | Body sniffing introduced the 512-character classifier after URL deduplication already existed. Audio filtering later strengthened master priority. The performance change bounded streaming fetch reads to 4 KiB. It retained the older classifier. No recorded reason for exactly 512 was found. |
| [08b7b54](https://github.com/tnhs97/mpv-web-bridge/commit/08b7b54), [7ba8145](https://github.com/tnhs97/mpv-web-bridge/commit/7ba8145) | Image-header stripping introduced both first-variant probing and reuse of the rewritten playlist. Reuse saves a second fetch and keeps static segment indices stable. The original commit gives no explicit live policy. The later README documents staleness. |
| [6b0055d](https://github.com/tnhs97/mpv-web-bridge/commit/6b0055d), [1839653](https://github.com/tnhs97/mpv-web-bridge/commit/1839653), [ba7578a](https://github.com/tnhs97/mpv-web-bridge/commit/ba7578a) | Module extraction, shared probe budget and key/map/rendition handling preserved both original decisions. Keep the shared deadline when adding fallback probes. |
| [fdc9038](https://github.com/tnhs97/mpv-web-bridge/commit/fdc9038) | Added one-launch cache claims and retry for expired streams. [Existing measurements](youtube-startup.md) show 0.96 s warm versus 6.35 s cold and recovery from forced 403s. The 35-second launch ticket and replace-on-retry become constraints for a future queue. No existing queue regression was observed. |

## What these tests tell us

The test player stalled with a changing playlist and failed on two playlists with several qualities. The detector also missed some master playlists. We don't know whether those failures occurred during personal viewing. Keep the recordings for future fixes. The [personal playback roadmap](playback-roadmap.md) sets the order of work.
