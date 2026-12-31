import { fileURLToPath } from "node:url";
import { extractYouTubeVideoId } from "./yt-comments.ts";

// Keep these recording routes in sync with the userscript. Channel URLs
// can hand off to a separate Streamlink process and leave the playlist.
function isRecording(page: URL): boolean {
  const { hostname: host, pathname: path } = page;
  if (
    /^(?:(?:www|m)\.)?twitch\.tv$/.test(host) &&
    /^\/(?:videos\/\d+|[\w-]+\/clip\/[\w-]+)\/?$/.test(path)
  ) return true;
  if (host === "clips.twitch.tv") return /^\/[\w-]+\/?$/.test(path);
  if (/^(?:(?:www|m)\.)?kick\.com$/.test(host)) {
    return /^\/[\w-]+\/(?:videos|clips)\/[\w-]+\/?$/.test(path) ||
      (/^\/[\w-]+(?:\/clips)?\/?$/.test(path) &&
        /^clip_[\w-]+$/.test(page.searchParams.get("clip") || ""));
  }
  if (host === "v.redd.it") return /^\/[\w-]+\/?$/.test(path);
  if (/(?:^|\.)reddit\.com$/.test(host)) {
    return /^\/(?:(?:r|user)\/[\w-]+\/)?comments\/[a-z0-9]+(?:\/|$)/i.test(
      path,
    );
  }
  return /(?:^|\.)(?:x|twitter)\.com$/.test(host) &&
    /^\/(?:\w+|i\/web)\/status\/\d+(?:\/|$)/.test(path);
}

// Only accept video links for the queue. Never expose general IPC over HTTP.
export function queueUrls(urls: unknown): string[] | null {
  if (!Array.isArray(urls) || !urls.length || urls.length > 50) return null;
  const result = [];
  for (const url of urls) {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return null;
    const page = URL.parse(url);
    if (!page || page.username || page.password || page.port) return null;
    const id = extractYouTubeVideoId(page.href);
    if (id) result.push("https://www.youtube.com/watch?v=" + id);
    else if (isRecording(page)) result.push(page.href);
    else return null;
  }
  return result;
}

// The launcher's --allow-read and --allow-write don't cover Windows device
// paths. Use the same named-pipe API as timestamp seeking, but keep one
// connection per queue so comment polling doesn't start a process each time.
const relay = fileURLToPath(new URL("./queue-pipe.ps1", import.meta.url));

export class MpvPipe {
  private child: Deno.ChildProcess;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private serial = Promise.resolve();
  private nextId = 0;
  private pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private closed = false;
  onPrediction?: (url: string) => void;
  readonly exited: Promise<void>;

  constructor(id: string) {
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(id)) {
      throw Error("Invalid player ID");
    }
    this.child = new Deno.Command("powershell.exe", {
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        relay,
        id,
      ],
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    this.writer = this.child.stdin.getWriter();
    this.exited = this.listen();
  }

  private async listen() {
    let buffer = "";
    try {
      for await (
        const text of this.child.stdout.pipeThrough(new TextDecoderStream())
      ) {
        buffer += text;
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          const reply = JSON.parse(line);
          if (reply.event === "property-change" && reply.name === "user-data/bridge/next") {
            this.onPrediction?.(typeof reply.data === "string" ? reply.data : "");
            continue;
          }
          const waiter = this.pending.get(reply.request_id);
          if (!waiter) continue; // unsolicited mpv events
          this.pending.delete(reply.request_id);
          if (reply.error === "success") waiter.resolve(reply.data);
          else waiter.reject(Error(reply.error));
        }
      }
    } catch {
      /* No automatic resend. mpv may have processed a partial batch. */
    } finally {
      this.close();
      await this.child.status;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.pending.values()) {
      waiter.reject(Error("mpv pipe closed"));
    }
    this.pending.clear();
    this.writer.close().catch(() => {});
    try {
      this.child.kill();
    } catch { /* already exited */ }
  }

  send(commands: unknown[][]) {
    const result = this.serial.then(async () => {
      if (this.closed) throw Error("mpv pipe closed");
      let message = "";
      const replies = commands.map((command) => {
        const request_id = ++this.nextId;
        message += JSON.stringify({ command, request_id }) + "\n";
        return new Promise<unknown>((resolve, reject) =>
          this.pending.set(request_id, { resolve, reject })
        );
      });
      const timer = setTimeout(() => this.close(), 5500);
      try {
        const [data] = await Promise.all([
          Promise.all(replies),
          this.writer.write(new TextEncoder().encode(message)),
        ]);
        return data;
      } finally {
        clearTimeout(timer);
      }
    });
    this.serial = result.then(() => {}, () => {});
    return result;
  }
}

export class PlaybackQueues {
  private players = new Map<string, MpvPipe | null>();
  private predictions = new Map<string, (url: string) => void>();
  private destinations = new Set<string>();
  add(id: string, destination = true) {
    this.players.set(id, null);
    if (destination) this.destinations.add(id);
  }
  remove(id: string) {
    this.predictions.delete(id);
    this.players.get(id)?.close();
    this.players.delete(id);
    this.destinations.delete(id);
  }
  watch(id: string, predict: (url: string) => void) {
    this.predictions.set(id, predict);
    this.connect(id);
  }
  private connect(id: string) {
    if (!this.players.has(id)) throw Error("Player closed");
    let pipe = this.players.get(id);
    if (!pipe) {
      pipe = new MpvPipe(id);
      this.players.set(id, pipe);
      const predict = this.predictions.get(id);
      if (predict) {
        pipe.onPrediction = predict;
        pipe.send([["observe_property", 1, "user-data/bridge/next"]]).catch(() => {});
      }
      pipe.exited.then(() => {
        if (this.players.get(id) === pipe) this.players.set(id, null);
      });
    }
    return pipe;
  }
  async restore(id: string, pid: number, onExit: () => void) {
    this.add(id);
    try {
      const pipe = this.connect(id);
      const [actual] = await pipe.send([["get_property", "pid"]]);
      if (actual !== pid) throw Error("Player changed");
      pipe.exited.then(onExit);
    } catch {
      this.remove(id);
      onExit();
    }
  }
  async currentPath(id: string) {
    const [path] = await this.connect(id).send([["get_property", "path"]]);
    return typeof path === "string" ? path : "";
  }
  async clock(id: string) {
    const [path, time] = await this.connect(id).send([
      ["get_property", "path"],
      ["get_property", "time-pos"],
    ]);
    if (typeof path !== "string" || typeof time !== "number") {
      throw Error("Player starting");
    }
    return { path, time };
  }
  append(urls: string[]) {
    const id = Array.from(this.destinations).at(-1);
    if (!id) return null;
    const done = this.appendBatch(id, urls);
    return { id, done };
  }
  private async appendBatch(id: string, urls: string[]) {
    const replies = await this.connect(id).send([
      ...urls.map((url) => ["loadfile", url, "append-play"]),
      ["get_property", "playlist-count"],
    ]);
    return replies.at(-1);
  }
}
