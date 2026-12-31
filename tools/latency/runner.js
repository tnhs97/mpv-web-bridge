const port = 49732;
const originalServe = Deno.serve;
Deno.serve = (opts, fn) =>
  originalServe({ ...opts, port }, async (req) => {
    const resp = await fn(req);
    if (req.url.endsWith("/claim")) {
      console.log("claim" + resp.status, Date.now());
    }
    return resp;
  });
const Command = Deno.Command;
Deno.writeTextFileSync = () => {};
Deno.Command = class extends Command {
  constructor(file, opt) {
    const exe = String(file).split("\\").pop().toLowerCase();
    if (exe === "msedge.exe" || exe === "powershell.exe") {
      throw Error("No extra windows during measurements");
    }
    if (exe === "mpv.exe") {
      const stats = Deno.makeTempFileSync();
      opt.stats = stats;
      opt.args.unshift(
        "--mute=yes",
        "--geometry=480x270+10+10",
        "--frames=6",
        "--term-status-msg=",
        "--msg-level=ytdl_hook=debug",
        "--term-playing-msg=READY",
        "--dump-stats=" + stats,
      );
      opt.stdout = "piped";
      opt.stderr = "piped";
    }
    super(file, opt);
    this.exe = exe;
    this.stats = opt.stats;
  }
  output() {
    if (this.exe === "yt-dlp.exe") console.log("extract", Date.now());
    return super.output();
  }
  spawn() {
    const start = Date.now(), proc = super.spawn();
    if (this.exe === "yt-dlp.exe") console.log("extract", start);
    if (this.exe !== "mpv.exe") return proc;
    console.log("spawn", start);
    const read = async (stream) => {
      for await (const s of stream.pipeThrough(new TextDecoderStream())) {
        for (
          const marker of [
            "Found youtube-dl",
            "youtube-dl succeeded",
            "VO: [",
            "READY",
            "youtube-dl failed",
          ]
        ) if (s.includes(marker)) console.log(marker, Date.now());
      }
    };
    Promise.all([read(proc.stdout), read(proc.stderr), proc.status]).then(
      async () => {
        const log = await Deno.readTextFile(this.stats);
        await Deno.remove(this.stats);
        const lines = log.split("\n");
        const first = lines.findIndex((s) => s.includes("frame-duration"));
        const flip = lines.slice(first).find((s) => s.includes("end video-flip"));
        console.log(
          "done",
          first >= 0 && flip ? start + Math.round(parseInt(flip) / 1e6) : 0,
        );
      },
    );
    return proc;
  }
};
Deno.env.set("MPV_BACKGROUND_BENCH", "1");
const { startBridge } = await import("../../mpv-handler/mpv-bridge.ts");
startBridge();
