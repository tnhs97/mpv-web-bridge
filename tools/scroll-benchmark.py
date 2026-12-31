"""Windows, Python with psutil and pywin32, CUA Driver, installed native host."""
import atexit, threading
import csv, json, os, statistics, subprocess, sys, time
from pathlib import Path
import psutil
import win32api, win32con, win32gui, win32process

mode, screen, file = sys.argv[1:]
path = Path(file).resolve()
assert mode in ("youtube", "twitch") and screen in ("wide","tall")
if path.suffix != ".csv" or any(path.with_suffix(ext).exists() for ext in (".csv",".cancel",".ready",".ron",".frames",".resources",".start.png",".current.png",".moved.png")):
    raise ValueError("Choose a fresh CSV path")
portrait = screen == "tall"
width, height = (720, 1040) if portrait else (1360, 790)
mon = next(win32api.GetMonitorInfo(h) for h,_,r in win32api.EnumDisplayMonitors()
           if (r[3]-r[1] > r[2]-r[0]) == portrait)
left, top, right, bottom = mon["Work"]
assert width <= right-left and height <= bottom-top
x, y = (left+right-width)//2, (top+bottom-height)//2
path.with_suffix(".ron").write_text('{"width":"388","sidebar":"true","times":"false"}')
player = subprocess.Popen(["node","tools/render-benchmark.mjs",mode,str(path)],
                          env=dict(os.environ, MPV_SCROLL_TRACE=str(path)), creationflags=subprocess.CREATE_NO_WINDOW)
root = psutil.Process(player.pid)
cancelled = threading.Event()

def skip(reason):
    print("Wheel benchmark skipped:", reason, file=sys.stderr)
    sys.exit(77)

def cancel_trace():
    cancelled.set()
    if player.poll() is None:
        # Let the Node runner quit its own player over IPC on failed background delivery.
        path.with_suffix(".cancel").touch()
        try:
            player.wait(timeout=20)
        finally:
            path.with_suffix(".cancel").unlink(missing_ok=True)

atexit.register(cancel_trace)
def find():
    for p in root.children(recursive=True):
        if p.name().lower() != "mpv-host.exe":
            continue
        handles = []
        def collect(h,_):
            if win32process.GetWindowThreadProcessId(h)[1]==p.pid and win32gui.IsWindowVisible(h) and "mpv" in win32gui.GetWindowText(h).lower():
                handles.append(h)
        win32gui.EnumWindows(collect,None)
        if handles:
            return dict(session="scrolltest",pid=p.pid,window_id=handles[0])
    return None

def cua(tool, args, shot=None):
    cmd = ["cua-driver","call"]
    if shot:
        cmd.extend(["--screenshot-out-file",str(path.with_suffix("."+shot+".png"))])
    result = subprocess.run(cmd+[tool,json.dumps({**target, **args})],capture_output=True,text=True,encoding="utf-8",creationflags=subprocess.CREATE_NO_WINDOW)
    if tool=="scroll" and "background_unavailable" in result.stdout+result.stderr:
        skip("background scrolling unavailable")
    if result.returncode:
        raise RuntimeError(result.stderr[:350]+result.stdout[:200])
    return result.stdout

def capture(name):
    cua("get_window_state",dict(include_screenshot=True,include_accessibility_tree=False,max_image_dimension=1600),name)

for _ in range(300):
    target = find()
    if target or player.poll()!=None:
        break
    time.sleep(.1)
if not target:
    raise RuntimeError("No background host available. Skipping wheel test.")
hwnd = target["window_id"]
style = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
if not style & win32con.WS_EX_NOACTIVATE or style & win32con.WS_EX_TOPMOST:
    skip("host is not in background mode")
flags = win32con.SWP_NOACTIVATE | win32con.SWP_NOZORDER | win32con.SWP_NOOWNERZORDER
win32gui.SetWindowPos(hwnd, 0, x, y, width, height, flags)
if win32gui.GetWindowRect(hwnd) != (x, y, x + width, y + height):
    skip("background placement unavailable")
for _ in range(400):
    if path.with_suffix(".ready").exists() or player.poll()!=None:
        break
    time.sleep(.1)
assert path.with_suffix(".ready").exists()
time.sleep(.6)
# Sample only the target renderer process (not mpv, the bridge, or CUA).
process = psutil.Process(target["pid"])
def resources():
    samples = []
    begin = time.monotonic()
    def cpu():
        t = process.cpu_times()
        return t.user + t.system
    initial = cpu()
    for _ in range(80):
        if cancelled.wait(.1):
            return
        samples.append(process.memory_info().private)
    path.with_suffix(".resources").write_text(json.dumps({
        "core_percent": 100 * (cpu() - initial) / (time.monotonic() - begin),
        "private_mib": statistics.median(samples) / 1048576,
        "hz":win32api.EnumDisplaySettings(mon["Device"],-1).DisplayFrequency,
    }))
sampler = threading.Thread(target=resources,daemon=True)
sampler.start()
capture("start")
first = "down" if mode=="youtube" else "up"
other = "up" if mode=="youtube" else "down"
args = dict(delivery_mode="background",by="line",x=width//2 if portrait else width-160,y=height-160)
for i, (direction,n) in enumerate([(first,1),(first,1),(other,1),(other,1)]):
    if path.exists(): break
    if i>0: capture("moved" if i==2 else "current")
    result=cua("scroll",{**args,"direction":direction,"amount":n})
    if json.loads(result).get("effect") != "confirmed":
        skip("background wheel delivery unconfirmed")
    time.sleep(.25)
if player.wait(timeout=70) != 0 or not path.exists():
    raise RuntimeError("No valid trace")
with path.open() as trace:
    reader = csv.reader(trace)
    fields = next(reader)
    rows = [list(map(float,row)) for row in reader]
events = [i for i,row in enumerate(rows) if row[1]]
if len(events)!=4 or any(abs(rows[i][1]) != 1 for i in events):
    raise RuntimeError("Expected four individual wheel events")
travel, settle, first_move, intervals = [], [], [], []
for i in events:
    t, delta, offset = rows[i][:3]
    if "event_us" in fields:
        t=rows[i][6]
        offset=rows[i-1][2]
    segment = [row for row in rows[i:] if row[0]-t < 300000]
    goal = segment[-1][2]
    if (offset-goal)*delta < 1:
        raise RuntimeError("Sidebar did not scroll in the requested direction")
    travel.append(abs(goal-offset))
    end = next(j for j,row in enumerate(segment) if abs(row[2]-goal)<0.1)
    first_move.append(next((row[0]-t)/1000 for row in segment if abs(row[2]-offset)>0.1))
    settle.append((segment[end][0]-t)/1000)
    intervals.extend((b[0]-a[0])/1000 for a,b in zip(segment,segment[1:end+1]))
print("Median travel, first movement ms, settling ms, redraw interval ms",
      *(round(statistics.median(values),3) for values in (travel, first_move, settle, intervals)))

if os.getenv("MPV_BENCH_HOST_DIR"):
    print(path.with_suffix(".resources").read_text())
    if mode=="twitch":
        with path.with_suffix(".frames").open() as f:
            frames = list(csv.DictReader(f))
        if not any(int(row["changes"])>=5 for row in frames):
            raise RuntimeError("No confirmed animated 7TV image")
        print("Animated 7TV emotes",len(frames),"total frame changes",sum(int(row["changes"]) for row in frames))
