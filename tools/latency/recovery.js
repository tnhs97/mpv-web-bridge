// Real YouTube smoke test. Poison only the first result in memory and check
// that the same player re-opens the original URL with a fresh extraction.
Deno.env.set("MPV_BRIDGE_PORT", "49739");
const base = "http://127.0.0.1:49739", serve = Deno.serve, Cmd = Deno.Command;
const failExtraction = Deno.args.includes("--fail-extraction");
let claims = 0, players = 0, runs = 0, frames = 0;
Deno.writeTextFileSync = () => {};
Deno.serve = (opts, fn) =>
  serve(opts, async (req) => {
    if (req.url.endsWith("/bad")) return new Response(null, { status: 403 });
    const res = await fn(req);
    if (req.url.endsWith("/yt/claim")) {
      console.log("claim", ++claims, res.status);
      if (!failExtraction && claims === 1 && res.ok) {
        const j = await res.json();
        console.log(
          j.id,
          j.format_id,
          j.height,
          j.audio_ext,
          Object.keys(j.subtitles ?? {}).length,
        );
        for (const f of [...(j.requested_formats || []), ...j.formats, j]) {
          f.url = base + "/bad";
        }
        return new Response(JSON.stringify(j));
      }
    }
    return res;
  });
Deno.Command = class extends Cmd {
  constructor(file, opt) {
    if (file.endsWith("msedge.exe") || file.endsWith("powershell.exe")) {
      throw Error("isolated");
    }
    if (file.endsWith("mpv.exe")) {
      players++;
      opt.args.unshift(
        "--mute=yes",
        "--geometry=360x202+10+10",
        "--frames=8",
        "--term-status-msg=",
        "--msg-level=ytdl_hook=debug",
        "--term-playing-msg=READY=${time-pos/full}",
        "--msg-time",
      );
      opt.stdout = "piped";
      opt.stderr = "piped";
    }
    super(file, opt);
    this.file = file;
  }
  spawn() {
    const p = super.spawn();
    if (this.file.endsWith("mpv.exe")) {
      const read = async (s) => {
        for await (const line of s.pipeThrough(new TextDecoderStream())) {
          for (const r of line.split("\n")) {
            if (r.includes("VO: [gpu") || r.includes("VO: [direct")) {
              frames++;
            }
            if (
              /READY=|Exiting|succeeded|on_load_fail|Failed to open|VO:|Error loading|Lua error|Stack traceback|youtube_retry|Selected video|Selected audio/
                .test(r)
            ) console.log(r.replace(/https?:\S+/g, "URL").slice(0, 150));
          }
        }
      };
      Promise.all([p.status, read(p.stdout), read(p.stderr)]).then(([s]) => {
        console.log({ exit: s.code, claims, players, runs, frames });
        Deno.exit(
          frames && players === 1 && claims === (failExtraction ? 1 : 2) && runs === 1 ? 0 : 1,
        );
      });
    }
    return p;
  }
  output() {
    if (this.file.endsWith("yt-dlp.exe")) {
      runs++;
      if (failExtraction) return Promise.resolve({ success: false });
    }
    return super.output();
  }
};
Deno.env.set("MPV_BACKGROUND_BENCH", "1");
const { startBridge } = await import("../../mpv-handler/mpv-bridge.ts");
startBridge();
const videoId = "jNQXAC9IVRw";
const post = (path, b) =>
  fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MPV-Bridge": "1" },
    body: JSON.stringify(b),
  });
await Promise.all([1, 2, 3].map(() => post("/yt/prefetch", { videoId })));
const results = await Promise.all(
  [1, 2].map(() =>
    post("/play", {
      url: "https://www.youtube.com/watch?v=" + videoId,
      startSeconds: 6.5,
    }).then((r) => r.json())
  ),
);
console.log(results.map((x) => [x.ok, x.duplicate]));
setTimeout(() => Deno.exit(2), 45000);
