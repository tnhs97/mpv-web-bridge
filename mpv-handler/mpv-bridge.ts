// Localhost HTTP bridge for mpv + Streamlink (runs on bundled deno.exe)
// Listens on 127.0.0.1:47832 with GET /health, POST /play, /hls/* proxy, and /yt/* comments

import {
  extractYouTubeVideoId,
  fetchYouTubeComments,
  renderYouTubeCommentsHtml,
  seekMpvViaPipe,
} from "./yt-comments.ts";
import { blinkExecutable, isNonEnglish, translateComment } from "./comment-translation.ts";
import { PlaybackQueues, queueUrls } from "./playback.ts";
import { companion, Replay, vodSource } from "./replay.ts";
import { catalogCacheStatus, emotesFor } from "./seventv.ts";
import { YoutubeCache } from "./youtube-cache.ts";
import { type NativeHost, openHost } from "./native-host.ts";
import { extractOrigin, HlsProxy } from "./hls-proxy.ts";

const HOST = "127.0.0.1";
const BRIDGE_VERSION = "2.9.3";
const DEFAULT_PORT = 47832;

export function resolvePort(raw: string | undefined = Deno.env.get("MPV_BRIDGE_PORT")): number {
  if (!raw) return DEFAULT_PORT;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_PORT;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

const scriptUrl = new URL(import.meta.url);
const scriptDir = decodeURIComponent(scriptUrl.pathname)
  .replace(/^\/([A-Za-z]:)/, "$1")
  .replace(/\/[^/]+$/, "")
  .replace(/\//g, "\\");
const parentDir = scriptDir.replace(/\\[^\\]+$/, "");
const grandParentDir = parentDir.replace(/\\[^\\]+$/, "");
const logFile = `${scriptDir}\\bridge.log`;

function fileExists(p: string): boolean {
  try {
    return Deno.statSync(p).isFile;
  } catch {
    return false;
  }
}

// Deno retains the launch path when mpv-handler is a Windows junction.
// Keep that path for portable binaries, but serve the checkout's own script.
export function resolveUserscript(dir = scriptDir) {
  const sibling = (root: string) => root.replace(/\\[^\\]+$/, "") + "\\userscript\\mpv-forwarder.user.js";
  const checkout = sibling(Deno.realPathSync(dir));
  return fileExists(checkout) ? checkout : sibling(dir);
}

function resolveMpv(): { mpvExe: string; mpvDir: string } {
  for (const dir of [parentDir, grandParentDir]) {
    const candidate = `${dir}\\mpv.exe`;
    if (fileExists(candidate)) {
      return { mpvExe: candidate, mpvDir: dir };
    }
  }
  return { mpvExe: "mpv.exe", mpvDir: parentDir };
}

const MAX_LOG_BYTES = 512 * 1024;

export function sanitizeReferer(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/[\r\n]/g, "").trim();
  if (!/^https?:\/\//i.test(cleaned)) return "";
  try {
    const u = new URL(cleaned);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.hash = "";
    return u.href;
  } catch {
    return "";
  }
}

export function redactUrlsInLog(msg: string, debug = false): string {
  if (debug) return msg;
  return msg.replace(/https?:\/\/[^\s"']+/gi, (raw) => {
    try {
      const u = new URL(raw);
      return u.search ? `${u.origin}${u.pathname}?<redacted>` : raw;
    } catch {
      return raw;
    }
  });
}

export function appendLogFile(
  filePath: string,
  msg: string,
  maxBytes = MAX_LOG_BYTES,
  debug = false,
) {
  try {
    try {
      const stat = Deno.statSync(filePath);
      if (stat.isFile && stat.size >= maxBytes) {
        try {
          Deno.renameSync(filePath, `${filePath}.1`);
        } catch {
          Deno.writeTextFileSync(filePath, "");
        }
      }
    } catch {
      // File does not exist yet
    }
    const ts = new Date().toISOString();
    Deno.writeTextFileSync(filePath, `[${ts}] ${redactUrlsInLog(msg, debug)}\n`, { append: true });
  } catch {
    // Ignore log write failures
  }
}

function defaultLogLine(msg: string) {
  const debug = Deno.env.get("MPV_BRIDGE_DEBUG_LOG") === "1";
  appendLogFile(logFile, msg, MAX_LOG_BYTES, debug);
}

export const RESERVED_TWITCH = new Set([
  "directory", "following", "browse", "videos", "downloads", "jobs", "p", "u",
  "settings", "subscriptions", "inventory", "wallet", "drops", "search",
  "turbo", "login", "signup", "moderator", "popout", "messages", "friends",
]);

export const RESERVED_KICK = new Set([
  "browse", "categories", "following", "search", "settings", "dashboard",
  "terms-of-service", "privacy-policy", "community-guidelines", "dmca-policy",
  "help", "about", "auth", "login", "register", "transactions", "subscriptions", "profile",
]);

export function getTwitchChannel(url: string): string | null {
  const m = url.match(/^https?:\/\/(?:www\.|m\.)?twitch\.tv\/([A-Za-z0-9_]+)\/?(?:\?.*)?$/i);
  if (!m) return null;
  const ch = m[1].toLowerCase();
  return RESERVED_TWITCH.has(ch) ? null : ch;
}

export function isKickLiveUrl(url: string): boolean {
  if (/^clip_[\w-]+$/.test(URL.parse(url)?.searchParams.get("clip") || "")) return false;
  const m = url.match(/^https?:\/\/(?:www\.|m\.)?kick\.com\/([A-Za-z0-9_-]+)\/?(?:\?.*)?$/i);
  if (!m) return false;
  return !RESERVED_KICK.has(m[1].toLowerCase());
}

function resolveChatterino(mpvDir: string): string | null {
  const localAppData = Deno.env.get("LOCALAPPDATA") || "";
  const candidates = [
    `${mpvDir}\\chatterino\\chatterino.exe`,
    "C:\\Program Files\\Chatterino\\chatterino.exe",
    "C:\\Program Files\\Chatterino7\\chatterino.exe",
    ...(localAppData ? [`${localAppData}\\Programs\\Chatterino\\chatterino.exe`] : []),
  ];
  for (const p of candidates) {
    if (fileExists(p)) return p;
  }
  return null;
}

function launchChatterino(
  exe: string,
  channel: string,
  logLine: (msg: string) => void,
): number | null {
  try {
    const exeDir = exe.replace(/\\[^\\]+$/, "");
    logLine(`Launching Chatterino for #${channel}: ${exe} -c ${channel}`);
    const child = new Deno.Command(exe, {
      args: ["-c", channel],
      cwd: exeDir,
      stdout: "null",
      stderr: "null",
    }).spawn();
    const pid = child.pid;
    child.unref();
    return pid;
  } catch (err) {
    logLine(`Chatterino launch failed: ${String(err)}`);
    return null;
  }
}

function resolveEdge(): string | null {
  const localAppData = Deno.env.get("LOCALAPPDATA") || "";
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ...(localAppData ? [`${localAppData}\\Microsoft\\Edge\\Application\\msedge.exe`] : []),
  ];
  for (const p of candidates) {
    if (fileExists(p)) return p;
  }
  return null;
}

function launchPanel(
  localBase: string,
  videoId: string | null,
  ipcId: string,
  logLine: (msg: string) => void,
): number | null {
  const edgeExe = resolveEdge();
  if (!edgeExe) return null;
  try {
    const appUrl = videoId ? `${localBase}/yt/comments?v=${encodeURIComponent(videoId)}&ipc=${encodeURIComponent(ipcId)}`
      : `${localBase}/replay?ipc=${encodeURIComponent(ipcId)}`;
    logLine(videoId ? "Launching YouTube comments" : "Launching VOD chat replay");
    const child = new Deno.Command(edgeExe, {
      args: [`--app=${appUrl}`],
      stdout: "null",
      stderr: "null",
    }).spawn();
    const pid = child.pid;
    child.unref();
    return pid;
  } catch (err) {
    logLine(`Companion window failed: ${String(err)}`);
    return null;
  }
}

export interface TileOptions {
  mpvPid: number;
  chatPid: number;
  chatProcName?: string;
  chatTitle?: string;
  minMpvStartUtcMs?: number;
  minChatStartUtcMs?: number;
}

export function buildTileArgs(tilerPath: string, opts: TileOptions): string[] {
  const args = [
    "-NoProfile",
    "-ExecutionPolicy", "Bypass",
    "-WindowStyle", "Hidden",
    "-File", tilerPath,
    "-MpvPid", String(opts.mpvPid),
    "-ChatPid", String(opts.chatPid),
    "-ChatProcName", opts.chatProcName ?? "chatterino",
  ];
  if (opts.chatTitle) args.push("-ChatTitle", opts.chatTitle);
  if (opts.minMpvStartUtcMs && opts.minMpvStartUtcMs > 0) {
    args.push("-MinMpvStartUtcMs", String(opts.minMpvStartUtcMs));
  }
  if (opts.minChatStartUtcMs && opts.minChatStartUtcMs > 0) {
    args.push("-MinChatStartUtcMs", String(opts.minChatStartUtcMs));
  }
  return args;
}

export function buildNativeTileArgs(opts: TileOptions): string[] {
  const args = [
    "--mpv-pid", String(opts.mpvPid),
    "--chat-pid", String(opts.chatPid),
    "--chat-proc", opts.chatProcName ?? "chatterino",
  ];
  if (opts.chatTitle) args.push("--chat-title", opts.chatTitle);
  if (opts.minMpvStartUtcMs && opts.minMpvStartUtcMs > 0) {
    args.push("--min-mpv-start-ms", String(opts.minMpvStartUtcMs));
  }
  if (opts.minChatStartUtcMs && opts.minChatStartUtcMs > 0) {
    args.push("--min-chat-start-ms", String(opts.minChatStartUtcMs));
  }
  return args;
}

export function resolveTileCommand(
  dir: string,
  opts: TileOptions,
  existsFn: (p: string) => boolean = fileExists,
): { exe: string; args: string[] } | null {
  const nativeTiler = `${dir}\\tile-windows.exe`;
  if (existsFn(nativeTiler)) {
    return { exe: nativeTiler, args: buildNativeTileArgs(opts) };
  }
  const psTiler = `${dir}\\tile-windows.ps1`;
  if (existsFn(psTiler)) {
    return { exe: "powershell.exe", args: buildTileArgs(psTiler, opts) };
  }
  return null;
}

function tileSideBySide(
  opts: TileOptions,
  logLine: (msg: string) => void = defaultLogLine,
) {
  const cmd = resolveTileCommand(scriptDir, opts);
  if (!cmd) return;
  try {
    const child = new Deno.Command(cmd.exe, {
      args: cmd.args,
      cwd: scriptDir,
      stdout: "null",
      stderr: "null",
    }).spawn();
    child.unref();
  } catch (err) {
    logLine(`Window tiling failed: ${String(err)}`);
  }
}

export function findOnPath(
  exeNames: string[],
  pathEnv: string = Deno.env.get("PATH") || Deno.env.get("Path") || "",
  existsFn: (p: string) => boolean = fileExists,
): string | null {
  for (const rawDir of pathEnv.split(";")) {
    const dir = rawDir.trim().replace(/^"|"$/g, "").replace(/[\\/]+$/, "");
    if (!dir) continue;
    for (const name of exeNames) {
      const candidate = `${dir}\\${name}`;
      if (existsFn(candidate)) return candidate;
    }
  }
  return null;
}

function hasStreamlink(): boolean {
  return findOnPath(["streamlink.exe", "streamlink.cmd", "streamlink.bat"]) !== null;
}

export function resolveHostScriptPath(dir: string, mpvDir: string): string {
  const normalize = (p: string) =>
    p.replace(/\\/g, "/").replace(/(?!^)\/+/g, "/").replace(/\/+$/, "");
  const script = normalize(dir);
  const base = normalize(mpvDir);
  const full = `${script}/host.lua`;
  if (!base) return full;
  if (script.toLowerCase() === base.toLowerCase()) return "host.lua";
  const prefix = `${base.toLowerCase()}/`;
  if (script.toLowerCase().startsWith(prefix)) {
    return `${script.slice(base.length + 1)}/host.lua`;
  }
  return full;
}

export function buildHostedMpvArgs(
  wid: number,
  ipcId: string,
  hostScriptPath: string,
): string[] {
  return [
    `--wid=${wid}`,
    // mpv supplies the Windows pipe prefix. Keep backslashes out of Streamlink shlex.
    `--input-ipc-server=mpv-bridge-${ipcId}`,
    `--script=${hostScriptPath}`,
  ];
}

export function quoteStreamlinkPlayerArg(arg: string): string {
  const escaped = arg.replaceAll("{", "{{").replaceAll("}", "}}");
  if (escaped.length > 0 && /^[A-Za-z0-9_@%+=:,./-]+$/.test(escaped)) {
    return escaped;
  }
  return `'${escaped.replaceAll("'", "'\\''")}'`;
}

export function formatStreamlinkPlayerArgs(args: string[]): string {
  return args.map(quoteStreamlinkPlayerArg).join(" ");
}

export interface StreamlinkArgsOptions {
  isTwitchLive?: boolean;
  audioOnly?: boolean;
}

export function buildStreamlinkArgs(
  mpvExe: string,
  playerArgs: string[],
  url: string,
  options: StreamlinkArgsOptions = {},
): string[] {
  const args = ["--player", mpvExe, "--player-args", formatStreamlinkPlayerArgs(playerArgs)];
  if (options.isTwitchLive) args.push("--twitch-low-latency");
  args.push(url, options.audioOnly ? "audio_only,audio,best" : "best");
  return args;
}

function makeIpcId(queueTarget: boolean): string {
  return `yt_${queueTarget ? "" : "separate_"}${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export interface BridgeOptions {
  nativeHostDir?: string;
  port?: number;
  mpvExe?: string;
  mpvDir?: string;
  logLine?: (msg: string) => void;
  activeYtIpcIds?: Set<string>;
  reconnect?: string;
  hlsProxy?: HlsProxy;
  seekMpv?: typeof seekMpvViaPipe;
  fetchComments?: typeof fetchYouTubeComments;
}

export function createBridgeHandler(options: BridgeOptions = {}) {
  const background = Deno.env.get("MPV_BACKGROUND_BENCH") === "1";
  const port = options.port ?? resolvePort();
  const localBase = `http://${HOST}:${port}`;
  const resolved = resolveMpv();
  const mpvExe = options.mpvExe ?? resolved.mpvExe;
  const mpvDir = options.mpvDir ?? resolved.mpvDir;
  const logLine = options.logLine ?? defaultLogLine;
  const youtube = new YoutubeCache(mpvDir, scriptDir, port);
  const hlsProxy = options.hlsProxy ?? new HlsProxy(localBase, logLine);
  const queues = new PlaybackQueues();
  const queued = new Set<string>();
  const replays = new Map<string, Replay>();
  const players = new Map<string, { pid: number; panel: boolean }>();
  const launching = new Map<string, symbol>();
  const activeYtIpcIds = options.activeYtIpcIds ?? new Set<string>();
  function forgetPlayer(id: string) {
    activeYtIpcIds.delete(id);
    queues.remove(id);
    queued.delete(id);
    replays.delete(id);
    players.delete(id);
  }
  // Only the launcher supplies this list. Verify each pipe's owner before reuse.
  const reconnect = Promise.all((background ? "" : options.reconnect || "").split(",").map(async pair => {
    const match = /^(yt_[a-f0-9]{8}):(\d+)$/.exec(pair);
    if (!match) return;
    const id = match[1];
    activeYtIpcIds.add(id);
    queued.add(id);
    await queues.restore(id, Number(match[2]), () => forgetPlayer(id));
    if (activeYtIpcIds.has(id)) logLine("Reconnected mpv queue after restart");
  }));
  const seekMpv = options.seekMpv ?? seekMpvViaPipe;
  const fetchComments = options.fetchComments ?? fetchYouTubeComments;

  return async (req: Request): Promise<Response> => {
    const reqUrl = new URL(req.url);
    const { pathname } = reqUrl;

    if (req.method === "GET" && pathname === "/health") {
      return jsonResponse({
        ok: true,
        version: BRIDGE_VERSION,
        pid: Deno.pid,
        mpv: mpvExe,
        exists: fileExists(mpvExe),
        youtube: youtube.status(),
        emoteCatalogCache: catalogCacheStatus(),
      });
    }

    // Allow upgrading the userscript locally, including before a GitHub release.
    if (req.method === "GET" && pathname === "/mpv-forwarder.user.js") {
      const path = resolveUserscript();
      if (!fileExists(path)) return new Response("Userscript missing", { status: 404 });
      return new Response(await Deno.readTextFile(path), {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-store",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    }

    if (req.method === "GET" && pathname.startsWith("/hls/")) {
      return hlsProxy.handleRequest(reqUrl);
    }

    if (req.method === "POST" && pathname === "/yt/claim") {
      return youtube.claim(req);
    }

    if (req.method === "POST" && pathname === "/yt/prefetch") {
      const bytes = Number(req.headers.get("content-length"));
      if (req.headers.get("x-mpv-bridge") !== "1" || !bytes || bytes > 256) {
        return new Response(null, { status: 403 });
      }
      const data = await req.json().catch(() => null);
      const id = data?.videoId;
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
        return new Response(null, { status: 400 });
      }
      youtube.prefetch(id, data.hover === true);
      return new Response(null, { status: 204 });
    }

    if (req.method === "GET" && pathname === "/yt/comments") {
      const v = reqUrl.searchParams.get("v") || "";
      const ipc = reqUrl.searchParams.get("ipc") || "";
      if (!/^[A-Za-z0-9_-]{11}$/.test(v)) {
        return new Response("Invalid video ID", { status: 400 });
      }
      return new Response(renderYouTubeCommentsHtml(v, ipc), {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (req.method === "GET" && pathname === "/yt/comments/api") {
      if (req.headers.get("x-mpv-bridge") !== "1") {
        return jsonResponse({ ok: false, error: "Forbidden" }, 403);
      }
      const v = reqUrl.searchParams.get("v") || "";
      const c = reqUrl.searchParams.get("c") || undefined;
      if (!/^[A-Za-z0-9_-]{11}$/.test(v)) {
        return jsonResponse({ ok: false, error: "Invalid video ID" }, 400);
      }
      if (c && c.length > 4096) {
        return jsonResponse({ ok: false, error: "Continuation token too long" }, 400);
      }
      const sort = reqUrl.searchParams.get("sort") === "new" ? "new" : "top";
      const result = await fetchComments(v, mpvDir, c, sort);
      if (blinkExecutable(mpvDir)) {
        try {
          for (const comment of result.comments) {
            comment.canTranslate = await isNonEnglish(comment.text);
          }
        } catch (err) {
          logLine(`Comment language detection failed: ${err}`);
        }
      }
      return jsonResponse(result as unknown as Record<string, unknown>, result.ok ? 200 : 502);
    }

    if (req.method === "POST" && pathname === "/yt/comments/translate") {
      if (req.headers.get("origin") !== localBase || reqUrl.origin !== localBase) {
        return jsonResponse({ ok: false }, 403);
      }
      const size = Number(req.headers.get("content-length"));
      if (!size || size > 65536) return jsonResponse({ ok: false }, 413);
      const body = await req.json().catch(() => null);
      if (typeof body?.text !== "string" || !body.text.trim()) return jsonResponse({ ok: false }, 400);
      const exe = blinkExecutable(mpvDir);
      if (!exe) return jsonResponse({ ok: false }, 503);
      try {
        return jsonResponse({ ok: true, translation: await translateComment(exe, body.text) });
      } catch {
        return jsonResponse({ ok: false }, 502);
      }
    }

    if (req.method === "GET" && pathname === "/replay") {
      const id = reqUrl.searchParams.get("ipc") || "";
      if (!activeYtIpcIds.has(id) || reqUrl.origin !== localBase) return new Response(null, {status:404});
      return new Response(await Deno.readTextFile(new URL("./replay.html", import.meta.url)), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https://cdn.7tv.app https://files.kick.com https://static-cdn.jtvnw.net; connect-src 'self'; frame-ancestors 'none'" },
      });
    }

    if (req.method === "GET" && ["/yt/current", "/replay/state", "/replay/emotes"].includes(pathname)) {
      const id = reqUrl.searchParams.get("ipc") || "";
      const native = !req.headers.has("origin") && !req.headers.has("sec-fetch-site") && req.headers.get("x-mpv-bridge") === "1";
      if (reqUrl.origin !== localBase || (!native && req.headers.get("sec-fetch-site") !== "same-origin") || !activeYtIpcIds.has(id)) {
        return jsonResponse({ ok: false }, 404);
      }
      if (pathname === "/replay/emotes") {
        const replay = replays.get(id);
        if (!replay || replay.vod.id !== reqUrl.searchParams.get("vod")) return jsonResponse({}, 404);
        return jsonResponse(await emotesFor(replay.channel));
      }
      if (pathname === "/yt/current") {
        if (!queued.has(id)) return jsonResponse({videoId:null});
        const path = await queues.currentPath(id).catch(() => "");
        return jsonResponse({ ...companion(path), following: Boolean(path) });
      }
      // Only the native host has an event-driven clock. Bind each timestamp
      // to a VOD identified earlier through this player's own pipe.
      if (native && reqUrl.searchParams.has("at")) {
        const time = Number(reqUrl.searchParams.get("at"));
        const replay = replays.get(id);
        if (!Number.isFinite(time) || time < 0 || !reqUrl.searchParams.get("at")) {
          return jsonResponse({}, 400);
        }
        if (!replay || replay.vod.id !== reqUrl.searchParams.get("vod")) {
          return jsonResponse({}, 409);
        }
        return jsonResponse(await replay.snapshot(time));
      }
      const clock = await queues.clock(id).catch(() => null);
      if (!clock) return jsonResponse({}, 503);
      const { videoId, vod } = companion(clock.path);
      if (!vod) {
        replays.delete(id);
        return jsonResponse({ videoId });
      }
      let replay = replays.get(id);
      if (!replay || replay.vod.id !== vod.id) {
        replay = new Replay(vod, logLine);
        replays.set(id, replay);
      }
      return jsonResponse(await replay.snapshot(clock.time));
    }

    if (req.method === "POST" && pathname === "/yt/seek") {
      if (req.headers.get("origin") !== localBase || reqUrl.origin !== localBase) {
        return jsonResponse({ ok: false }, 403);
      }
      const contentLength = req.headers.get("content-length");
      if (contentLength !== null) {
        const size = Number(contentLength);
        if (!Number.isFinite(size) || size <= 0 || size > 1024) {
          return jsonResponse({ ok: false }, 413);
        }
      }
      try {
        const raw = await req.text();
        if (!raw || raw.length > 1024) {
          return jsonResponse({ ok: false }, 413);
        }
        const body = JSON.parse(raw) as { ipc?: string; seconds?: number };
        const ipcId = typeof body?.ipc === "string" ? body.ipc : "";
        if (!ipcId || !activeYtIpcIds.has(ipcId)) {
          return jsonResponse({ ok: false }, 404);
        }
        const ok = await seekMpv(ipcId, Number(body.seconds));
        return jsonResponse({ ok });
      } catch {
        return jsonResponse({ ok: false }, 400);
      }
    }

    // No Access-Control-Allow-Origin header: regular websites are blocked by CORS,
    // while Tampermonkey/Violentmonkey GM_xmlhttpRequest bypasses CORS cleanly.
    if (req.method === "POST" && pathname === "/play") {
      if (req.headers.get("x-mpv-bridge") !== "1") {
        return jsonResponse({ ok: false, error: "Forbidden" }, 403);
      }

      let payload: { action?: string; quality?: string; items?: string[]; url?: string; referer?: string; ua?: string; startSeconds?: number };
      try {
        payload = await req.json();
      } catch {
        return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
      }

      if (!payload || typeof payload !== "object") return jsonResponse({ ok: false, error: "Invalid request" }, 400);
      const url = typeof payload.url === "string" ? payload.url.trim() : "";
      if (!/^https?:\/\//i.test(url)) {
        return jsonResponse({ ok: false, error: "Invalid URL" }, 400);
      }
      const { startSeconds, action = "play", quality = "default" } = payload;
      const audioOnly = quality === "audio";
      if ((!audioOnly && quality !== "default" && quality !== "best") || !["play", "new", "append"].includes(action)) {
        return jsonResponse({ ok: false, error: "Invalid playback option" }, 400);
      }
      const batch = payload.items !== undefined || action === "append";
      const items = batch && (payload.items === undefined || Array.isArray(payload.items))
        ? queueUrls([url, ...(payload.items ?? [])]) : null;
      if (batch && (!items || quality !== "default" || startSeconds !== undefined)) {
        return jsonResponse({ ok: false, error: "Queue accepts up to 50 supported video or clip links" }, 400);
      }
      if (
        startSeconds !== undefined &&
        (!Number.isFinite(startSeconds) || startSeconds < 0 || startSeconds > Number.MAX_SAFE_INTEGER)
      ) {
        return jsonResponse({ ok: false, error: "Invalid playback position" }, 400);
      }

      // Strip CRLF and URL #fragment from Referer (browsers never send fragments in HTTP Referer)
      const referer = sanitizeReferer(payload.referer);
      const ua =
        typeof payload.ua === "string" ? payload.ua.replace(/[\r\n]/g, "").trim() : "";

      let launchKey = "";
      const launch = Symbol();
      const unlockLaunch = () => {
        if (launchKey && launching.get(launchKey) === launch) launching.delete(launchKey);
      };
      let activeHost: NativeHost | null = null;
      let cacheToken: string | undefined;
      try {
        const twitchChannel = getTwitchChannel(url);
        const isTwitchLive = twitchChannel !== null;
        const isKickLive = !isTwitchLive && isKickLiveUrl(url);
        const ytVideoId = !isTwitchLive && !isKickLive ? extractYouTubeVideoId(url) : null;
        if (background && (isTwitchLive || isKickLive || audioOnly ||
          !(items ?? [url]).every(item => extractYouTubeVideoId(item) || vodSource(item)))) {
          return jsonResponse({ ok: false, error: "Background benchmarks require hosted video or replay" }, 400);
        }
        if (action === "append" && items) {
          await reconnect;
          const pending = queues.append(items);
          if (pending) {
            queued.add(pending.id);
            try {
              const count = await pending.done;
              const player = players.get(pending.id);
              if (!background && player && !player.panel && items.some(vodSource)) {
                const panel = launchPanel(localBase, null, pending.id, logLine);
                if (panel) {
                  player.panel = true;
                  tileSideBySide({mpvPid: player.pid, chatPid: panel, chatProcName: "msedge", chatTitle: pending.id}, logLine);
                }
              }
              logLine(`Queue append confirmed: added ${items.length}, playlist count ${count}`);
              return jsonResponse({ ok: true, appended: items.length, count });
            } catch (err) {
              logLine(`Queue append failed: ${err instanceof Error ? err.message : "IPC error"}`);
              return jsonResponse({ ok: false, error: "Could not confirm append. Check the mpv playlist before retrying." }, 409);
            }
          }
        }
        launchKey = action === "new" || batch ? crypto.randomUUID()
          : JSON.stringify([ytVideoId || url, audioOnly]);
        if (launching.has(launchKey)) return jsonResponse({ ok: true, duplicate: true });
        launching.set(launchKey, launch);
        const launchCooldownMs = ytVideoId ? 12000 : 6000;
        const youtubeArgs: string[] = [];
        const chatterinoExe = twitchChannel ? resolveChatterino(mpvDir) : null;
        const liveIpcId = twitchChannel && twitchChannel.length <= 25 && chatterinoExe && !audioOnly ? makeIpcId(false) : null;
        const liveHost = liveIpcId && twitchChannel && chatterinoExe
          ? await openHost(scriptDir, port, liveIpcId, logLine, {
            twitch: { channel: twitchChannel, chatterinoExe },
          })
          : null;
        activeHost = liveHost;
        const chatLaunchUtcMs = twitchChannel && chatterinoExe && !liveHost ? Date.now() : 0;
        const chatPid = twitchChannel && chatterinoExe && !liveHost
          ? launchChatterino(chatterinoExe, twitchChannel, logLine)
          : null;
        // Keep the existing pipe prefix so the launcher can reconnect across upgrades.
        const queueTarget = batch || (action !== "new" && Boolean(queueUrls([url])));
        const env = ytVideoId || queueTarget
          ? youtube.launch(ytVideoId, items?.[0] ?? url, youtubeArgs, audioOnly ? "bestaudio/best" : undefined, queueTarget)
          : undefined;
        cacheToken = env?.MPV_YT_TICKET;
        const replayPanel = (items ?? [url]).some(vodSource);
        const ytIpcId = ytVideoId || queueTarget || replayPanel ? makeIpcId(queueTarget) : null;
        const sidePanelLaunched = Boolean(liveHost) || chatPid !== null || Boolean(ytVideoId || replayPanel);
        const playerBaseArgs = background
          ? ["--no-ontop", "--focus-on=never", "--no-fullscreen", "--mute=yes", "--script-opts=bring-to-front=no"]
          : ["--ontop", "--script-opts=bring-to-front=yes"];
        if (sidePanelLaunched) playerBaseArgs.push("--auto-window-resize=no");
        const hostScript = resolveHostScriptPath(scriptDir, mpvDir);

        if ((isTwitchLive || isKickLive) && hasStreamlink()) {
          const slPlayerArgs = [...playerBaseArgs];
          if (audioOnly) slPlayerArgs.push("--vid=no");
          if (liveHost && liveIpcId) {
            slPlayerArgs.push(...buildHostedMpvArgs(liveHost.wid, liveIpcId, hostScript));
          }
          const slArgs = buildStreamlinkArgs(mpvExe, slPlayerArgs, url, {
            isTwitchLive,
            audioOnly,
          });
          logLine(`Launching streamlink for ${url}${liveHost ? ` (hosted ${liveIpcId})` : ""}`);
          const streamlinkLaunchUtcMs = Date.now();
          const child = new Deno.Command("streamlink", {
            args: slArgs,
            cwd: mpvDir,
            stdout: "null",
            stderr: "null",
          }).spawn();
          const timer = setTimeout(unlockLaunch, launchCooldownMs);
          const onExit = () => {
            clearTimeout(timer);
            unlockLaunch();
            liveHost?.close();
          };
          child.status.then(onExit, onExit);
          child.unref();
          if (chatPid !== null) {
            tileSideBySide(
              {
                mpvPid: 0,
                chatPid,
                chatProcName: "chatterino",
                minMpvStartUtcMs: streamlinkLaunchUtcMs,
                minChatStartUtcMs: chatLaunchUtcMs,
              },
              logLine,
            );
          }
          return jsonResponse({
            ok: true,
            launcher: "streamlink",
            chat: Boolean(liveHost) || chatPid !== null,
          });
        }

        const proxiedUrl = ytVideoId || items ? null : await hlsProxy.maybeCreateDisguisedHlsProxy(url, referer, ua);
        const targetUrl = proxiedUrl || url;

        const args: string[] = [...playerBaseArgs, ...youtubeArgs];
        const directIpcId = ytIpcId ?? (liveHost ? liveIpcId : null);
        const panelHost = ytIpcId && (ytVideoId || replayPanel || items?.some(extractYouTubeVideoId)) && !audioOnly
          ? await openHost(options.nativeHostDir ?? scriptDir, port, ytIpcId, logLine, { background }) : null;
        const host = liveHost ?? panelHost;
        activeHost = host;
        if (background && (!panelHost || !directIpcId)) {
          throw new Error("Background benchmark requires the native host");
        }
        if (directIpcId && !host) {
          args.push(`--input-ipc-server=\\\\.\\pipe\\mpv-bridge-${directIpcId}`);
        }
        if (!proxiedUrl) {
          if (referer) {
            args.push(`--referrer=${referer}`);
            const origin = extractOrigin(referer);
            if (origin) args.push(`--http-header-fields-append=Origin: ${origin}`);
            args.push("--http-header-fields-append=Accept-Language: en-US,en;q=0.9");
          }
          if (ua) args.push(`--user-agent=${ua}`);
        }
        // Keep audio-only and handoff settings local to the first entry.
        const firstOptions: string[] = [];
        if (audioOnly) firstOptions.push("--vid=no", "--ytdl-format=bestaudio/best");
        if (startSeconds !== undefined && !isTwitchLive && !isKickLive) {
          firstOptions.push(`--start=${startSeconds.toFixed(3)}`, "--no-resume-playback");
        }
        if (firstOptions.length) {
          args.push("--{", ...firstOptions, targetUrl, "--}");
        } else {
          args.push("--", ...(items ?? [targetUrl]));
        }

        // Hold the last frame for reading. Intermediate queue entries still advance.
        if (panelHost || ytVideoId || replayPanel) args.unshift("--keep-open=yes");
        if (host && directIpcId) {
          args.unshift(...buildHostedMpvArgs(host.wid, directIpcId, hostScript));
        }
        logLine(`Launching mpv: ${mpvExe} ${args.join(" ")}`);
        const child = new Deno.Command(mpvExe, {
          args,
          env,
          cwd: mpvDir,
          stdout: "null",
          stderr: "null",
        }).spawn();
        const mpvPid = child.pid;
        const ytWinPid = !background && !panelHost && (ytVideoId || replayPanel) && ytIpcId
          ? launchPanel(localBase, ytVideoId, ytIpcId, logLine) : null;
        if (ytIpcId) {
          activeYtIpcIds.add(ytIpcId);
          queues.add(ytIpcId, queueTarget);
          if (env?.MPV_YT_QUEUE) {
            const token = env.MPV_YT_TICKET;
            queues.watch(ytIpcId, next => youtube.predict(token, next));
          }
          players.set(ytIpcId, {pid:mpvPid, panel:Boolean(panelHost) || ytWinPid !== null});
          if (items && items.length > 1) queued.add(ytIpcId);
        }
        const timer = setTimeout(unlockLaunch, launchCooldownMs);
        const onExit = () => {
          clearTimeout(timer);
          unlockLaunch();
          if (ytIpcId) forgetPlayer(ytIpcId);
          if (cacheToken) youtube.forget(cacheToken);
          liveHost?.close();
        };
        child.status.then(onExit, onExit);
        child.unref();
        if (chatPid !== null) {
          tileSideBySide(
            {
              mpvPid,
              chatPid,
              chatProcName: "chatterino",
              minChatStartUtcMs: chatLaunchUtcMs,
            },
            logLine,
          );
        } else if (ytWinPid !== null && ytIpcId) {
          tileSideBySide(
            {
              mpvPid,
              chatPid: ytWinPid,
              chatProcName: "msedge",
              chatTitle: ytVideoId || ytIpcId,
            },
            logLine,
          );
        }
        return jsonResponse({
          ok: true,
          launcher: proxiedUrl ? "mpv-hls-proxy" : "mpv",
          mpv: mpvExe,
          chat: Boolean(liveHost) || chatPid !== null,
          comments: (Boolean(panelHost) || ytWinPid !== null) && Boolean(ytVideoId),
          replay: (Boolean(panelHost) || ytWinPid !== null) && !ytVideoId,
        });
      } catch (err) {
        if (cacheToken) youtube.forget(cacheToken);
        activeHost?.close();
        unlockLaunch();
        logLine(`Launch failed: ${String(err)}`);
        return jsonResponse({ ok: false, error: String(err) }, 500);
      }
    }

    return jsonResponse({ ok: false, error: "Not found" }, 404);
  };
}

export function startBridge(options: BridgeOptions = {}) {
  const port = options.port ?? resolvePort();
  const { mpvExe, mpvDir } = resolveMpv();
  const logLine = options.logLine ?? defaultLogLine;
  const ytStatus = new YoutubeCache(options.mpvDir ?? mpvDir, scriptDir, port).status();
  const ytNote = ytStatus.cache ? `ytCache=on(${ytStatus.prefetch})` : `ytCache=off(${ytStatus.reason ?? "unknown"})`;
  logLine(`Bridge starting on ${HOST}:${port} | mpvExe=${options.mpvExe ?? mpvExe} | ${ytNote}`);
  const handler = createBridgeHandler({ ...options, port, logLine });
  return Deno.serve({ hostname: HOST, port }, handler);
}

if (import.meta.main) {
  const reconnect = Deno.env.get("MPV_BRIDGE_RECONNECT");
  Deno.env.delete("MPV_BRIDGE_RECONNECT");
  startBridge({ reconnect });
}
