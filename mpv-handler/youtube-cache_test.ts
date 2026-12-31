import { expectedOptions, validUntil, YoutubeCache } from "./youtube-cache.ts";

const start = 1_800_000_000_000;
const video = {
  id: "jNQXAC9IVRw",
  live_status: "not_live",
  url: "https://example.org/v",
};
function check(value: unknown, expected: unknown) {
  if (value !== expected) throw new Error(`expected ${expected}, got ${value}`);
}

Deno.test("cache lifetime respects both signed tracks and safety margin", () => {
  check(validUntil(video, start), start + 90000);
  const requested_formats = [{ url: video.url + "?expire=1800000900" }, {
    url: video.url + "?expire=1800000080",
  }];
  check(validUntil({ ...video, requested_formats }, start), start + 20000);
  check(
    validUntil({ ...video, url: video.url + "?expire=1799999999" }, start) <=
      start,
    true,
  );
});

Deno.test("live, upcoming, missing and malformed streams cannot be cached", () => {
  for (const status of ["is_live", "is_upcoming", "post_live", undefined]) {
    check(validUntil({ ...video, live_status: status }, start), 0);
  }
  check(validUntil({ ...video, is_live: true }, start), 0);
  check(validUntil({ ...video, url: undefined }, start), 0);
  check(validUntil({ ...video, requested_formats: [] }, start), 0);
  check(validUntil({ ...video, url: "not a URL" }, start), 0);
});

Deno.test("expectedOptions parses mpv.conf + simple cookies override and rejects unsupported raw options", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const cfgDir = `${dir}\\portable_config`;
    Deno.mkdirSync(cfgDir);
    Deno.writeTextFileSync(
      `${cfgDir}\\mpv.conf`,
      "ytdl-format=bestvideo+bestaudio/best\n",
    );
    const base = expectedOptions(dir);
    check(base?.includes("--format"), true);
    check(base?.includes("bestvideo+bestaudio/best"), true);
    check(base?.includes("--cookies-from-browser"), false);

    Deno.writeTextFileSync(
      `${cfgDir}\\mpv.local.conf`,
      "ytdl-raw-options=cookies-from-browser=firefox\n",
    );
    const withCookies = expectedOptions(dir);
    check(withCookies?.includes("--cookies-from-browser"), true);
    check(withCookies?.includes("firefox"), true);

    Deno.writeTextFileSync(
      `${cfgDir}\\mpv.local.conf`,
      "ytdl-raw-options=proxy=http://127.0.0.1:8080\n",
    );
    check(expectedOptions(dir), null);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("YoutubeCache.status reports disablement reason when inactive", () => {
  const dir = Deno.makeTempDirSync();
  const scripts = Deno.makeTempDirSync();
  try {
    const missingYtDlp = new YoutubeCache(dir, scripts, 47832).status();
    check(missingYtDlp.cache, false);
    check(missingYtDlp.reason, "yt-dlp-missing");

    Deno.writeTextFileSync(`${dir}\\yt-dlp.exe`, "");
    const missingAdapter = new YoutubeCache(dir, scripts, 47832).status();
    check(missingAdapter.cache, false);
    check(missingAdapter.reason, "adapter-missing");
  } finally {
    Deno.removeSync(dir, { recursive: true });
    Deno.removeSync(scripts, { recursive: true });
  }
});

class TestCache extends YoutubeCache {
  extracted: string[] = [];
  reusable = true;
  protected override extract(id: string) {
    this.extracted.push(id);
    return Promise.resolve({
      data: new TextEncoder().encode(id),
      until: Date.now() + 60000,
      reusable: this.reusable,
    });
  }
}

async function withQueue(
  test: (cache: TestCache, options: string[]) => Promise<void>,
) {
  const dir = Deno.makeTempDirSync();
  const old = ["MPV_YT_CACHE", "MPV_YT_PREFETCH"].map((k) =>
    [k, Deno.env.get(k)] as const
  );
  try {
    for (const [key] of old) Deno.env.delete(key);
    for (
      const file of ["yt-dlp.exe", "youtube-cache.exe", "youtube-retry.lua"]
    ) {
      Deno.writeTextFileSync(dir + "\\" + file, "");
    }
    Deno.mkdirSync(dir + "\\portable_config");
    Deno.writeTextFileSync(
      dir + "\\portable_config\\mpv.conf",
      "ytdl-format=bestvideo+bestaudio/best\n",
    );
    await test(new TestCache(dir, dir, 47832), expectedOptions(dir)!);
  } finally {
    for (const [k, v] of old) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
    Deno.removeSync(dir, { recursive: true });
  }
}
function request(token: string, url: string, options: string[]) {
  const body = [...options, url].join("\0");
  return new Request("http://127.0.0.1:47832/yt/claim", {
    method: "POST",
    headers: { "x-mpv-ticket": token, "content-length": String(body.length) },
    body,
  });
}
const watch = "https://www.youtube.com/watch?v=" + video.id;

Deno.test("next item works without a launch ticket, scoped to one player, format and claim", () =>
  withQueue(async (cache, opts) => {
    const token = cache.launch(
      null,
      "https://www.twitch.tv/videos/123",
      [],
      undefined,
      true,
    )!.MPV_YT_TICKET;
    const other = cache.launch(
      null,
      "https://www.twitch.tv/videos/123",
      [],
      undefined,
      true,
    )!.MPV_YT_TICKET;
    cache.predict(token, watch);
    check((await cache.claim(request(other, watch, opts))).status, 204);
    check(
      (await cache.claim(request(token, watch, [...opts, "--changed"]))).status,
      204,
    );
    check(
      (await cache.claim(request(token, watch + "&t=5", opts))).status,
      204,
    );
    const success = await cache.claim(request(token, watch, opts));
    check(success.status, 200);
    check(await success.text(), video.id);
    check((await cache.claim(request(token, watch, opts))).status, 204);
    check(cache.extracted.length, 1);
    cache.forget(token);
    cache.forget(other);
    check((await cache.claim(request(token, watch, opts))).status, 403);
  }));

Deno.test("queue invalidation, privacy and speculation preferences", () =>
  withQueue(async (cache, opts) => {
    for (const setting of ["0", "hover"]) {
      Deno.env.set("MPV_YT_PREFETCH", setting);
      const args: string[] = [];
      check(
        cache.launch(
          null,
          "https://www.twitch.tv/videos/123",
          args,
          undefined,
          true,
        ),
        undefined,
      );
      check(args.length, 0);
    }
    Deno.env.delete("MPV_YT_PREFETCH");
    const token = cache.launch(
      null,
      "https://www.twitch.tv/videos/123",
      [],
      undefined,
      true,
    )!.MPV_YT_TICKET;
    for (
      const url of [
        watch + "&t=10",
        "https://www.twitch.tv/videos/123",
        "https://example.com/?v=" + video.id,
      ]
    ) {
      cache.predict(token, url);
    }
    check(cache.extracted.length, 0);
    cache.reusable = false;
    cache.predict(token, watch);
    check((await cache.claim(request(token, watch, opts))).status, 204);
    cache.predict(token, watch.replace(video.id, "M7lc1UVf-VE"));
    cache.predict(token, "");
    check((await cache.claim(request(token, watch, opts))).status, 204);
    cache.forget(token);
  }));

Deno.test("replacing a prediction immediately revokes the old claim", () =>
  withQueue(async (cache, opts) => {
    const token = cache.launch(video.id, watch + "&t=5", [], undefined, true)!
      .MPV_YT_TICKET;
    check(cache.extracted.length, 0);
    cache.predict(token, watch);
    cache.predict(token, watch.replace(video.id, "M7lc1UVf-VE"));
    check((await cache.claim(request(token, watch, opts))).status, 204);
    // Returning to a still-valid public result can reuse its existing job.
    cache.predict(token, watch);
    check((await cache.claim(request(token, watch, opts))).status, 200);
    check(cache.extracted.length, 1);
    check((await cache.claim(request(token, watch, opts))).status, 204);
    cache.forget(token);
  }));
