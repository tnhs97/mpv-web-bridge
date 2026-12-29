import { MpvPipe, PlaybackQueues } from "../mpv-handler/playback.ts";
import assert from "node:assert/strict";

const windowed = Deno.args.includes("--windowed");
const temp = await Deno.makeTempDir();
const id = "test_" + crypto.randomUUID();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const queues = new PlaybackQueues();
const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/test.m3u8") {
      return new Response(
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=250000,RESOLUTION=640x360\n360.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=2880x1620\n1620.m3u8\n",
        { headers: { "content-type": "application/vnd.apple.mpegurl" } },
      );
    }
    if (!/^\/(360|1620)(\d+\.ts|\.m3u8)$/.test(path)) {
      return new Response(
        null,
        { status: 404 },
      );
    }
    return new Response(await Deno.readFile(temp + path), {
      headers: {
        "content-type": path.endsWith(".ts")
          ? "video/mp2t"
          : "application/vnd.apple.mpegurl",
      },
    });
  },
);
const url = "http://127.0.0.1:" + server.addr.port + "/test.m3u8";
const pipe = "\\\\.\\pipe\\mpv-bridge-" + id;
let inspector: MpvPipe | undefined;
async function command(...command: unknown[]) {
  inspector ??= new MpvPipe(id);
  const [value] = await inspector.send([command]);
  return value;
}
const get = (name: string) =>
  command("get_property", name).catch((err) => {
    if (err.message === "property unavailable") return undefined;
    throw err;
  });
const playlist = () => get("playlist") as Promise<Array<{ id: number }>>;
try {
  for (const height of [360, 1620]) {
    const r = await new Deno.Command("../ffmpeg.exe", {
      args: [
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=" + (height === 360 ? "640x360" : "2880x1620") +
        ":rate=10",
        "-f",
        "lavfi",
        "-i",
        "anullsrc",
        "-t",
        "16",
        "-c:a",
        "aac",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-g",
        "10",
        "-f",
        "hls",
        "-hls_time",
        "1",
        "-hls_list_size",
        "0",
        temp + "/" + height + ".m3u8",
      ],
    }).output();
    assert.ok(r.success, new TextDecoder().decode(r.stderr));
  }
  const p = new Deno.Command("../mpv.exe", {
    args: [
      "--config-dir=portable_config",
      "--osc=no",
      "--terminal=yes",
      "--no-input-terminal",
      "--pause",
      ...(windowed
        ? [
          "--vo=gpu-next",
          "--force-window=yes",
          "--auto-window-resize=no",
          "--geometry=900x506+20+40",
        ]
        : ["--vo=null"]),
      "--ao=null",
      "--input-ipc-server=" + pipe,
      "--script=mpv-handler/youtube-retry.lua",
      "--script-opts=ytdl_hook-try_ytdl_first=yes,ytdl_hook-ytdl_path=../yt-dlp.exe",
      "--{",
      "--start=3",
      url,
      "--}",
    ],
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const logs = p.output();
  try {
    queues.add(id);
    assert.equal(await queues.append([url + "?two", url + "?three"])!.done, 3);
    const verify = async (height: number | null, time: number) => {
      for (let n = 0; n < 100; n++) {
        await sleep(150);
        const pos = await get("time-pos");
        if (
          typeof pos !== "number" || Math.abs(pos - time) > 0.25 ||
          (await get("height") ?? null) !== height
        ) continue;
        assert.equal(await get("playlist-count"), 3);
        assert.equal(await get("pause"), true);
        if (!await get("audio-params")) continue;
        console.log({ height, pos, format: await get("ytdl-format") });
        return;
      }
      throw Error(
        "Automatic selection failed " +
          JSON.stringify([
            height,
            await get("height"),
            await get("time-pos"),
            await get("ytdl-format"),
          ]),
      );
    };
    await verify(1620, 3);
    assert.equal(await get("ytdl-format"), "bestvideo+bestaudio/best");
    await command("seek", 7, "absolute+exact");
    await verify(1620, 7);
    if (windowed) {
      // Exercise mpv's mouse input and hit testing in a real video output.
      const { w, h } = await get("osd-dimensions") as { w: number; h: number };
      assert.equal(w, 900);
      const click = async (x: number, y: number) => {
        await command("mouse", x, y);
        await sleep(140);
        await command("mouse", x, y, 0);
        await sleep(300);
      };
      await click(w - 94, h - 40);
      const initial = await playlist();
      await click(w - 12 - 88, h - 110 - 6 - 18);
      assert.equal((await playlist())[1].id, initial[2].id);
      await click(w - 12 - 56, h - 110 - 6 - 54);
      assert.equal((await playlist())[1].id, initial[1].id);
      await command("keypress", "ESC");
    }
    await command("playlist-next");
    await verify(1620, 0);
    assert.equal(await get("path"), url + "?two");
  } finally {
    try {
      await command("quit");
    } catch { /* player exited */ }
    queues.remove(id);
    inspector?.close();
    const result = await logs;
    if (Deno.args.includes("--verbose")) {
      console.log(
        new TextDecoder().decode(result.stdout),
        new TextDecoder().decode(result.stderr),
      );
    }
  }
} finally {
  await server.shutdown();
  await Deno.remove(temp, { recursive: true });
}
