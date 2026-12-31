// Windows integration benchmark. From repo root: node tools/queue-benchmark.mjs [youtube|vod|reorder|mixed|append]
// Each run uses a fresh bridge and an ephemeral loopback port. Only that player's pipe is controlled.
import { spawn } from "node:child_process";
import { requireBackgroundHost } from "./background-benchmark.mjs";
import net from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
const mode = process.argv[2] || "youtube";
if (!["youtube", "vod", "reorder", "mixed", "append"].includes(mode)) {
  throw Error("Unknown benchmark mode");
}
const list = ["M7lc1UVf-VE", "jNQXAC9IVRw", "YE7VzlLtp-4"].map((id) =>
  "https://www.youtube.com/watch?v=" + id
);
if (mode === "vod" || mode === "mixed") {
  list.splice(
    0,
    mode === "vod" ? 3 : 1,
    "https://www.twitch.tv/videos/2973002131",
  );
}
requireBackgroundHost();
const deno = spawn("../deno.exe", [
  "eval",
  String.raw`
import {createBridgeHandler} from "./mpv-handler/mpv-bridge.ts";
const ids=new Set();
const server=Deno.serve({hostname:"127.0.0.1",port:0,onListen(){}}, async req=>{
 const path=new URL(req.url).pathname;
 const r=await handler(req);
 if(path==="/play")console.log("id",...ids);
 if(path==="/replay/state"||path==="/yt/claim"||path==="/yt/comments/api"){
   let desc="";
   if(path==="/replay/state"){const s=await r.clone().json();desc=[s.videoId??s.site??"-",Math.round(s.time??0),s.rows?.length??0].join(" ")}
   console.log(path,r.status,desc)
 }
 return r
});
const port=server.addr.port;
const handler=createBridgeHandler({port,activeYtIpcIds:ids,logLine:()=>{}});
console.log("port",port);
`,
], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, MPV_BACKGROUND_BENCH: "1" } });
const t0 = performance.now(), now = () => Math.round(performance.now() - t0);
const log = (...a) => console.log(now(), ...a);
let socket,
  port,
  ready = 0,
  ended = 0,
  states = 0,
  active = false,
  playing = false;
const paths = [];
const play = (body) =>
  fetch("http://127.0.0.1:" + port + "/play", {
    method: "POST",
    headers: { "x-mpv-bridge": "1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
let last = 0, index = 0;
const cmd = (...command) => socket.write(JSON.stringify({ command }) + "\n");
async function finish(ok) {
  if (ended) return;
  const expected = mode === "reorder" ? [0, 2, 1] : list.map((_, i) => i);
  ok = ok && paths.join() === expected.join();
  ended = 1;
  log("finish", { ok, ready, states });
  clearTimeout(watch);
  if (socket?.writable) cmd("quit");
  await wait(1800);
  deno.kill();
  process.exitCode = ok ? 0 : 1;
}
const watch = setTimeout(() => finish(false), 180000);
async function ipc(id) {
  if (!/^yt_[a-f0-9]{8}$/.test(id)) return finish(false);
  for (let i = 0; i < 200 && !ended; i++) {
    const s = net.connect("\\\\.\\pipe\\mpv-bridge-" + id);
    if (
      !await new Promise((resolve) => {
        s.once("connect", () => resolve(true));
        s.once("error", () => resolve(false));
      })
    ) {
      s.destroy();
      await wait(40);
      continue;
    }
    socket = s;
    break;
  }
  if (!socket) return finish(false);
  cmd("set_property", "mute", true);
  cmd("observe_property", 1, "playlist-pos");
  cmd("observe_property", 2, "duration");
  socket.on("close", () => finish(false));
  let duration = 0;
  for await (const line of createInterface({ input: socket })) {
    if (ended) break;
    const e = JSON.parse(line);
    if (typeof e.data === "string" && e.data.startsWith("https:")) {
      paths.push(list.indexOf(e.data));
      log("path", paths.at(-1));
    }
    if (e.name === "playlist-pos" && typeof e.data === "number") index = e.data;
    if (e.name === "duration") duration = e.data;
    if (e.event === "start-file") {
      log("start", e.playlist_entry_id);
      playing = false;
    }
    if (e.event === "end-file") {
      last = now();
      log("end", e.reason);
      if (e.reason === "error") return finish(false);
    }
    if (e.event === "file-loaded") log("loaded", index);
    if (e.event !== "playback-restart" || playing) continue;
    playing = true;
    ready++;
    log(
      "ready",
      index,
      "gap_ms",
      last ? now() - last : 0,
      "duration",
      duration,
    );
    cmd("get_property", "path");
    if (mode === "vod") {
      await wait(4500);
      log("pause");
      cmd("set_property", "pause", true);
      await wait(8000);
      log("seek");
      cmd("seek", 70, "absolute+exact");
      await wait(3200);
      log("resume");
      cmd("set_property", "pause", false);
      setTimeout(() => finish(true), 4500);
      continue;
    }
    if (ready === list.length) {
      setTimeout(() => finish(true), 4200);
      continue;
    }
    await wait(1300);
    if (ready === 1 && mode === "append") {
      cmd("seek", duration - 65, "absolute+exact");
      await wait(44000);
      if (ended) return;
      const response = await play({
        action: "append",
        url: list[1],
        items: list.slice(2),
      });
      const data = await response.json();
      log("appended", data.appended);
      if (data.appended !== 2) return finish(false);
    } else if (duration > 24) cmd("seek", duration - 19, "absolute+exact");
    if (ready === 1 && mode === "reorder") {
      await wait(3200);
      log("reorder");
      cmd("playlist-move", 2, 1);
    }
  }
}
for await (const line of createInterface({ input: deno.stdout })) {
  if (line.startsWith("port ")) {
    port = Number(line.slice(5));
    const r = await play({
      url: list[0],
      items: mode === "append" ? undefined : list.slice(1),
    });
    if (!r.ok) {
      log("play error", r.status);
      await finish(false);
    }
  } else if (line.startsWith("id ") && !active) {
    active = true;
    ipc(line.slice(3).trim()).catch((e) => {
      log(e.message);
      finish(false);
    });
  } else {
    if (line.startsWith("/replay/state")) states++;
    log(line);
  }
}
