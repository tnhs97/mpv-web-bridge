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
    Deno.writeTextFileSync(`${cfgDir}\\mpv.conf`, "ytdl-format=bestvideo+bestaudio/best\n");
    const base = expectedOptions(dir);
    check(base?.includes("--format"), true);
    check(base?.includes("bestvideo+bestaudio/best"), true);
    check(base?.includes("--cookies-from-browser"), false);

    Deno.writeTextFileSync(`${cfgDir}\\mpv.local.conf`, "ytdl-raw-options=cookies-from-browser=firefox\n");
    const withCookies = expectedOptions(dir);
    check(withCookies?.includes("--cookies-from-browser"), true);
    check(withCookies?.includes("firefox"), true);

    Deno.writeTextFileSync(`${cfgDir}\\mpv.local.conf`, "ytdl-raw-options=proxy=http://127.0.0.1:8080\n");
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
