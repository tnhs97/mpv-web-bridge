# Changelog

## 2.8.1 (unreleased)

- Restore the player button on Twitch VOD pages. Update the userscript and reload existing tabs.
- Serve the checkout's userscript when Windows starts the bridge through an `mpv-handler` junction.
- Report the running version and PID at `/health`. The PowerShell launcher verifies both before reporting success.
- Add `stop-bridge.bat` and restrict stop and restart to the selected installation and port.
- Add Windows launcher and offline Edge interaction tests. See the [upgrade guide](README.md#update-stop-or-roll-back).

## 2.8.0

- Add Kick live routing to the standalone Streamlink hook and pagination for YouTube replies.
- Add PowerShell startup, BlinkTranslate discovery on PATH and cache diagnostics.
- Redact URL queries in logs by default and rotate the log at 512 KiB.
