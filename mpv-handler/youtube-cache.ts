// Keep mpv's native ytdl_hook in charge of formats, headers, chapters and subtitles.
// Only speculate for options we can reproduce exactly. The adapter checks again
// against mpv's actual argv before handing over any bytes.
const TTL = 90_000;
const MAX_BYTES = 12 * 1024 * 1024;
const now = Date.now;

function exists(path: string) {
  try {
    return Deno.statSync(path).isFile;
  } catch {
    return false;
  }
}

export function youtubeExtractor(dir: string) {
  const packed = dir + "\\yt-dlp.exe";
  try {
    const { size, mtime } = Deno.statSync(packed);
    const fast = dir + "\\yt-dlp-fast\\" + size + "-" + mtime?.getTime() +
      "\\yt-dlp.exe";
    if (exists(fast)) return fast;
  } catch { /* allow mpv to find yt-dlp */ }
  return packed;
}

export function expectedOptions(dir: string): string[] | null {
  try {
    const root = dir + "\\portable_config\\";
    let config = Deno.readTextFileSync(root + "mpv.conf");
    if (exists(root + "mpv.local.conf")) {
      config += "\n" + Deno.readTextFileSync(root + "mpv.local.conf");
    }
    const formats = [...config.matchAll(/^ytdl-format=(.+)$/gm)];
    const format = formats.at(-1)?.[1].trim();
    if (!format || format === "ytdl") return null;
    const args = [
      "--no-warnings",
      "-J",
      "--flat-playlist",
      "--sub-format",
      "ass/srt/best",
      "--format",
      format,
    ];
    const raw = config.match(/^\s*ytdl-raw-options.*$/gm) ?? [];
    if (raw.length) {
      const match = /^ytdl-raw-options=cookies-from-browser=([\w-]+)$/.exec(
        raw[0]!.trim(),
      );
      if (!match || raw.length > 1) return null;
      args.push("--cookies-from-browser", match[1]);
    }
    return [
      ...args,
      "--sub-langs",
      "all",
      "--write-srt",
      "--no-playlist",
      "--",
    ];
  } catch {
    return null;
  }
}

interface Metadata {
  id: string;
  live_status?: string;
  is_live?: boolean;
  availability?: string;
  age_limit?: number;
  url?: string;
  requested_formats?: { url?: string }[];
}

export function validUntil(info: Metadata, start: number) {
  if (info.is_live || !["not_live", "was_live"].includes(info.live_status ?? "")) return 0;
  let until = start + TTL;
  const tracks = info.requested_formats ?? [info];
  if (!tracks.length) return 0;
  for (const track of tracks) {
    if (!track.url || !URL.canParse(track.url)) return 0;
    const expiry = new URL(track.url).searchParams.get("expire");
    if (expiry !== null) {
      if (!/^\d+$/.test(expiry)) return 0;
      until = Math.min(until, Number(expiry) * 1000 - 60_000);
    }
  }
  return until;
}

type Result = {
  data: Uint8Array<ArrayBuffer>;
  until: number;
  reusable: boolean;
};
type Job = {
  promise: Promise<Result | null>;
  until: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Ticket = { key: string; options: string[]; url: string; job: Job; used: boolean };
type Prediction = {next?: Ticket; retry?: ReturnType<typeof setTimeout>};
type PlayerEnv = {
  MPV_YT_TICKET: string;
  MPV_YT_PORT: string;
  MPV_YT_FALLBACK: string;
  MPV_YT_QUEUE?: string;
};

export class YoutubeCache {
  private jobs = new Map<string, Job>();
  private tickets = new Map<string, Ticket>();
  private queues = new Map<string, Prediction>();
  private nextSpeculation = 0;
  private busy = 0;
  private options: string[] | null;
  private adapter: string;
  private extractor: string;
  private fallback: string;
  private enabled: boolean;
  private disableReason?: string;

  constructor(
    private dir: string,
    private scripts: string,
    private port: number,
  ) {
    this.adapter = scripts + "\\youtube-cache.exe";
    this.extractor = youtubeExtractor(dir);
    this.fallback = dir + "\\yt-dlp.exe";
    this.options = expectedOptions(dir);
    const disabledByEnv = Deno.env.get("MPV_YT_CACHE") === "0";
    const hasFallback = exists(this.fallback);
    const hasAdapter = exists(this.adapter);
    const hasRetry = exists(scripts + "\\youtube-retry.lua");
    this.enabled = !disabledByEnv && hasFallback;
    if (!hasAdapter || !hasRetry) {
      this.options = null;
    }
    if (disabledByEnv) {
      this.disableReason = "disabled-by-env";
    } else if (!hasFallback) {
      this.disableReason = "yt-dlp-missing";
    } else if (!hasAdapter) {
      this.disableReason = "adapter-missing";
    } else if (!hasRetry) {
      this.disableReason = "retry-script-missing";
    } else if (!this.options) {
      this.disableReason = "unsupported-ytdl-raw-options";
    }
  }

  protected async extract(id: string, options: string[]): Promise<Result | null> {
    this.busy++;
    try {
      const out = await new Deno.Command(this.extractor, {
        args: [...options, "https://www.youtube.com/watch?v=" + id],
        cwd: this.dir,
        stdin: "null",
        stdout: "piped",
        stderr: "null",
        signal: AbortSignal.timeout(22_000),
      }).output();
      if (!out.success || !out.stdout.length || out.stdout.length > MAX_BYTES) {
        return null;
      }
      const meta: Metadata = JSON.parse(new TextDecoder().decode(out.stdout));
      if (meta.id !== id) return null;
      const until = validUntil(meta, now());
      // Private, age-gated and live results may satisfy a current play, but
      // must never be reused for another launch.
      const reusable = until > now() && meta.availability === "public" &&
        !meta.age_limit;
      if (!until && !meta.is_live) return null;
      return {
        data: out.stdout,
        until: meta.is_live ? now() + 2000 : until,
        reusable,
      };
    } catch {
      return null;
    } finally {
      this.busy--;
    }
  }

  private job(id: string, play: boolean, options = this.options!) {
    const key = JSON.stringify([id, options]);
    const previous = this.jobs.get(key);
    if (previous && previous.until > now()) return previous;
    if (!play && (this.busy || now() < this.nextSpeculation)) return;
    if (!play) this.nextSpeculation = now() + 5000;
    const job: Job = { promise: this.extract(id, options), until: now() + 23000 };
    this.jobs.set(key, job);
    job.promise.then((result) => {
      if (this.jobs.get(key) !== job) return;
      // A click just after a failed prefetch goes straight to stock yt-dlp.
      // Retain only a null result during this brief retry cooldown.
      job.until = !result ? now() + 10000 : result.reusable ? result.until : 0;
      const remaining = job.until - now();
      if (remaining <= 0) {
        this.jobs.delete(key);
      } else {
        job.timer = setTimeout(() => this.jobs.delete(key), remaining);
      }
    });
    if (previous) clearTimeout(previous.timer);
    if (this.jobs.size > 4) {
      const oldest = this.jobs.keys().next().value!;
      clearTimeout(this.jobs.get(oldest)?.timer);
      this.jobs.delete(oldest);
    }
    return job;
  }

  status() {
    const cache = this.enabled && !!this.options;
    const mode = Deno.env.get("MPV_YT_PREFETCH");
    const prefetch = !cache || mode === "0" ? "off" : mode === "hover" ? "hover" : "watch";
    return {
      cache,
      prefetch,
      unpacked: this.enabled && this.extractor !== this.fallback,
      ...(cache ? {} : { reason: this.disableReason }),
    };
  }

  prefetch(id: string, hover: boolean) {
    const { prefetch } = this.status();
    if (prefetch === "watch" || (hover && prefetch === "hover")) {
      this.job(id, false);
    }
  }

  // A queue can start on a VOD, Short or timed link that must be opened
  // normally. Install the adapter for later entries without rewriting that URL.
  launch(id: string | null, url: string, args: string[], format?: string, queue = false): PlayerEnv | undefined {
    if (!this.enabled) return;
    const page = new URL(url);
    const timed = page.hash ||
      ["t", "start", "end", "time_continue", "clip"].some((k) =>
        page.searchParams.has(k)
      );
    const first = id && this.options && !timed && page.pathname === "/watch";
    const predict = queue && !format && this.status().prefetch === "watch";
    if (!first && !predict) {
      if (id) args.push("--script-opts-append=ytdl_hook-ytdl_path=" + this.extractor);
      return;
    }
    const ticket = crypto.randomUUID();
    if (first && id && this.options) {
      const options = [...this.options];
      if (format) options[options.indexOf("--format") + 1] = format;
      const job = this.job(id, true, options)!;
      this.tickets.set(ticket, { key: JSON.stringify([id, options]), options, url, job, used: false });
      setTimeout(() => this.tickets.delete(ticket), 35000);
    }
    if (predict) this.queues.set(ticket, {});
    args.push(
      "--script-opts-append=ytdl_hook-ytdl_path=" + this.adapter,
      "--script=" + this.scripts + "\\youtube-retry.lua",
    );
    return {
      MPV_YT_TICKET: ticket,
      MPV_YT_PORT: String(this.port),
      MPV_YT_FALLBACK: !first && id ? this.extractor : this.fallback,
      ...(predict ? { MPV_YT_QUEUE: "1" } : {}),
    };
  }

  forget(token: string) {
    clearTimeout(this.queues.get(token)?.retry);
    this.queues.delete(token);
    this.tickets.delete(token);
  }

  predict(token: string, url: string) {
    const current = this.queues.get(token);
    if (!current || !this.options) return;
    clearTimeout(current.retry);
    const slot: Prediction = {};
    this.queues.set(token, slot);
    const match = /^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/.exec(url);
    if (!match) return;
    const options = this.options;
    const id = match[1];
    const prepare = () => {
      if (this.queues.get(token) !== slot) return;
      const job = this.job(id, false, options);
      if (job) {
        slot.next = { key: JSON.stringify([id, options]), options, url, job, used: false };
      } else {
        // A foreground extraction or a recent hover has priority.
        slot.retry = setTimeout(prepare, Math.max(500, this.nextSpeculation - now()));
      }
    };
    prepare();
  }

  async claim(req: Request) {
    const key = req.headers.get("x-mpv-ticket") ?? "";
    const length = Number(req.headers.get("content-length"));
    if ((!this.tickets.has(key) && !this.queues.has(key)) || req.headers.has("origin") || !length || length > 16384) {
      return new Response(null, { status: 403 });
    }
    const command = await req.text();
    const next = this.queues.get(key)?.next;
    const first = this.tickets.get(key);
    const matches = (t?: Ticket) => t && command === [...t.options, t.url].join("\0");
    const ticket = matches(next) ? next : matches(first) ? first : undefined;
    if (!ticket) return new Response(null, { status: 204 });
    const { key: jobKey, job } = ticket;
    if (ticket.used) {
      // The same mpv process is retrying a failed open. Force a fresh extraction.
      if (this.jobs.get(jobKey) === job) {
        clearTimeout(job.timer);
        this.jobs.delete(jobKey);
      }
      if (first === ticket) this.tickets.delete(key);
      return new Response(null, { status: 204 });
    }
    ticket.used = true;
    const result = await job.promise;
    if (!result || !(result.until > now()) || (ticket === next && !result.reusable)) {
      return new Response(null, { status: 204 });
    }
    return new Response(result.data, {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "application/json",
      },
    });
  }
}
