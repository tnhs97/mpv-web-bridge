# Source map

Check symbols against the current checkout. These describe the v2.7.0 baseline.

## Enablement and injection

In `userscript/mpv-forwarder.user.js` the document-start IIFE runs in frames. At top level, `isNativeExtractorHost` or `isUserWhitelisted` gates everything after the domain menu. GM key `mpv_user_whitelist` matches normalized hosts (lowercase, remove www.) and subdomains. A parent rule survives removing a child entry. Non-native frames sniff independently. Native forwarding uses page URLs even when frame reports arrive. Keep `isSupportedNativePage`, thumbnail matching, YouTube prefetch and Twitch/Kick routing separate from custom fixes.

## Capture and selection

- Buffered PerformanceObserver resource names enter `reportStream`. `classifyMedia` checks HTTP(S), full-URL IGNORE_URL_RE then URL pathname. Filename rules give master/playlist HLS 4, ordinary HLS or MPD 2, video-only HLS and MP4/WebM 1 (both files labeled MP4). Audio-only HLS normally drops.
- `unsafeWindow` fetch checks successful final URL, MIME or recognized path and skips known lengths over 512 KiB. It reads a clone. XHR uses responseURL or recorded open URL, accepts nonempty text up to 512 Ki characters or manifest MIME on non-text responses. `inspectManifestContent` checks MIME and the first 512 trimmed characters. HLS master evidence gives 5, media 2 or video-only 1, DASH 3. MIME alone can trigger a report.
- `scanVideoTags` runs on loadstart, loadedmetadata, DOM ready and subtree/src mutation. It resolves currentSrc/src, skips blob/data and falls back to VIDEO 1 even for some classification rejects. `reportStream` rechecks scheme and ignore list, then deduplicates exact URLs via each document's `reported` Set. Earlier low scores can block upgrades.
- Payload fields are type, url, kind, priority, referer, ua and frameOrigin. Top dispatches a CustomEvent, children postMessage directly to top with type MPV_FORWARDER_STREAM_FOUND. `handleIncomingStream` replaces the single `detectedStream` on first report, different frameOrigin or equal/higher priority. A different origin can win with a lower score. Message fields are untrusted. `findIframeByWindow` matches direct children only.
- `checkPlayerServerSwitch` tracks the largest qualifying iframe (240×140 minimum) by element and src, clearing selection on replacement or changed nonempty src. DOM mutations and the 800 ms interval drive checks. Top href changes clear selection and frame tracking but leave the Set intact. `findPlayerAnchor` prefers a usable sourceIframeEl, known player containers, then large visible candidates. `ensureFloatingButton` manages #mpv-forwarder-btn and detecting state.

## Transport and playback

`sendCurrentPlayer` falls back to location.href. `sendToMpv` uses GM_xmlhttpRequest, X-MPV-Bridge: 1, JSON url/startSeconds/referer/ua and a 5 s timeout. `pauseForHandoff` skips iframe anchors and only returns valid finite positions subject to ad/live checks. Hovered links via Alt+M and thumbnails bypass player handoff.

`mpv-handler/mpv-bridge.ts` owns Deno.serve and the proxy. POST /play validates fields, strips referer fragments and UA line breaks. Twitch/Kick live can use Streamlink. YouTube has a launch lock and youtube-cache.ts. Custom launches have no such lock. Direct mpv gets --referrer, derived Origin and fixed Accept-Language when referer exists, plus UA when supplied. Valid non-live seeks use --start and --no-resume-playback. Check portable_config/mpv.conf and local overrides without printing secrets.

## HLS proxy

`looksLikeHlsCandidate` gates `maybeCreateDisguisedHlsProxy`. `fetchTextQuick` requires #EXTM3U. Only the first segment (first variant for masters) is probed. A positive `probeSegmentHeaderOffset` activates mpv-hls-proxy. Zero or failure falls through to direct mpv. Sequential probes can outlast GM timeout.

`HLS_SESSIONS` stores HlsSession variants, cachedMediaText and segmentsByVariant. `handleHlsProxy` serves /hls/master → /hls/media → /hls/seg by sid, variant v and segment i. `rewriteMediaPlaylist` maps bare segment lines. `rewriteTagUris` makes quoted URI attributes absolute, leaving those requests upstream. Compare redirect destinations with the supplied base used by resolveAbsUrl. Proxied mpv lacks the direct header flags. Proxy fetches use buildUpstreamHeaders. `findMpegTsSyncOffset` checks three 0x47 bytes spaced 188 bytes apart through offset 2048. Only positive offsets are stripped from buffered initial chunks. Cached media has no live refresh. Six-hour pruning runs on session creation.
