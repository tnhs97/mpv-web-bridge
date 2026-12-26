import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { replay } from "./replay.mjs";

const userscriptSource = readFileSync(
  new URL("../../../../userscript/mpv-forwarder.user.js", import.meta.url),
  "utf8",
);

const event = (path, via = "resource", frame = "top", head = "") => ({
  url: "https://cdn.invalid/" + path,
  via,
  frame,
  head,
});

test("exclude previews, query-only beacons and audio, prefer a master", () => {
  const rows = replay([
    event("preview.mp4"),
    event("pixel?file=x.mp4"),
    event("chunk-a1.m3u8"),
    event("index.m3u8"),
    event("master.m3u8"),
    event("chunk-v2.m3u8"),
  ]);
  assert.deepEqual(rows.map((r) => r.selectedId), [null, null, null, 4, 5, 5]);
  assert.deepEqual(rows.map((r) => r.priority), [null, null, null, 2, 4, 1]);
});

test("manifest inspection, frame-local deduplication, origin change and ties", () => {
  const rows = replay([
    event(
      "stream",
      "manifest",
      "one",
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1",
    ),
    event("manifest", "manifest", "one", "<MPD/>"),
    event("stream", "manifest", "one", "#EXTM3U"),
    event("movie.webm", "resource", "two"),
    event("play", "video", "two"),
  ]);
  assert.deepEqual(rows.map((r) => r.selectedId), [1, 1, 1, 4, 5]);
  assert.deepEqual(rows.map((r) => r.priority), [5, 3, null, 1, 1]);
  assert.equal(rows[2].reason, "already reported in frame");
  assert.equal(rows[4].kind, "VIDEO");
});

test("DOM blobs stay local and diagnostic results omit URL and body data", () => {
  const rows = replay([{
    via: "video",
    url: "blob:https://cdn.invalid/example",
  }, event("private-marker", "manifest", "top", "#EXTM3U\nprivate-marker")]);
  assert.deepEqual(rows.map((r) => r.selectedId), [null, 2]);
  assert.ok(!JSON.stringify(rows).includes("private-marker"));
});

test("iframe exits early without installing hooks when whitelist is empty or top host is not whitelisted", () => {
  const noop = () => {};
  function runIframe({ whitelist, ancestorOrigins, referrer = "" }) {
    const location = new URL("https://embed.invalid/player");
    if (ancestorOrigins) location.ancestorOrigins = ancestorOrigins;
    const origFetch = () => Promise.resolve({});
    const topWin = { postMessage: noop };
    const win = {
      location,
      fetch: origFetch,
      addEventListener: noop,
      dispatchEvent: noop,
    };
    win.self = win;
    win.top = topWin;
    win.parent = topWin;
    runInNewContext(userscriptSource, {
      window: win,
      unsafeWindow: win,
      document: { referrer, addEventListener: noop },
      location,
      URL,
      navigator: { userAgent: "fixture" },
      GM_getValue: () => whitelist,
      GM_setValue: noop,
      GM_registerMenuCommand: noop,
      setInterval: noop,
      setTimeout: noop,
      clearTimeout: noop,
    });
    return win.fetch !== origFetch;
  }

  assert.equal(runIframe({ whitelist: [] }), false);
  assert.equal(
    runIframe({
      whitelist: ["allowed.invalid"],
      ancestorOrigins: ["https://other.invalid"],
    }),
    false,
  );
  assert.equal(
    runIframe({
      whitelist: ["allowed.invalid"],
      referrer: "https://other.invalid/watch",
    }),
    false,
  );
  assert.equal(
    runIframe({
      whitelist: ["allowed.invalid"],
      ancestorOrigins: ["https://allowed.invalid"],
    }),
    true,
  );
});

test("fetch sniffer bounds stream reads to 4 KiB when Content-Length is absent", async () => {
  const noop = () => {};
  const location = new URL("https://allowed.invalid/watch");
  const reported = [];
  let bytesRead = 0;
  let cancelled = false;
  const manifestHead = new TextEncoder().encode("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n");
  const chunk = new Uint8Array(2048);
  chunk.set(manifestHead, 0);

  let pullCount = 0;
  const origFetch = () =>
    Promise.resolve({
      ok: true,
      url: "https://cdn.invalid/chunked-stream",
      headers: {
        get: (k) => (k.toLowerCase() === "content-type" ? "application/octet-stream" : null),
      },
      clone() {
        return {
          body: {
            getReader() {
              return {
                read() {
                  pullCount++;
                  if (pullCount > 50) return Promise.resolve({ done: true, value: undefined });
                  bytesRead += chunk.byteLength;
                  return Promise.resolve({ done: false, value: chunk });
                },
                cancel() {
                  cancelled = true;
                  return Promise.resolve();
                },
              };
            },
          },
        };
      },
    });

  const win = {
    location,
    fetch: origFetch,
    addEventListener: noop,
    dispatchEvent: (e) => reported.push(e.detail),
  };
  win.self = win;
  win.top = win;
  win.parent = win;

  runInNewContext(userscriptSource, {
    window: win,
    unsafeWindow: win,
    document: { addEventListener: noop },
    location,
    URL,
    TextDecoder,
    Uint8Array,
    navigator: { userAgent: "fixture" },
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    GM_getValue: () => ["allowed.invalid"],
    GM_setValue: noop,
    GM_registerMenuCommand: noop,
    setInterval: noop,
    setTimeout: noop,
    clearTimeout: noop,
  });

  await win.fetch("https://cdn.invalid/chunked-stream");
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(cancelled, true);
  assert.ok(bytesRead <= 4096, `expected <= 4096 bytes read, got ${bytesRead}`);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].url, "https://cdn.invalid/chunked-stream");
  assert.equal(reported[0].kind, "HLS");
  assert.equal(reported[0].priority, 5);
});
