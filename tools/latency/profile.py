"""Diagnostic runs only. Never save traffic, cookie values or signed URLs."""
import json
import pathlib
import subprocess
import threading
import time
import psutil

root = pathlib.Path(__file__).resolve().parents[3]
packed = root / "yt-dlp.exe"
stat = packed.stat()
fast = root / "yt-dlp-fast" / f"{stat.st_size}-{stat.st_mtime_ns//1000000}" / packed.name
ids = ["jNQXAC9IVRw", "M7lc1UVf-VE", "jNQXAC9IVRw"]


def profile(exe, video):
    start = time.perf_counter()
    def ms():
        return round((time.perf_counter() - start) * 1000)

    metrics = {"binary": exe.parent.name, "video": video, "requests": 0}
    # Match the actual portable mpv format and local cookie override.
    args = [exe, "--verbose", "--print-traffic", "--no-warnings", "-J",
            "--flat-playlist", "--sub-format", "ass/srt/best", "--format",
            "bestvideo[height<=?1080]+bestaudio/best", "--cookies-from-browser",
            "firefox", "--sub-langs", "all", "--write-srt", "--no-playlist",
            "--", "https://www.youtube.com/watch?v=" + video]
    with subprocess.Popen(args, cwd=root, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT) as child:
        def watch():
            proc = psutil.Process(child.pid)
            while child.poll() is None:
                try:
                    for p in proc.children(recursive=True):
                        if p.name().lower() == "deno.exe":
                            metrics.setdefault("jsStart", ms())
                            metrics["jsLast"] = ms()
                            c = p.cpu_times()
                            metrics["jsCPU"] = round(c.user+c.system, 3)
                except psutil.Error:
                    pass
                time.sleep(.03)

        monitor = threading.Thread(target=watch)
        monitor.start()
        for line in child.stdout:
            for label, pattern in [("init", b"[debug] Command-line"),
                                   ("cookieStart", b"Extracting cookies from"),
                                   ("cookieEnd", b"Extracted cookies"),
                                   ("page", b"Downloading webpage"),
                                   ("player", b"Downloading player"),
                                   ("challenge", b"Solving JS challenges"),
                                   ("resolved", b"Downloading 1 format"),
                                   ("json", b'{"id":')]:
                if pattern in line:
                    metrics.setdefault(label, ms())
            if line.startswith(b"send:") and (b"GET " in line or b"POST " in line):
                metrics["requests"] += 1
            if line.startswith(b"reply:"):
                metrics["responses"] = metrics.get("responses", 0)+1
        metrics["exit"] = child.wait(timeout=60)
        monitor.join()
    metrics["total"] = ms()
    print(json.dumps(metrics), flush=True)


for video_id in ids:
    for binary in (packed, fast):
        profile(binary, video_id)
