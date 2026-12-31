# What to build next for my own viewing

1 January 2027 · Windows · Bridge and userscript 2.9.3 (unreleased)

**Next, show the videos I selected.** Let me check titles and order before sending them to mpv.

This is the only active feature list. Codex and agy should update it here when work lands. Keep usage instructions in the [README](../README.md) and completed changes in the [changelog](../CHANGELOG.md).

## How to choose the next job

Give the most weight to what I do every day, how long I wait and how often I have to switch windows or repeat a click. A difficult change is worth doing if it makes every session better. Codex and agy can take on the implementation. What still matters is whether I have to babysit the result.

This order assumes I use the YouTube queue and comments often, based on the recent work. If a site I actually watch stops playing, fix that first. An unusual failure in a test alone can wait. Keep a few basic promises even for personal use. Don't lose my place, control the wrong player or expose private stream links.

## Stabilization completed locally

The eviction test now writes its fixtures synchronously before running one cleanup pass. Normal cache writes still schedule background cleanup. The test passed 100 consecutive runs and the full 33-test Rust suite passed 10 consecutive runs. Windows CI now tests the host, builds the locked release and checks background support without launching the UI.

The installed host matched the release build. A synthetic video played with focus disabled and always-on-top off. The YouTube wheel run reached playback, then skipped when CUA Driver refused background scrolling. The old egui backup also failed the capability check, as expected. Neither run produced new timing data.

## Already in the local build

The performance figures and viewing checks below come from earlier builds.

The next queued YouTube item is prepared during the last 30 seconds. The native sidebar now follows mpv events. [Real-video measurements](queue-benchmark.md) show a median transition gap of 374 ms and no repeated state requests during an eight-second VOD pause.

Native chat now reuses parsed messages and YouTube comments remeasure edited threads individually. [Scrolling measurements](render-benchmark.md) show less work per draw with little change in redraw timing.

The subsequent [CUA Driver wheel tests](scroll-benchmark.md) confirmed 180 points per notch and redraws close to the refresh intervals of both monitors.

The [GPUI host](../native-host/Cargo.toml) replaced egui. Earlier [measurements](gpui-benchmark.md) showed 82–109 MiB of private memory and median update intervals near 6.9 ms on the 144 Hz display and 16.6 ms on the 60 Hz display. These intervals measure application updates.

Replay keeps up to 64 MiB of decoded emotes, saves images and 7TV catalogs across sessions, and can read Chatterino images without changing them. In [earlier Twitch tests](emote-cache-benchmark.md), the first warm emote appeared in 27 ms on landscape and 18 ms on portrait. Prefetching increased cold downloads and warm memory use.

The host shows a loading ring until mpv starts playback. The sidebar uses placeholder rows until comments or chat arrive. The header has a clock for message times or an external link for YouTube.

The last video stays open for reading. YouTube comments and replies use 16-point body text. The native panels smooth wheel input and reuse offscreen row heights. Twitch and Kick replay show **Jump to latest** while reading earlier messages. Verified with public recordings on both sites, including a queue transition from YouTube to Twitch.

The Rust host embeds the installed mpv and displays YouTube comments and Twitch or Kick replay. Ctrl+B toggles chat. CUA Driver verified both monitors, fullscreen, divider resizing and a Twitch-to-YouTube queue change in the same window. Live Twitch uses a dedicated Chatterino split inside the host, with standalone Chatterino as fallback. Twitch and Kick recordings keep the synchronized replay panel.

Tested the live split with Chatterino 7TV 2.5.6 and Streamlink 8.6.3 through the bridge on jinnytty. CUA Driver moved the same stream between the 2560×1440 and 1080×1920 displays. Messages and emotes continued updating. The chat window matched the panel bounds after dragging each divider. Ctrl+B and F worked on both displays. Closing the host stopped the player, Streamlink and its dedicated chat process.

On Twitch recording 2973002131, 12-second samples of the release host averaged 1.55% total CPU on the landscape display and 1.58% on portrait during 1440p playback. At 01:42 paused with animated emotes, the installed build averaged 1.15% CPU and 225 MiB private memory. The first prototype reached 8% paused in a nearby emote-heavy scene. These short samples exclude mpv and Deno. mpv recorded two dropped frames during portrait playback and a third during the resize and fullscreen checks. Translation still needs hands-on verification in this host.

Twitch replay now loads overlapping time ranges. On [VOD 2973002131](https://www.twitch.tv/videos/2973002131), Twitch rejected the old cursor request after 59 messages. The updated panel reached 150 unique messages at 01:42 and crossed 00:57 again after rewinding to 00:52.

Twitch and Kick VOD replay now renders [7TV channel and global emotes](../mpv-handler/seventv.ts) alongside native emotes. The live replay check loaded images on Caedrel's Twitch VOD at 10:00 and xQc's Kick VOD at 30:00 in the same playlist. Emotes use the current channel set.

Checked on live YouTube in Firefox at 2558 × 1390 and 1078 × 1870. The button grows on large thumbnails and players, stays compact on small recommendations, and sits above Like in the external Shorts action column. Both windows showed the larger shortcut guide and returned to Home without the previously misplaced button.

| What I can do | Where it lives |
|---|---|
| Play a video at the browser's current position, send a thumbnail separately, or use Alt+M | [Userscript](../userscript/mpv-forwarder.user.js) |
| Drag a button, media link, thumbnail or YouTube preview. Up plays, right plays audio, down queues and left toggles selection. | [Drag controls](../README.md#drag-a-video-to-mpv) |
| Shift-click to append, Ctrl-click for a separate player or Alt-click for audio. Hover or Tab for the guide. The player button fades while watching and moves out of the way when scrolling. | [Browser controls](../README.md#finding-the-button) |
| Append videos from all five platforms across tabs, or select up to 50 links on one page | [Queue](../mpv-handler/playback.ts) and [comments](../mpv-handler/yt-comments.ts) |
| View the queue with F8 or press g then p to choose an entry in mpv's built-in playlist selector | [Player controls](../README.md#in-player-controls) |
| Automatically request the best available video and audio with [no resolution cap](../portable_config/mpv.conf) and keep queued entries through a retry | [Launch options](../mpv-handler/mpv-bridge.ts), [format cache](../mpv-handler/youtube-cache.ts) and [retry script](../mpv-handler/youtube-retry.lua) |

These features are in the working tree. That doesn't establish which userscript is installed or whether the current bridge has loaded all the changes. The earlier Windows checks are [recorded below](#previous-windows-checks).

## Extractor opportunities

[Five-site extractor review](extractor-opportunities.md) covers the 37 listed entries and live listing checks. First try an explicit playlist preview with titles and a bounded selection. Reuse the mixed queue and leave ordinary clicks alone.

The stock mpv selector switched between two entries using g then p, Down and Enter. An isolated Windows player and bridge played public Twitch and Kick recordings in sequence with output disabled. The [replay panel](../mpv-handler/replay.html) followed both at 10:00 and after seeking back to 8:20. The test used a headless Edge window and did not check desktop tiling.

## Next up

### 1. Let me see the videos I selected

Dragging left on a YouTube thumbnail makes selecting videos quick, but the bar still just says “5 selected”. Clicking the count should show the titles in order. Let me move one to the top or remove it without finding the thumbnail again. After I send the batch, offer a short Undo option for accidental additions.

**Where to start.** Extend `selected` and `renderSelection` in the userscript. Save the title from the page while the thumbnail is still visible. Carry it into mpv so the playlist can show a title instead of a video ID before the item plays. Start with editing the unsent list. For Undo after sending, use the playlist entry IDs returned by mpv and leave the current item alone.

**Try it.** Select five videos, scroll away, remove one and change the order. The four remaining titles should appear in that order in mpv. The active playlist already has move and remove controls in mpv. Keep those.

### 2. Make the destination obvious when two players are open

Shift-click currently adds to the most recently opened regular YouTube player. Keep that fast when there's one player. With two, show the destination title in the right-click menu and let me choose another. Confirm with “Added to [video title]”. Keep Ctrl-click windows separate.

**Where to start.** Extend `PlaybackQueues` in [playback.ts](../mpv-handler/playback.ts). Reuse the existing Windows pipe that talks to mpv. Offer only players the bridge started and can still reach. Keep the choice until the player closes.

**Try it.** Put a concert in one window and a tutorial in another. Add the next lesson without interrupting the concert or moving its comments panel.

### 3. Let me decide when comments or chat should open

Sometimes I want YouTube comments and clickable timestamps. Sometimes I just want the video. Add **Play without panel** to the existing right-click menu. Let me remember that choice separately for YouTube and Twitch. Later, let me open the panel for a video that's already playing without restarting it.

**Where to start.** In [mpv-bridge.ts](../mpv-handler/mpv-bridge.ts), skip the companion launch and window placement when requested. Keep the player connection for the queue. If the panel feels too narrow, both window helpers already accept a width percentage, subject to a 340–460 pixel limit.

**Try it.** Play one video with comments, then a second one without them. The first window pair should stay where it is.

### 4. Continue in the browser at the same point

If I watch a tutorial to 18:42 in mpv and switch back to the original tab, **Go to mpv's position** should move the browser to 18:42 and leave it paused. No need to remember a timestamp or keep a permanent history.

**Where to start.** The bridge already reads the current video with `currentVideo`. Read the position too, and connect the original tab to the player it launched. Begin with YouTube while both windows are open. If the queue has moved to a different video, leave the tab alone.

**Try it.** Open the same video twice at different positions. Each tab must follow its own player.

## After that

| When it would help | What to build |
|---|---|
| I want to follow a video in two languages | Add a second subtitle choice and position controls to the existing subtitle menu. Use mpv's `secondary-sid` and `secondary-sub-pos`. Start with tracks already available and keep automatic downloading optional. |
| I often reach for the keyboard while browsing | Give the current video its own shortcut, independent of the link under the mouse. Keep Alt+M and the drag gestures as they are. Show clear focus and announce results once. |
| A launch fails and leaves the browser paused | Offer **Resume here** for the exact video the script paused. The toast already distinguishes duplicates and appends. Make the button agree with it. Only show **Playing** after confirmation from mpv. Don't start a second audio source automatically. |
| An embedded site keeps sending a preview or the wrong quality | Fix the playlist ranking first. If it still guesses wrong, add **Other sources** with host and type, clear old choices on server switches and hide signed URLs. |
| I regularly switch from watching to listening | Try one shortcut that switches between audio only and the previous picture quality at the same position. Keep it only if it's easier than the existing audio-only shortcut. |

### Chat reading and verification

- Search loaded comments and replay messages with Ctrl+F. Jump between matches and highlight keywords.
- Open links and copy messages that mix emotes with text.
- Verify BlinkTranslate in a real thread. Check cache cleanup with two players over a longer session and compare cold downloads with prefetch on and off.
- Repeat the [wheel test](scroll-benchmark.md) on both displays when background delivery is available. Skip it if the driver cannot target the window.

### Do YouTube comments need avatars?

Before extending the emote cache to YouTube avatars, compare the same real comment thread with profile photos, initials and no avatar column on both monitors. Check whether photos help identify repeat commenters and follow replies, how much room they take from the text and how many image requests they add. Decide whether to keep, simplify or remove avatars before investing in a persistent cache.

## Only if I run into it

- **Live video freezes or one quality won't open.** The [playback experiments](playback-evidence.md) reproduced both failures locally. Six launches used the special proxy, but the logs don't tell us whether any of those streams failed. The technical notes below are ready if a site I watch hits either problem.
- **The browser can open a playlist that mpv can't fetch.** First show that the individual media files still work outside the browser. Otherwise copying the playlist won't help.
- **Setup keeps breaking after updates.** Health already reports the running version, process ID, player and cache details. A one-click explanation can wait until reading that output becomes a recurring nuisance.
- **Queueing other sites.** Add the next service I actually want to queue. Avoid storing temporary media links that may expire before playback.

## Where the other ideas went

| Earlier notes | Current decision |
|---|---|
| [Feature research](../FEATURE_DISCOVERY.md) F-006 and F-007 | Queue controls exist and quality is automatic. Improve the daily experience in items 1–3. |
| F-003 and F-009 | Items 4 and 5 above. |
| F-001, F-004, F-005 and F-008 | Keep the useful parts under “After that”. The Windows connection already handles replies. |
| F-002 and F-010 | Revisit when setup or live playback affects actual use. |
| [Engineering audit](../ENGINEERING_AUDIT.md) | Historical findings. Several fixes already shipped. Check the current code before acting on an old finding. |
| Earlier playback steps 4, 7 and 8 | Queue and gestures are in the local build. Automatic best quality replaces manual selection. Step 5 is now first. Step 9 is dual subtitles. Steps 1–3 and 6 are covered by the notes below. |

## Windows queue fix

The normal launcher permissions rejected direct access to Windows named pipes. Earlier full-permission checks missed that failure. The [queue relay](../mpv-handler/queue-pipe.ps1) now connects with .NET and keeps one connection per active queue. The [right-click regression test](../tools/handoff.test.cjs) uses the launcher permissions, sends the userscript request to an isolated bridge and independently checks the playing and appended entries in mpv.

## Previous Windows checks

On 30 December, four [offline Edge tests](../tools/handoff.test.cjs) passed against the local userscript. They checked position transfer, modifier clicks, menus, selection, button placement and direct drags on simulated YouTube, Twitch and Reddit pages. They also checked that ordinary navigation links and drops into text fields still work. This run didn't use live sites or run the Windows append test.

The following results are from earlier builds. The gesture directions have since changed.

- 32 Deno tests, five detector replays and two offline Edge tests passed. Edge covered all four drag directions, modifier clicks, selecting two thumbnails, Escape, disabling gestures and the old player handoff.
- The current [mpv smoke test](../tools/playback-smoke.ts) runs with `..\deno.exe run --allow-net --allow-run --allow-env --allow-read --allow-write tools/playback-smoke.ts --windowed`. With the uncapped configuration, mpv automatically selected 1620p over 360p on both the first and next entries. Moving an item up and back preserved the order.

Earlier checks below used the retired quality picker.

- The windowed smoke test (add `--windowed`) clicked the 900p stream, verified yt-dlp format 1500 at the retained position, moved a queued entry up and back, and advanced to the next item. An online YouTube check changed the audio to 140 with video 395 intact and then selected 144p video 160 with audio 140 intact.
- The updated bridge also served a real YouTube cache hit for a two-entry paused queue. Switching from 240p to 144p retained both entries and the paused position (6.50 to 6.53 seconds).
- An isolated live YouTube run with the comments window disabled opened two mpv players for the same video. The audio player had four entries and the separate video player retained one. The 720p cap played 240p. A separate forced-403 run recovered at 6.53 seconds for a 6.5-second start. The player retained an error exit code after recovery. The modified diagnostic also started a default-format prefetch alongside the explicit format.
- Live Streamlink playback, live comment panel transitions, and real browser extension installation were outside these automated checks.

## Technical notes for later

<details>
<summary>Making the next video start faster</summary>

Implemented in the local build. The adapter uses the inherited player token to claim one exact URL and extractor argument list at a time. The first entry still expires after 35 seconds. A prediction can be claimed later and is replaced when the playlist changes. Pending selection changes do not interrupt another viewer's shared extraction. A bridge restart loses the in-memory authorization, so already-open players fall back to ordinary yt-dlp.

See the [benchmark and repeatable scenarios](queue-benchmark.md). Longer-term checks could track wasted extractions and performance on slower networks.

</details>

<details>
<summary>Choosing the right playlist, refreshing live streams and trying another quality</summary>

### Fix master ranking

Recognize master-only tags such as #EXT-X-MEDIA: and #EXT-X-I-FRAME-STREAM-INF: within the bounded sample. Match exact tag names to exclude #EXT-X-MEDIA-SEQUENCE. Two Apple examples put the first ordinary variant beyond 4 KiB. Use the full bounded fetch sample and cap XHR inspection similarly. Replace the per-frame URL set with highest reported priority per URL. Allow strict upgrades only. Keep the current audio, preview and beacon filters. Add delayed-tag, resource-before-body, equal-priority duplicate and beyond-limit cases to [replay tests](../.agents/skills/fix-stream/scripts/replay.test.mjs). Verify the reader still stops at 4096 bytes.

### Refresh live media safely

In HlsProxy replace parallel body and segment arrays with per-rendition state. Cache ENDLIST permanently for the session. For open playlists, refresh on demand after one target duration from request start, or half after an unchanged result, following [RFC 8216 §6.3.4](https://www.rfc-editor.org/rfc/rfc8216#section-6.3.4). Bound malformed-duration fallback and coalesce concurrent reads. Treat EVENT as open until finalized.

Publish each successful rewrite atomically. Use stable local IDs keyed by rendition, sequence and discontinuity epoch, accounting for byte ranges and sequence resets. Never point an old ID at different media. Retain the current window and a bounded grace window including referenced keys and maps. Expire old IDs explicitly. Bound stale serving after failures, then return a retryable error. Use idle expiry for active sessions and enforce session and byte caps.

Use a fake clock and mock fetch in [proxy tests](../mpv-handler/hls-proxy_test.ts). Test direct media and master children, sliding windows, concurrent reloads, unchanged responses, transient errors, key rotation, old segment requests, transition to ENDLIST and long-run memory bounds. Exclude low-latency partial playlists from the initial claim.

### Improve probe coverage

Keep the shared five-second deadline. Try up to three distinct variants spanning bandwidths and up to two segments each, with bounded concurrency and per-attempt timeouts. Stop on positive evidence. Reuse fetched media and preserve variant ordering. If nothing matches, keep direct playback. Sampling cannot guarantee detection of every outlier.

Test dead, slow and clean first variants, clean first segment, all-clean master and deadline exhaustion. Preserve non-TS bytes and content types for fMP4 and audio. Verify range handling before enabling mixed byte-range streams. Measure added startup time on clean manifests.

</details>

<details>
<summary>Passing a playlist from the browser to the bridge</summary>

Offer opt-in capture on enabled sites. Retain a short-lived, bounded complete response in the capturing frame. Transfer only on explicit playback via the privileged userscript channel. Avoid broadcasting bodies through wildcard page messages. Reject oversized, truncated or invalid input before storage. Resolve relative URIs against each final response URL after redirects. Validate child destinations and redirects, limit memory per session and globally, expire idle data and keep signed URLs and bodies out of logs.

Start with VOD snapshots using the proxy independently of TS disguise detection. Test inaccessible root with reachable children, nested masters, relative keys/maps, redirects, malicious URLs, eviction and inaccessible segments. For live sources, require successful upstream refresh or a continuing browser feed. If both fail, report expiry clearly. Do not loop a static snapshot.

</details>

<details>
<summary>Earlier test observations and references, before the queue was added</summary>

The baseline passed 29 Deno tests and 5 Node replay tests. The original synthetic checks below were followed by [real mpv playback, public playlist replays and commit history](playback-evidence.md). The follow-up establishes a controlled playback stall and two variant failures. The results informed the playlist ranking notes above. No frequency estimate is available.

| Area | Finding |
| --- | --- |
| Live HLS | [Proxy](../mpv-handler/hls-proxy.ts#L388) caches rewritten media indefinitely within a session. With a mock advancing on each fetch, target duration 1 s and a 32-byte prefix, two reads 2.1 s apart both returned sequence 1. The media origin was called once. This affects proxied playlists. Direct HLS and Streamlink bypass this cache. |
| Variant choice | [Startup probe](../mpv-handler/hls-proxy.ts#L269) returned null for both a 503 first variant and a clean first segment, without requesting the second disguised variant. Once active, the proxy [checks each segment](../mpv-handler/hls-proxy.ts#L463) separately. It currently labels every segment MPEG-TS, which complicates mixed formats. |
| Classification | [Inspection](../userscript/mpv-forwarder.user.js#L173) reduced a 4 KiB fetch sample to 512 characters. Replaying an index.m3u8 master with an 800-character comment gave priority 2 versus 5 without padding. Reporting the same URL as a resource first suppressed even the short master via [frame deduplication](../userscript/mpv-forwarder.user.js#L147). Detection of HLS itself succeeded. |
| Handoff | [Play](../mpv-handler/mpv-bridge.ts#L473) accepts a URL, referer, user agent and optional start time. Neither the page report nor the bridge carries the playlist body. A snapshot cannot restore inaccessible children, keys or segments. |
| Queue | [Launch logic](../mpv-handler/mpv-bridge.ts#L521) starts a child per accepted launch. The named pipe is YouTube-specific and the HTTP control route supports seeking. At that time there was no bridge-managed queue, multi-select, gesture router or runtime quality menu. A separate instance largely duplicates ordinary click behavior. |
| Extraction | [Deno](../mpv-handler/youtube-cache.ts#L221) manages jobs and watch/hover prefetch. The [Rust adapter](../mpv-handler/youtube_cache.rs) claims results using an inherited launch ticket expiring after 35 s. [Retry Lua](../mpv-handler/youtube-retry.lua) then tracked attempts across the process and used replace, which can clear queued entries. Preloading another ID alone will not make a later playlist item consume it. |
| Subtitles | Bundled mpv reports secondary-sid and secondary-sub-pos. [Portable settings](../portable_config/mpv.conf#L9) set a default format targeting 1080p with fallback and provide a commented subtitle example. Dual-track selection still needs UI and available tracks. |

The [VOZ Handlers Helper post](https://voz.vn/t/tong-hop-nhung-addon-chat-cho-firefox-chromium.682181/page-560) describes directional actions and batch selection. Its bindings differ from the proposal. [Another discussion](https://voz.vn/t/tong-hop-nhung-addon-chat-cho-firefox-chromium.682181/page-433) describes preload plugins. Neither establishes a controlled comparison of playback quality. The exact script revision, paste service behavior and complete feature matrix remain unverified.

</details>

## When changing playback

Run Deno check, lint and tests plus Node syntax and replay checks. Try the changed workflow with the installed userscript and restarted bridge. Use the rolling HLS fixture when touching the proxy. Record startup and transition timings separately. Update userscript version when browser behavior changes.
