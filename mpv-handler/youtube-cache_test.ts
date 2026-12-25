import { validUntil } from "./youtube-cache.ts";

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
