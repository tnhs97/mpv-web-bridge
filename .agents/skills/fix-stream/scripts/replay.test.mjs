import test from "node:test";
import assert from "node:assert/strict";
import { replay } from "./replay.mjs";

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
