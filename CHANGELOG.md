# Changelog

## 2.9.3 (unreleased)

- Display global and channel 7TV emotes alongside native Twitch and Kick emotes in VOD replay. Channel aliases take priority over global names.

- Restore the stock mpv controls. Press F8 to view the playlist or g then p to select an entry.
- Append recordings and clips across YouTube, Twitch, Kick, Reddit and X. Twitch and Kick live channels still launch separately.
- Show timestamped public Twitch and Kick VOD chat in an Edge panel beside mpv. Live Twitch chat still opens in Chatterino.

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
