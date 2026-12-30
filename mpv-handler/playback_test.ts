import { createBridgeHandler } from "./mpv-bridge.ts";
import { PlaybackQueues, queueUrls } from "./playback.ts";
import assert from "node:assert/strict";

const url = "https://www.youtube.com/watch?v=abcdefghijk";

Deno.test("mixed playlists accept recordings and clips without live channel handoff", () => {
  const videos = [
    "https://www.twitch.tv/videos/123456",
    "https://clips.twitch.tv/Clip-123",
    "https://www.twitch.tv/channel/clip/Example",
    "https://kick.com/channel/videos/1234-abcd",
    "https://kick.com/channel/clips?clip=clip_123",
    "https://kick.com/channel?clip=clip_123",
    "https://www.reddit.com/r/test/comments/abc/title/",
    "https://v.redd.it/abc/",
    "https://x.com/example/status/123",
    "https://twitter.com/example/status/123",
    url,
  ];
  assert.deepEqual(queueUrls(videos), videos);
  for (
    const host of [
      "twitch.tv/channel",
      "kick.com/channel",
      "twitch.tv.invalid/videos/2",
      "name@twitch.tv/videos/1",
      "reddit.com/r/test",
      "x.com/home",
      "example.com/video.mp4",
    ]
  ) {
    assert.equal(queueUrls([url, "https://" + host]), null);
  }
});

Deno.test("queues preserve deliberate duplicates, normalize Shorts, and reject unrelated URLs", () => {
  assert.deepEqual(
    queueUrls([url + "&list=ABC", "https://youtube.com/shorts/abcdefghijk"]),
    [url, url],
  );
  for (
    const invalid of [
      [],
      [url, "file:///local"],
      [url, "--script=anything"],
      [url, "https://youtube.com.invalid/watch?v=abcdefghijk"],
      [null],
      Array(51).fill(url),
    ]
  ) {
    assert.equal(queueUrls(invalid), null);
  }
  const queues = new PlaybackQueues();
  queues.add("first");
  queues.remove("first");
  assert.equal(queues.append([url]), null);
});

Deno.test("the bridge accepts only known actions, video batches and preset names", async () => {
  const handle = createBridgeHandler({ logLine: () => {} });
  for (
    const invalid of [
      { quality: "--script=anything" },
      { quality: 720 },
      { quality: "720" },
      { action: "replace" },
      { action: "append", startSeconds: 0 },
      { action: "append", quality: "audio" },
      { items: "wrong" },
      { items: [null] },
      { items: Array(50).fill(url) },
    ]
  ) {
    const response = await handle(
      new Request("http://127.0.0.1:47832/play", {
        method: "POST",
        headers: { "X-MPV-Bridge": "1" },
        body: JSON.stringify({ url, ...invalid }),
      }),
    );
    assert.equal(response.status, 400);
  }
});

Deno.test("the bundled config requests uncapped video and audio", () => {
  const config = Deno.readTextFileSync(
    new URL("../portable_config/mpv.conf", import.meta.url),
  );
  assert.match(config, /^ytdl-format=bestvideo\+bestaudio\/best$/m);
});
