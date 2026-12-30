// YouTube comments fetcher (InnerTube API with yt-dlp fallback) + dark-mode viewer HTML
import { youtubeExtractor } from "./youtube-cache.ts";

export interface YtComment {
  id: string;
  author: string;
  avatar: string;
  text: string;
  publishedTime: string;
  likes: string;
  replyCount: number;
  isPinned: boolean;
  isHearted: boolean;
  isCreator: boolean;
  replyToken?: string;
  canTranslate?: boolean;
}

export interface YtCommentsResponse {
  ok: boolean;
  videoId: string;
  title?: string;
  channel?: string;
  isLive?: boolean;
  comments: YtComment[];
  nextContinuation?: string;
  sortTokens?: { label: string; token: string }[];
  source?: "innertube" | "yt-dlp";
  error?: string;
}

const INNERTUBE_CLIENT = {
  clientName: "WEB",
  clientVersion: "2.20261201.00.00",
  hl: "en",
  gl: "US",
};

export function extractYouTubeVideoId(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host === "youtu.be") {
      const id = u.pathname.replace(/^\/+/, "").split("/")[0];
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (/(?:^|\.)youtube\.com$/.test(host)) {
      const v = u.searchParams.get("v");
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})(?:$|[/?#])/);
      if (m) return m[1];
    }
  } catch {
    // Ignore invalid URLs
  }
  return null;
}

async function postInnerTubeNext(body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch("https://www.youtube.com/youtubei/v1/next?prettyPrint=false", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
        "Origin": "https://www.youtube.com",
        "Referer": "https://www.youtube.com/",
      },
      body: JSON.stringify({ context: { client: INNERTUBE_CLIENT }, ...body }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

// deno-lint-ignore no-explicit-any
function textFromRuns(obj: any): string {
  if (!obj) return "";
  if (typeof obj === "string") return obj;
  if (typeof obj.simpleText === "string") return obj.simpleText;
  if (typeof obj.content === "string") return obj.content;
  if (Array.isArray(obj.runs)) {
    // deno-lint-ignore no-explicit-any
    return obj.runs.map((r: any) => (typeof r?.text === "string" ? r.text : "")).join("");
  }
  return "";
}

// deno-lint-ignore no-explicit-any
export function findCommentInitToken(data: any): string | null {
  const panels = data?.engagementPanels;
  if (Array.isArray(panels)) {
    for (const p of panels) {
      const list = p?.engagementPanelSectionListRenderer;
      if (list?.panelIdentifier === "engagement-panel-comments-section") {
        const items = list?.content?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents;
        if (Array.isArray(items)) {
          for (const item of items) {
            const tok = item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
            if (typeof tok === "string" && tok) return tok;
          }
        }
      }
    }
  }

  const sections = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents;
  if (Array.isArray(sections)) {
    for (const sec of sections) {
      const isr = sec?.itemSectionRenderer;
      if (!isr) continue;
      if (isr.targetId === "comments-section" || isr.sectionIdentifier === "comment-item-section") {
        const items = isr.contents;
        if (Array.isArray(items)) {
          for (const item of items) {
            const tok = item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
            if (typeof tok === "string" && tok) return tok;
          }
        }
      }
    }
  }
  return null;
}

// deno-lint-ignore no-explicit-any
export function extractVideoMeta(data: any): { title: string; channel: string; isLive: boolean } {
  let title = "";
  let channel = "";
  let isLive = false;

  const contents = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents;
  if (Array.isArray(contents)) {
    for (const item of contents) {
      if (item?.videoPrimaryInfoRenderer) {
        title = textFromRuns(item.videoPrimaryInfoRenderer.title);
        if (item.videoPrimaryInfoRenderer?.viewCount?.videoViewCountRenderer?.isLive) {
          isLive = true;
        }
      }
      if (item?.videoSecondaryInfoRenderer) {
        channel = textFromRuns(item.videoSecondaryInfoRenderer?.owner?.videoOwnerRenderer?.title);
      }
    }
  }
  if (data?.contents?.twoColumnWatchNextResults?.conversationBar?.liveChatRenderer) {
    isLive = true;
  }
  return { title, channel, isLive };
}

// deno-lint-ignore no-explicit-any
export function parseInnerTubeCommentsPage(data: any): {
  comments: YtComment[];
  nextContinuation?: string;
  sortTokens?: { label: string; token: string }[];
} {
  // Build lookup maps of commentEntityPayload & engagementToolbarStateEntityPayload mutations
  // deno-lint-ignore no-explicit-any
  const entityMap = new Map<string, any>();
  // deno-lint-ignore no-explicit-any
  const toolbarStateMap = new Map<string, any>();
  const mutations = data?.frameworkUpdates?.entityBatchUpdate?.mutations;
  if (Array.isArray(mutations)) {
    for (const m of mutations) {
      const payload = m?.payload?.commentEntityPayload;
      if (payload?.properties?.commentId) {
        entityMap.set(payload.properties.commentId, payload);
      }
      if (m?.entityKey && payload) {
        entityMap.set(m.entityKey, payload);
      }
      const tbState = m?.payload?.engagementToolbarStateEntityPayload;
      if (tbState) {
        if (m?.entityKey) toolbarStateMap.set(m.entityKey, tbState);
        if (tbState.key) toolbarStateMap.set(tbState.key, tbState);
      }
    }
  }

  const comments: YtComment[] = [];
  let nextContinuation: string | undefined;
  let sortTokens: { label: string; token: string }[] | undefined;

  const endpoints = data?.onResponseReceivedEndpoints;
  if (!Array.isArray(endpoints)) return { comments };

  for (const ep of endpoints) {
    const items =
      ep?.reloadContinuationItemsCommand?.continuationItems ||
      ep?.appendContinuationItemsAction?.continuationItems;
    if (!Array.isArray(items)) continue;

    for (const item of items) {
      // Sort menu (Top / Newest)
      const sortItems = item?.commentsHeaderRenderer?.sortMenu?.sortFilterSubMenuRenderer?.subMenuItems;
      if (Array.isArray(sortItems)) {
        const parsedSort: { label: string; token: string }[] = [];
        for (const s of sortItems) {
          const tok = s?.serviceEndpoint?.continuationCommand?.token;
          if (typeof s?.title === "string" && typeof tok === "string") {
            parsedSort.push({ label: s.title, token: tok });
          }
        }
        if (parsedSort.length > 0) sortTokens = parsedSort;
      }

      // Next page continuation
      const contTok =
        item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
        item?.continuationItemRenderer?.button?.buttonRenderer?.command?.continuationCommand?.token;
      if (typeof contTok === "string" && contTok) {
        nextContinuation = contTok;
        continue;
      }

      // Comment thread (modern viewModel or legacy renderer)
      const thread = item?.commentThreadRenderer;
      const commentView = thread?.commentViewModel?.commentViewModel || item?.commentViewModel;
      const replyRenderer = thread?.replies?.commentRepliesRenderer;
      const replyToken =
        replyRenderer?.contents?.[0]?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
        replyRenderer?.viewReplies?.buttonRenderer?.command?.continuationCommand?.token;

      if (commentView) {
        const cid = commentView.commentId || commentView.commentKey || "";
        const entity = entityMap.get(commentView.commentId) || entityMap.get(commentView.commentKey);
        if (entity) {
          const props = entity.properties || {};
          const author = entity.author || {};
          const toolbar = entity.toolbar || {};
          const tbState =
            toolbarStateMap.get(props.toolbarStateKey) ||
            toolbarStateMap.get(commentView.toolbarStateKey);
          const heartState = typeof tbState?.heartState === "string" ? tbState.heartState : "";
          const isHearted =
            heartState === "TOOLBAR_HEART_STATE_HEARTED" ||
            heartState === "TOOLBAR_HEART_STATE_HEARTED_EDITABLE";
          const replyNum = parseInt(String(toolbar.replyCount || "0").replace(/[^\d]/g, ""), 10) || 0;
          comments.push({
            id: String(props.commentId || cid),
            author: String(author.displayName || "Unknown"),
            avatar: String(author.avatarThumbnailUrl || ""),
            text: textFromRuns(props.content),
            publishedTime: String(props.publishedTime || ""),
            likes: String(toolbar.likeCountNotliked || toolbar.likeCountLiked || ""),
            replyCount: replyNum,
            isPinned: Boolean(commentView.pinnedText),
            isHearted,
            isCreator: Boolean(author.isCreator),
            replyToken: typeof replyToken === "string" ? replyToken : undefined,
          });
          continue;
        }
      }

      // Legacy commentRenderer fallback
      const legacy = thread?.comment?.commentRenderer || item?.commentRenderer;
      if (legacy) {
        comments.push({
          id: String(legacy.commentId || ""),
          author: textFromRuns(legacy.authorText) || "Unknown",
          avatar: String(legacy.authorThumbnail?.thumbnails?.[0]?.url || ""),
          text: textFromRuns(legacy.contentText),
          publishedTime: textFromRuns(legacy.publishedTimeText),
          likes: textFromRuns(legacy.voteCount),
          replyCount: Number(legacy.replyCount || 0),
          isPinned: Boolean(legacy.pinnedCommentBadge),
          isHearted: Boolean(legacy.actionButtons?.commentActionButtonsRenderer?.creatorHeart?.creatorHeartRenderer?.isHearted),
          isCreator: Boolean(legacy.authorIsChannelOwner),
          replyToken: typeof replyToken === "string" ? replyToken : undefined,
        });
      }
    }
  }

  return { comments, nextContinuation, sortTokens };
}

const YT_DLP_FALLBACK_TIMEOUT_MS = 15_000;
const YT_DLP_FALLBACK_MAX_CONCURRENT = 2;
const ytDlpFallbackInFlight = new Map<string, Promise<YtCommentsResponse>>();

async function runYtDlpFallback(
  videoId: string,
  mpvDir: string,
  sort: "top" | "new" = "top",
): Promise<YtCommentsResponse> {
  const ytdlp = youtubeExtractor(mpvDir);
  try {
    const out = await new Deno.Command(ytdlp, {
      args: [
        "--skip-download",
        "--write-comments",
        "--dump-single-json",
        "--no-warnings",
        "--extractor-args", `youtube:comment_sort=${sort};max_comments=40,all,0,0`,
        `https://www.youtube.com/watch?v=${videoId}`,
      ],
      cwd: mpvDir,
      stdout: "piped",
      stderr: "null",
      signal: AbortSignal.timeout(YT_DLP_FALLBACK_TIMEOUT_MS),
    }).output();
    if (!out.success) {
      return { ok: false, videoId, comments: [], error: "yt-dlp failed to fetch comments" };
    }
    const json = JSON.parse(new TextDecoder().decode(out.stdout));
    // deno-lint-ignore no-explicit-any
    const rawComments: any[] = Array.isArray(json.comments) ? json.comments : [];
    const comments: YtComment[] = rawComments
      .filter((c) => !c.parent || c.parent === "root")
      .slice(0, 40)
      .map((c) => ({
        id: String(c.id || ""),
        author: String(c.author || "Unknown"),
        avatar: String(c.author_thumbnail || ""),
        text: String(c.text || ""),
        publishedTime: String(c._time_text || ""),
        likes: c.like_count ? String(c.like_count) : "",
        replyCount: 0,
        isPinned: Boolean(c.is_pinned),
        isHearted: Boolean(c.is_favorited),
        isCreator: Boolean(c.author_is_uploader),
      }));
    return {
      ok: true,
      videoId,
      title: String(json.title || ""),
      channel: String(json.uploader || ""),
      isLive: Boolean(json.is_live),
      comments,
      source: "yt-dlp",
    };
  } catch (err) {
    return { ok: false, videoId, comments: [], error: String(err) };
  }
}

function fetchViaYtDlpFallback(
  videoId: string,
  mpvDir: string,
  sort: "top" | "new" = "top",
): Promise<YtCommentsResponse> {
  const key = `${videoId}:${sort}`;
  const existing = ytDlpFallbackInFlight.get(key);
  if (existing) return existing;
  if (ytDlpFallbackInFlight.size >= YT_DLP_FALLBACK_MAX_CONCURRENT) {
    return Promise.resolve({
      ok: false,
      videoId,
      comments: [],
      error: "Too many comment fallback requests in progress",
    });
  }
  const job = runYtDlpFallback(videoId, mpvDir, sort).finally(() => {
    ytDlpFallbackInFlight.delete(key);
  });
  ytDlpFallbackInFlight.set(key, job);
  return job;
}

export async function fetchYouTubeComments(
  videoId: string,
  mpvDir: string,
  continuation?: string,
  sort: "top" | "new" = "top",
): Promise<YtCommentsResponse> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return { ok: false, videoId, comments: [], error: "Invalid video ID" };
  }

  if (continuation) {
    const page = await postInnerTubeNext({ continuation });
    if (!page) return { ok: false, videoId, comments: [], error: "Failed to load more comments" };
    const parsed = parseInnerTubeCommentsPage(page);
    return { ok: true, videoId, ...parsed, source: "innertube" };
  }

  const init = await postInnerTubeNext({ videoId });
  if (init) {
    const meta = extractVideoMeta(init);
    const tok = findCommentInitToken(init);
    if (tok) {
      const page = await postInnerTubeNext({ continuation: tok });
      if (page) {
        let parsed = parseInnerTubeCommentsPage(page);
        if (sort === "new" && parsed.sortTokens && parsed.sortTokens.length > 1) {
          const newTok = parsed.sortTokens.find((s) => /new/i.test(s.label))?.token || parsed.sortTokens[1].token;
          const pageNew = await postInnerTubeNext({ continuation: newTok });
          if (pageNew) {
            const parsedNew = parseInnerTubeCommentsPage(pageNew);
            parsed = { ...parsedNew, sortTokens: parsed.sortTokens };
          }
        }
        if (parsed.comments.length > 0 || !meta.isLive) {
          return {
            ok: true,
            videoId,
            title: meta.title,
            channel: meta.channel,
            isLive: meta.isLive,
            ...parsed,
            source: "innertube",
          };
        }
      }
    }
  }

  return await fetchViaYtDlpFallback(videoId, mpvDir, sort);
}

export async function seekMpvViaPipe(ipcId: string, seconds: number): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]+$/.test(ipcId)) return false;
  if (!Number.isFinite(seconds) || seconds < 0) return false;

  const pipeName = `mpv-bridge-${ipcId}`;
  const payload = JSON.stringify({ command: ["seek", Math.floor(seconds), "absolute"] }) + "\n";

  // Try native Deno pipe write first
  try {
    const file = await Deno.open(`\\\\.\\pipe\\${pipeName}`, { write: true });
    try {
      await file.write(new TextEncoder().encode(payload));
    } finally {
      file.close();
    }
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      return false;
    }
    // Fallback to .NET NamedPipeClientStream via PowerShell if needed
  }

  try {
    const ps = `$p = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${pipeName}', [System.IO.Pipes.PipeDirection]::Out); $p.Connect(600); $b = [Text.Encoding]::UTF8.GetBytes('${payload.replace(/'/g, "''")}'); $p.Write($b, 0, $b.Length); $p.Flush(); $p.Dispose()`;
    const res = await new Deno.Command("powershell.exe", {
      args: ["-NoProfile", "-Command", ps],
      stdout: "null",
      stderr: "null",
    }).output();
    return res.success;
  } catch {
    return false;
  }
}

export function renderYouTubeCommentsHtml(videoId: string, ipcId: string): string {
  const safeVid = videoId.replace(/[^A-Za-z0-9_-]/g, "");
  const safeIpc = ipcId.replace(/[^A-Za-z0-9_-]/g, "");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="theme-color" content="#0f0f0f" />
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23181818'/%3E%3Cpolygon points='12,9 24,16 12,23' fill='%23ff3b30'/%3E%3C/svg%3E" />
<title>YT Comments — ${safeVid}</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0f0f0f;
    --surface: #181818;
    --border: #2a2a2a;
    --text: #f1f1f1;
    --muted: #aaaaaa;
    --accent: #3ea6ff;
    --chip: #272727;
    --chip-active: #f1f1f1;
    --chip-active-text: #0f0f0f;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 13.5px/1.45 "Segoe UI", system-ui, -apple-system, sans-serif;
    overflow-y: scroll;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 10;
    background: rgba(15, 15, 15, 0.94);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--border);
    padding: 10px 14px;
  }
  .title-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }
  #video-title {
    margin: 0;
    font-size: 13.5px;
    font-weight: 600;
    line-height: 1.3;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .yt-link {
    flex-shrink: 0;
    color: var(--muted);
    text-decoration: none;
    font-size: 11.5px;
    padding: 3px 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .yt-link:hover { color: var(--text); border-color: #555; }
  .meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 6px;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
  }
  .sort-bar { display: flex; gap: 6px; }
  .sort-btn {
    border: none;
    border-radius: 999px;
    padding: 3px 10px;
    font: 600 11.5px/1.3 inherit;
    background: var(--chip);
    color: var(--text);
    cursor: pointer;
  }
  .sort-btn.active { background: var(--chip-active); color: var(--chip-active-text); }
  main { padding: 10px 14px 28px; }
  .status {
    text-align: center;
    color: var(--muted);
    padding: 28px 10px;
    font-size: 13px;
  }
  .comment {
    display: flex;
    gap: 10px;
    padding: 10px 0;
    border-bottom: 1px solid #1e1e1e;
  }
  .avatar {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    object-fit: cover;
    background: #272727;
    flex-shrink: 0;
  }
  .c-body { min-width: 0; flex: 1; }
  .c-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-bottom: 3px;
  }
  .author { font-weight: 600; font-size: 12.5px; }
  .author.creator {
    background: #3f3f3f;
    color: #fff;
    padding: 1px 6px;
    border-radius: 999px;
  }
  .time { color: var(--muted); font-size: 11.5px; }
  .badge {
    font-size: 10.5px;
    padding: 1px 6px;
    border-radius: 4px;
    background: #272727;
    color: var(--muted);
  }
  .badge.heart { color: #ff6b81; }
  .c-text {
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--text);
  }
  .ts-btn {
    display: inline;
    padding: 0 3px;
    margin: 0 1px;
    border: none;
    border-radius: 4px;
    background: rgba(62, 166, 255, 0.14);
    color: var(--accent);
    font: 600 12.5px/1.3 inherit;
    cursor: pointer;
  }
  .ts-btn:hover { background: rgba(62, 166, 255, 0.28); text-decoration: underline; }
  .c-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    margin-top: 5px;
    font-size: 11.5px;
    color: var(--muted);
  }
  .reply-toggle {
    border: none;
    background: none;
    color: var(--accent);
    font: 600 12px/1.3 inherit;
    cursor: pointer;
    padding: 2px 0;
  }
  .reply-toggle:hover { text-decoration: underline; }
  .replies {
    margin-top: 6px;
    padding-left: 10px;
    border-left: 2px solid #2a2a2a;
  }
  .replies .comment { padding: 7px 0; border-bottom: none; }
  .replies .avatar { width: 24px; height: 24px; }
  #load-more {
    display: none;
    width: 100%;
    margin-top: 14px;
    padding: 9px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    color: var(--text);
    font: 600 13px/1.2 inherit;
    cursor: pointer;
  }
  #load-more:hover { background: #242424; }
  #toast {
    position: fixed;
    left: 50%;
    bottom: 14px;
    transform: translateX(-50%);
    background: rgba(30, 30, 36, 0.96);
    border: 1px solid #444;
    color: #fff;
    padding: 6px 12px;
    border-radius: 999px;
    font-size: 12px;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.15s ease;
  }
  #toast.show { opacity: 1; }
</style>
</head>
<body>
<header>
  <div class="title-row">
    <h1 id="video-title">Loading comments...</h1>
    <a class="yt-link" href="https://www.youtube.com/watch?v=${safeVid}" target="_blank" rel="noreferrer">YouTube ↗</a>
  </div>
  <div class="meta-row">
    <span id="channel-name"></span>
    <div id="sort-bar" class="sort-bar">
      <button type="button" class="sort-btn active" data-sort="top">Top</button>
      <button type="button" class="sort-btn" data-sort="new">Newest</button>
    </div>
  </div>
</header>
<div id="queue-away" class="status" hidden>Comments will return with the next YouTube video.</div>
<main>
  <div id="list"><div class="status">Loading comments...</div></div>
  <button id="load-more" type="button">Load more comments</button>
</main>
<div id="toast"></div>
<script>
const VIDEO_ID = ${JSON.stringify(safeVid)};
const IPC_ID = ${JSON.stringify(safeIpc)};
async function followQueue() {
  try {
    const response = await fetch("/yt/current?ipc=" + IPC_ID, { cache: "no-store" });
    if (!response.ok) return;
    const { videoId, following, vod } = await response.json();
    if (vod) {
      location.replace("/replay?ipc=" + encodeURIComponent(IPC_ID));
      return;
    }
    const away = Boolean(following && !videoId);
    document.querySelector("header").style.display = away ? "none" : "";
    document.querySelector("main").style.display = away ? "none" : "";
    document.getElementById("queue-away").hidden = !away;
    if (videoId && videoId !== VIDEO_ID) {
      location.replace("/yt/comments?v=" + encodeURIComponent(videoId) + "&ipc=" + IPC_ID);
      return;
    }
    setTimeout(followQueue, videoId ? 1500 : 4000);
  } catch { /* bridge closed */ }
}
if (IPC_ID) setTimeout(followQueue, 4000);
const listEl = document.getElementById("list");
const titleEl = document.getElementById("video-title");
const channelEl = document.getElementById("channel-name");
const sortBar = document.getElementById("sort-bar");
const loadMoreBtn = document.getElementById("load-more");
const toastEl = document.getElementById("toast");

let nextContinuation = null;
let toastTimer = null;

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 1600);
}

function parseTimestampToSeconds(ts) {
  const parts = ts.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

async function seekMpv(seconds, label) {
  if (!IPC_ID) return;
  try {
    const res = await fetch("/yt/seek", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ipc: IPC_ID, seconds }),
    });
    const data = await res.json();
    showToast(data.ok ? "Seeked mpv to " + label : "mpv window not connected");
  } catch {
    showToast("Could not reach mpv");
  }
}

function buildTextWithTimestamps(text) {
  const frag = document.createDocumentFragment();
  const re = /\\b(?:\\d{1,2}:)?\\d{1,2}:\\d{2}\\b/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
    const label = m[0];
    const secs = parseTimestampToSeconds(label);
    if (secs !== null && IPC_ID) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ts-btn";
      btn.textContent = label;
      btn.title = "Seek mpv to " + label;
      btn.addEventListener("click", () => seekMpv(secs, label));
      frag.appendChild(btn);
    } else {
      frag.appendChild(document.createTextNode(label));
    }
    last = re.lastIndex;
  }
  if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
  return frag;
}

function renderCommentNode(c) {
  const row = document.createElement("div");
  row.className = "comment";

  const img = document.createElement("img");
  img.className = "avatar";
  img.loading = "lazy";
  if (c.avatar) img.src = c.avatar;
  row.appendChild(img);

  const body = document.createElement("div");
  body.className = "c-body";

  const head = document.createElement("div");
  head.className = "c-head";

  const author = document.createElement("span");
  author.className = "author" + (c.isCreator ? " creator" : "");
  author.textContent = c.author;
  head.appendChild(author);

  if (c.publishedTime) {
    const t = document.createElement("span");
    t.className = "time";
    t.textContent = c.publishedTime;
    head.appendChild(t);
  }
  if (c.isPinned) {
    const b = document.createElement("span");
    b.className = "badge";
    b.textContent = "Pinned";
    head.appendChild(b);
  }
  if (c.isHearted) {
    const b = document.createElement("span");
    b.className = "badge heart";
    b.textContent = "♥";
    b.title = "Hearted by creator";
    head.appendChild(b);
  }
  body.appendChild(head);

  const text = document.createElement("div");
  text.className = "c-text";
  text.appendChild(buildTextWithTimestamps(c.text || ""));
  body.appendChild(text);

  const foot = document.createElement("div");
  foot.className = "c-foot";
  if (c.likes) {
    const likes = document.createElement("span");
    likes.textContent = "👍 " + c.likes;
    foot.appendChild(likes);
  }

  if (c.canTranslate) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "reply-toggle";
    button.textContent = "Translate to English";
    let translation = "";
    let showingEnglish = false;
    button.addEventListener("click", async () => {
      if (!translation) {
        button.disabled = true;
        button.textContent = "Translating...";
        try {
          const res = await fetch("/yt/comments/translate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: c.text }),
          });
          const data = await res.json();
          if (!res.ok || !data.translation) throw new Error();
          translation = data.translation;
        } catch {
          showToast("Translation failed. Check BlinkTranslate and its proxy.");
          button.textContent = "Retry translation";
          return;
        } finally {
          button.disabled = false;
        }
      }
      showingEnglish = !showingEnglish;
      text.replaceChildren(buildTextWithTimestamps(showingEnglish ? translation : c.text));
      button.textContent = showingEnglish ? "Show original" : "Show English";
    });
    foot.appendChild(button);
  }

  if (c.replyToken && c.replyCount > 0) {
    const viewLabel = "View " + c.replyCount + (c.replyCount === 1 ? " reply" : " replies");
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "reply-toggle";
    toggle.textContent = viewLabel;
    let loaded = false;
    let loading = false;
    let repliesBox = null;
    toggle.addEventListener("click", async () => {
      if (loading) return;
      if (loaded && repliesBox) {
        const hiding = repliesBox.style.display !== "none";
        repliesBox.style.display = hiding ? "none" : "block";
        toggle.textContent = hiding ? viewLabel : "Hide replies";
        return;
      }
      loading = true;
      toggle.disabled = true;
      toggle.textContent = "Loading replies...";
      try {
        const res = await fetch("/yt/comments/api?v=" + encodeURIComponent(VIDEO_ID) + "&c=" + encodeURIComponent(c.replyToken), {
          headers: { "X-MPV-Bridge": "1" },
        });
        const data = await res.json();
        repliesBox = document.createElement("div");
        repliesBox.className = "replies";
        let moreRepliesBtn = null;
        let replyNextToken = null;
        function appendReplies(items, nextTok) {
          for (const r of items || []) {
            if (moreRepliesBtn) repliesBox.insertBefore(renderCommentNode(r), moreRepliesBtn);
            else repliesBox.appendChild(renderCommentNode(r));
          }
          replyNextToken = nextTok || null;
          if (replyNextToken) {
            if (!moreRepliesBtn) {
              moreRepliesBtn = document.createElement("button");
              moreRepliesBtn.type = "button";
              moreRepliesBtn.className = "reply-toggle";
              moreRepliesBtn.addEventListener("click", async () => {
                if (!replyNextToken) return;
                const tok = replyNextToken;
                moreRepliesBtn.disabled = true;
                moreRepliesBtn.textContent = "Loading more replies...";
                try {
                  const rRes = await fetch("/yt/comments/api?v=" + encodeURIComponent(VIDEO_ID) + "&c=" + encodeURIComponent(tok), {
                    headers: { "X-MPV-Bridge": "1" },
                  });
                  const rData = await rRes.json();
                  appendReplies(rData.comments, rData.nextContinuation);
                } catch {
                  moreRepliesBtn.disabled = false;
                  moreRepliesBtn.textContent = "Retry loading replies";
                }
              });
              repliesBox.appendChild(moreRepliesBtn);
            }
            moreRepliesBtn.disabled = false;
            moreRepliesBtn.textContent = "Load more replies";
          } else if (moreRepliesBtn) {
            moreRepliesBtn.remove();
            moreRepliesBtn = null;
          }
        }
        appendReplies(data.comments, data.nextContinuation);
        body.appendChild(repliesBox);
        loaded = true;
        toggle.textContent = "Hide replies";
      } catch {
        toggle.textContent = "Failed to load replies";
      } finally {
        loading = false;
        toggle.disabled = false;
      }
    });
    foot.appendChild(toggle);
  }

  if (foot.childNodes.length > 0) body.appendChild(foot);
  row.appendChild(body);
  return row;
}

let currentSort = "top";
let sortTokensMap = {};
let loadSeq = 0;
let activeLoadController = null;

sortBar.querySelectorAll(".sort-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const nextSort = btn.dataset.sort;
    if (nextSort === currentSort) return;
    currentSort = nextSort;
    sortBar.querySelectorAll(".sort-btn").forEach((b) => b.classList.toggle("active", b === btn));
    const tok = sortTokensMap[currentSort] || null;
    loadComments(tok, false, currentSort);
  });
});

async function loadComments(continuation = null, append = false, sort = currentSort) {
  const seq = ++loadSeq;
  if (!append) {
    if (activeLoadController) activeLoadController.abort();
    listEl.innerHTML = '<div class="status">Loading comments...</div>';
    loadMoreBtn.style.display = "none";
  } else {
    loadMoreBtn.disabled = true;
    loadMoreBtn.textContent = "Loading...";
  }
  const controller = new AbortController();
  activeLoadController = controller;

  try {
    let apiUrl = "/yt/comments/api?v=" + encodeURIComponent(VIDEO_ID) + "&sort=" + encodeURIComponent(sort);
    if (continuation) apiUrl += "&c=" + encodeURIComponent(continuation);
    const res = await fetch(apiUrl, {
      headers: { "X-MPV-Bridge": "1" },
      signal: controller.signal,
    });
    const data = await res.json();
    if (seq !== loadSeq) return;

    if (data.title) {
      titleEl.textContent = data.title;
      document.title = "YT Comments — " + VIDEO_ID + " — " + data.title;
    }
    if (data.channel) channelEl.textContent = data.channel;

    if (Array.isArray(data.sortTokens) && data.sortTokens.length > 0) {
      for (const st of data.sortTokens) {
        if (/new/i.test(st.label)) sortTokensMap.new = st.token;
        else sortTokensMap.top = st.token;
      }
    }

    if (!append) listEl.textContent = "";

    const items = data.comments || [];
    if (!append && items.length === 0) {
      listEl.innerHTML = '<div class="status">No comments available (comments may be disabled or this is a live stream).</div>';
    } else {
      for (const c of items) {
        listEl.appendChild(renderCommentNode(c));
      }
    }

    nextContinuation = data.nextContinuation || null;
    loadMoreBtn.style.display = nextContinuation ? "block" : "none";
    loadMoreBtn.disabled = false;
    loadMoreBtn.textContent = "Load more comments";
  } catch (err) {
    if (seq !== loadSeq || (err && err.name === "AbortError")) return;
    if (!append) listEl.innerHTML = '<div class="status">Failed to load comments.</div>';
    loadMoreBtn.disabled = false;
    loadMoreBtn.textContent = "Retry loading more";
  }
}

loadMoreBtn.addEventListener("click", () => {
  if (nextContinuation) loadComments(nextContinuation, true);
});

loadComments();
</script>
</body>
</html>`;
}
