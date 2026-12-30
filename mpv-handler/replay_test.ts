import assert from "node:assert/strict";
import { Replay, vodSource } from "./replay.ts";

Deno.test("replay excludes live channels, clips and unrelated hosts", () => {
  for (
    const url of [
      "https://kick.com/a",
      "https://twitch.tv/a/clip/b",
      "https://example.org/videos/12",
    ]
  ) {
    assert.equal(vodSource(url), null);
  }
});

Deno.test("Twitch replay hides future chat, pauses and rewinds", async () => {
  const original = globalThis.fetch;
  const offsets: number[] = [];
  globalThis.fetch = (_input, opts) => {
    const offset =
      JSON.parse(String(opts?.body)).variables.contentOffsetSeconds;
    offsets.push(offset);
    const edges = [offset, offset + 4].map((at) => ({
      node: {
        id: String(at),
        contentOffsetSeconds: at,
        message: { fragments: [{ text: "hello" }] },
      },
    }));
    return Promise.resolve(
      Response.json({ data: { video: { comments: { edges } } } }),
    );
  };
  try {
    const replay = new Replay(vodSource("https://www.twitch.tv/videos/123")!);
    for (const time of [100, 100, 101, 50]) {
      const rows = (await replay.snapshot(time)).rows;
      assert.equal(rows.length, time === 101 ? 2 : 1);
      assert.ok(rows.every((row) => row.at <= time));
    }
    assert.deepEqual(offsets, [97, 47]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("Kick replay uses the matching recording's UTC start and channel", async () => {
  const id = "01a2c408-c5d8-7399-a5ae-94aa744f8f2f";
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (input) => {
    requests.push(String(input));
    return Promise.resolve(
      Response.json(
        requests.length === 1
          ? [{
            video: { uuid: id },
            channel_id: 42,
            start_time: "2026-01-01 23:59:59",
          }]
          : {
            data: {
              messages: [{
                id: "1",
                created_at: "2026-01-02T00:00:03Z",
                content: "[emote:1:Hi]",
              }],
            },
          },
      ),
    );
  };
  try {
    const replay = new Replay(
      vodSource("https://kick.com/example/videos/" + id)!,
    );
    const state = await replay.snapshot(5);
    assert.equal(state.rows[0].at, 4);
    assert.equal(state.rows[0].text, "Hi");
    assert.equal(
      decodeURIComponent(requests[1]),
      "https://kick.com/api/v2/channels/42/messages?start_time=2026-01-02T00:00:01.000Z",
    );
  } finally {
    globalThis.fetch = original;
  }
});
