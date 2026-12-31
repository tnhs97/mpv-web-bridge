// Run from the project root after installing the release host.
import { spawn } from "node:child_process";
import { requireBackgroundHost } from "./background-benchmark.mjs";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";

const [, , mode, file] = process.argv;
if (!["youtube", "twitch"].includes(mode) || !file || existsSync(file)) {
  throw Error("Use youtube|twitch and a fresh CSV path");
}
requireBackgroundHost(process.env.MPV_BENCH_HOST_DIR,
  process.env.MPV_SCROLL_TRACE ? "MPV_SCROLL_TRACE" : "MPV_RENDER_BENCH");
const cancel = process.env.MPV_SCROLL_TRACE && resolve(file).replace(/\.csv$/, ".cancel");
const bridge = spawn("../deno.exe", [
  "eval",
  `
import {createBridgeHandler} from "./mpv-handler/mpv-bridge.ts";
const ids=new Set();
const server=Deno.serve({hostname:"127.0.0.1",port:0,onListen(){}}, async req=>{
 const r=await handler(req);
 if(new URL(req.url).pathname==="/play")console.log("id",...ids);
 return r;
});
const port=server.addr.port;
const handler=createBridgeHandler({port,nativeHostDir:Deno.env.get("MPV_BENCH_HOST_DIR"),activeYtIpcIds:ids,logLine:()=>{}});
console.log("port",port);
`,
], {
  windowsHide: true,
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, MPV_BACKGROUND_BENCH: "1", MPV_RENDER_BENCH: resolve(file) },
});
let socket;
const send = (...command) => socket.write(JSON.stringify({ command }) + "\n");
const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
try {
  const port = (await lines.next()).value.split(" ")[1];
  const body = mode === "youtube"
    ? { url: "https://www.youtube.com/watch?v=YE7VzlLtp-4", startSeconds: 8 }
    : { url: "https://www.twitch.tv/videos/2973002131", startSeconds: 70 };
  const r = await fetch("http://127.0.0.1:" + port + "/play", {
    method: "POST",
    headers: { "x-mpv-bridge": "1", "content-type": "application/json" },
    body: JSON.stringify({ ...body, action: "new" }),
  });
  if (!r.ok) throw Error("play " + r.status);
  const id = (await lines.next()).value.split(" ")[1];
  if (!/^yt_(separate_)?[a-f0-9]{8}$/.test(id)) {
    throw Error("Missing player ID");
  }
  for (let i = 0; i < 200; i++) {
    socket = net.connect("\\\\.\\pipe\\mpv-bridge-" + id);
    try {
      await once(socket, "connect");
      break;
    } catch {
      socket.destroy();
      await wait(50);
    }
  }
  if (!socket.writable) throw Error("No player");
  socket.on("error", () => {});
  send("set_property", "mute", true);
  send("observe_property", 1, "time-pos");
  let first, last;
  createInterface({ input: socket }).on("line", (line) => {
    const e = JSON.parse(line);
    if (e.name === "time-pos" && typeof e.data === "number") {
      first ??= e.data;
      last = e.data;
    }
  });
  for (let i = 0; i < 600 && !existsSync(file) && socket.writable; i++) {
    if (cancel && existsSync(cancel)) break;
    await wait(100);
  }
  if (cancel && existsSync(cancel)) {
    process.exitCode = 77;
  } else {
    await summarize();
  }
  async function summarize() {
    await wait(150);
    const rows = readFileSync(file, "utf8").trim().split("\n").slice(1).map((l) =>
      l.split(",").map(Number)
    );
    if (process.env.MPV_SCROLL_TRACE) {
      if (!(last - first > 8)) throw Error("Playback did not advance");
      console.log(mode, file, { first, last });
    } else {
      const col = (i) => rows.map((r) => r[i]).sort((a, b) => a - b);
      const pct = (i, p) => col(i)[Math.ceil(rows.length * p) - 1];
      const span = (i) => [col(i)[0], col(i).at(-1)];
      console.log(
        mode,
        file,
        JSON.stringify({
          first,
          last,
          n: rows.length,
          panel_ns: [pct(1, .5), pct(1, .95)],
          interval_us: [pct(0, .5), pct(0, .95)],
          rows: span(2),
          offset: span(3),
          size: rows[0].slice(4),
        }),
      );
      if (!(last - first > 7 && span(3)[1] - span(3)[0] > 100)) {
        throw Error("Playback or scrolling did not advance");
      }
    }
  }
} finally {
  if (socket?.writable) send("quit");
  await wait(1800);
  socket?.destroy();
  bridge.kill();
}
