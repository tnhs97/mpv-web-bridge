# Verification

- Add a failing synthetic case for the first divergence and a nearby negative control. Use replay tests for selection, a browser harness for lifecycle and targeted Deno tests for bridge logic. Importing mpv-bridge.ts starts the server. Isolate side effects and use loopback fixtures for proxy cases. Verify failure before the fix and success afterward.
- Run from the repository root (adjust Deno location for copy-only layouts). The translation tests may download ELD.

```powershell
node --check userscript/mpv-forwarder.user.js
node --test .agents/skills/fix-stream/scripts/replay.test.mjs
..\deno.exe check mpv-handler/mpv-bridge.ts
..\deno.exe test mpv-handler
git diff --check
```

- Existing Deno tests cover YouTube cache and comment translation. For shared behavior exercise native page routing, YouTube prefetch/thumbnail and Twitch/Kick live vs VOD as affected. Check disabled custom domains stay gated. Verify ordinary direct media and HLS still work alongside the failing format.
- Test the actual edited version. Update the test installation via /mpv-forwarder.user.js or local import and reload tabs. Confirm dashboard content, including custom port. For bridge edits use an isolated configured port with matching test client, or safely restart only the identified bridge via stop then `wscript.exe //nologo .\mpv-handler\start-bridge.vbs`. Restart loses active proxy sessions. Avoid restart-bridge.bat which stops every Deno process.
- Repeat the original browser → installed userscript → bridge → mpv action. Verify selected content and expected tracks, first rendered frame, moving video and audible audio where applicable. Check finite VOD pause and click-time resume against mpv time. Record iframe/live limitations. A green pill, HTTP success, process, empty window or VO initialization alone is insufficient.
- Use visible playback or collect temporary test-only mpv evidence. See tools/latency/runner.js for --dump-stats frame-duration then end video-flip plus READY, and run.cjs for Edge with simulated GM. Those YouTube benchmarks mute, limit frames or substitute transport and cannot establish full custom playback. For decoder issues inspect private temporary mpv logs locally, emitting only allowlisted event categories. Clean up only test-owned files and processes.
- Check reload, next episode, server A → B → A, old delayed messages, stale replacement, fresh capture after signed expiry, repeated deliberate launches and one launch per action. Use synthetic expiration if waiting is impractical. Reject unrelated players, previews and ads. Distinguish skipped, simulated and live checks. Review final changes for secrets and remove probes.
