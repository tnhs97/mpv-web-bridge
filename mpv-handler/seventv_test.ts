import assert from "node:assert/strict";
import {
  catalogCacheStatus,
  emotesFor,
  parseSet,
  resetEmoteCatalogMemoryForTests,
} from "./seventv.ts";

const first = "01EZPGMA6G00047EF100A1SBTF";
const second = "01FNEXWQJG000FZADBM40VPG4E";
const third = "01G3XYZ1234567890ABCDEFGHJ";

async function withTempCatalogCache(
  fn: (dir: string) => Promise<void>,
  enabled = true,
) {
  const dir = await Deno.makeTempDir({ prefix: "mpv-emote-cat-" });
  const prevDir = Deno.env.get("MPV_EMOTE_CATALOG_CACHE_DIR");
  const prevFlag = Deno.env.get("MPV_EMOTE_CATALOG_CACHE");
  Deno.env.set("MPV_EMOTE_CATALOG_CACHE_DIR", dir);
  Deno.env.set("MPV_EMOTE_CATALOG_CACHE", enabled ? "1" : "0");
  resetEmoteCatalogMemoryForTests();
  try {
    await fn(dir);
  } finally {
    resetEmoteCatalogMemoryForTests();
    if (prevDir === undefined) Deno.env.delete("MPV_EMOTE_CATALOG_CACHE_DIR");
    else Deno.env.set("MPV_EMOTE_CATALOG_CACHE_DIR", prevDir);
    if (prevFlag === undefined) Deno.env.delete("MPV_EMOTE_CATALOG_CACHE");
    else Deno.env.set("MPV_EMOTE_CATALOG_CACHE", prevFlag);
    try {
      await Deno.remove(dir, { recursive: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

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
  await withTempCatalogCache(async () => {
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
      assert.equal(a.refreshing, false);
      assert.match(a.revision, /^[0-9a-f]{8}$/);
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
});

Deno.test("7TV persists catalogs and Kick slug map across simulated restart with 0 network calls", async () => {
  await withTempCatalogCache(async (dir) => {
    const original = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (input) => {
      fetches++;
      const url = String(input);
      if (url.endsWith("/channels/mykick")) {
        return Promise.resolve(Response.json({ user_id: 999 }));
      }
      if (url.endsWith("/emote-sets/global")) {
        return Promise.resolve(
          Response.json({ emotes: [{ name: "GlobalE", id: first }] }),
        );
      }
      if (url.endsWith("/users/kick/999")) {
        return Promise.resolve(
          Response.json({
            emote_set: { emotes: [{ name: "KickE", id: second }] },
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    try {
      const firstRun = await emotesFor({ site: "Kick", key: "MyKick" });
      assert.equal(fetches, 3);
      assert.equal(firstRun.emotes.length, 2);

      // Verify files written with normalized lowercase Kick slug.
      assert.ok(Deno.statSync(`${dir}/global.json`).isFile);
      assert.ok(Deno.statSync(`${dir}/kick-mykick.json`).isFile);
      assert.ok(Deno.statSync(`${dir}/kick-channel-map.json`).isFile);

      // Simulate restart: wipe in-memory cache only.
      resetEmoteCatalogMemoryForTests();
      fetches = 0;

      const warmRun = await emotesFor({ site: "Kick", key: "mykick" });
      assert.equal(fetches, 0);
      assert.equal(warmRun.retry, false);
      assert.equal(warmRun.refreshing, false);
      assert.equal(warmRun.revision, firstRun.revision);
      assert.deepEqual(warmRun.emotes, firstRun.emotes);

      const st = catalogCacheStatus();
      assert.equal(st.enabled, true);
      assert.equal(st.hits, 2);
      assert.equal(st.diskEntries, 3);

      // Now simulate kick catalog file removed while kick-channel-map.json remains:
      // Kick user_id should still be reused with 0 calls to kick.com API.
      await Deno.remove(`${dir}/kick-mykick.json`);
      resetEmoteCatalogMemoryForTests();
      const requestedUrls: string[] = [];
      globalThis.fetch = (input) => {
        requestedUrls.push(String(input));
        return Promise.resolve(
          Response.json({
            emote_set: { emotes: [{ name: "KickE", id: second }] },
          }),
        );
      };
      await emotesFor({ site: "Kick", key: "mykick" });
      assert.deepEqual(requestedUrls, ["https://7tv.io/v3/users/kick/999"]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

Deno.test("7TV stale-while-revalidate serves stale immediately, updates revision on rename/remove/replace", async () => {
  await withTempCatalogCache(async (dir) => {
    const original = globalThis.fetch;
    const now = Date.now();
    // Seed a stale global.json and fresh twitch-42.json.
    await Deno.writeTextFile(
      `${dir}/global.json`,
      JSON.stringify({
        version: 1,
        key: "global",
        fetchedAt: now - 30 * 60_000,
        freshUntil: now - 15 * 60_000,
        staleUntil: now + 6 * 24 * 3600_000,
        emotes: [
          { name: "OldName", id: first, overlay: false, width: 28 },
          { name: "ToRemove", id: second, overlay: false, width: 28 },
          { name: "ToReplace", id: first, overlay: false, width: 28 },
        ],
      }),
    );
    await Deno.writeTextFile(
      `${dir}/twitch-42.json`,
      JSON.stringify({
        version: 1,
        key: "Twitch/42",
        fetchedAt: now,
        freshUntil: now + 15 * 60_000,
        staleUntil: now + 7 * 24 * 3600_000,
        emotes: [],
      }),
    );

    let resolveRefresh!: (res: Response) => void;
    globalThis.fetch = () =>
      new Promise<Response>((r) => {
        resolveRefresh = r;
      });
    try {
      const staleRes = await emotesFor({ site: "Twitch", key: "42" });
      assert.equal(staleRes.refreshing, true);
      assert.equal(staleRes.retry, false);
      assert.equal(staleRes.emotes.length, 3);

      // Complete background refresh with renamed, removed, and replaced emotes.
      resolveRefresh(
        Response.json({
          emotes: [
            { name: "NewName", id: first },
            { name: "ToReplace", id: third },
          ],
        }),
      );
      await new Promise((r) => setTimeout(r, 30));

      const freshRes = await emotesFor({ site: "Twitch", key: "42" });
      assert.equal(freshRes.refreshing, false);
      assert.equal(freshRes.retry, false);
      assert.notEqual(freshRes.revision, staleRes.revision);
      assert.deepEqual(
        freshRes.emotes.map((e) => [e.name, e.id]),
        [
          ["NewName", first],
          ["ToReplace", third],
        ],
      );
    } finally {
      globalThis.fetch = original;
    }
  });
});

Deno.test("7TV serves warm stale catalog when network fails", async () => {
  await withTempCatalogCache(async (dir) => {
    const original = globalThis.fetch;
    const now = Date.now();
    await Deno.writeTextFile(
      `${dir}/global.json`,
      JSON.stringify({
        version: 1,
        key: "global",
        fetchedAt: now - 3600_000,
        freshUntil: now - 1000,
        staleUntil: now + 3600_000,
        emotes: [{ name: "KeepMe", id: first, overlay: false, width: 28 }],
      }),
    );
    await Deno.writeTextFile(
      `${dir}/twitch-77.json`,
      JSON.stringify({
        version: 1,
        key: "Twitch/77",
        fetchedAt: now - 3600_000,
        freshUntil: now - 1000,
        staleUntil: now + 3600_000,
        emotes: [],
      }),
    );
    globalThis.fetch = () => Promise.resolve(new Response(null, { status: 503 }));
    try {
      const res = await emotesFor({ site: "Twitch", key: "77" });
      assert.equal(res.refreshing, true);
      assert.equal(res.retry, false);
      assert.equal(res.emotes[0].name, "KeepMe");
      await new Promise((r) => setTimeout(r, 20));
      const stillCached = await emotesFor({ site: "Twitch", key: "77" });
      assert.equal(stillCached.emotes[0].name, "KeepMe");
    } finally {
      globalThis.fetch = original;
    }
  });
});

Deno.test("7TV recovers cleanly from corrupt/truncated JSON catalog files", async () => {
  await withTempCatalogCache(async (dir) => {
    const original = globalThis.fetch;
    await Deno.writeTextFile(`${dir}/global.json`, "{not valid json");
    await Deno.writeTextFile(
      `${dir}/twitch-88.json`,
      JSON.stringify({ version: 1, key: "WRONG_KEY", emotes: [] }),
    );
    globalThis.fetch = (input) => {
      const url = String(input);
      if (url.endsWith("/emote-sets/global")) {
        return Promise.resolve(
          Response.json({ emotes: [{ name: "Healed", id: first }] }),
        );
      }
      return Promise.resolve(
        Response.json({
          emote_set: { emotes: [{ name: "Ch88", id: second }] },
        }),
      );
    };
    try {
      const res = await emotesFor({ site: "Twitch", key: "88" });
      assert.equal(res.retry, false);
      assert.equal(res.emotes.length, 2);
      assert.ok(catalogCacheStatus().errors >= 2);
    } finally {
      globalThis.fetch = original;
    }
  });
});

Deno.test("7TV strictly isolates catalogs between different Twitch and Kick channels", async () => {
  await withTempCatalogCache(async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (input) => {
      const url = String(input);
      if (url.endsWith("/emote-sets/global")) {
        return Promise.resolve(
          Response.json({ emotes: [{ name: "Shared", id: first }] }),
        );
      }
      if (url.endsWith("/users/twitch/100")) {
        return Promise.resolve(
          Response.json({
            emote_set: { emotes: [{ name: "Shared", id: second }] },
          }),
        );
      }
      if (url.endsWith("/users/twitch/200")) {
        return Promise.resolve(
          Response.json({
            emote_set: { emotes: [{ name: "Shared", id: third }] },
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    try {
      const a = await emotesFor({ site: "Twitch", key: "100" });
      const b = await emotesFor({ site: "Twitch", key: "200" });
      assert.equal(a.emotes[0].id, second);
      assert.equal(b.emotes[0].id, third);
      assert.notEqual(a.revision, b.revision);
    } finally {
      globalThis.fetch = original;
    }
  });
});

Deno.test("7TV respects MPV_EMOTE_CATALOG_CACHE=0 (memory-only mode)", async () => {
  await withTempCatalogCache(async (dir) => {
    const original = globalThis.fetch;
    globalThis.fetch = (input) => {
      const url = String(input);
      if (url.endsWith("/emote-sets/global")) {
        return Promise.resolve(
          Response.json({ emotes: [{ name: "MemOnly", id: first }] }),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    try {
      const res = await emotesFor({ site: "Twitch", key: "55" });
      assert.equal(res.emotes[0].name, "MemOnly");
      const files = [...Deno.readDirSync(dir)];
      assert.equal(files.length, 0);
      assert.equal(catalogCacheStatus().enabled, false);
    } finally {
      globalThis.fetch = original;
    }
  }, false);
});

Deno.test("7TV pruning leaves unrelated JSON in a shared cache directory alone", async () => {
  await withTempCatalogCache(async (dir) => {
    const other = dir + "/settings.json";
    Deno.writeTextFileSync(other, "{}");
    Deno.utimeSync(other, 1, 1);
    for (let i = 0; i < 256; i++) Deno.writeTextFileSync(dir + "/twitch-" + i + ".json", "{}");
    const original = globalThis.fetch;
    try {
      globalThis.fetch = () => Promise.resolve(Response.json({ emotes: [], emote_set: { emotes: [] } }));
      await emotesFor({ site: "Twitch", key: "900" });
      assert.equal(Deno.readTextFileSync(other), "{}");
      assert.equal(catalogCacheStatus().diskEntries, 256);
    } finally {
      globalThis.fetch = original;
    }
  });
});
