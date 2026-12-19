// Localhost HTTP bridge for mpv + Streamlink (runs on bundled deno.exe)
// Listens on 127.0.0.1:47832 with GET /health and POST /play

const HOST = "127.0.0.1";
const PORT = 47832;

// Resolve mpv.exe in parent directory of mpv-handler/
const scriptUrl = new URL(import.meta.url);
const scriptDir = decodeURIComponent(scriptUrl.pathname)
  .replace(/^\/([A-Za-z]:)/, "$1")
  .replace(/\/[^/]+$/, "")
  .replace(/\//g, "\\");
const mpvDir = scriptDir.replace(/\\[^\\]+$/, "");
const mpvExe = `${mpvDir}\\mpv.exe`;

const RESERVED_TWITCH = new Set([
  "directory", "videos", "downloads", "jobs", "p", "settings",
  "subscriptions", "inventory", "wallet", "drops", "search",
  "turbo", "login", "signup", "moderator", "popout",
]);

function isTwitchLiveUrl(url: string): boolean {
  const m = url.match(/^https?:\/\/(?:www\.|m\.)?twitch\.tv\/([A-Za-z0-9_]+)\/?(?:\?.*)?$/i);
  if (!m) return false;
  return !RESERVED_TWITCH.has(m[1].toLowerCase());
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
    return jsonResponse({ ok: true, mpv: mpvExe });
  }

  // Note: No Access-Control-Allow-Origin header is set on purpose.
  // Regular websites are blocked by browser CORS, while GM_xmlhttpRequest bypasses CORS cleanly.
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
      if (isTwitchLiveUrl(url) && (await hasStreamlink())) {
        const child = new Deno.Command("streamlink", {
          args: ["--player", mpvExe, "--twitch-low-latency", url, "best"],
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

      const child = new Deno.Command(mpvExe, {
        args,
        cwd: mpvDir,
        stdout: "null",
        stderr: "null",
      }).spawn();
      child.unref();
      return jsonResponse({ ok: true, launcher: "mpv" });
    } catch (err) {
      return jsonResponse({ ok: false, error: String(err) }, 500);
    }
  }

  return jsonResponse({ ok: false, error: "Not found" }, 404);
});
