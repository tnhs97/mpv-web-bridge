import {
  appendLogFile,
  buildTileArgs,
  buildHostedMpvArgs,
  buildStreamlinkArgs,
  resolveHostScriptPath,
  createBridgeHandler,
  findOnPath,
  getTwitchChannel,
  isKickLiveUrl,
  redactUrlsInLog,
  RESERVED_TWITCH,
  resolvePort,
  resolveTileCommand,
  sanitizeReferer,
} from "./mpv-bridge.ts";
import { HlsProxy } from "./hls-proxy.ts";
import { buildHostArgs } from "./native-host.ts";

const BASE = "http://127.0.0.1:47832";

function assertEq<T>(actual: T, expected: T, label = "") {
  if (actual !== expected) {
    throw new Error(`${label ? label + ": " : ""}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

Deno.test("getTwitchChannel rejects all reserved paths and accepts live channels", () => {
  for (const reserved of RESERVED_TWITCH) {
    assertEq(getTwitchChannel(`https://www.twitch.tv/${reserved}`), null, `reserved ${reserved}`);
  }
  assertEq(getTwitchChannel("https://www.twitch.tv/following"), null);
  assertEq(getTwitchChannel("https://www.twitch.tv/browse"), null);
  assertEq(getTwitchChannel("https://www.twitch.tv/videos/123456"), null);
  assertEq(getTwitchChannel("https://www.twitch.tv/Shroud"), "shroud");
  assertEq(getTwitchChannel("https://m.twitch.tv/esl_cs?referrer=raid"), "esl_cs");
});

Deno.test("Twitch split uses a separate pipe and passes Chatterino paths intact", () => {
  const id = "yt_separate_abcdef01";
  const exe = "C:\\Program Files\\Chatterino7\\chatterino.exe";
  assertEq(buildHostArgs(47832, id).length, 2);
  const args = buildHostArgs(47832, id, { twitch: { channel: "esl_cs", chatterinoExe: exe } });
  assertEq(JSON.stringify(args), JSON.stringify(["47832", id, "--twitch", "esl_cs", exe]));
  const root = "C:\\My Player";
  const script = resolveHostScriptPath(root + "\\mpv-handler", root);
  const player = buildHostedMpvArgs(123, id, script);
  const sl = buildStreamlinkArgs(root + "\\mpv.exe", player, "https://twitch.tv/esl_cs", {isTwitchLive:true});
  assertEq(sl[3], `--wid=123 --input-ipc-server=mpv-bridge-${id} --script=mpv-handler/host.lua`);
  assertEq(sl[4], "--twitch-low-latency");
  assertEq(sl.at(-1), "best");
});

Deno.test("isKickLiveUrl rejects reserved paths and accepts live channels", () => {
  assertEq(isKickLiveUrl("https://kick.com/browse"), false);
  assertEq(isKickLiveUrl("https://kick.com/categories"), false);
  assertEq(isKickLiveUrl("https://kick.com/following"), false);
  assertEq(isKickLiveUrl("https://kick.com/xqc"), true);
  assertEq(isKickLiveUrl("https://kick.com/xqc?clip=clip_123"), false);
  assertEq(isKickLiveUrl("https://www.kick.com/trainwreckstv/"), true);
});

Deno.test("/yt/seek enforces Origin, body size limit, and active ipcId", async () => {
  let seekCalls = 0;
  const activeYtIpcIds = new Set<string>(["yt_valid123"]);
  const handler = createBridgeHandler({
    port: 47832,
    logLine: () => {},
    activeYtIpcIds,
    seekMpv: () => {
      seekCalls++;
      return Promise.resolve(true);
    },
  });

  // Missing Origin -> 403
  const noOrigin = await handler(
    new Request(`${BASE}/yt/seek`, {
      method: "POST",
      body: JSON.stringify({ ipc: "yt_valid123", seconds: 10 }),
    }),
  );
  assertEq(noOrigin.status, 403, "missing Origin");

  // Foreign Origin -> 403
  const foreignOrigin = await handler(
    new Request(`${BASE}/yt/seek`, {
      method: "POST",
      headers: { Origin: "https://evil.example" },
      body: JSON.stringify({ ipc: "yt_valid123", seconds: 10 }),
    }),
  );
  assertEq(foreignOrigin.status, 403, "foreign Origin");

  // Oversized body -> 413
  const oversized = await handler(
    new Request(`${BASE}/yt/seek`, {
      method: "POST",
      headers: { Origin: BASE },
      body: JSON.stringify({ ipc: "yt_valid123", pad: "x".repeat(1200) }),
    }),
  );
  assertEq(oversized.status, 413, "oversized body");

  // Unknown ipcId -> 404 without calling seekMpv
  const unknownIpc = await handler(
    new Request(`${BASE}/yt/seek`, {
      method: "POST",
      headers: { Origin: BASE },
      body: JSON.stringify({ ipc: "yt_unknown", seconds: 10 }),
    }),
  );
  assertEq(unknownIpc.status, 404, "unknown ipcId");
  assertEq(seekCalls, 0, "seekMpv not called for unknown ipcId");

  // Active ipcId + valid Origin -> 200
  const ok = await handler(
    new Request(`${BASE}/yt/seek`, {
      method: "POST",
      headers: { Origin: BASE },
      body: JSON.stringify({ ipc: "yt_valid123", seconds: 42 }),
    }),
  );
  assertEq(ok.status, 200, "valid seek");
  assertEq((await ok.json()).ok, true);
  assertEq(seekCalls, 1);
});

Deno.test("/yt/comments/api enforces X-MPV-Bridge header and validates inputs", async () => {
  let fetchCalls = 0;
  const handler = createBridgeHandler({
    port: 47832,
    logLine: () => {},
    fetchComments: (videoId) => {
      fetchCalls++;
      return Promise.resolve({ ok: true, videoId, comments: [], source: "innertube" });
    },
  });

  // Missing X-MPV-Bridge -> 403
  const noHeader = await handler(new Request(`${BASE}/yt/comments/api?v=jNQXAC9IVRw`));
  assertEq(noHeader.status, 403, "missing X-MPV-Bridge");

  // Invalid video ID -> 400
  const badVid = await handler(
    new Request(`${BASE}/yt/comments/api?v=bad`, {
      headers: { "X-MPV-Bridge": "1" },
    }),
  );
  assertEq(badVid.status, 400, "invalid video ID");

  // Oversized continuation token -> 400
  const longCont = await handler(
    new Request(`${BASE}/yt/comments/api?v=jNQXAC9IVRw&c=${"a".repeat(5000)}`, {
      headers: { "X-MPV-Bridge": "1" },
    }),
  );
  assertEq(longCont.status, 400, "oversized continuation");
  assertEq(fetchCalls, 0);

  // Valid request -> 200
  const valid = await handler(
    new Request(`${BASE}/yt/comments/api?v=jNQXAC9IVRw`, {
      headers: { "X-MPV-Bridge": "1" },
    }),
  );
  assertEq(valid.status, 200, "valid comments request");
  assertEq(fetchCalls, 1);
});

Deno.test("/health and /play validation behave as expected", async () => {
  const handler = createBridgeHandler({ port: 47832, logLine: () => {} });

  const health = await handler(new Request(`${BASE}/health`));
  assertEq(health.status, 200);
  const status = await health.json();
  assertEq(status.ok, true);
  assertEq(status.pid, Deno.pid);
  const script = await handler(new Request(BASE + "/mpv-forwarder.user.js"));
  assertEq(script.status, 200);
  assertEq((await script.text()).match(/@version\s+(\S+)/)?.[1], status.version);

  const noHeader = await handler(
    new Request(`${BASE}/play`, {
      method: "POST",
      body: JSON.stringify({ url: "https://example.com/video.mp4" }),
    }),
  );
  assertEq(noHeader.status, 403);

  const badUrl = await handler(
    new Request(`${BASE}/play`, {
      method: "POST",
      headers: { "X-MPV-Bridge": "1" },
      body: JSON.stringify({ url: "file:///C:/Windows/win.ini" }),
    }),
  );
  assertEq(badUrl.status, 400);

  const badStart = await handler(
    new Request(`${BASE}/play`, {
      method: "POST",
      headers: { "X-MPV-Bridge": "1" },
      body: JSON.stringify({ url: "https://example.com/video.mp4", startSeconds: -5 }),
    }),
  );
  assertEq(badStart.status, 400);
});

Deno.test("/play deduplicates concurrent identical non-YouTube launches", async () => {
  let releaseProbe!: () => void;
  let probeStarted!: () => void;
  const started = new Promise<void>((r) => {
    probeStarted = r;
  });
  const gate = new Promise<void>((r) => {
    releaseProbe = r;
  });

  const slowFetch: typeof fetch = async () => {
    probeStarted();
    await gate;
    return new Response("not a playlist", { status: 404 });
  };

  const handler = createBridgeHandler({
    port: 47832,
    logLine: () => {},
    hlsProxy: new HlsProxy(BASE, () => {}, slowFetch, 5000),
  });

  const body = JSON.stringify({
    url: "https://cdn.example/stream.m3u8",
    referer: "https://site.example/watch",
  });

  const first = handler(
    new Request(`${BASE}/play`, {
      method: "POST",
      headers: { "X-MPV-Bridge": "1" },
      body,
    }),
  );
  await started;

  const second = await handler(
    new Request(`${BASE}/play`, {
      method: "POST",
      headers: { "X-MPV-Bridge": "1" },
      body,
    }),
  );
  assertEq(second.status, 200);
  const secondJson = await second.json();
  assertEq(secondJson.ok, true);
  assertEq(secondJson.duplicate, true, "second concurrent request should be deduplicated");

  releaseProbe();
  // First request completes probe and hits permission error on Deno.Command (no --allow-run),
  // which cleans up its launch lock cleanly.
  const firstRes = await first;
  assertEq(firstRes.status, 500);
});

Deno.test("buildTileArgs forwards MinMpvStartUtcMs and MinChatStartUtcMs for Streamlink tiling", () => {
  const args = buildTileArgs("C:\\mpv\\tile-windows.ps1", {
    mpvPid: 0,
    chatPid: 1234,
    chatProcName: "chatterino",
    minMpvStartUtcMs: 1700000005000,
    minChatStartUtcMs: 1700000004000,
  });
  assertEq(args.includes("-MinMpvStartUtcMs"), true);
  assertEq(args[args.indexOf("-MinMpvStartUtcMs") + 1], "1700000005000");
  assertEq(args.includes("-MinChatStartUtcMs"), true);
  assertEq(args[args.indexOf("-MinChatStartUtcMs") + 1], "1700000004000");

  const ytArgs = buildTileArgs("C:\\mpv\\tile-windows.ps1", {
    mpvPid: 4567,
    chatPid: 8901,
    chatProcName: "msedge",
    chatTitle: "jNQXAC9IVRw",
  });
  assertEq(ytArgs.includes("-ChatTitle"), true);
  assertEq(ytArgs.includes("-MinMpvStartUtcMs"), false);
  assertEq(ytArgs.includes("-MinChatStartUtcMs"), false);
});

Deno.test("resolveTileCommand prefers native tile-windows.exe and falls back to tile-windows.ps1", () => {
  const opts = {
    mpvPid: 0,
    chatPid: 1234,
    chatProcName: "chatterino",
    minMpvStartUtcMs: 1700000005000,
    minChatStartUtcMs: 1700000004000,
  };
  const nativeCmd = resolveTileCommand("C:\\mpv", opts, (p) => p.endsWith("tile-windows.exe"));
  if (!nativeCmd) throw new Error("expected native command");
  assertEq(nativeCmd.exe, "C:\\mpv\\tile-windows.exe");
  assertEq(nativeCmd.args.includes("--min-mpv-start-ms"), true);
  assertEq(nativeCmd.args[nativeCmd.args.indexOf("--min-mpv-start-ms") + 1], "1700000005000");

  const psCmd = resolveTileCommand("C:\\mpv", opts, (p) => p.endsWith("tile-windows.ps1"));
  if (!psCmd) throw new Error("expected powershell fallback");
  assertEq(psCmd.exe, "powershell.exe");
  assertEq(psCmd.args.includes("-MinMpvStartUtcMs"), true);

  assertEq(resolveTileCommand("C:\\mpv", opts, () => false), null);
});

Deno.test("sanitizeReferer strips CRLF/fragment, redactUrlsInLog hides query tokens, and appendLogFile rotates", () => {
  assertEq(
    sanitizeReferer("https://site.example/watch?a=1#frag\r\nX-Injected: 1"),
    "https://site.example/watch?a=1",
  );
  assertEq(sanitizeReferer("javascript:alert(1)"), "");
  assertEq(sanitizeReferer(""), "");

  const line = "Launching mpv: mpv.exe -- https://cdn.example/video.m3u8?token=secret&sig=123";
  assertEq(
    redactUrlsInLog(line),
    "Launching mpv: mpv.exe -- https://cdn.example/video.m3u8?<redacted>",
  );
  assertEq(redactUrlsInLog(line, true), line);

  const dir = Deno.makeTempDirSync();
  try {
    const logPath = `${dir}\\bridge.log`;
    appendLogFile(logPath, "first line https://cdn.example/a?secret=1", 64);
    appendLogFile(logPath, "second line triggers rotation", 64);
    const rotated = Deno.readTextFileSync(`${logPath}.1`);
    const current = Deno.readTextFileSync(logPath);
    assertEq(rotated.includes("secret=1"), false, "query token must be redacted in rotated log");
    assertEq(rotated.includes("?<redacted>"), true);
    assertEq(current.includes("second line triggers rotation"), true);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("resolvePort validates 1..65535 and falls back to 47832", () => {
  assertEq(resolvePort(undefined), 47832);
  assertEq(resolvePort("49000"), 49000);
  assertEq(resolvePort("0"), 47832);
  assertEq(resolvePort("70000"), 47832);
  assertEq(resolvePort("not-a-port"), 47832);
  assertEq(resolvePort("-5"), 47832);
});

Deno.test("findOnPath resolves executables directly from PATH without spawning where", () => {
  const found = findOnPath(
    ["streamlink.exe", "streamlink.cmd"],
    'C:\\Windows;"C:\\Program Files\\Streamlink\\bin\\";C:\\Tools',
    (p) => p === "C:\\Program Files\\Streamlink\\bin\\streamlink.exe",
  );
  assertEq(found, "C:\\Program Files\\Streamlink\\bin\\streamlink.exe");
  assertEq(findOnPath(["streamlink.exe"], "C:\\Windows", () => false), null);
});

Deno.test("Native sidebar accepts only local non-browser calls or same-origin pages", async () => {
  const handler = createBridgeHandler({
    port: 47832, activeYtIpcIds: new Set(["yt_active"]), logLine: () => {},
  });
  const status = async (headers: Record<string,string>, id = "yt_active", base = BASE) =>
    (await handler(new Request(base + "/yt/current?ipc=" + id, { headers }))).status;
  const native = { "x-mpv-bridge": "1" };
  assertEq(await status(native), 200);
  assertEq(await status({ "sec-fetch-site": "same-origin" }), 200);
  assertEq(await status({}), 404);
  assertEq(await status(native, "unknown"), 404);
  assertEq(await status({ ...native, origin: "https://example.com" }), 404);
  assertEq(await status({ ...native, "sec-fetch-site": "cross-site" }), 404);
  assertEq(await status(native, "yt_active", "http://localhost:47832"), 404);
});

Deno.test("Native replay samples require a valid clock and an established VOD for this player", async () => {
  const handler = createBridgeHandler({
    port: 47832, activeYtIpcIds: new Set(["yt_active"]), logLine: () => {},
  });
  const read = async (time: string, id = "yt_active", headers: Record<string,string> = {"x-mpv-bridge":"1"}) =>
    (await handler(new Request(BASE + `/replay/state?ipc=${id}&vod=123&at=${time}`, {headers}))).status;
  for (const time of ["", "NaN", "-1", "Infinity"]) assertEq(await read(time), 400);
  assertEq(await read("0"), 409);
  assertEq(await read("12.4", "yt_missing"), 404);
  assertEq(await read("12.4", "yt_active", {"x-mpv-bridge":"1", origin: "https://example.com"}), 404);
});

Deno.test("background launches require a compatible host and never fall back to live chat or Edge", async () => {
  const previous = Deno.env.get("MPV_BACKGROUND_BENCH");
  const dir = await Deno.makeTempDir();
  try {
    Deno.env.set("MPV_BACKGROUND_BENCH", "1");
    await Deno.writeTextFile(dir + "/mpv-host.exe", "MPV_BACKGROUND_BENCH");
    const handler = createBridgeHandler({ nativeHostDir: dir, logLine: () => {} });
    const play = (url: string) => handler(new Request(BASE + "/play", {
      method: "POST",
      headers: { "x-mpv-bridge": "1" },
      body: JSON.stringify({ url }),
    }));
    for (const url of ["https://twitch.tv/esl_cs", "https://kick.com/example", "https://example.com/a.mp4"]) {
      assertEq((await play(url)).status, 400, url);
    }
    const result = await play("https://www.twitch.tv/videos/2973002131");
    assertEq(result.status, 500);
    assertEq((await result.json()).error, "Error: Background benchmark requires the native host");
    assertEq(buildHostArgs(123, "yt_test", { background: true })[0], "--background-benchmark-v1");
    assertEq(buildHostArgs(123, "yt_test")[0], "123");
  } finally {
    if (previous === undefined) Deno.env.delete("MPV_BACKGROUND_BENCH");
    else Deno.env.set("MPV_BACKGROUND_BENCH", previous);
    await Deno.remove(dir, { recursive: true });
  }
});
