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
  cursor: string;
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

async function request(url: string, options?: RequestInit) {
  const response = await fetch(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw Error("Chat service returned " + response.status);
  return await response.json();
}

// Public website replay endpoints. Never send the viewer's cookies or raw player URL.
export class Replay {
  private creator = "";
  get channel() {
    return { site: this.vod.site, key: this.vod.channel ?? this.creator };
  }
  private kick?: { channel: number; start: number };
  private cursor?: string;
  private rows: Row[] = [];
  private next = 0;
  private last = -1;
  private loading = false;
  private retry = 0;
  private error = "";
  constructor(readonly vod: Vod) {}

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
          ...(this.cursor
            ? { cursor: this.cursor }
            : { contentOffsetSeconds: offset }),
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
    if (!comments?.edges) throw Error("Twitch chat unavailable");
    const edges: Edge[] = comments.edges;
    this.cursor = comments.pageInfo?.hasNextPage
      ? edges.at(-1)?.cursor
      : undefined;
    this.next = this.cursor
      ? edges.at(-1)!.node.contentOffsetSeconds
      : Infinity;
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
        this.rows = [];
        this.cursor = undefined;
        this.next = Math.max(0, Math.floor(time) - 3);
      }
      this.last = time;
      if (this.next <= time + 2) {
        this.loading = true;
        try {
          const offset = Math.floor(this.next);
          const more = this.vod.site === "Twitch"
            ? await this.twitch(offset)
            : await this.kickPage(offset);
          this.rows = [
            ...new Map([...this.rows, ...more].map((m) => [m.id, m])).values(),
          ]
            .sort((a, b) => a.at - b.at).slice(-600);
          this.error = "";
        } catch (err) {
          this.error = err instanceof Error
            ? err.message
            : "Replay unavailable";
          this.retry = Date.now() + 15000;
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
    };
  }
}

export function companion(path: string) {
  return { videoId: extractYouTubeVideoId(path), vod: vodSource(path) };
}
