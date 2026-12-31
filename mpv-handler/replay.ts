import { extractYouTubeVideoId } from "./yt-comments.ts";

export function vodSource(raw: string) {
  const u = URL.parse(raw);
  if (!u || !/^https?:$/.test(u.protocol)) return null;
  const twitch = /^\/videos\/(\d+)\/?$/.exec(u.pathname);
  if (twitch && /^(?:(?:www|m)\.)?twitch\.tv$/.test(u.hostname)) {
    return { site: "Twitch" as const, id: twitch[1] };
  }
  const kick = /^\/([\w-]+)\/videos\/([\da-f-]{36})\/?$/i.exec(u.pathname);
  if (kick && /^(?:(?:www|m)\.)?kick\.com$/.test(u.hostname)) {
    return { site: "Kick" as const, id: kick[2], channel: kick[1] };
  }
  return null;
}

type Vod = NonNullable<ReturnType<typeof vodSource>>;
type Part = string | { name: string; id: string };
type Row = {
  at: number;
  user: string;
  text: string;
  id: string;
  parts?: Part[];
};

function kickContent(content: string) {
  const parts: Part[] = [];
  let end = 0;
  for (const m of content.matchAll(/\[emote:(\d+):([^\]]+)\]/g)) {
    if (m.index > end) parts.push(content.slice(end, m.index));
    parts.push({ id: m[1], name: m[2] });
    end = m.index + m[0].length;
  }
  if (!end) return { text: content };
  if (end < content.length) parts.push(content.slice(end));
  return {
    text: parts.map((p) => typeof p === "string" ? p : p.name).join(""),
    parts,
  };
}
type Edge = {
  node: {
    id: string;
    contentOffsetSeconds: number;
    commenter?: { displayName: string };
    message: { fragments: { text: string; emote?: { emoteID: string } }[] };
  };
};
type KickMessage = {
  id: string;
  created_at: string;
  content: string;
  sender?: { username: string };
};
type Recording = {
  channel_id: number;
  start_time: string;
  video?: { uuid: string };
};

class ReplayError extends Error {
  constructor(message: string, readonly minimumDelay = 0) {
    super(message);
  }
}

async function request(url: string, options?: RequestInit) {
  const response = await fetch(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    const after = response.headers.get("retry-after");
    const delay = after && /^\d+$/.test(after)
      ? Number(after) * 1000
      : after
      ? Date.parse(after) - Date.now()
      : 0;
    throw new ReplayError(
      response.status === 429
        ? "Chat rate limited (429)"
        : "Chat service returned " + response.status,
      Math.max(response.status === 429 ? 15000 : 0, delay || 0),
    );
  }
  return await response.json();
}

// Public website replay endpoints. Never send the viewer's cookies or raw player URL.
export class Replay {
  private creator = "";
  get channel() {
    return { site: this.vod.site, key: this.vod.channel ?? this.creator };
  }
  private kick?: { channel: number; start: number };
  private coveredFrom = 0;
  private rows: Row[] = [];
  private next = 0;
  private last = -1;
  private loading = false;
  private retry = 0;
  private failures = 0;
  private error = "";
  constructor(readonly vod: Vod, private log?: (message: string) => void) {}

  private async twitch(offset: number) {
    const data = await request("https://gql.twitch.tv/gql", {
      method: "POST",
      headers: {
        "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        operationName: "VideoCommentsByOffsetOrCursor",
        variables: {
          videoID: this.vod.id,
          contentOffsetSeconds: offset,
        },
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash:
              "b70a3591ff0f4e0313d126c6a1502d79a1c02baebb288227c582044aa76adf6a",
          },
        },
      }),
    });
    const comments = data.data?.video?.comments;
    this.creator = data.data?.video?.creator?.id || this.creator;
    if (!Array.isArray(comments?.edges)) {
      const errors = JSON.stringify(data.errors ?? []);
      if (/integrity/i.test(errors)) {
        throw new ReplayError("Twitch integrity check failed", 30000);
      }
      if (/rate.?limit|too many requests/i.test(errors)) {
        throw new ReplayError("Twitch rate limited chat", 15000);
      }
      throw new ReplayError("Twitch chat unavailable", 10000);
    }
    const edges: Edge[] = comments.edges;
    // Time lookups overlap. Re-read the boundary second to catch ties,
    // deduplicate by message ID below and always advance on a dense page.
    const end = edges.at(-1)?.node.contentOffsetSeconds;
    this.next = !comments.pageInfo?.hasNextPage
      ? Infinity
      : end === undefined
      ? offset + 5
      : Math.max(offset + 1, Math.floor(end));
    return edges.map(({ node }) => ({
      at: node.contentOffsetSeconds,
      user: node.commenter?.displayName || "Viewer",
      text: node.message.fragments.map((f) => f.text).join(""),
      parts: node.message.fragments.some((f) => f.emote?.emoteID)
        ? node.message.fragments.map((f) =>
          f.emote?.emoteID ? { name: f.text, id: f.emote.emoteID } : f.text
        )
        : undefined,
      id: node.id,
    }));
  }

  private async kickPage(offset: number) {
    if (!this.kick) {
      const videos: Recording[] = await request(
        "https://kick.com/api/v2/channels/" + this.vod.channel + "/videos",
      );
      const recording = videos.find((v) => v.video?.uuid === this.vod.id);
      if (!recording) {
        throw Error("Recording missing from Kick's recent videos");
      }
      const start = Date.parse(
        recording.start_time.replace(" ", "T").replace(/Z?$/, "Z"),
      );
      if (!Number.isFinite(start) || !Number.isInteger(recording.channel_id)) {
        throw Error("Missing recording time");
      }
      this.kick = { channel: recording.channel_id, start };
    }
    const { channel, start } = this.kick;
    const time = new Date(start + offset * 1000).toISOString();
    const data = await request(
      "https://kick.com/api/v2/channels/" + channel + "/messages?start_time=" +
        encodeURIComponent(time),
    );
    const messages: KickMessage[] = data.data?.messages;
    if (!Array.isArray(messages)) throw Error("Kick chat unavailable");
    const rows = messages.map((m) => ({
      at: (Date.parse(m.created_at) - start) / 1000,
      user: m.sender?.username || "Viewer",
      ...kickContent(m.content),
      id: m.id,
    })).filter((m) => Number.isFinite(m.at) && m.at >= 0 && m.at < offset + 30);
    this.next = offset + 5;
    return rows;
  }

  async snapshot(time: number) {
    if (!this.loading && Date.now() >= this.retry) {
      if (this.last < 0 || time < this.last - 1 || time > this.last + 8) {
        if (this.last < 0 || time < this.coveredFrom || time > this.next) {
          this.rows = [];
          this.coveredFrom = this.next = Math.max(0, Math.floor(time) - 3);
        }
      }
      this.last = time;
      if (this.next <= time + 2) {
        this.loading = true;
        try {
          const offset = Math.floor(this.next);
          const more = this.vod.site === "Twitch"
            ? await this.twitch(offset)
            : await this.kickPage(offset);
          const merged = [
            ...new Map([...this.rows, ...more].map((m) => [m.id, m])).values(),
          ].sort((a, b) => a.at - b.at);
          this.rows = merged.slice(-600);
          if (merged.length > 600) this.coveredFrom = this.rows[0].at;
          this.error = "";
          this.failures = this.retry = 0;
        } catch (err) {
          const reason = err instanceof ReplayError
            ? err.message
            : err instanceof Error && err.name === "TimeoutError"
            ? "Chat request timed out"
            : err instanceof TypeError
            ? "Chat connection failed"
            : "Replay unavailable";
          const delay = Math.max(
            err instanceof ReplayError ? err.minimumDelay : 0,
            Math.min(60000, 2000 * 2 ** this.failures++),
          );
          this.retry = Date.now() + delay;
          this.error = this.failures > 1 || err instanceof ReplayError
            ? reason
            : "";
          this.log?.(
            `${this.vod.site} replay at ${
              Math.floor(time)
            }s: ${reason}, retry in ${delay}ms`,
          );
        } finally {
          this.loading = false;
        }
      }
    }
    return {
      site: this.vod.site,
      id: this.vod.id,
      time,
      error: this.error,
      rows: this.rows.filter((m) => m.at <= time && m.at >= time - 120).slice(
        -100,
      ),
      prefetch: buildPrefetch(this.rows, time),
    };
  }
}

function buildPrefetch(rows: Row[], time: number) {
  const nativeMap = new Map<string, { at: number; count: number }>();
  const tokenMap = new Map<string, { at: number; count: number }>();
  const upper = time + 30;
  for (const m of rows) {
    if (m.at <= time || m.at > upper) continue;
    if (m.parts) {
      for (const p of m.parts) {
        if (typeof p === "string") {
          addTokens(tokenMap, p, m.at);
        } else if (p.id) {
          const prev = nativeMap.get(p.id);
          if (prev) {
            if (m.at < prev.at) prev.at = m.at;
            prev.count++;
          } else {
            nativeMap.set(p.id, { at: m.at, count: 1 });
          }
        }
      }
    } else {
      addTokens(tokenMap, m.text, m.at);
    }
  }
  const native = [...nativeMap.entries()]
    .map(([id, info]) => ({ id, at: info.at, count: info.count }))
    .sort((a, b) => a.at - b.at || b.count - a.count || a.id.localeCompare(b.id))
    .slice(0, 100);
  const tokens = [...tokenMap.entries()]
    .map(([text, info]) => ({ text, at: info.at, count: info.count }))
    .sort((a, b) => a.at - b.at || b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, 200);
  return { native, tokens };
}

function addTokens(
  map: Map<string, { at: number; count: number }>,
  text: string,
  at: number,
) {
  for (const raw of text.split(/\s+/)) {
    if (!raw || raw.length > 64) continue;
    const prev = map.get(raw);
    if (prev) {
      if (at < prev.at) prev.at = at;
      prev.count++;
    } else {
      map.set(raw, { at, count: 1 });
    }
  }
}

export function companion(path: string) {
  return { videoId: extractYouTubeVideoId(path), vod: vodSource(path) };
}
