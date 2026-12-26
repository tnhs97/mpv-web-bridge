import {
  findMpegTsSyncOffset,
  HlsProxy,
  looksLikeHlsCandidate,
  rewriteMediaPlaylist,
} from "./hls-proxy.ts";

function assertEq<T>(actual: T, expected: T, label = "") {
  if (actual !== expected) {
    throw new Error(`${label ? label + ": " : ""}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function makeTsBuffer(prefixLen: number, packetCount = 4): Uint8Array {
  const buf = new Uint8Array(prefixLen + packetCount * 188);
  // Fill prefix with fake PNG/BMP header bytes (never 0x47)
  buf.fill(0x89, 0, prefixLen);
  for (let i = 0; i < packetCount; i++) {
    buf[prefixLen + i * 188] = 0x47;
  }
  return buf;
}

Deno.test("findMpegTsSyncOffset locates normal and disguised TS sync bytes", () => {
  assertEq(findMpegTsSyncOffset(makeTsBuffer(0)), 0, "normal TS");
  assertEq(findMpegTsSyncOffset(makeTsBuffer(64)), 64, "fake 64-byte header");
  assertEq(findMpegTsSyncOffset(makeTsBuffer(512)), 512, "fake 512-byte header");
  assertEq(findMpegTsSyncOffset(new Uint8Array(100)), -1, "buffer too short");
  const garbage = new Uint8Array(600).fill(0xaa);
  assertEq(findMpegTsSyncOffset(garbage), -1, "non-TS garbage");
});

Deno.test("looksLikeHlsCandidate filters media extensions and native extractor hosts", () => {
  assertEq(looksLikeHlsCandidate("https://cdn.example/master.m3u8", ""), true);
  assertEq(looksLikeHlsCandidate("https://cdn.example/video.mp4", "https://site.example/"), false);
  assertEq(looksLikeHlsCandidate("https://cdn.example/stream", ""), false);
  assertEq(looksLikeHlsCandidate("https://cdn.example/stream", "https://site.example/"), true);

  for (
    const nativeUrl of [
      "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      "https://www.twitch.tv/shroud",
      "https://v.redd.it/abc123",
      "https://fb.watch/xyz789/",
    ]
  ) {
    assertEq(looksLikeHlsCandidate(nativeUrl, "https://site.example/"), false, nativeUrl);
  }
});

Deno.test("rewriteMediaPlaylist rewrites segment URLs and resolves tag URIs", () => {
  const playlist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/k1.bin"',
    "#EXTINF:6.0,",
    "seg0.png",
    "#EXTINF:6.0,",
    "/abs/seg1.jpg?tok=1",
  ].join("\n");

  const segs: string[] = [];
  const out = rewriteMediaPlaylist(
    playlist,
    "https://cdn.example/hls/index.m3u8",
    "abc123",
    0,
    segs,
    "http://127.0.0.1:47832",
  );

  assertEq(segs.length, 2);
  assertEq(segs[0], "https://cdn.example/hls/seg0.png");
  assertEq(segs[1], "https://cdn.example/abs/seg1.jpg?tok=1");
  assertEq(out.includes('URI="https://cdn.example/hls/keys/k1.bin"'), true);
  assertEq(out.includes("http://127.0.0.1:47832/hls/seg?sid=abc123&v=0&i=0"), true);
  assertEq(out.includes("http://127.0.0.1:47832/hls/seg?sid=abc123&v=0&i=1"), true);
});

Deno.test("HlsProxy proxies disguised master playlist and strips fake segment headers", async () => {
  const fakeHeaderLen = 32;
  const disguisedSeg = makeTsBuffer(fakeHeaderLen, 4);
  const masterBody = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=2000000",
    "v0/index.m3u8",
  ].join("\n");
  const mediaBody = [
    "#EXTM3U",
    "#EXTINF:4.0,",
    "chunk0.png",
  ].join("\n");

  const seenHeaders: { url: string; referer: string | null; origin: string | null }[] = [];
  const mockFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const h = new Headers(init?.headers);
    seenHeaders.push({ url, referer: h.get("referer"), origin: h.get("origin") });

    if (url === "https://cdn.example/master.m3u8") {
      return Promise.resolve(new Response(masterBody, { status: 200 }));
    }
    if (url === "https://cdn.example/v0/index.m3u8") {
      return Promise.resolve(new Response(mediaBody, { status: 200 }));
    }
    if (url === "https://cdn.example/v0/chunk0.png") {
      return Promise.resolve(new Response(disguisedSeg.slice(), { status: 200 }));
    }
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };

  const proxy = new HlsProxy("http://127.0.0.1:47832", () => {}, mockFetch);
  const proxiedMasterUrl = await proxy.maybeCreateDisguisedHlsProxy(
    "https://cdn.example/master.m3u8",
    "https://embed.example/watch",
    "TestUA/1.0",
  );
  if (!proxiedMasterUrl) throw new Error("expected disguised HLS proxy URL");
  assertEq(proxiedMasterUrl.startsWith("http://127.0.0.1:47832/hls/master?sid="), true);

  // Fetch proxied master playlist
  const masterRes = await proxy.handleRequest(new URL(proxiedMasterUrl));
  assertEq(masterRes.status, 200);
  const masterOut = await masterRes.text();
  const mediaLine = masterOut.split("\n").find((l) => l.startsWith("http://127.0.0.1:47832/hls/media"));
  if (!mediaLine) throw new Error("expected rewritten media URL in master playlist");

  // Fetch proxied media playlist
  const mediaRes = await proxy.handleRequest(new URL(mediaLine));
  assertEq(mediaRes.status, 200);
  const mediaOut = await mediaRes.text();
  const segLine = mediaOut.split("\n").find((l) => l.startsWith("http://127.0.0.1:47832/hls/seg"));
  if (!segLine) throw new Error("expected rewritten segment URL in media playlist");

  // Fetch proxied segment and verify fake header is stripped
  const segRes = await proxy.handleRequest(new URL(segLine));
  assertEq(segRes.status, 200);
  const stripped = new Uint8Array(await segRes.arrayBuffer());
  assertEq(stripped.length, disguisedSeg.length - fakeHeaderLen, "stripped segment length");
  assertEq(stripped[0], 0x47, "starts with MPEG-TS sync byte");
  assertEq(stripped[188], 0x47, "second packet sync byte");

  // Verify Referer/Origin were forwarded upstream
  assertEq(seenHeaders[0].referer, "https://embed.example/watch");
  assertEq(seenHeaders[0].origin, "https://embed.example");

  // Unknown session returns 404
  const missing = await proxy.handleRequest(new URL("http://127.0.0.1:47832/hls/master?sid=unknown"));
  assertEq(missing.status, 404);
});

Deno.test("maybeCreateDisguisedHlsProxy enforces a single shared probe timeout budget", async () => {
  const stepDelayMs = 45;
  const budgetMs = 100;
  let fetchCount = 0;

  const slowFetch: typeof fetch = (input, init) => {
    fetchCount++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new Promise((resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }
      const timer = setTimeout(() => {
        if (url.endsWith("master.m3u8")) {
          resolve(new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv0.m3u8\n", { status: 200 }));
        } else if (url.endsWith("v0.m3u8")) {
          resolve(new Response("#EXTM3U\n#EXTINF:4.0,\nseg0.png\n", { status: 200 }));
        } else {
          resolve(new Response(makeTsBuffer(32, 4).slice(), { status: 200 }));
        }
      }, stepDelayMs);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  };

  const proxy = new HlsProxy("http://127.0.0.1:47832", () => {}, slowFetch, budgetMs);
  const start = performance.now();
  const result = await proxy.maybeCreateDisguisedHlsProxy(
    "https://cdn.example/master.m3u8",
    "https://embed.example/watch",
    "TestUA/1.0",
  );
  const elapsed = performance.now() - start;

  // 3 * 45ms = 135ms > 100ms shared budget -> must abort and return null instead of 3x budget
  assertEq(result, null, "slow 3-step probe should abort within shared budget");
  assertEq(fetchCount <= 3, true);
  assertEq(elapsed < 220, true, `expected fast abort within shared budget, took ${elapsed.toFixed(1)}ms`);
});

Deno.test("proxies EXT-X-KEY, EXT-X-MAP, and EXT-X-MEDIA URIs with upstream headers", async () => {
  const disguisedSeg = makeTsBuffer(24, 4);
  const keyBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const mapBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

  const masterBody = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="audio/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="aud"',
    "video/v0.m3u8",
  ].join("\n");

  const videoBody = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/k.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:4.0,",
    "seg0.png",
  ].join("\n");

  const audioBody = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="../video/keys/k.bin"',
    "#EXTINF:4.0,",
    "a0.png",
  ].join("\n");

  const gatedFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const h = new Headers(init?.headers);
    // Reject any request missing Referer or Origin (simulating referer-gated CDN)
    if (h.get("referer") !== "https://embed.example/watch" || h.get("origin") !== "https://embed.example") {
      return Promise.resolve(new Response("Forbidden", { status: 403 }));
    }
    if (url === "https://cdn.example/master.m3u8") return Promise.resolve(new Response(masterBody));
    if (url === "https://cdn.example/video/v0.m3u8") return Promise.resolve(new Response(videoBody));
    if (url === "https://cdn.example/audio/en.m3u8") return Promise.resolve(new Response(audioBody));
    if (url === "https://cdn.example/video/keys/k.bin") {
      return Promise.resolve(new Response(keyBytes.slice(), { headers: { "Content-Type": "application/octet-stream" } }));
    }
    if (url === "https://cdn.example/video/init.mp4") {
      return Promise.resolve(new Response(mapBytes.slice(), { headers: { "Content-Type": "video/mp4" } }));
    }
    if (url === "https://cdn.example/video/seg0.png" || url === "https://cdn.example/audio/a0.png") {
      return Promise.resolve(new Response(disguisedSeg.slice()));
    }
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };

  const proxy = new HlsProxy("http://127.0.0.1:47832", () => {}, gatedFetch);
  const masterUrl = await proxy.maybeCreateDisguisedHlsProxy(
    "https://cdn.example/master.m3u8",
    "https://embed.example/watch",
    "TestUA/1.0",
  );
  if (!masterUrl) throw new Error("expected proxy master URL");

  const masterText = await (await proxy.handleRequest(new URL(masterUrl))).text();
  const audioUriMatch = masterText.match(/#EXT-X-MEDIA:.*URI="([^"]+)"/);
  if (!audioUriMatch) throw new Error("expected proxied EXT-X-MEDIA URI");
  assertEq(audioUriMatch[1].startsWith("http://127.0.0.1:47832/hls/media?sid="), true);

  const videoLine = masterText.split("\n").find((l) => l.startsWith("http://127.0.0.1:47832/hls/media?"));
  if (!videoLine) throw new Error("expected proxied video variant URL");
  const videoText = await (await proxy.handleRequest(new URL(videoLine))).text();

  const keyUriMatch = videoText.match(/#EXT-X-KEY:.*URI="([^"]+)"/);
  const mapUriMatch = videoText.match(/#EXT-X-MAP:.*URI="([^"]+)"/);
  if (!keyUriMatch || !mapUriMatch) throw new Error("expected proxied KEY and MAP URIs");
  assertEq(keyUriMatch[1].startsWith("http://127.0.0.1:47832/hls/asset?sid="), true);
  assertEq(mapUriMatch[1].startsWith("http://127.0.0.1:47832/hls/asset?sid="), true);

  // Fetch proxied KEY and MAP through /hls/asset
  const keyRes = await proxy.handleRequest(new URL(keyUriMatch[1]));
  assertEq(keyRes.status, 200);
  assertEq((await keyRes.arrayBuffer()).byteLength, 16);

  const mapRes = await proxy.handleRequest(new URL(mapUriMatch[1]));
  assertEq(mapRes.status, 200);
  assertEq((await mapRes.arrayBuffer()).byteLength, 8);

  // Fetch lazy-loaded EXT-X-MEDIA audio playlist and verify it reuses the deduplicated KEY asset
  const audioRes = await proxy.handleRequest(new URL(audioUriMatch[1]));
  assertEq(audioRes.status, 200);
  const audioText = await audioRes.text();
  const audioKeyMatch = audioText.match(/#EXT-X-KEY:.*URI="([^"]+)"/);
  assertEq(audioKeyMatch?.[1], keyUriMatch[1], "deduplicated KEY asset URI");
});

Deno.test("/hls/seg aborts stalled upstream fetches cleanly after segmentTimeoutMs", async () => {
  const disguisedSeg = makeTsBuffer(24, 4);
  let hangSegments = false;

  const mockFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("index.m3u8")) {
      return Promise.resolve(new Response("#EXTM3U\n#EXTINF:4.0,\nseg0.png\n"));
    }
    if (!hangSegments) {
      return Promise.resolve(new Response(disguisedSeg.slice()));
    }
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  };

  const proxy = new HlsProxy("http://127.0.0.1:47832", () => {}, mockFetch, 5000, 60);
  const mediaUrl = await proxy.maybeCreateDisguisedHlsProxy(
    "https://cdn.example/index.m3u8",
    "https://embed.example/watch",
    "TestUA/1.0",
  );
  if (!mediaUrl) throw new Error("expected media proxy URL");
  const mediaText = await (await proxy.handleRequest(new URL(mediaUrl))).text();
  const segLine = mediaText.split("\n").find((l) => l.startsWith("http://127.0.0.1:47832/hls/seg?"));
  if (!segLine) throw new Error("expected segment URL");

  hangSegments = true;
  const start = performance.now();
  const res = await proxy.handleRequest(new URL(segLine));
  const elapsed = performance.now() - start;

  assertEq(res.status, 502, "hung segment fetch should return 502");
  assertEq(elapsed < 300, true, `expected prompt timeout, took ${elapsed.toFixed(1)}ms`);
});
