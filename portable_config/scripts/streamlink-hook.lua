-- Routes Twitch and Kick live channel URLs to Streamlink (native HLS + low latency + ad filtering)
-- Falls back to mpv's built-in yt-dlp hook if Streamlink is not installed or for VODs/clips.

local mp = require("mp")
local msg = require("mp.msg")

local reserved_twitch_paths = {
    directory = true, following = true, browse = true, videos = true,
    downloads = true, jobs = true, p = true, u = true, settings = true,
    subscriptions = true, inventory = true, wallet = true, drops = true,
    search = true, turbo = true, login = true, signup = true,
    moderator = true, popout = true, messages = true, friends = true,
}

local reserved_kick_paths = {
    browse = true, categories = true, following = true, search = true,
    settings = true, dashboard = true, ["terms-of-service"] = true,
    ["privacy-policy"] = true, ["community-guidelines"] = true,
    ["dmca-policy"] = true, help = true, about = true, auth = true,
    login = true, register = true, transactions = true,
    subscriptions = true, profile = true,
}

local function is_twitch_live_url(url)
    local channel = url:match("^https?://w?w?w?%.?m?%.?twitch%.tv/([%w_]+)/?$")
        or url:match("^https?://w?w?w?%.?m?%.?twitch%.tv/([%w_]+)/?%?")
    if not channel then
        return false
    end
    return not reserved_twitch_paths[channel:lower()]
end

local function is_kick_live_url(url)
    if url:match("[?&]clip=clip_[%w_%-]+") then return false end
    local channel = url:match("^https?://w?w?w?%.?m?%.?kick%.com/([%w_%-]+)/?$")
        or url:match("^https?://w?w?w?%.?m?%.?kick%.com/([%w_%-]+)/?%?")
    if not channel then
        return false
    end
    return not reserved_kick_paths[channel:lower()]
end

mp.add_hook("on_load", 5, function()
    local url = mp.get_property("stream-open-filename", "")
    local is_twitch = is_twitch_live_url(url)
    local is_kick = not is_twitch and is_kick_live_url(url)
    if not is_twitch and not is_kick then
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

    local sl_args = { "streamlink", "--player", mpv_exe }
    if is_twitch then
        table.insert(sl_args, "--twitch-low-latency")
    end
    table.insert(sl_args, url)
    table.insert(sl_args, "best")

    msg.info("Handing off live stream to Streamlink: " .. url)
    mp.command_native({
        name = "subprocess",
        args = sl_args,
        detach = true,
        playback_only = false,
    })

    mp.command("quit")
end)
