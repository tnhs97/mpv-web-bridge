-- Some EDL files open successfully even when the signed media URLs then
-- fail. end-file carries the error; on_after_end_file keeps mpv alive long
-- enough to replace the item. The adapter's second claim forces fresh yt-dlp.
local mp = require "mp"
local original, loaded, failed
local attempts = 0

mp.add_hook("on_load", 5, function()
    attempts = attempts + 1
    original = mp.get_property("path")
end)
mp.register_event("file-loaded", function() loaded = mp.get_time() end)
mp.register_event("end-file", function(e) failed = e.reason == "error" end)
mp.add_hook("on_after_end_file", 5, function()
    if attempts ~= 1 or not failed or not original then return end
    if loaded and mp.get_time() - loaded > 5 then return end
    local result = mp.get_property_native("user-data/mpv/ytdl/json-subprocess-result")
    if not result or result.status ~= 0 then return end
    mp.msg.warn("Stream open failed; retrying with fresh yt-dlp data")
    mp.commandv("loadfile", original, "replace")
end)
