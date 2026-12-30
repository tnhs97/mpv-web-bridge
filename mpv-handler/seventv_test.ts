import assert from "node:assert/strict";
import { emotesFor, parseSet } from "./seventv.ts";

const first = "01EZPGMA6G00047EF100A1SBTF";
const second = "01FNEXWQJG000FZADBM40VPG4E";

Deno.test("7TV uses the active alias, width and overlay flag and rejects unsafe IDs", () => {
  const items = parseSet([
    {
      id: first,
      name: "Hat",
      flags: 1,
      data: { host: { files: [{ name: "2x.webp", width: 128, height: 64 }] } },
    },
    { id: "../path", name: "Broken" },
    { id: second, name: "Hat two" },
  ]);
  assert.deepEqual(items, [{
    name: "Hat",
    id: first,
    width: 56,
    overlay: true,
  }]);
});

Deno.test("7TV resolves Kick account IDs, isolates channels, and shares in-flight sets", async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/channels/example")) {
      return Promise.resolve(Response.json({ id: 668, user_id: 676 }));
    }
    if (url.endsWith("/emote-sets/global")) {
      return Promise.resolve(
        Response.json({ emotes: [{ name: "Hi", id: first }] }),
      );
    }
    if (url.endsWith("/users/kick/676")) {
      return Promise.resolve(
        Response.json({ emote_set: { emotes: [{ name: "Hi", id: second }] } }),
      );
    }
    if (url.endsWith("/users/twitch/123")) {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    return Promise.resolve(new Response(null, { status: 503 }));
  };
  try {
    const [a, b] = await Promise.all(
      [1, 2].map(() => emotesFor({ site: "Kick", key: "example" })),
    );
    assert.deepEqual(a, b);
    assert.equal(calls.length, 3);
    assert.equal(a.emotes[0].id, second);
    const twitch = await emotesFor({ site: "Twitch", key: "123" });
    assert.equal(twitch.emotes[0].id, first);
    assert.equal(twitch.retry, false);
    const unavailable = await emotesFor({ site: "Twitch", key: "111" });
    assert.equal(unavailable.retry, true);
    assert.equal(unavailable.emotes[0].id, first);
  } finally {
    globalThis.fetch = original;
  }
});
