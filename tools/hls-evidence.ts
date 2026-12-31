import { HlsProxy } from "../mpv-handler/hls-proxy.ts";

// From repo root: ..\deno.exe run -A tools/hls-evidence.ts
const tmp = await Deno.makeTempDir();
const decode = (b: Uint8Array) => new TextDecoder().decode(b);
try {
  const gen = await new Deno.Command("../ffmpeg.exe", {
    args: [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=10",
      "-t",
      "10",
      "-c:v",
      "libx264",
      "-g",
      "10",
      "-sc_threshold",
      "0",
      "-f",
      "segment",
      "-segment_time",
      "1",
      tmp + "/%d.ts",
    ],
  }).output();
  if (!gen.success) throw Error(decode(gen.stderr));
  const segments = Array.from(
    { length: 10 },
    (_, i) => Deno.readFileSync(tmp + "/" + i + ".ts"),
  );
  await Promise.all(
    ["direct", "proxy", "vod", "broken", "mixed", "refresh"].map(
      async (mode) => {
        const seen: string[] = [];
        let base = "", start = 0, proxy: HlsProxy;
        const server = Deno.serve({
          hostname: "127.0.0.1",
          port: 0,
          onListen() {},
        }, (req) => {
          const url = new URL(req.url), path = url.pathname;
          seen.push(path);
          if (mode === "refresh" && path === "/hls/media") {
            proxy.sessions.get(url.searchParams.get("sid")!)?.cachedMediaText
              .clear();
          }
          if (path.startsWith("/hls/")) return proxy.handleRequest(url);
          const manifest = (s: string) =>
            new Response("#EXTM3U\n" + s, {
              headers: { "Content-Type": "application/vnd.apple.mpegurl" },
            });
          if (path === "/root.m3u8") {
            return manifest(
              (["broken", "mixed"].includes(mode)
                ? "#EXT-X-STREAM-INF:BANDWIDTH=100000\nlow.m3u8\n"
                : "") +
                "#EXT-X-STREAM-INF:BANDWIDTH=500000\nhigh.m3u8\n",
            );
          }
          if (path === "/low.m3u8" && mode === "broken") {
            return new Response(null, { status: 503 });
          }
          const live = ["direct", "proxy", "refresh"].includes(mode);
          const pad = mode === "direct" || path.startsWith("/low")
            ? 0
            : live
            ? 32
            : 58;
          if (path.endsWith(".m3u8")) {
            const end = live
              ? Math.min(10, 4 + Math.floor((performance.now() - start) / 1000))
              : 10;
            const first = live ? end - 4 : 0;
            return manifest(
              "#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:" + first + "\n" +
                segments.slice(first, end).map((_, i) =>
                  "#EXTINF:1,\n" + path.slice(1, -5) + (first + i) +
                  (pad ? ".png" : ".ts") + "\n"
                ).join("") +
                (end === 10 ? "#EXT-X-ENDLIST\n" : ""),
            );
          }
          const m = path.match(/^\/(low|high)(\d)\.(png|ts)$/);
          if (!m) return new Response(null, { status: 404 });
          const data = new Uint8Array(pad + segments[+m[2]].length);
          if (pad) data.set([137, 80, 78, 71, 13, 10, 26, 10]);
          data.set(segments[+m[2]], pad);
          return new Response(data, {
            headers: { "Content-Type": pad ? "image/png" : "video/mp2t" },
          });
        });
        try {
          base = "http://127.0.0.1:" + server.addr.port;
          proxy = new HlsProxy(base, () => {});
          start = performance.now();
          const root = base + "/root.m3u8";
          const local = await proxy.maybeCreateDisguisedHlsProxy(
            root,
            "",
            "test",
          );
          const probe = seen.splice(0);
          const player = new Deno.Command("../mpv.exe", {
            args: [
              "--no-config",
              "--terminal=yes",
              "--no-input-terminal",
              "--no-ytdl",
              "--vo=null",
              "--ao=null",
              "--cache=yes",
              "--demuxer-readahead-secs=20",
              "--term-status-msg=POS=${time-pos/full}",
              local ?? root,
            ],
            stdout: "piped",
            stderr: "piped",
          }).spawn();
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            player.kill();
          }, 14000);
          const result = await player.output();
          clearTimeout(timer);
          const log = decode(result.stdout) + decode(result.stderr);
          console.log(JSON.stringify({
            mode,
            proxied: !!local,
            probe,
            origin: seen.filter((s) => s.endsWith(".m3u8")).length,
            localReads: seen.filter((s) => s === "/hls/media").length,
            segments: seen.filter((s) => /\.(png|ts)$/.test(s)),
            last: log.match(/POS=[\d:.]+/g)?.at(-1),
            timedOut,
            exit: result.code,
            errors: log.split(/[\r\n]/).filter((l) =>
              /error|failed|allowed/i.test(l)
            ).slice(0, 3),
          }));
        } finally {
          await server.shutdown();
        }
      },
    ),
  );
} finally {
  await Deno.remove(tmp, { recursive: true });
}
