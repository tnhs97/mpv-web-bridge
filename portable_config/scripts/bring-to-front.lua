-- One-shot bring-to-front for bridge-launched mpv windows.
-- mpv starts with --ontop (bypassing Windows' background focus lock so it
-- appears above the browser), then clears ontop after the window maps so it
-- behaves as a normal window afterward.
if mp.get_opt("bring-to-front") == "yes" then
    mp.add_timeout(0.5, function()
        mp.set_property_bool("ontop", false)
    end)
end
