# Feature research for mpv-web-bridge

**[What to build next for personal use](docs/playback-roadmap.md)** is the active plan. This file keeps the original research. The local 2.9.2 code supports YouTube queues, direct link gestures, audio-only playback and in-player track selection. Video quality is automatic. The manual resolution picker from earlier development builds was removed.

The comparison below describes version 2.8.0 on 27 December 2026. For current controls see the [README](README.md#use).

## What people ask for

**“How do I watch this one next?”** This came up across several communities. A [Firefox user](https://github.com/woodruffw/ff2mpv/issues/132) described opening another mpv window, pausing it and waiting for the first video to finish. An [mpv user planning workouts](https://www.reddit.com/r/mpv/comments/pl1hs3/) wanted several videos to play in a row. [LibreTube users](https://github.com/libre-tube/LibreTube/issues/2716) asked for separate Open and Add actions. [FreeTube users](https://github.com/FreeTubeApp/FreeTube/issues/547) also asked for a queue. These are good reasons to offer **Add to queue** while keeping normal clicks unchanged.

**“Which part stopped working?”** This was the other recurring problem. People can play a link directly in mpv but get nowhere when they click the browser button. [Firefox reviews](https://addons.mozilla.org/en-US/firefox/addon/ff2mpv/reviews/), [a Firefox support request](https://github.com/woodruffw/ff2mpv/issues/129), [a FreeTube bug report](https://github.com/FreeTubeApp/FreeTube/issues/3820) and [an mpv discussion](https://github.com/mpv-player/mpv/discussions/14506) describe problems with helper programs, file paths, old extractors and sign-in. A setup check should tell people which part to look at first.

**“Where did I stop watching?”** Losing your place matters on [long videos](https://www.reddit.com/r/youtube/comments/1or3a0k/) and when [watching in parts](https://www.reddit.com/r/youtube/comments/1lml1i8/). One [Infuse customer](https://community.firecore.com/t/infuse-doesnt-sync-anything-between-macos-ipados-and-ios/60726) said they paid for sync and expected the same file to resume on another device. That's evidence that someone paid for continuity. It doesn't tell us how many mpv users would return to the original browser tab. I'd test that before storing viewing history.

**Some requests are more specific.** One viewer wanted [higher YouTube quality](https://www.reddit.com/r/mpv/comments/1p0233d/). Another wanted [different latency settings for different Twitch channels](https://github.com/streamlink/streamlink-twitch-gui/issues/723). [Download Helper reviews](https://addons.mozilla.org/en-US/firefox/addon/video-downloadhelper/reviews/?score=3) mention audio-only results and streams stopping early. Those symptoms have several possible causes. They don't prove this bridge has the same bugs.

**What people like about mpv matters too.** Some describe [smoother playback](https://www.reddit.com/r/mpv/comments/1qxd76e/) or want [a window to appear immediately](https://www.reddit.com/r/mpv/comments/r0ga4y/). [ff2mpv reviews](https://addons.mozilla.org/en-US/firefox/addon/ff2mpv/reviews/) praise simplicity. I'd keep the main button as a single click and put extra choices in the menu.

## Eight products worth comparing

### Browser tools that open mpv

**A. [ff2mpv](https://github.com/woodruffw/ff2mpv)** lets you click the toolbar for the current page or right-click a link. The free Firefox and Chromium extension uses a local helper on Windows, macOS and Linux. Other developers offer Rust and Go helpers. Its [browser command](https://github.com/woodruffw/ff2mpv/blob/master/manifest.json) and [release history](https://addons.mozilla.org/en-US/firefox/addon/ff2mpv/versions/) cover keyboard access, automatic pause, profiles and the move to Manifest V3. [Version 5.1](https://addons.mozilla.org/en-US/firefox/addon/ff2mpv/versions/) restored the simpler menu when no extra profiles were configured. That's a useful precedent for keeping our default menu short.

**B. [Thann Play with MPV](https://github.com/Thann/play-with-mpv)** pairs a Chrome extension with a Python server. Right-click or press Ctrl+Space. The project documents Windows and Linux startup, window placement, and optional casting and torrent tools. The free source uses the Unlicense. [Open issues](https://github.com/Thann/play-with-mpv/issues) mention URL fragments and an old downloader. I couldn't verify how well the current build works.

**C. [akiirui mpv-handler](https://github.com/akiirui/mpv-handler)** registers a special link type with Windows, macOS or Linux. Clicking a link starts the handler when needed. It accepts a start time, quality, codec, subtitles, cookies and player profiles. There's a separate debug mode. The free MIT project includes Chinese documentation. [Version 0.4.2](https://github.com/akiirui/mpv-handler/releases) added referrer support. A previous change required users to register new link types, and one [older report](https://github.com/akiirui/userscript/issues/1) describes userscript compatibility problems. Our comments and HLS features would still need a local server if we switched.

**D. [Play with MPV Enhanced](https://github.com/gabreek/play-with-mpv-enhanced)** is closest to our browser controls. It adds thumbnail clicks, automatic pause, Shift+right-click and a settings panel for quality, profiles, codecs and cookies. With its [modified handler](https://github.com/gabreek/mpv-handler-queue), you can open a window, append to one or let the tool decide. Forced append can fail if no player is running. I found no paid requirement and [too little user feedback](https://github.com/gabreek/play-with-mpv-enhanced/issues) to judge reliability. It builds on C, so the two projects aren't independent evidence of demand.

### Tools for live video, browsing, downloads and watching across devices

**E. [Streamlink Twitch GUI](https://streamlink.github.io/streamlink-twitch-gui/)** lets you browse followed channels, filter by language, choose a player and chat app, and set notifications. The free [desktop app](https://github.com/streamlink/streamlink-twitch-gui) has several interface languages, customizable shortcuts and command-line controls. Its [channel settings](https://github.com/streamlink/streamlink-twitch-gui/issues/723) show why a viewer might want chat for one stream and a quiet window for another. [Version 2.5.3](https://github.com/streamlink/streamlink-twitch-gui/releases) fixed launch and build problems. The [maintainer](https://github.com/streamlink/streamlink-twitch-gui/issues/1045) explains how maintaining Streamlink itself left little time to overhaul the interface.

**F. [FreeTube](https://freetubeapp.io/)** replaces the YouTube website on Windows, macOS and Linux. It keeps subscriptions, history and playlists locally. You can use its own extractor or Invidious, [open mpv](https://github.com/FreeTubeApp/FreeTube/issues/3820) and press [Shift+? for shortcuts](https://docs.freetubeapp.io/usage/keyboard-shortcuts/). The free app supports several languages. [Version 0.26](https://github.com/FreeTubeApp/FreeTube/discussions/10042) added subtitle controls, speed presets, clearer button labels and a reload button after a crash. That last feature is worth borrowing in spirit. Give the person who just lost playback an immediate way back.

**G. [Video Download Helper](https://downloadhelper.net/)** shows an icon when it finds media in Chrome, Firefox or Edge. Its [Firefox listing](https://addons.mozilla.org/en-US/firefox/addon/video-downloadhelper/) describes HLS, DASH, audio extraction and file conversion. Basic use is free. [Paid plans](https://v10.downloadhelper.net/premium) include annual and lifetime options, with unlimited downloads and subtitle support. The [version history](https://addons.mozilla.org/en-US/firefox/addon/video-downloadhelper/versions/) records rollbacks. [Reviewers](https://addons.mozilla.org/en-US/firefox/addon/video-downloadhelper/reviews/?score=3) describe useful downloads alongside temporary disk problems, limits and incomplete results. I'd borrow the clear indication that media was found and leave file management to download tools.

**H. [Infuse](https://firecore.com/infuse)** plays local files and network libraries on [Apple devices](https://apps.apple.com/us/app/infuse/id1136220934). It connects to Plex, Emby, Jellyfin and Trakt. Advanced iCloud library and progress sync are paid features. The vendor listed US$1.99 monthly, $16.99 yearly or $99.99 for life. Its selected reviews praise library organization. The [customer who struggled with sync](https://community.firecore.com/t/infuse-doesnt-sync-anything-between-macos-ipados-and-ios/60726) illustrates a requirement for F-009. Before changing a playback position, make sure both sides refer to the same video.

## Feature comparison

The columns follow the products above. A–D open mpv from the browser. E–H solve related problems. The table covers what each tool provides, excluding extra scripts a user could write.

✅ Supported · 🟡 Partial · ❌ Confirmed missing · 💰 Paid · ❓ Couldn't verify · ➖ Doesn't apply

| Capability | Bridge | A | B | C | D | E | F | G | H |
|---|---|---|---|---|---|---|---|---|---|
| Send a browser video to mpv | ✅ | ✅ | ✅ | ✅ | ✅ | ➖ | ➖ | ➖ | ➖ |
| Native browser link context menu | ❌ | ✅ | ✅ | ❓ | 🟡 | ➖ | ➖ | ❓ | ➖ |
| Dedicated thumbnail action | ✅ | ❓ | ❓ | ❓ | ✅ | ➖ | ➖ | ➖ | ➖ |
| Pause browser on send | 🟡 | ✅ | ❓ | ❓ | ✅ | ➖ | ➖ | ➖ | ➖ |
| Send explicit start offset | ✅ | ❓ | ❓ | ✅ | ❓ | ➖ | ❓ | ➖ | ➖ |
| Choose settings when sending a link | ❌ | ✅ | ❓ | ✅ | ✅ | ➖ | ➖ | ➖ | ➖ |
| Append link to existing mpv through integration | ❌ | ❓ | ❓ | ❓ | ✅ | ❓ | ❓ | ➖ | ➖ |
| Documented key action or configurable command | ✅ | ✅ | ✅ | ❓ | 🟡 | ✅ | ✅ | ❓ | ❓ |
| Capture embedded manifests | ✅ | ❓ | ❓ | ❓ | ❓ | ➖ | ➖ | ✅ | ➖ |
| Choose a player in the desktop app | ➖ | ➖ | ➖ | ➖ | ➖ | ✅ | ✅ | ➖ | ➖ |
| Twitch chat beside external playback | ✅ | ❓ | ❓ | ❓ | ❓ | 🟡 | ➖ | ➖ | ➖ |
| YouTube comment timestamp seeks paired mpv | ✅ | ❓ | ❓ | ❓ | ❓ | ➖ | ❓ | ➖ | ➖ |
| Launch without a local HTTP server | ❌ | ✅ | ❌ | ✅ | ✅ | ➖ | ➖ | ➖ | ➖ |
| Built-in local watch history | ❌ | ❓ | ❓ | ❓ | ❓ | ❓ | ✅ | ➖ | ❓ |
| Save web video for offline use | ❌ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ | ✅ | ➖ |
| Unlimited video downloads | ➖ | ➖ | ➖ | ➖ | ➖ | ➖ | ➖ | 💰 | ➖ |
| Advanced iCloud progress/library sync | ➖ | ➖ | ➖ | ➖ | ➖ | ➖ | ➖ | ➖ | 💰 |
| Windows in documented deployment | ✅ | ✅ | ✅ | ✅ | ❓ | ✅ | ✅ | ✅ | ❌ |

The bridge can pause a video it can reach. An embedded player may be out of reach. A and D document automatic pause, but I didn't test their handling of embedded players. D's Shift+right-click is a page gesture. A and B have actual browser menu entries. C can accept a start time, which doesn't establish whether it reads the current position automatically.

Three of the four direct alternatives let users choose playback settings. Only D clearly documents adding to a running player. The strongest reason to build a queue comes from users describing the workarounds above. The strongest reason to keep this project is the combination of position transfer, comments that control the right player, optional translation and faster repeat launches.

## What I couldn't verify

I reviewed the code, Git history, project documentation and public sources. I didn't install competing products, run playback tests or interview users. The [repository issue search](https://github.com/tnhs97/mpv-web-bridge/issues) returned no items. I found no AGENTS.md in the checkout.

The public reports show what people struggled with. They don't measure how often it happens here. Some describe older releases. I couldn't verify every product's shortcuts, language support, screen-reader behavior, offline use or privacy practices. Prices can change. A local helper still sends requests to video sites.

The biggest unknowns are whether the installed player and Deno can reliably exchange messages on Windows, how many viewers want to return to their browser and whether the special proxy actually freezes on a live stream. Check the [mpv manual](https://mpv.io/manual/stable/) against the installed version before building the queue.

## Original planning notes

<details>
<summary>December 2026 review of 2.8.0, including the original feature IDs and scores</summary>

27 December 2026 · Windows · commit `d14c865` · userscript 2.8.0

## Executive summary

**Fix what happens when you click ▶ mpv and nothing plays.** The browser pauses first. If the bridge is offline, the video stays paused. If you click twice, the bridge may ignore the second click and the button still says “Launched”.

I'd change the button to say **Sent** until we know more. If the request fails, offer **Resume here**. If the bridge ignored a second click, say **Already sent**. We can do all three with the information we have today.

**The next big feature I'd build is Add to queue.** Imagine watching a concert in mpv while browsing YouTube. You find three more videos. Today you can open three more windows or drag links into mpv. I'd let you queue the videos from their thumbnails and keep browsing. A normal click would still open a separate window.

There's one catch. The comments window for the concert can tell mpv where to seek. If the player moves on to another video, those old timestamps could jump to the wrong place. For the first version, give the queue its own player without a comments window.


## What the project already does

The browser is where you find videos. The userscript adds the buttons. The bridge is a small program on your PC that receives the link and opens mpv. That split lets you keep using the sites you already know, along with your own player settings.

### Sending a video

- Click the player button to pause the browser and continue in mpv. The [userscript](userscript/mpv-forwarder.user.js) reads the position even if the video is already paused. On YouTube and Twitch it removes old timestamps from the link when it can read the actual position.
- Ads and live streams can have misleading clocks, so the script skips the timestamp when it recognizes them. If another site hosts an embedded player, the script may find the stream without being able to pause it or read its clock.
- YouTube, Twitch and Kick thumbnails have their own button. It opens another video without pausing the current one. YouTube inline previews work too.
- Alt+M sends the link under the pointer first. Otherwise it sends the detected stream or page. The script skips common text fields. The userscript menu lets you send the current player even when the pointer is over a link.
- Player buttons also appear on supported pages on Reddit, X/Twitter, Vimeo, Bilibili, NicoNico, Dailymotion and TikTok. You can send links from Instagram, Facebook, SoundCloud, Rumble and Odysee via the menu or shortcut. Whether the link plays depends on the site's extractor.

### Finding a stream on other sites

You can enable a domain in the userscript menu. The rule also covers subdomains. Start the video so the script can see what the page loads. After switching servers, you may need to press Play again.

The script checks media elements, browser resource entries and network responses. It recognizes HLS and DASH playlists, MP4, WebM and some links without file extensions. It looks for a master playlist that offers several qualities and filters likely ads, previews and audio-only tracks. It reads at most 4 KiB from a copied fetch response and reduces work in hidden tabs and unrelated frames.

**Why it sometimes picks the wrong video**\
The script keeps one winner. A report from another frame origin can replace it even with weaker evidence. If the same URL appears again with better information, the script may discard the update because it has already seen the URL. WebM can also be labeled MP4. These are reasons to offer a second choice in F-005.

The [bridge](mpv-handler/mpv-bridge.ts) can send the referring page, site origin, browser identity and preferred language along with the request. For some HLS streams, the [local proxy](mpv-handler/hls-proxy.ts) removes extra bytes before the video data and rewrites links to playlists, segments, keys and initialization files. It keeps that information in memory. Restarting the bridge interrupts those streams. New sessions trigger cleanup of sessions older than six hours.

### What opens on the desktop

- **YouTube.** If Edge is available, the [comments window](mpv-handler/yt-comments.ts) opens beside mpv. It shows the title, channel, likes and creator badges. You can sort, load more comments and replies, and click a timestamp to jump in the paired player. The first page can fall back to yt-dlp if YouTube's internal interface fails. This window doesn't show live chat.
- **Translation.** [Language detection](mpv-handler/comment-translation.ts) runs locally. The first use may download the ELD language data. Clicking Translate sends only the selected text to BlinkTranslate, whose provider may be online. You can switch back to the original. The target is English. The bridge checks an explicit path, PATH, the portable folder and a home-directory fallback.
- **Twitch and Kick live.** If available, Streamlink opens the best quality and requests low latency on Twitch. Twitch can also open Chatterino or Chatterino7. Without Streamlink the bridge starts mpv directly. A [Lua script](portable_config/scripts/streamlink-hook.lua) also handles live channel links opened directly in mpv. Recordings and clips use the ordinary player route.
- **Windows.** The [focus script](portable_config/scripts/bring-to-front.lua) tries to bring mpv forward once. The [Rust window helper](mpv-handler/tile_windows.rs) or [PowerShell fallback](mpv-handler/tile-windows.ps1) puts mpv on the left and comments or chat on the right of the active monitor. The panel gets 22% of the width, limited to 340–460 pixels. Both helpers accept a different percentage, but the bridge doesn't offer a setting. The Rust helper accounts for monitor scaling. The helpers try to avoid unrelated windows and close the paired window when mpv exits.

### Why some YouTube videos open faster than others

When you leave a watch page visible for 650 milliseconds or hover over an mpv button for 180 milliseconds, the bridge can ask yt-dlp to find the streams before you click. This is called prefetching.

| When you click | Before the optimization | With it |
|---|---:|---:|
| First launch with an empty cache | 7.34 s | 6.35 s |
| As soon as the button appears | 7.26 s | 6.45 s |
| After 3 seconds | 6.88 s | 3.93 s |
| After 10 seconds | 6.49 s | 0.96 s |
| Reopen the same video | 6.77 s | 0.92 s |

These are medians from the project's [startup study](docs/youtube-startup.md) and [trial data](docs/youtube-startup.csv). It used two public videos, three trials per condition and no companion windows. I didn't repeat the tests. The biggest gains came when the bridge had time to work before the click. An unused prefetch cost about five network requests in separate tests.

The [cache](mpv-handler/youtube-cache.ts) holds four results for up to 90 seconds and expires them early when stream links are about to expire. Only one background lookup runs at once. Starts are at least five seconds apart. The [Rust adapter](mpv-handler/youtube_cache.rs) checks that the player asked for the same options before using the result. A one-use ticket lasts 35 seconds. An [early playback failure](mpv-handler/youtube-retry.lua) can trigger one fresh attempt in the same window.

Live, upcoming and restricted results aren't reused. Links with timestamps, pages other than ordinary watch pages and complex player options can skip the fast path. A matching unpacked yt-dlp can also reduce startup time. I wouldn't add a second always-running service to save the roughly 0.4 seconds the study attributed to Python startup.

### Setup, privacy and maintenance

- The [setup guide](README.md) covers both supported folder layouts, manual start, start at sign-in and removal. There's also a [hidden PowerShell launcher](mpv-handler/start-bridge.ps1). The [restart script](mpv-handler/restart-bridge.bat) targets this bridge and checks that it came back. Updating files doesn't update a running process or a tab that already loaded the script.
- [Player defaults](portable_config/mpv.conf) open the window immediately, use hardware decoding where possible and prefer up to 1080p. Fallbacks can exceed that preference. Read-ahead is 20 seconds, with 150 MiB ahead and 75 MiB behind. Local settings override these defaults. Automatic subtitles and browser cookies are examples you can enable.
- Prefetch can use the browser account configured for yt-dlp before you click. Set `MPV_YT_PREFETCH` to `hover` for hover only or `0` for click only. The latter still allows reuse. `MPV_YT_CACHE=0` disables the adapter and unpacked extractor override.
- The Deno bridge listens on this PC at `127.0.0.1:47832`. Changing the port also requires updating the script. The bridge serves the script, reports health, launches videos, handles cache requests, supplies comments and translation, seeks in mpv and serves HLS data. It checks request headers, origins or tickets on the relevant routes. Other local programs can set headers.
- The bridge normally removes URL queries from logs and rotates the log at 512 KiB. Debug mode can record full URLs. The browser can still display a full stream link in a tooltip or part of one in a notification.
- The bridge ignores repeat launches for up to 12 seconds for the same YouTube ID or 6 seconds for other identical URLs. If the process exits sooner, the lock clears. The browser gives up waiting after 10 seconds. A late launch is still possible.

### What changed recently

The Git history matters here. Commits `46b6078`, `916fed2` and `060458d` fixed false matches, audio-only results and missing request headers. Then `f5e2677`, `f9e0726` and `fdc9038` added translation, playback position transfer and faster startup.

The [older architecture notes](.agents/skills/fix-stream/references/architecture.md) and local engineering audit describe problems that later commits already addressed. The current code includes duplicate suppression, safer request handling, bounded network reads, HLS asset handling, a native window helper, cache diagnostics, Kick routing, reply pagination and window focus. See `f506609`, `0c5a6a8`, `1839653`, `ba7578a`, `3c46439`, `242f163`, `8ed0b9f` and `d14c865`. I left those out of the new feature list.

## Feature priorities

P0 means I'd start here. P1 is the next round of work. P2 is worth trying with users first. P3 needs a reproducible problem before we spend much time on it.

| ID | Feature | Category | Value | Effort | Risk | Priority |
|---|---|---|---:|---:|---:|---|
| F-001 | Resume here after a failed launch | Essential | 5 | 2 | 2 | P0 |
| F-002 | Check setup | Quick Win | 4 | 2 | 2 | P0 |
| F-003 | Open without comments or chat | Quick Win | 4 | 2 | 2 | P0 |
| F-004 | Choose what the keyboard shortcut sends | Quick Win | 4 | 2 | 2 | P1 |
| F-005 | Pick another video source | Differentiator | 5 | 3 | 3 | P1 |
| F-006 | Add to a separate mpv queue | Power User | 5 | 4 | 4 | P1 |
| F-007 | Choose quality for one video | Enhancement | 4 | 3 | 3 | P1 |
| F-008 | Show when playback starts | Enhancement | 5 | 4 | 4 | P1 |
| F-009 | Continue in the browser | Differentiator | 5 | 4 | 4 | P2 |
| F-010 | Refresh live playlists in the proxy | Experimental | 5 | 5 | 4 | P3 |

| ID | Value | Frequency | Alignment | Advantage | Effort | Maintenance | Risk | Evidence confidence |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| F-001 | 5 | 5 | 5 | 5 | 2 | 2 | 2 | 5 |
| F-002 | 4 | 3 | 5 | 3 | 2 | 2 | 2 | 4 |
| F-003 | 4 | 4 | 5 | 4 | 2 | 2 | 2 | 4 |
| F-004 | 4 | 3 | 5 | 3 | 2 | 2 | 2 | 3 |
| F-005 | 5 | 3 | 5 | 5 | 3 | 4 | 3 | 4 |
| F-006 | 5 | 4 | 5 | 4 | 4 | 4 | 4 | 5 |
| F-007 | 4 | 3 | 5 | 3 | 3 | 3 | 3 | 4 |
| F-008 | 5 | 4 | 5 | 5 | 4 | 4 | 4 | 4 |
| F-009 | 5 | 3 | 5 | 5 | 4 | 3 | 4 | 3 |
| F-010 | 5 | 2 | 4 | 3 | 5 | 5 | 4 | 2 |

Scores run from 1 to 5. Higher effort, maintenance and risk make a feature harder to justify. The other columns measure benefits or how much evidence we have. Frequency is an estimate for people who use that part of the app. For example, a frozen live stream ruins the session, so F-010 scores 5 for value. We don't know how often the special proxy handles live streams, so it scores 2 for frequency.


## How to build and test each feature

The first paragraph of each idea describes what you'd see. The notes below it are for the developer. The examples are hypothetical. None of these changes requires a new paid service or software package. The queue and two features that read player status depend on first proving that the Windows build can receive replies from mpv.

### [F-001] Resume the browser video if mpv fails

You're 12 minutes into a video. You click ▶ mpv, the video pauses and nothing opens. **Resume here** should continue the same video with one click. If the browser was already paused, leave it that way.

The bridge already reports duplicate requests. Use that information now. FreeTube offers a way back after a crash, and the setup reports above show how many things can fail before a player opens.

| What the browser knows | What to show |
|---|---|
| The bridge accepted the request | Sent to mpv |
| It ignored a repeat click | Already sent |
| It rejected the request | Couldn't open video · Resume here |
| The request timed out or the reply was unreadable | No confirmation. mpv may still open. · Resume here |

**First version.** In the userscript, have `pauseForHandoff` remember the video element, the page, whether it was playing and the position. Send only the position to the bridge. In `sendToMpv`, ignore replies from older attempts. Remove raw URLs and error text from tooltips and notifications. F-008 can later confirm that playback started.

**Cost and tradeoff.** This needs no extra requests. Forget the saved element on navigation or dismissal. Never restart automatically after a timeout because two players could start making sound.

**Test it.** Simulate each row above, an offline bridge and a rejected browser play request. Check that the button can't restart a replaced video, ad, thumbnail, iframe or previously paused player. No private link should appear in the message.

### [F-002] Check whether everything is installed and running

You updated the files, but the old bridge is still running. Choose **Check setup** from the userscript menu. It should tell you whether to restart the bridge, reload the tab or check for a missing program.

This addresses the repeated setup complaints about ff2mpv and FreeTube. The existing health page already has much of the information. Reading raw JSON is the awkward part.

**First version.** Show the running script version, bridge compatibility, whether mpv and yt-dlp were found and why the YouTube cache is off. Extend `GET /health` in `createBridgeHandler` with an API version and file checks. Use `GM_info` where available. Later, include Edge, Streamlink, Chatterino and BlinkTranslate using their existing lookup functions.

**Cost and tradeoff.** One local request when asked. Finding a file doesn't prove it works. Mark older responses as unknown. Let users copy a summary that leaves out paths, usernames, cookies and video links.

**Test it.** Try an older bridge, missing mpv, missing optional adapter, disabled prefetch and an unreachable port. If the script can't distinguish a blocked request from a stopped bridge, say so. The check must never launch, install or repair anything.

### [F-003] Open mpv without comments or chat

You're watching a lecture on a small laptop. Choose **Open without comments** and give mpv the whole screen area. Keep the usual button unchanged. Twitch viewers could do the same with chat, much like Streamlink Twitch GUI lets them choose when chat opens.

**First version.** Add a one-time menu action. Send a fixed option to the bridge and check it before `launchYouTubeCommentsWindow` or `launchChatterino` runs. Skip the window helper too. Keep the connection to mpv available for later features. Use F-002 to check that the bridge understands the option.

**Cost and tradeoff.** Skipping the panel saves a process and comment requests. If people use this often, remember the choice separately for YouTube and Twitch. Store no viewing history. A later width setting could use `--chat-width-pct` and `-ChatWidthPct`. Show the effective width because both helpers limit it to 340–460 pixels.

**Test it.** Try normal and player-only launches through mpv and Streamlink. Existing chat must stay open. Check repeat clicks and an old bridge that would ignore the option. Don't promise a panel-free launch if the bridge can't deliver one.

### [F-004] Give the current video its own keyboard shortcut

Your mouse happens to be over a suggested video. Alt+M sends that suggestion instead of the video you're watching. Keep Alt+M for people who like it. Let others assign a separate shortcut that always sends the current player.

ff2mpv and Thann offer explicit link actions. Streamlink Twitch GUI lets users choose shortcuts. I found no direct request for a particular key combination here, so leave the new shortcut unassigned.

**First version.** Have the new command call `sendCurrentPlayer` directly. A separate link action can use the link reached with Tab. Keep both accessible from the menu. Add visible keyboard focus and one screen-reader announcement for each result. Later, offer the same keyboard access to source selection and queueing.

**Cost and tradeoff.** Reuse the existing key listener and store only the chosen shortcut. Skip typing, key repeats and shortcuts already handled by the page. Some browser commands can't be reassigned.

**Test it.** Park the mouse over a different link, then use Tab, a text box and an editable page. Each command should send exactly one intended item. Check Escape, focus restoration, Windows Narrator and 200% zoom.

### [F-005] Pick a different video when the script finds the wrong one

You click ▶ mpv and get a 15-second preview. Open **Other sources** and choose the full playlist from the frame you were watching. Each choice should show the host, type, how recently it appeared and why the script picked it. For example, “HLS · full playlist · found 8 seconds ago”.

Download Helper shows when it detects media. Our own fixes for previews and audio-only tracks make a stronger case for letting users correct a bad choice. This won't fix expired links or a login requirement.

**First version.** On enabled custom sites, keep up to eight choices in memory. In `reportStream`, let stronger evidence for the same URL update the earlier entry. In `handleIncomingStream`, distinguish frames even when they share a host. Clear choices when the page or server changes. Use `checkPlayerServerSwitch` and the [offline replay tool](.agents/skills/fix-stream/scripts/replay.mjs). Keep the ordinary button automatic.

**Cost and tradeoff.** No extra network checks. Keep signed links out of the page and logs. Validate incoming messages and show labels as plain text. A page message must never start playback by itself. Later, test whether preferring the active frame reduces mistakes before changing the default.

**Test it.** Replay a preview followed by a playlist, two frames from the same host, a late ad, a nested frame and more than eight results. Switch servers and revisit the same page. Old choices should disappear. Known sites should still use their usual links.

### [F-006] Add videos to a separate mpv queue

You're browsing YouTube while a video plays. Choose **Add to queue** on three thumbnails. The first starts a separate player. The next two wait their turn in that window. Normal clicks still work as they do today.

This is the most frequently repeated new request I found. Play with MPV Enhanced can add to a running player. Here, a separate window avoids sending a video to someone else's mpv window or letting old comments control a new video.

**First version.** Accept ordinary YouTube watch links without timestamps. Show that only the selected video will be added when a link includes a playlist. Use F-003 to suppress panels and the Windows connection tested in F-008 to send [mpv's append command](https://mpv.io/manual/stable/). Wait for the matching reply. Process one add at a time so two quick clicks can't create two queues.

**Cost and tradeoff.** One extra player while the queue is in use. Skip the single-video cache adapter for this player. Don't fetch later videos early or save a second history. Limit the queue length. A shared queue means tabs from different browser profiles could add to the same window. Label that clearly and test whether users prefer a queue per tab.

**Test it.** Add two videos at once, close the player during an add and open an unrelated player. Check order, focus and uninterrupted playback. If the reply gets lost, don't resend automatically. Later, an Undo action could remove the exact entry by its playlist ID.

### [F-007] Change quality for one video

You're using a phone hotspot. Choose **Prefer 720p this time**. The next regular click uses your usual settings. Several direct alternatives offer profiles or quality controls, and an mpv user asked how to choose a higher resolution. There's less evidence about which presets people want.

**First version.** Start with Default and Prefer 720p for single YouTube videos. Let the bridge map each choice to a known format setting. In `YoutubeCache.launch`, bypass the saved result for an override. Keep existing sign-in and subtitle settings. Never take arbitrary player arguments from a page.

**Cost and tradeoff.** An override can start more slowly because yt-dlp may need to find the streams again. A fallback format can exceed the preferred height. Avoid an extra lookup just to populate a menu. Add 1440p later if people request it.

**Test it.** Verify that a cached 1080p selection doesn't override 720p. Check audio, timed links, an invalid choice, missing adapter and local cookie settings. The next ordinary launch must use the original settings and cache.

### [F-008] Show when mpv actually starts playing

You click the button and see **Sent**. A few seconds later it changes to **Playing**. If mpv opens but the video fails, you get the option to resume in the browser.

The distinction matters. In the project's recovery test, mpv played the video after a retry but still returned an error when it closed. Neither opening a process nor checking its exit code tells the whole story.

**First version.** Start with YouTube videos that the bridge opens directly. The comments panel already sends commands over a Windows named pipe, a local connection between programs. Its `seekMpvViaPipe` helper only writes. First prove that Deno can also read replies reliably on this Windows build.

Give each launch a temporary private ID. Match replies to requests, handle incomplete messages and set time limits. Watch for [mpv's playback event](https://mpv.io/manual/stable/) and check the current position if the connection arrived late. Let the browser ask for a small set of status values. Keep general player commands inaccessible.

**Cost and tradeoff.** Start checking after launch and stop after confirmation, exit or a short timeout. Don't keep starting PowerShell. If the connection fails, keep **Sent**. A player event can't prove the monitor showed a frame. Reuse the working connection for F-006 and F-009.

**Test it.** Simulate a late connection, an early exit, a successful retry, a paused video, two players and a closed tab. A retry mustn't show a premature failure. A timeout mustn't count as proof of failure. Compare startup times with the original.

### [F-009] Continue in the browser where you stopped in mpv

You watch a tutorial to 18:42 in mpv. Back in the original tab, choose **Go to mpv's position**. The browser moves to 18:42 and stays paused. You can close mpv and press Play when you're ready.

Infuse customers care about continuing across devices. We don't yet know how often our users want to go back to a browser tab. Try the smallest version before adding history or automatic sync.

**First version.** Require both windows to be open. Use the video remembered by F-001 and the connection from F-008. Ask mpv for the current video and position only when clicked. Verify the video ID before and after the request. Cancel if the user has changed videos or moved the browser's playhead independently.

**Cost and tradeoff.** One local request. Keep the launch ID in memory until the tab changes or the player closes. Moving the browser's playhead may update progress on YouTube. If mpv reports a stream address that can't be tied to the original video, leave the browser alone.

**Test it.** Open the same video in two tabs and two players. Each tab should follow only its own player, within a second. Reject ads, live streams, queue changes and stale requests. If people regularly close mpv first, consider keeping the last position briefly after exit.

### [F-010] Stop certain live streams from freezing after the first few minutes

A live HLS playlist changes as new pieces of video become available. The special proxy can keep serving its first copy. If mpv reaches the end of that copy, playback may stop even though the broadcast continues.

This is a risk I found in the code. I haven't confirmed it on a live site. It only concerns streams that need the proxy to remove extra bytes. I'd first build a local test that makes the playlist change while the player watches.

**First version.** In `hls-proxy.ts`, refresh a changing playlist only when the player asks. Follow the [HLS reload rules](https://www.rfc-editor.org/rfc/rfc8216#section-6.3.4). Combine simultaneous requests. Keep completed playlists unchanged. Give each playlist revision its own segment and asset links so an old request for segment zero can't return a different piece of video.

**Cost and tradeoff.** Refreshing uses network traffic and retaining old links costs memory. Limit both the age and size of saved revisions. Keep keys and signed addresses out of logs. Start with ordinary MPEG-TS and leave low-latency extensions alone. Test multiple qualities and changing keys before widening support.

**Test it.** Play through three playlist changes, repeat an old segment request and simulate a failed refresh. The old URL must return its original bytes or an explicit expiry. Check sequence changes, discontinuities, completed recordings and session cleanup. If the first test can't reproduce the freeze, stop there.


## What to test before releasing anything

- Try both update orders. An old script must still be able to play a video through a new bridge. A new script should warn before it sends an option the old bridge would ignore.
- Use the [Deno tasks](deno.json) and [Windows CI](.github/workflows/ci.yml). Extend the tests for [launches](mpv-handler/mpv-bridge_test.ts), [caching](mpv-handler/youtube-cache_test.ts), [HLS](mpv-handler/hls-proxy_test.ts), [comments](mpv-handler/yt-comments_test.ts), [translation](mpv-handler/comment-translation_test.ts) and [stream selection](.agents/skills/fix-stream/scripts/replay.test.mjs). Test actual browser clicks too. A simulated network response can't tell you whether a site lets you pause an embedded video.
- Use the [timing tools](tools/latency/) to compare the six existing startup scenarios on the same machine. Check whether any change adds a network request before mpv opens. Measure memory with and without comments separately. The earlier tests excluded that window.
- Ask a few people to install the bridge, recover from an offline launch, queue a link and correct a wrong video. Watch where they hesitate. Record wrong-window actions and overlapping audio without collecting URLs. If an action controls the wrong player, fix it before release.

## Top 10 Features I Would Implement

This is the order of value to the viewer. The release plan below accounts for code that other features need first.

1. **Resume here (F-001).** A failed click shouldn't leave you stranded.
2. **Check setup (F-002).** It can save an unnecessary reinstall.
3. **Open without comments or chat (F-003).** One choice saves screen space and avoids starting another app.
4. **Add to queue (F-006).** This solves the most common new request in the public discussions I found.
5. **Pick another source (F-005).** You can correct a bad guess without digging through network logs.
6. **Confirm playback (F-008).** It explains what happened after a click and gives the queue a reliable way to talk to mpv.
7. **Choose a keyboard target (F-004).** You can send the current video without moving the mouse.
8. **Change quality once (F-007).** Useful on a slow connection, though existing settings already cover everyday preferences.
9. **Return to the browser (F-009).** Worth trying with long videos before adding automatic sync.
10. **Refresh live playlists (F-010).** Important if the freeze is real. Verify that first.

## Best Features for Minimal Development Effort

The smallest useful change is to stop saying “Launched” when the bridge reports a duplicate. Next, show the existing health information in the menu and let viewers skip the comments or chat window. All three can ship before the bridge learns to read replies from mpv.

## Features Competitors Have That We Should Avoid

| Feature | Why I'd leave it out |
|---|---|
| A new browsing app with subscriptions and alerts | FreeTube and Streamlink Twitch GUI already do this. Our users already have a browser open. |
| Paid cloud sync | Accounts, storage and matching files across devices are expensive to maintain. First see whether people use the return-to-tab button. |
| Downloads and conversion | They bring disk space, format and licensing problems unrelated to opening a video. |
| Automatically adding to any open player | The wrong window could be showing a different video to someone else. |
| A replacement URL handler or another always-running helper | We'd still need the current bridge for comments, caching and HLS. |
| A browser extension just for right-click | A native menu would be convenient. Maintaining two ways to install and update the tool is a steep price for one action. |

I would also keep clipboard monitoring, automatic cookie export and bulk AI translation out of the project. The current click-to-translate design gives viewers control over which text leaves the device. If adapting an interaction, write the implementation independently and check licenses before reusing any assets. For example, [ff2mpv's code and icons have different licenses](https://github.com/woodruffw/ff2mpv#license).

## Opportunities Competitors Have Missed

The most interesting idea is a return trip. You open a long tutorial in mpv for smoother playback, then go back to the original tab when you want to comment or follow a link. The browser could already be at the right point when you get there, without a separate account or permanent viewing history.

I also didn't find a clear example among the direct alternatives of a tool that explains why it chose a stream and lets you correct it from the same page. Both ideas are worth testing. The research doesn't establish that they're unique.

## Recommended Roadmap

**Phase 1 — Make the current button reliable.** Fix the messages and offer Resume here. Add Check setup, then use it to check support for player-only mode. Include the keyboard and screen-reader changes while working on the button. Keep ordinary clicks unchanged.

**Phase 2 — Build the queue.** First prove that mpv can send replies back to the bridge on Windows. Use that connection to confirm playback, then add the separate queue. If the connection is unreliable, keep the simpler Sent message and hold the queue. The one-time quality setting can proceed independently.

**Phase 3 — Let people correct a wrong video and return to their tab.** Test the source picker with saved examples of bad selections. Try returning the position only after the bridge can identify the correct player. Check both features with several tabs and windows open.

**Phase 4 — Investigate live playback and follow up on actual use.** Reproduce the playlist freeze before changing the proxy. Only spend time on queue editing, comments that follow the queue or remembering the position after closing mpv if the first versions show a need.

</details>
