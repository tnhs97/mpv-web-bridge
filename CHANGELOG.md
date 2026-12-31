# Changelog

## 2.9.3 (unreleased)

- Cache replay emotes in memory and on disk, reuse Chatterino images read-only, and refresh saved 7TV catalogs in the background. Prefetch upcoming messages and cancel obsolete work after seeking. See the [earlier measurements and cold-start trade-offs](docs/emote-cache-benchmark.md).
- Inspect or clear cached emotes and catalogs with `tools/emote-cache.ps1`. Limit catalog pruning to bridge filenames. The eviction test now controls when cleanup runs.
- Keep benchmark windows behind other apps from startup. Skip incompatible hosts and unavailable background scrolling. Normal playback retains its focus behavior.
- Test the Windows native host in CI, build the locked release and check its background launch support.
- Reuse parsed replay messages and remeasure edited YouTube threads individually. [Earlier rendering results](docs/render-benchmark.md).
- Replace the egui/eframe native host with a consolidated GPUI 0.3.0 implementation (`native-host/`, Rust `1.101.0`), preserving the `mpv-handler\mpv-host.exe` launch contract and keeping `mpv-handler\mpv-host.egui.bak` for rollback.
- Add per-monitor refresh pacing (`VBlankPacer` via DXGI `WaitForVBlank` + timer fallback) and disable GPUI's default 30 FPS inactive-window throttle (`inactive_frame_interval: None`).
- Add Chatterino-inspired `#191919` replay styling, circular YouTube avatars, spacer-virtualized variable-height lists, drag/double/triple-click text selection with `Ctrl+C`, clickable timestamp seek toasts, and persisted per-panel sidebar zoom (`70–200%`, 10% steps).
- Prepare the next queued YouTube video in the final 30 seconds. Follow playlist edits and keep normal yt-dlp fallback.
- Drive the native sidebar from mpv playback events. Stop repeated YouTube lookups and paused VOD clock requests. Keep paused seeks synchronized.

- Increase native sidebar wheel travel from 76 to 180 points, blend repeated turns into a single 140 ms animation and enable VSync. [Two-monitor tests](docs/scroll-benchmark.md).

- Embed Chatterino live Twitch chat alongside mpv, or below it in portrait windows. Keep standalone chat as a fallback.

- Show separate loading indicators for the video and native sidebar. Use matching clock and external-link buttons for replay timestamps and YouTube.
- Keep comments and replay open after the last video. Increase native YouTube comment text from 13 to 16 points, smooth mouse-wheel scrolling, and add **Jump to latest** to Twitch and Kick replay.
- Embed stock mpv with native YouTube comments and Twitch or Kick replay on Windows. Drag to resize, press Ctrl+B to toggle chat, or use a tall window to put chat below the video. Edge remains available as a fallback.

- Keep Twitch VOD chat moving across page boundaries using overlapping time ranges and message IDs. Keep recent chat during retries and distinguish rate limits from rejected requests.
- Toggle message timestamps from the replay header. The bottom status bar is gone.
- Display global and channel 7TV emotes alongside native Twitch and Kick emotes in VOD replay. Channel aliases take priority over global names.

- Restore the stock mpv controls. Press F8 to view the playlist or g then p to select an entry.
- Append recordings and clips across YouTube, Twitch, Kick, Reddit and X. Twitch and Kick live channels still launch separately.
- Show timestamped public Twitch and Kick VOD chat alongside mpv. Live Twitch chat uses Chatterino.

## 2.9.2 (local builds)

- Userscript 2.9.2.3 makes Dailymotion, Instagram, Facebook (including fb.watch), SoundCloud, Rumble and Odysee opt-in.

- Userscript 2.9.2.2 makes Vimeo, Bilibili, Niconico and TikTok opt-in. Their dedicated player and link gesture rules have been removed.

- Local userscript 2.9.2.1 enlarges the shortcut guide and large YouTube pills, places mpv above Like on wide Shorts layouts, and clears stale thumbnail buttons on navigation. The bridge version stays at 2.9.2.

- Drag a supported link, thumbnail or YouTube inline preview directly on the page. The same gestures work on mpv buttons. **Up plays, down appends to the YouTube queue, right plays audio and left selects or deselects a YouTube video.** Right-click for options.
- Move the pointer over the player to reveal the button. It fades while you watch, hides when you scroll past the video and moves to the bottom-right corner if the player can't be located. Thumbnail buttons adjust to the available space and nearby YouTube controls.
- If you already installed an earlier 2.9.2 userscript, reinstall the local copy and reload your tabs. Check the [gesture guide](README.md#drag-a-video-to-mpv) to confirm the new directions.

- Show a shortcut guide on hover or keyboard focus, highlight modifier keys, preview drags and label shortcuts in the right-click menu.
- Automatically request the best available video and audio without a resolution cap. The browser keeps audio-only playback, queue and separate-player commands.
- Select up to 50 YouTube videos or Shorts and play or append them in order. The Windows bridge checks mpv's reply through a PowerShell relay and can reconnect to regular YouTube players after restart. The queue survives extraction retries and comments follow the current video.
- Add Shift, Ctrl and Alt click actions and directional gestures. Gestures are enabled by default and can be disabled in the userscript menu.
- Restart the bridge and install the matching userscript. Existing Rust helpers are compatible.

## 2.8.1

- Restore the player button on Twitch VOD pages. Update the userscript and reload existing tabs.
- Serve the checkout's userscript when Windows starts the bridge through an `mpv-handler` junction.
- Report the running version and PID at `/health`. The PowerShell launcher verifies both before reporting success.
- Add `stop-bridge.bat` and restrict stop and restart to the selected installation and port.
- Add Windows launcher and offline Edge interaction tests. See the [upgrade guide](README.md#update-stop-or-roll-back).

## 2.8.0

- Add Kick live routing to the standalone Streamlink hook and pagination for YouTube replies.
- Add PowerShell startup, BlinkTranslate discovery on PATH and cache diagnostics.
- Redact URL queries in logs by default and rotate the log at 512 KiB.
