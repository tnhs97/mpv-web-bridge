// Localhost HTTP bridge for mpv + Streamlink (runs on bundled deno.exe)
// Listens on 127.0.0.1:47832 with GET /health and POST /play

const HOST = "127.0.0.1";
const PORT = 47832;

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
logLine(`Bridge starting on ${HOST}:${PORT} | mpvExe=${mpvExe}`);

const RESERVED_TWITCH = new Set([
  "directory", "videos", "downloads", "jobs", "p", "settings",
  "subscriptions", "inventory", "wallet", "drops", "search",
  "turbo", "login", "signup", "moderator", "popout",
]);

const RESERVED_KICK = new Set([
  "browse", "categories", "following", "search", "settings", "dashboard",
  "terms-of-service", "privacy-policy", "community-guidelines", "dmca-policy",
  "help", "about", "auth", "login", "register", "transactions", "subscriptions", "profile",
]);

function isTwitchLiveUrl(url: string): boolean {
  const m = url.match(/^https?:\/\/(?:www\.|m\.)?twitch\.tv\/([A-Za-z0-9_]+)\/?(?:\?.*)?$/i);
  if (!m) return false;
  return !RESERVED_TWITCH.has(m[1].toLowerCase());
}

function isKickLiveUrl(url: string): boolean {
  const m = url.match(/^https?:\/\/(?:www\.|m\.)?kick\.com\/([A-Za-z0-9_-]+)\/?(?:\?.*)?$/i);
  if (!m) return false;
  return !RESERVED_KICK.has(m[1].toLowerCase());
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

Deno.serve({ hostname: HOST, port: PORT }, async (req: Request) => {
  const { pathname } = new URL(req.url);

  if (req.method === "GET" && pathname === "/health") {
    return jsonResponse({ ok: true, mpv: mpvExe, exists: fileExists(mpvExe) });
  }

  // No Access-Control-Allow-Origin header: regular websites are blocked by CORS,
  // while Tampermonkey/Violentmonkey GM_xmlhttpRequest bypasses CORS cleanly.
  if (req.method === "POST" && pathname === "/play") {
    if (req.headers.get("x-mpv-bridge") !== "1") {
      return jsonResponse({ ok: false, error: "Forbidden" }, 403);
    }

    let payload: { url?: string; referer?: string; ua?: string };
    try {
      payload = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
    }

    const url = typeof payload.url === "string" ? payload.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) {
      return jsonResponse({ ok: false, error: "Invalid URL" }, 400);
    }

    const referer =
      typeof payload.referer === "string" && /^https?:\/\//i.test(payload.referer.trim())
        ? payload.referer.trim()
        : "";
    const ua =
      typeof payload.ua === "string" ? payload.ua.replace(/[\r\n]/g, "").trim() : "";

    try {
      const isTwitchLive = isTwitchLiveUrl(url);
      const isKickLive = !isTwitchLive && isKickLiveUrl(url);
      if ((isTwitchLive || isKickLive) && (await hasStreamlink())) {
        const slArgs = ["--player", mpvExe];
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
        return jsonResponse({ ok: true, launcher: "streamlink" });
      }

      const args: string[] = [];
      if (referer) args.push(`--referrer=${referer}`);
      if (ua) args.push(`--user-agent=${ua}`);
      args.push("--", url);

      logLine(`Launching mpv: ${mpvExe} ${args.join(" ")}`);
      const child = new Deno.Command(mpvExe, {
        args,
        cwd: mpvDir,
        stdout: "null",
        stderr: "null",
      }).spawn();
      child.unref();
      return jsonResponse({ ok: true, launcher: "mpv", mpv: mpvExe });
    } catch (err) {
      logLine(`Launch failed: ${String(err)}`);
      return jsonResponse({ ok: false, error: String(err) }, 500);
    }
  }

  return jsonResponse({ ok: false, error: "Not found" }, 404);
});
