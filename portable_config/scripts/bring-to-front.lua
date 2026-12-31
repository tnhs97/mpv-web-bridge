-- Only windows launched through the bridge should take keyboard focus.
if os.getenv("MPV_BACKGROUND_BENCH") == "1" then return end
if mp.get_opt("bring-to-front") ~= "yes" then return end

-- Keep the temporary --ontop behavior even on builds without LuaJIT.
mp.add_timeout(0.5, function()
    mp.set_property_bool("ontop", false)
end)

local ok, ffi = pcall(require, "ffi")
if not ok or ffi.os ~= "Windows" then return end

ffi.cdef[[
    int __stdcall BringWindowToTop(void *hwnd);
    void * __stdcall SetActiveWindow(void *hwnd);
    int __stdcall IsWindowVisible(void *hwnd);
    int __stdcall IsIconic(void *hwnd);
    int __stdcall ShowWindowAsync(void *hwnd, int cmd);
    int __stdcall SetForegroundWindow(void *hwnd);
    void * __stdcall GetForegroundWindow(void);
    unsigned long __stdcall GetCurrentThreadId(void);
    unsigned long __stdcall GetWindowThreadProcessId(void *hwnd, unsigned long *pid);
    int __stdcall AttachThreadInput(unsigned long from, unsigned long to, int attach);
]]
local user32 = ffi.load("user32")
local SW_RESTORE = 9

-- Allow the browser and any companion panel to finish opening first.
-- Stop after one activation so later Alt+Tab and minimize actions stick.
local deadline = mp.get_time() + 5
local function activate()
    local id = mp.get_property_number("window-id", 0)
    local hwnd = ffi.cast("void *", id)
    if id == 0 or user32.IsWindowVisible(hwnd) == 0 then
        if mp.get_time() < deadline then mp.add_timeout(0.05, activate) end
        return
    end
    if user32.IsIconic(hwnd) ~= 0 then
        user32.ShowWindowAsync(hwnd, SW_RESTORE)
    end
    local foreground = user32.GetForegroundWindow()
    if foreground == hwnd or user32.SetForegroundWindow(hwnd) ~= 0 then return end

    -- Windows can deny activation to the background bridge. Share the
    -- foreground input queue only for the duration of the second attempt.
    local current = ffi.C.GetCurrentThreadId()
    local active = user32.GetWindowThreadProcessId(foreground, nil)
    local target = user32.GetWindowThreadProcessId(hwnd, nil)
    if active ~= 0 and user32.AttachThreadInput(current, active, 1) ~= 0 then
        if user32.AttachThreadInput(current, target, 1) ~= 0 then
            user32.BringWindowToTop(hwnd)
            user32.SetActiveWindow(hwnd)
            user32.SetForegroundWindow(hwnd)
            user32.AttachThreadInput(current, target, 0)
        end
        user32.AttachThreadInput(current, active, 0)
    end
end
mp.add_timeout(0.35, activate)
