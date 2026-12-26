-- Routes Twitch live channel URLs to Streamlink (native HLS + low latency + ad filtering)
-- Falls back to mpv's built-in yt-dlp hook if Streamlink is not installed or for VODs/clips.

local mp = require("mp")
local msg = require("mp.msg")

local reserved_paths = {
    directory = true, following = true, browse = true, videos = true,
    downloads = true, jobs = true, p = true, u = true, settings = true,
    subscriptions = true, inventory = true, wallet = true, drops = true,
    search = true, turbo = true, login = true, signup = true,
    moderator = true, popout = true, messages = true, friends = true,
}

local function is_twitch_live_url(url)
    local channel = url:match("^https?://w?w?w?%.?m?%.?twitch%.tv/([%w_]+)/?$")
        or url:match("^https?://w?w?w?%.?m?%.?twitch%.tv/([%w_]+)/?%?")
    if not channel then
        return false
    end
    return not reserved_paths[channel:lower()]
end

mp.add_hook("on_load", 5, function()
    local url = mp.get_property("stream-open-filename", "")
    if not is_twitch_live_url(url) then
        return
    end

    local check = mp.command_native({
        name = "subprocess",
        args = { "where", "streamlink" },
        capture_stdout = true,
        playback_only = false,
    })

    if not check or check.status ~= 0 then
        msg.info("streamlink not found on PATH; falling back to yt-dlp")
        return
    end

    local mpv_exe = mp.command_native({ "expand-path", "~~exe_dir/mpv.exe" })
    if not mpv_exe or mpv_exe == "" then
        mpv_exe = "mpv.exe"
    end

    msg.info("Handing off Twitch live stream to Streamlink: " .. url)
    mp.command_native({
        name = "subprocess",
        args = {
            "streamlink",
            "--player", mpv_exe,
            "--twitch-low-latency",
            url,
            "best",
        },
        detach = true,
        playback_only = false,
    })

    mp.command("quit")
end)
