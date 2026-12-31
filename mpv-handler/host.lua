-- Loaded exclusively in embedded players. Keep mpv's own input bindings.
local visible = 0
mp.add_key_binding("Ctrl+b", "toggle-sidebar", function()
    visible = visible + 1
    mp.set_property_number("user-data/host/sidebar", visible)
end)

-- Keep high-frequency time-pos events inside mpv. Only VOD replay needs
-- clock updates. A paused player stays quiet and playback-restart covers seeks.
local last_clock
local function clock(_, seconds)
    if not seconds or seconds < 0 then return end
    if not last_clock or seconds < last_clock or seconds - last_clock >= 0.6 then
        last_clock = seconds
        mp.set_property_number("user-data/host/clock", seconds)
    end
end
mp.register_event("start-file", function()
    mp.unobserve_property(clock)
    last_clock = nil
end)
mp.register_event("file-loaded", function()
    local path = mp.get_property("path", ""):lower()
    if path:find("/videos/", 1, true) and
        (path:find("twitch.tv/", 1, true) or path:find("kick.com/", 1, true)) then
        mp.observe_property("time-pos", "number", clock)
    end
end)
