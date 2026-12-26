# Repair precedents

Use `git show <hash> -- userscript/mpv-forwarder.user.js mpv-handler/mpv-bridge.ts` for context. Confirm the mechanism before applying a precedent.

| Symptom and distinguishing evidence | Historical fix and regression case |
|---|---|
| A ping wins because its query references a video | 46b6078 checks the pathname and ignores beacons. Pair a fake ping query with a genuine media path carrying a query. |
| Audio rendition replaces the movie, or index is treated as master | 916fed2 filters audio filename tokens, demotes video-only paths and narrows master names. Replay master, index, a1, v1 and combined tracks. Confirm variant audio groups. |
| No suffix despite #EXTM3U or MPD, or direct video src without extension | 5b717cc inspects fetch/XHR content. 916fed2 adds DOM fallback. Contrast extensionless video, blob and unrelated plain text. Check duplicate report order. |
| Previous embed persists after replacement | bba3483 tracks iframe element/src and returns the pill to detecting. Test element swap and reused element, plus same-src SPA separately. |
| Correct media fails only outside browser and request context differs | 060458d adds Origin and Accept-Language. Compare authorized direct and proxy header paths, including fragment removal. |
| HLS opens but segments contain bytes before valid TS sync | 08b7b54 introduces playlist rewriting and prefix stripping. Test positive, zero and absent sync, chunk boundaries and relative variant paths. |
| Correct playback starts at zero on finite video | f9e0726 captures click-time position and pauses the browser. Test paused and playing VODs and iframe limitations. |

For new proven cases add the distinguishing signal, narrow repair and sanitized regression case. Keep unresolved hypotheses in the task report.
