// Disguised HLS Proxy (strips fake BMP/PNG/GIF/JPEG headers before 0x47 TS)

export interface HlsSession {
  id: string;
  createdAt: number;
  referer: string;
  ua: string;
  masterText?: string;
  variants: string[]; // variant & EXT-X-MEDIA playlist URLs
  assets: string[]; // EXT-X-KEY / EXT-X-MAP upstream URLs
  segmentsByVariant: Map<number, string[]>;
  cachedMediaText: Map<number, string>;
}

export const HLS_SESSION_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_HLS_SESSIONS = 20;
export const TS_PROBE_LIMIT = 2048;
export const HLS_PROBE_BUDGET_MS = 5000;
export const HLS_SEGMENT_TIMEOUT_MS = 15_000;

export function extractOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

export function buildUpstreamHeaders(
  referer: string,
  ua: string,
  extra?: Record<string, string>,
): Headers {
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
export function findMpegTsSyncOffset(buf: Uint8Array): number {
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

export function resolveAbsUrl(base: string, rel: string): string {
  try {
    return new URL(rel, base).href;
  } catch {
    return rel;
  }
}

export interface TagRewriteContext {
  localBase: string;
  sid: string;
  assetsOut?: string[];
  variantsOut?: string[];
}

function indexOrPush(list: string[], value: string): number {
  const existing = list.indexOf(value);
  if (existing >= 0) return existing;
  list.push(value);
  return list.length - 1;
}

export function rewriteTagUris(
  line: string,
  baseUrl: string,
  ctx?: TagRewriteContext,
): string {
  const isAssetTag = Boolean(ctx?.assetsOut) && /^#EXT-X-(?:KEY|MAP)\b/i.test(line);
  const isMediaTag = Boolean(ctx?.variantsOut) && /^#EXT-X-MEDIA\b/i.test(line);
  return line.replace(/URI="([^"]+)"/gi, (_m, uri) => {
    const abs = resolveAbsUrl(baseUrl, uri);
    if (isAssetTag && ctx?.assetsOut) {
      const k = indexOrPush(ctx.assetsOut, abs);
      return `URI="${ctx.localBase}/hls/asset?sid=${ctx.sid}&k=${k}"`;
    }
    if (isMediaTag && ctx?.variantsOut) {
      const v = indexOrPush(ctx.variantsOut, abs);
      return `URI="${ctx.localBase}/hls/media?sid=${ctx.sid}&v=${v}"`;
    }
    return `URI="${abs}"`;
  });
}

export function looksLikeHlsCandidate(url: string, referer: string): boolean {
  if (/\.m3u8?(?:$|[?#])/i.test(url)) return true;
  if (/\.(?:mp4|webm|mkv|mov|avi|mpd|flv|ts)(?:$|[?#])/i.test(url)) return false;
  if (!referer) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (
      /(?:^|\.)(?:youtube\.com|youtu\.be|twitch\.tv|kick\.com|vimeo\.com|reddit\.com|v\.redd\.it|x\.com|twitter\.com|bilibili\.com|nicovideo\.jp|dailymotion\.com|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|soundcloud\.com|rumble\.com|odysee\.com)$/
        .test(host)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

export function firstNonCommentLine(playlist: string): string | null {
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (line && !line.startsWith("#")) return line;
  }
  return null;
}

export function rewriteMediaPlaylist(
  playlist: string,
  playlistUrl: string,
  sid: string,
  variantIdx: number,
  segmentsOut: string[],
  localBase: string,
  assetsOut?: string[],
): string {
  const outLines: string[] = [];
  const tagCtx: TagRewriteContext | undefined = assetsOut
    ? { localBase, sid, assetsOut }
    : undefined;
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      outLines.push("");
      continue;
    }
    if (line.startsWith("#")) {
      outLines.push(rewriteTagUris(line, playlistUrl, tagCtx));
      continue;
    }
    const absUrl = resolveAbsUrl(playlistUrl, line);
    const segIdx = segmentsOut.length;
    segmentsOut.push(absUrl);
    outLines.push(`${localBase}/hls/seg?sid=${sid}&v=${variantIdx}&i=${segIdx}`);
  }
  return outLines.join("\n");
}

export class HlsProxy {
  readonly sessions = new Map<string, HlsSession>();

  constructor(
    private readonly localBase: string,
    private readonly logLine: (msg: string) => void = () => {},
    private readonly fetchFn: typeof fetch = fetch,
    private readonly probeBudgetMs: number = HLS_PROBE_BUDGET_MS,
    private readonly segmentTimeoutMs: number = HLS_SEGMENT_TIMEOUT_MS,
  ) {}

  pruneSessions() {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (now - s.createdAt > HLS_SESSION_TTL_MS) {
        this.sessions.delete(id);
      }
    }
    while (this.sessions.size > MAX_HLS_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (!oldestKey) break;
      this.sessions.delete(oldestKey);
    }
  }

  private async fetchTextQuick(
    url: string,
    referer: string,
    ua: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (signal?.aborted) return null;
    try {
      const res = await this.fetchFn(url, {
        headers: buildUpstreamHeaders(referer, ua),
        signal: signal ?? AbortSignal.timeout(this.probeBudgetMs),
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

  private async probeSegmentHeaderOffset(
    segUrl: string,
    referer: string,
    ua: string,
    signal?: AbortSignal,
  ): Promise<number> {
    if (signal?.aborted) return -1;
    try {
      const res = await this.fetchFn(segUrl, {
        headers: buildUpstreamHeaders(referer, ua, { Range: "bytes=0-4095" }),
        signal: signal ?? AbortSignal.timeout(this.probeBudgetMs),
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
          if (signal?.aborted) return -1;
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

  async maybeCreateDisguisedHlsProxy(
    url: string,
    referer: string,
    ua: string,
  ): Promise<string | null> {
    if (!looksLikeHlsCandidate(url, referer)) return null;

    const probeSignal = AbortSignal.timeout(this.probeBudgetMs);
    const text = await this.fetchTextQuick(url, referer, ua, probeSignal);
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

      const firstMediaText = await this.fetchTextQuick(variants[0], referer, ua, probeSignal);
      if (!firstMediaText) return null;

      const firstSegRel = firstNonCommentLine(firstMediaText);
      if (!firstSegRel) return null;

      const firstSegUrl = resolveAbsUrl(variants[0], firstSegRel);
      const offset = await this.probeSegmentHeaderOffset(firstSegUrl, referer, ua, probeSignal);
      if (offset <= 0) return null;

      this.pruneSessions();
      const sid = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      const assets: string[] = [];
      const masterTagCtx: TagRewriteContext = {
        localBase: this.localBase,
        sid,
        assetsOut: assets,
        variantsOut: variants,
      };
      let vCounter = 0;
      const rewrittenMaster = lines
        .map((raw) => {
          const line = raw.trim();
          if (!line) return "";
          if (line.startsWith("#")) return rewriteTagUris(line, url, masterTagCtx);
          const idx = vCounter++;
          return `${this.localBase}/hls/media?sid=${sid}&v=${idx}`;
        })
        .join("\n");

      const session: HlsSession = {
        id: sid,
        createdAt: Date.now(),
        referer,
        ua,
        masterText: rewrittenMaster,
        variants,
        assets,
        segmentsByVariant: new Map(),
        cachedMediaText: new Map(),
      };

      const segs0: string[] = [];
      session.cachedMediaText.set(
        0,
        rewriteMediaPlaylist(firstMediaText, variants[0], sid, 0, segs0, this.localBase, assets),
      );
      session.segmentsByVariant.set(0, segs0);
      this.sessions.set(sid, session);

      this.logLine(
        `Disguised HLS detected (fake ${offset}-byte header, master playlist) -> proxying via sid=${sid}`,
      );
      return `${this.localBase}/hls/master?sid=${sid}`;
    }

    // Media playlist
    const firstSegRel = firstNonCommentLine(text);
    if (!firstSegRel) return null;

    const firstSegUrl = resolveAbsUrl(url, firstSegRel);
    const offset = await this.probeSegmentHeaderOffset(firstSegUrl, referer, ua, probeSignal);
    if (offset <= 0) return null;

    this.pruneSessions();
    const sid = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const segs: string[] = [];
    const assets: string[] = [];
    const rewritten = rewriteMediaPlaylist(text, url, sid, 0, segs, this.localBase, assets);

    const session: HlsSession = {
      id: sid,
      createdAt: Date.now(),
      referer,
      ua,
      variants: [url],
      assets,
      segmentsByVariant: new Map([[0, segs]]),
      cachedMediaText: new Map([[0, rewritten]]),
    };
    this.sessions.set(sid, session);

    this.logLine(
      `Disguised HLS detected (fake ${offset}-byte header, ${segs.length} segments) -> proxying via sid=${sid}`,
    );
    return `${this.localBase}/hls/media?sid=${sid}&v=0`;
  }

  async handleRequest(reqUrl: URL): Promise<Response> {
    const sid = reqUrl.searchParams.get("sid") || "";
    const session = this.sessions.get(sid);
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
        const rawText = await this.fetchTextQuick(variantUrl, session.referer, session.ua);
        if (!rawText) return new Response("Failed to fetch variant playlist", { status: 502 });
        const segs: string[] = [];
        body = rewriteMediaPlaylist(
          rawText,
          variantUrl,
          session.id,
          vIdx,
          segs,
          this.localBase,
          session.assets,
        );
        session.segmentsByVariant.set(vIdx, segs);
        session.cachedMediaText.set(vIdx, body);
      }
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.mpegurl" },
      });
    }

    if (reqUrl.pathname === "/hls/asset") {
      const kIdx = Number(reqUrl.searchParams.get("k") ?? "-1");
      if (!Number.isInteger(kIdx) || kIdx < 0 || kIdx >= session.assets.length) {
        return new Response("Invalid asset", { status: 400 });
      }
      const assetUrl = session.assets[kIdx];
      try {
        const upstream = await this.fetchFn(assetUrl, {
          headers: buildUpstreamHeaders(session.referer, session.ua),
          signal: AbortSignal.timeout(this.segmentTimeoutMs),
        });
        if (!upstream.ok) {
          await upstream.body?.cancel();
          return new Response("Upstream asset error", { status: upstream.status || 502 });
        }
        return new Response(upstream.body, {
          status: 200,
          headers: {
            "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
          },
        });
      } catch {
        return new Response("Asset fetch failed", { status: 502 });
      }
    }

    if (reqUrl.pathname === "/hls/seg") {
      const vIdx = Number(reqUrl.searchParams.get("v") ?? "-1");
      const segIdx = Number(reqUrl.searchParams.get("i") ?? "-1");
      const segs = session.segmentsByVariant.get(vIdx);
      if (!segs || !Number.isInteger(segIdx) || segIdx < 0 || segIdx >= segs.length) {
        return new Response("Invalid segment", { status: 400 });
      }
      const segUrl = segs[segIdx];
      const ac = new AbortController();
      const timeoutId = setTimeout(() => ac.abort(), this.segmentTimeoutMs);
      try {
        const upstream = await this.fetchFn(segUrl, {
          headers: buildUpstreamHeaders(session.referer, session.ua),
          signal: ac.signal,
        });
        clearTimeout(timeoutId);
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
            ac.abort();
            reader.cancel().catch(() => {});
          },
        });

        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "video/mp2t" },
        });
      } catch {
        clearTimeout(timeoutId);
        return new Response("Segment fetch failed", { status: 502 });
      }
    }

    return new Response("Not found", { status: 404 });
  }
}
