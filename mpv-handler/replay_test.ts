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

function twitchPage(times: number[], hasNextPage = true) {
  const edges = times.map((at) => ({
    cursor: "unused",
    node: {
      id: String(at),
      contentOffsetSeconds: at,
      message: { fragments: [{ text: "test" }] },
    },
  }));
  return Response.json({
    data: { video: { comments: { edges, pageInfo: { hasNextPage } } } },
  });
}

Deno.test("Twitch replay crosses 57s with overlapping time pages and reuses history", async () => {
  const original = globalThis.fetch;
  const offsets: number[] = [];
  globalThis.fetch = (_input, opts) => {
    const variables = JSON.parse(String(opts?.body)).variables;
    assert.equal("cursor" in variables, false);
    offsets.push(variables.contentOffsetSeconds);
    return Promise.resolve(
      offsets.length === 1
        ? twitchPage([20, 53, 57])
        : twitchPage([53, 57, 58, 60, 75]),
    );
  };
  try {
    const replay = new Replay(
      vodSource("https://www.twitch.tv/videos/2973002131")!,
    );
    for (let t = 0; t <= 60; t++) {
      const state = await replay.snapshot(t);
      assert.equal(state.error, "");
      assert.ok(state.rows.every((row) => row.at <= t));
    }
    assert.deepEqual((await replay.snapshot(60)).rows.map((r) => r.at), [
      20,
      53,
      57,
      58,
      60,
    ]);
    assert.deepEqual((await replay.snapshot(53)).rows.map((r) => r.at), [
      20,
      53,
    ]);
    assert.deepEqual(offsets, [0, 57]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("replay distinguishes integrity and rate-limit errors, keeps chat and honors Retry-After", async () => {
  const original = globalThis.fetch, now = Date.now;
  let clock = 100000;
  Date.now = () => clock;
  const responses = [
    twitchPage([0, 3]),
    new Response(null, { status: 429, headers: { "Retry-After": "25" } }),
    Response.json({ errors: [{ message: "failed integrity check" }] }),
    twitchPage([3, 4, 9]),
  ];
  globalThis.fetch = () => Promise.resolve(responses.shift()!);
  try {
    const replay = new Replay(vodSource("https://www.twitch.tv/videos/123")!);
    await replay.snapshot(0);
    const blocked = await replay.snapshot(2);
    assert.match(blocked.error, /429/);
    assert.equal(blocked.rows[0].at, 0);
    clock += 24000;
    assert.match((await replay.snapshot(3)).error, /429/);
    clock += 1000;
    assert.match((await replay.snapshot(3)).error, /integrity/);
    clock += 30000;
    const recovered = await replay.snapshot(4);
    assert.equal(recovered.error, "");
    assert.deepEqual(recovered.rows.map((m) => m.at), [0, 3, 4]);
  } finally {
    globalThis.fetch = original;
    Date.now = now;
  }
});

Deno.test("replay prefetch surfaces upcoming tokens and native IDs in (time, time+30] without leaking future rows or fetching extra", async () => {
  const original = globalThis.fetch;
  let fetches = 0;
  const longToken = "x".repeat(65);
  globalThis.fetch = () => {
    fetches++;
    return Promise.resolve(
      Response.json({
        data: {
          video: {
            comments: {
              edges: [
                {
                  node: {
                    id: "m1",
                    contentOffsetSeconds: 10,
                    commenter: { displayName: "PastUser" },
                    message: { fragments: [{ text: "already visible" }] },
                  },
                },
                {
                  node: {
                    id: "m2",
                    contentOffsetSeconds: 15,
                    commenter: { displayName: "FutureUserA" },
                    message: {
                      fragments: [
                        { text: "KEKW ", },
                        { text: "Kappa", emote: { emoteID: "25" } },
                        { text: " " + longToken },
                      ],
                    },
                  },
                },
                {
                  node: {
                    id: "m3",
                    contentOffsetSeconds: 25,
                    commenter: { displayName: "FutureUserB" },
                    message: {
                      fragments: [
                        { text: "KEKW Pog " },
                        { text: "Kappa", emote: { emoteID: "25" } },
                      ],
                    },
                  },
                },
                {
                  node: {
                    id: "m4",
                    contentOffsetSeconds: 45,
                    commenter: { displayName: "TooFarUser" },
                    message: {
                      fragments: [
                        { text: "FarAway " },
                        { text: "FarEmote", emote: { emoteID: "999" } },
                      ],
                    },
                  },
                },
              ],
              pageInfo: { hasNextPage: true },
            },
          },
        },
      }),
    );
  };
  try {
    const replay = new Replay(vodSource("https://www.twitch.tv/videos/555")!);
    const state = await replay.snapshot(10);
    assert.equal(fetches, 1);
    // Strict invariant: future messages NEVER appear in rows.
    assert.deepEqual(state.rows.map((r) => r.id), ["m1"]);
    // Prefetch contains deduplicated native IDs and tokens strictly in (10, 40].
    assert.deepEqual(state.prefetch.native, [{ id: "25", at: 15, count: 2 }]);
    assert.deepEqual(state.prefetch.tokens, [
      { text: "KEKW", at: 15, count: 2 },
      { text: "Pog", at: 25, count: 1 },
    ]);
    // Ensure no usernames, IDs, or long tokens leaked into prefetch.
    const serialized = JSON.stringify(state.prefetch);
    assert.equal(serialized.includes("FutureUser"), false);
    assert.equal(serialized.includes("m2"), false);
    assert.equal(serialized.includes(longToken), false);
    assert.equal(serialized.includes("FarAway"), false);
    assert.equal(serialized.includes("999"), false);
  } finally {
    globalThis.fetch = original;
  }
});
