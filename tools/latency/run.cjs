const playwright = require(process.env.PLAYWRIGHT_PATH || "playwright");
const cp = require("child_process"),
  fs = require("fs"),
  readline = require("readline"),
  { once } = require("events");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = "http://127.0.0.1:49732";
const script = fs.readFileSync("userscript/mpv-forwarder.user.js", "utf8");
let server, monitor, watch, metrics, done;
async function reboot() {
  if (server) {
    monitor.stdin.end();
    server.kill();
    await once(server, "exit");
  }
  server = cp.spawn("../deno.exe", ["run", "-A", "tools/latency/runner.js"], {
    windowsHide: true,
    env: { ...process.env, MPV_BRIDGE_PORT: "49732" },
  });
  server.stderr.on("data", (s) => {
    if (!String(s).includes("Listening")) {
      console.error(String(s).slice(0, 300));
    }
  });
  readline.createInterface({ input: server.stdout }).on("line", (s) => {
    const i = s.lastIndexOf(" "), k = s.slice(0, i), v = Number(s.slice(i + 1));
    if (!metrics) return;
    if (k === "extract") metrics.jobs++;
    else if (k === "done") done(v);
    else metrics[k] = v;
  });
  monitor = cp.spawn("python", ["tools/latency/sample.py", server.pid], {
    windowsHide: true,
  });
  monitor.stderr.pipe(process.stderr);
  watch = readline.createInterface({ input: monitor.stdout });
  await once(watch, "line");
  for (let n = 0; n < 80; n++) {
    try {
      const health = await fetch(base + "/health");
      if (health.ok && (await health.json()).pid === server.pid) return;
    } catch {}
    await sleep(100);
  }
  throw Error("benchmark bridge not ready");
}
(async () => {
  const { requireBackgroundHost } = await import("../background-benchmark.mjs");
  requireBackgroundHost();
  const browser = await playwright.chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--mute-audio", "--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const urls = ["jNQXAC9IVRw", "M7lc1UVf-VE"];
    for (let round = 0; round < Number(process.argv[2] || 3); round++) {
      let page;
      for (
        const [name, delay, id] of [
          ["cold", 0, 0],
          ["warm", 0, 1],
          ["immediate", 0, 0],
          ["3s", 3000, 1],
          ["10s", 10000, 0],
          ["repeat", 0, 0],
        ]
      ) {
        if (name !== "repeat") await page?.close();
        if (!["warm", "repeat"].includes(name)) await reboot();
        metrics = { name, round, jobs: 0, local: 0 };
        monitor.stdin.write("start\n");
        const finish = new Promise((r) => done = r);
        if (name !== "repeat") {
          page = await browser.newPage();
          await page.exposeFunction("bridgePost", async (url, body, click) => {
            if (!url.startsWith("http://127.0.0.1:47832/")) {
              throw Error("unexpected URL");
            }
            const route = new URL(url).pathname;
            const payload = JSON.parse(body);
            const expected = urls[(id + round) % 2];
            if (route === "/play") {
              const pageUrl = new URL(payload.url);
              if (
                pageUrl.origin !== "https://www.youtube.com" ||
                pageUrl.pathname !== "/watch" ||
                pageUrl.searchParams.get("v") !== expected || metrics.click
              ) throw Error("unexpected play request");
              metrics.click = click;
            } else if (
              route !== "/yt/prefetch" || payload.videoId !== expected
            ) throw Error("unexpected prefetch request");
            else if (name === "cold" || name === "warm") return { status: 204 };
            metrics.local++;
            const res = await fetch(base + route, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-mpv-bridge": "1",
              },
              body,
            });
            return { status: res.status, responseText: await res.text() };
          });
          await page.addInitScript(() => {
            window.GM_xmlhttpRequest = (o) =>
              window.bridgePost(o.url, o.data, Date.now()).then(
                o.onload,
                o.onerror,
              );
            window.GM_addStyle = (css) =>
              document.addEventListener("DOMContentLoaded", () => {
                const e = document.createElement("style");
                e.textContent = css;
                document.head.appendChild(e);
              });
          });
          await page.addInitScript({ content: script });
          await page.goto(
            "https://www.youtube.com/watch?v=" + urls[(id + round) % 2],
            { waitUntil: "domcontentloaded", timeout: 30000 },
          );
          await page.waitForSelector("#mpv-forwarder-btn");
        }
        await sleep(delay);
        await page.locator("#mpv-forwarder-btn").click({ timeout: 6000 });
        const flip = await Promise.race([
          finish,
          new Promise((r) => setTimeout(() => r(0), 45000).unref()),
        ]);
        monitor.stdin.write("stop\n");
        const [cost] = await once(watch, "line");
        // Internal mpv time starts after Windows loads the executable. Require a
        // video flip and include the wall-clock playback-start notification.
        const latency = flip && metrics.READY
          ? Math.max(flip, metrics.READY) - metrics.click
          : null;
        console.log(
          JSON.stringify({ ...metrics, ...JSON.parse(cost), latency }),
        );
        if (!latency) throw Error("missing frame");
      }
      await page.close();
    }
  } finally {
    monitor?.stdin.end();
    server?.kill();
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
