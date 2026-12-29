# Changelog

## 2.9.2 (unreleased)

- Show a shortcut guide on hover or keyboard focus, highlight modifier keys, preview drags and label shortcuts in the right-click menu.
- Add independent Lua on-screen controls with clickable audio, subtitle and playlist menus. Choose audio tracks with Alt+A and reorder the queue with Alt+P.
- Automatically request the best available video and audio without a resolution cap. The browser keeps audio-only playback, queue and separate-player commands.
- Select YouTube thumbnails, play a batch or append over Windows IPC. Keep the queue through extraction retries and update the comments panel on transitions.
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
