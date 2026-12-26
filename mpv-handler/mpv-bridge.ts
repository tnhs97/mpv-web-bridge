// Localhost HTTP bridge for mpv + Streamlink (runs on bundled deno.exe)
// Listens on 127.0.0.1:47832 with GET /health, POST /play, /hls/* proxy, and /yt/* comments

import {
  extractYouTubeVideoId,
  fetchYouTubeComments,
  renderYouTubeCommentsHtml,
  seekMpvViaPipe,
} from "./yt-comments.ts";
import { blinkExecutable, isNonEnglish, translateComment } from "./comment-translation.ts";
import { YoutubeCache } from "./youtube-cache.ts";

const HOST = "127.0.0.1";
const PORT = Number(Deno.env.get("MPV_BRIDGE_PORT") || 47832);
const LOCAL_BASE = `http://${HOST}:${PORT}`;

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

function resolveMpv(): { mpvExe: string; mpvDir: string } {
  for (const dir of [parentDir, grandParentDir]) {
    const candidate = `${dir}\\mpv.exe`;
    if (fileExists(candidate)) {
      return { mpvExe: candidate, mpvDir: dir };
    }
  }
  return { mpvExe: "mpv.exe", mpvDir: parentDir };
}

function logLine(msg: string) {
  try {
    const ts = new Date().toISOString();
    Deno.writeTextFileSync(logFile, `[${ts}] ${msg}\n`, { append: true });
  } catch {
    // Ignore log write failures
  }
}

const { mpvExe, mpvDir } = resolveMpv();
const youtube = new YoutubeCache(mpvDir, scriptDir, PORT);
const launching = new Map<string, symbol>();
const activeYtIpcIds = new Set<string>();
logLine(`Bridge starting on ${HOST}:${PORT} | mpvExe=${mpvExe}`);

const RESERVED_TWITCH = new Set([
  "directory", "following", "browse", "videos", "downloads", "jobs", "p", "u",
  "settings", "subscriptions", "inventory", "wallet", "drops", "search",
  "turbo", "login", "signup", "moderator", "popout", "messages", "friends",
]);

const RESERVED_KICK = new Set([
  "browse", "categories", "following", "search", "settings", "dashboard",
  "terms-of-service", "privacy-policy", "community-guidelines", "dmca-policy",
  "help", "about", "auth", "login", "register", "transactions", "subscriptions", "profile",
]);

function getTwitchChannel(url: string): string | null {
  const m = url.match(/^https?:\/\/(?:www\.|m\.)?twitch\.tv\/([A-Za-z0-9_]+)\/?(?:\?.*)?$/i);
  if (!m) return null;
  const ch = m[1].toLowerCase();
  return RESERVED_TWITCH.has(ch) ? null : ch;
}

function isKickLiveUrl(url: string): boolean {
  const m = url.match(/^https?:\/\/(?:www\.|m\.)?kick\.com\/([A-Za-z0-9_-]+)\/?(?:\?.*)?$/i);
  if (!m) return false;
  return !RESERVED_KICK.has(m[1].toLowerCase());
}

function resolveChatterino(): string | null {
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

function launchChatterino(channel: string): number | null {
  const exe = resolveChatterino();
  if (!exe) return null;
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

function launchYouTubeCommentsWindow(videoId: string, ipcId: string): number | null {
  const edgeExe = resolveEdge();
  if (!edgeExe) return null;
  try {
    const appUrl = `${LOCAL_BASE}/yt/comments?v=${encodeURIComponent(videoId)}&ipc=${encodeURIComponent(ipcId)}`;
    logLine(`Launching YouTube comments panel for ${videoId}`);
    const child = new Deno.Command(edgeExe, {
      args: [`--app=${appUrl}`],
      stdout: "null",
      stderr: "null",
    }).spawn();
    const pid = child.pid;
    child.unref();
    return pid;
  } catch (err) {
    logLine(`YouTube comments window failed: ${String(err)}`);
    return null;
  }
}

function tileSideBySide(mpvPid: number, chatPid: number, chatProcName = "chatterino", chatTitle = "") {
  const tiler = `${scriptDir}\\tile-windows.ps1`;
  if (!fileExists(tiler)) return;
  try {
    const args = [
      "-NoProfile",
      "-ExecutionPolicy", "Bypass",
      "-WindowStyle", "Hidden",
      "-File", tiler,
      "-MpvPid", String(mpvPid),
      "-ChatPid", String(chatPid),
      "-ChatProcName", chatProcName,
    ];
    if (chatTitle) args.push("-ChatTitle", chatTitle);
    const child = new Deno.Command("powershell.exe", {
      args,
      cwd: scriptDir,
      stdout: "null",
      stderr: "null",
    }).spawn();
    child.unref();
  } catch (err) {
    logLine(`Window tiling failed: ${String(err)}`);
  }
}

async function hasStreamlink(): Promise<boolean> {
  try {
    const res = await new Deno.Command("where", {
      args: ["streamlink"],
      stdout: "null",
      stderr: "null",
    }).output();
    return res.success;
  } catch {
    return false;
  }
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// =========================================================================
// Disguised HLS Proxy (strips fake BMP/PNG/GIF/JPEG headers before 0x47 TS)
// =========================================================================

interface HlsSession {
  id: string;
  createdAt: number;
  referer: string;
  ua: string;
  masterText?: string;
  variants: string[]; // variant media playlist URLs
  segmentsByVariant: Map<number, string[]>;
  cachedMediaText: Map<number, string>;
}

const HLS_SESSIONS = new Map<string, HlsSession>();
const HLS_SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_HLS_SESSIONS = 20;
const TS_PROBE_LIMIT = 2048;

function pruneHlsSessions() {
  const now = Date.now();
  for (const [id, s] of HLS_SESSIONS) {
    if (now - s.createdAt > HLS_SESSION_TTL_MS) {
      HLS_SESSIONS.delete(id);
    }
  }
  while (HLS_SESSIONS.size > MAX_HLS_SESSIONS) {
    const oldestKey = HLS_SESSIONS.keys().next().value;
    if (!oldestKey) break;
    HLS_SESSIONS.delete(oldestKey);
  }
}

function extractOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function buildUpstreamHeaders(referer: string, ua: string, extra?: Record<string, string>): Headers {
  const h = new Headers(extra);
  if (referer) {
    h.set("Referer", referer);
    const origin = extractOrigin(referer);
    if (origin) h.set("Origin", origin);
  }
  if (ua) h.set("User-Agent", ua);
  h.set("Accept-Language", "en-US,en;q=0.9");
  return h;
}

/**
 * Locate the start of MPEG-TS packets (sync byte 0x47 at +0, +188, +376).
 * Returns 0 for normal TS, >0 when a fake image/garbage header is prepended,
 * or -1 if not recognized as MPEG-TS.
 */
function findMpegTsSyncOffset(buf: Uint8Array): number {
  const maxStart = Math.min(TS_PROBE_LIMIT, buf.length - 377);
  for (let i = 0; i <= maxStart; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
      return i;
    }
  }
  return -1;
}

function concatChunks(chunks: Uint8Array[], totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function resolveAbsUrl(base: string, rel: string): string {
  try {
    return new URL(rel, base).href;
  } catch {
    return rel;
  }
}

function rewriteTagUris(line: string, baseUrl: string): string {
  return line.replace(/URI="([^"]+)"/gi, (_m, uri) => `URI="${resolveAbsUrl(baseUrl, uri)}"`);
}

function looksLikeHlsCandidate(url: string, referer: string): boolean {
  if (/\.m3u8?(?:$|[?#])/i.test(url)) return true;
  if (/\.(?:mp4|webm|mkv|mov|avi|mpd|flv|ts)(?:$|[?#])/i.test(url)) return false;
  if (!referer) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (/(?:^|\.)(?:youtube\.com|youtu\.be|twitch\.tv|kick\.com|vimeo\.com|reddit\.com|v\.redd\.it|x\.com|twitter\.com|bilibili\.com|nicovideo\.jp|dailymotion\.com|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|soundcloud\.com|rumble\.com|odysee\.com)$/.test(host)) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

async function fetchTextQuick(url: string, referer: string, ua: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: buildUpstreamHeaders(referer, ua),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const text = await res.text();
    return text.trimStart().startsWith("#EXTM3U") ? text : null;
  } catch {
    return null;
  }
}

async function probeSegmentHeaderOffset(segUrl: string, referer: string, ua: string): Promise<number> {
  try {
    const res = await fetch(segUrl, {
      headers: buildUpstreamHeaders(referer, ua, { Range: "bytes=0-4095" }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      return -1;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const targetBytes = TS_PROBE_LIMIT + 512;
    try {
      while (total < targetBytes) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          chunks.push(value);
          total += value.length;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (total < 377) return -1;
    return findMpegTsSyncOffset(concatChunks(chunks, total));
  } catch {
    return -1;
  }
}

function firstNonCommentLine(playlist: string): string | null {
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (line && !line.startsWith("#")) return line;
  }
  return null;
}

function rewriteMediaPlaylist(
  playlist: string,
  playlistUrl: string,
  sid: string,
  variantIdx: number,
  segmentsOut: string[],
): string {
  const outLines: string[] = [];
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      outLines.push("");
      continue;
    }
    if (line.startsWith("#")) {
      outLines.push(rewriteTagUris(line, playlistUrl));
      continue;
    }
    const absUrl = resolveAbsUrl(playlistUrl, line);
    const segIdx = segmentsOut.length;
    segmentsOut.push(absUrl);
    outLines.push(`${LOCAL_BASE}/hls/seg?sid=${sid}&v=${variantIdx}&i=${segIdx}`);
  }
  return outLines.join("\n");
}

async function maybeCreateDisguisedHlsProxy(
  url: string,
  referer: string,
  ua: string,
): Promise<string | null> {
  if (!looksLikeHlsCandidate(url, referer)) return null;

  const text = await fetchTextQuick(url, referer, ua);
  if (!text) return null;

  const isMaster = /#EXT-X-STREAM-INF/i.test(text);

  if (isMaster) {
    const variants: string[] = [];
    const lines = text.split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (line && !line.startsWith("#")) {
        variants.push(resolveAbsUrl(url, line));
      }
    }
    if (variants.length === 0) return null;

    const firstMediaText = await fetchTextQuick(variants[0], referer, ua);
    if (!firstMediaText) return null;

    const firstSegRel = firstNonCommentLine(firstMediaText);
    if (!firstSegRel) return null;

    const firstSegUrl = resolveAbsUrl(variants[0], firstSegRel);
    const offset = await probeSegmentHeaderOffset(firstSegUrl, referer, ua);
    if (offset <= 0) return null;

    pruneHlsSessions();
    const sid = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    let vCounter = 0;
    const rewrittenMaster = lines
      .map((raw) => {
        const line = raw.trim();
        if (!line) return "";
        if (line.startsWith("#")) return rewriteTagUris(line, url);
        const idx = vCounter++;
        return `${LOCAL_BASE}/hls/media?sid=${sid}&v=${idx}`;
      })
      .join("\n");

    const session: HlsSession = {
      id: sid,
      createdAt: Date.now(),
      referer,
      ua,
      masterText: rewrittenMaster,
      variants,
      segmentsByVariant: new Map(),
      cachedMediaText: new Map(),
    };

    const segs0: string[] = [];
    session.cachedMediaText.set(0, rewriteMediaPlaylist(firstMediaText, variants[0], sid, 0, segs0));
    session.segmentsByVariant.set(0, segs0);
    HLS_SESSIONS.set(sid, session);

    logLine(`Disguised HLS detected (fake ${offset}-byte header, master playlist) -> proxying via sid=${sid}`);
    return `${LOCAL_BASE}/hls/master?sid=${sid}`;
  }

  // Media playlist
  const firstSegRel = firstNonCommentLine(text);
  if (!firstSegRel) return null;

  const firstSegUrl = resolveAbsUrl(url, firstSegRel);
  const offset = await probeSegmentHeaderOffset(firstSegUrl, referer, ua);
  if (offset <= 0) return null;

  pruneHlsSessions();
  const sid = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const segs: string[] = [];
  const rewritten = rewriteMediaPlaylist(text, url, sid, 0, segs);

  const session: HlsSession = {
    id: sid,
    createdAt: Date.now(),
    referer,
    ua,
    variants: [url],
    segmentsByVariant: new Map([[0, segs]]),
    cachedMediaText: new Map([[0, rewritten]]),
  };
  HLS_SESSIONS.set(sid, session);

  logLine(`Disguised HLS detected (fake ${offset}-byte header, ${segs.length} segments) -> proxying via sid=${sid}`);
  return `${LOCAL_BASE}/hls/media?sid=${sid}&v=0`;
}

async function handleHlsProxy(reqUrl: URL): Promise<Response> {
  const sid = reqUrl.searchParams.get("sid") || "";
  const session = HLS_SESSIONS.get(sid);
  if (!session) return new Response("Session not found", { status: 404 });

  if (reqUrl.pathname === "/hls/master") {
    if (!session.masterText) return new Response("Not a master playlist", { status: 404 });
    return new Response(session.masterText, {
      status: 200,
      headers: { "Content-Type": "application/vnd.apple.mpegurl" },
    });
  }

  if (reqUrl.pathname === "/hls/media") {
    const vIdx = Number(reqUrl.searchParams.get("v") ?? "-1");
    if (!Number.isInteger(vIdx) || vIdx < 0 || vIdx >= session.variants.length) {
      return new Response("Invalid variant", { status: 400 });
    }
    let body = session.cachedMediaText.get(vIdx);
    if (!body) {
      const variantUrl = session.variants[vIdx];
      const rawText = await fetchTextQuick(variantUrl, session.referer, session.ua);
      if (!rawText) return new Response("Failed to fetch variant playlist", { status: 502 });
      const segs: string[] = [];
      body = rewriteMediaPlaylist(rawText, variantUrl, session.id, vIdx, segs);
      session.segmentsByVariant.set(vIdx, segs);
      session.cachedMediaText.set(vIdx, body);
    }
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/vnd.apple.mpegurl" },
    });
  }

  if (reqUrl.pathname === "/hls/seg") {
    const vIdx = Number(reqUrl.searchParams.get("v") ?? "-1");
    const segIdx = Number(reqUrl.searchParams.get("i") ?? "-1");
    const segs = session.segmentsByVariant.get(vIdx);
    if (!segs || !Number.isInteger(segIdx) || segIdx < 0 || segIdx >= segs.length) {
      return new Response("Invalid segment", { status: 400 });
    }
    const segUrl = segs[segIdx];
    try {
      const upstream = await fetch(segUrl, {
        headers: buildUpstreamHeaders(session.referer, session.ua),
      });
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();
        return new Response("Upstream segment error", { status: upstream.status || 502 });
      }

      const reader = upstream.body.getReader();
      let headerStripped = false;
      const probeChunks: Uint8Array[] = [];
      let probeBytes = 0;
      const minProbe = TS_PROBE_LIMIT + 377;

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            if (!headerStripped) {
              while (probeBytes < minProbe) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value && value.length > 0) {
                  probeChunks.push(value);
                  probeBytes += value.length;
                }
              }
              headerStripped = true;
              if (probeBytes === 0) {
                controller.close();
                return;
              }
              const merged = concatChunks(probeChunks, probeBytes);
              probeChunks.length = 0;
              const offset = findMpegTsSyncOffset(merged);
              controller.enqueue(offset > 0 ? merged.subarray(offset) : merged);
              return;
            }

            const { value, done } = await reader.read();
            if (done) {
              controller.close();
              return;
            }
            if (value && value.length > 0) {
              controller.enqueue(value);
            }
          } catch (err) {
            controller.error(err);
          }
        },
        cancel() {
          reader.cancel().catch(() => {});
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "video/mp2t" },
      });
    } catch {
      return new Response("Segment fetch failed", { status: 502 });
    }
  }

  return new Response("Not found", { status: 404 });
}

// =========================================================================
// HTTP Server
// =========================================================================

Deno.serve({ hostname: HOST, port: PORT }, async (req: Request) => {
  const reqUrl = new URL(req.url);
  const { pathname } = reqUrl;

  if (req.method === "GET" && pathname === "/health") {
    return jsonResponse({ ok: true, mpv: mpvExe, exists: fileExists(mpvExe), youtube: youtube.status() });
  }

  // Allow upgrading the userscript locally, including before a GitHub release.
  if (req.method === "GET" && pathname === "/mpv-forwarder.user.js") {
    const path = parentDir + "\\userscript\\mpv-forwarder.user.js";
    if (!fileExists(path)) return new Response("Userscript missing", { status: 404 });
    return new Response(await Deno.readTextFile(path), {
      headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store",
        "Cross-Origin-Resource-Policy": "same-origin" },
    });
  }

  if (req.method === "GET" && pathname.startsWith("/hls/")) {
    return handleHlsProxy(reqUrl);
  }

  if (req.method === "POST" && pathname === "/yt/claim") {
    return youtube.claim(req);
  }

  if (req.method === "POST" && pathname === "/yt/prefetch") {
    const bytes = Number(req.headers.get("content-length"));
    if (req.headers.get("x-mpv-bridge") !== "1" || !bytes || bytes > 256)
      return new Response(null, {status:403});
    const data = await req.json().catch(() => null);
    const id = data?.videoId;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(id))
      return new Response(null, {status:400});
    youtube.prefetch(id, data.hover === true);
    return new Response(null, {status:204});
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
    const result = await fetchYouTubeComments(v, mpvDir, c, sort);
    if (blinkExecutable()) {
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
    if (req.headers.get("origin") !== LOCAL_BASE || reqUrl.origin !== LOCAL_BASE) {
      return jsonResponse({ ok: false }, 403);
    }
    const size = Number(req.headers.get("content-length"));
    if (!size || size > 65536) return jsonResponse({ ok: false }, 413);
    const body = await req.json().catch(() => null);
    if (typeof body?.text !== "string" || !body.text.trim()) return jsonResponse({ ok: false }, 400);
    const exe = blinkExecutable();
    if (!exe) return jsonResponse({ ok: false }, 503);
    try {
      return jsonResponse({ ok: true, translation: await translateComment(exe, body.text) });
    } catch {
      return jsonResponse({ ok: false }, 502);
    }
  }

  if (req.method === "POST" && pathname === "/yt/seek") {
    if (req.headers.get("origin") !== LOCAL_BASE || reqUrl.origin !== LOCAL_BASE) {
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
      const ok = await seekMpvViaPipe(ipcId, Number(body.seconds));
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

    let payload: { url?: string; referer?: string; ua?: string; startSeconds?: number };
    try {
      payload = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
    }

    const url = typeof payload.url === "string" ? payload.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) {
      return jsonResponse({ ok: false, error: "Invalid URL" }, 400);
    }
    const { startSeconds } = payload;
    if (startSeconds !== undefined &&
        (!Number.isFinite(startSeconds) || startSeconds < 0 || startSeconds > Number.MAX_SAFE_INTEGER)) {
      return jsonResponse({ ok: false, error: "Invalid playback position" }, 400);
    }

    // Strip URL #fragment from Referer (browsers never send fragments in HTTP Referer)
    const referer =
      typeof payload.referer === "string" && /^https?:\/\//i.test(payload.referer.trim())
        ? payload.referer.trim().replace(/#.*$/, "")
        : "";
    const ua =
      typeof payload.ua === "string" ? payload.ua.replace(/[\r\n]/g, "").trim() : "";

    try {
      const twitchChannel = getTwitchChannel(url);
      const isTwitchLive = twitchChannel !== null;
      const isKickLive = !isTwitchLive && isKickLiveUrl(url);
      const ytVideoId = !isTwitchLive && !isKickLive ? extractYouTubeVideoId(url) : null;
      const launch = Symbol();
      if (ytVideoId) {
        if (launching.has(ytVideoId)) return jsonResponse({ok:true, duplicate:true});
        launching.set(ytVideoId, launch);
      }
      const youtubeArgs: string[] = [];
      const env = ytVideoId ? youtube.launch(ytVideoId, url, youtubeArgs) : undefined;

      const chatPid = twitchChannel ? launchChatterino(twitchChannel) : null;
      const ytIpcId = ytVideoId ? `yt_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}` : null;
      const ytWinPid = ytVideoId && ytIpcId ? launchYouTubeCommentsWindow(ytVideoId, ytIpcId) : null;

      const sidePanelLaunched = chatPid !== null || ytWinPid !== null;
      const playerBaseArgs = sidePanelLaunched
        ? ["--ontop", "--script-opts=bring-to-front=yes", "--auto-window-resize=no"]
        : ["--ontop", "--script-opts=bring-to-front=yes"];

      if ((isTwitchLive || isKickLive) && (await hasStreamlink())) {
        const slArgs = ["--player", mpvExe, "--player-args", playerBaseArgs.join(" ")];
        if (isTwitchLive) slArgs.push("--twitch-low-latency");
        slArgs.push(url, "best");
        logLine(`Launching streamlink for ${url}`);
        const child = new Deno.Command("streamlink", {
          args: slArgs,
          cwd: mpvDir,
          stdout: "null",
          stderr: "null",
        }).spawn();
        child.unref();
        if (chatPid !== null) tileSideBySide(0, chatPid, "chatterino", "");
        return jsonResponse({ ok: true, launcher: "streamlink", chat: chatPid !== null });
      }

      const proxiedUrl = await maybeCreateDisguisedHlsProxy(url, referer, ua);
      const targetUrl = proxiedUrl || url;

      const args: string[] = [...playerBaseArgs, ...youtubeArgs];
      if (startSeconds !== undefined && !isTwitchLive && !isKickLive) {
        args.push(`--start=${startSeconds.toFixed(3)}`, "--no-resume-playback");
      }
      if (ytIpcId) {
        args.push(`--input-ipc-server=\\\\.\\pipe\\mpv-bridge-${ytIpcId}`);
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
      args.push("--", targetUrl);

      logLine(`Launching mpv: ${mpvExe} ${args.join(" ")}`);
      const child = new Deno.Command(mpvExe, {
        args,
        env,
        cwd: mpvDir,
        stdout: "null",
        stderr: "null",
      }).spawn();
      const mpvPid = child.pid;
      if (ytIpcId) activeYtIpcIds.add(ytIpcId);
      if (ytVideoId || ytIpcId) {
        const unlock = () => {
          if (ytVideoId && launching.get(ytVideoId) === launch) launching.delete(ytVideoId);
        };
        const timer = ytVideoId ? setTimeout(unlock, 12000) : null;
        child.status.then(() => {
          if (timer !== null) clearTimeout(timer);
          unlock();
          if (ytIpcId) activeYtIpcIds.delete(ytIpcId);
        });
      }
      child.unref();
      if (chatPid !== null) {
        tileSideBySide(mpvPid, chatPid, "chatterino", "");
      } else if (ytWinPid !== null && ytVideoId) {
        tileSideBySide(mpvPid, ytWinPid, "msedge", ytVideoId);
      }
      return jsonResponse({
        ok: true,
        launcher: proxiedUrl ? "mpv-hls-proxy" : "mpv",
        mpv: mpvExe,
        chat: chatPid !== null,
        comments: ytWinPid !== null,
      });
    } catch (err) {
      const id = extractYouTubeVideoId(url);
      if (id) launching.delete(id);
      logLine(`Launch failed: ${String(err)}`);
      return jsonResponse({ ok: false, error: String(err) }, 500);
    }
  }

  return jsonResponse({ ok: false, error: "Not found" }, 404);
});
