-- Some EDL files open successfully even when the signed media URLs then
-- fail. end-file carries the error; on_after_end_file keeps mpv alive long
-- enough to replace the item. The adapter's second claim forces fresh yt-dlp.
local mp = require "mp"
local original, loaded, failed, entry
local attempts = 0

mp.add_hook("on_load", 5, function()
    local index = mp.get_property_number("playlist-pos", 0)
    local id = mp.get_property_number("playlist/" .. index .. "/id")
    if entry ~= id then attempts, entry = 0, id end
    loaded = nil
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
    for i, item in ipairs(mp.get_property_native("playlist", {})) do
        if item.id == entry then
            mp.commandv("playlist-play-index", i-1)
            return
        end
    end
end)

-- Publish one prediction on a boundary or playlist edit. Keep it through
-- start-file: the adapter claims it before the next file-loaded event.
if os.getenv("MPV_YT_QUEUE") == "1" then
    local active, announced = false, nil
    local function predict()
        if not active then return end
        local next_url = ""
        local remaining = mp.get_property_number("playtime-remaining")
        if remaining and remaining > 0 and remaining <= 30 and not mp.get_property_bool("pause") then
            local index = mp.get_property_number("playlist-pos", -1) + 1
            if index > 0 then
                next_url = mp.get_property("playlist/" .. index .. "/filename", "")
            end
        end
        if announced ~= next_url then
            announced = next_url
            mp.set_property_native("user-data/bridge/next", next_url)
        end
    end
    mp.register_event("start-file", function() active = false end)
    mp.register_event("end-file", function() active = false end)
    mp.register_event("file-loaded", function()
        active = true
        predict()
    end)
    mp.observe_property("playlist", "none", predict)
    mp.observe_property("pause", "bool", predict)
    local near = false
    mp.observe_property("playtime-remaining", "number", function(_, seconds)
        if not seconds then return end
        local within = seconds <= 30
        if near ~= within then
            near = within
            predict()
        end
    end)
end
