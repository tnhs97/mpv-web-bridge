import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Older hosts activate themselves at startup, before IPC can intervene.
export function requireBackgroundHost(directory = "mpv-handler", trace = null) {
  const exe = join(directory, "mpv-host.exe");
  if (process.env.MPV_BRIDGE_PANEL === "edge" ||
      !existsSync(exe)) {
    throw Error("Benchmark skipped. Select a native host built with background benchmark support.");
  }
  const binary = readFileSync(exe);
  if (!binary.includes("--background-benchmark-v1") || (trace && !binary.includes(trace))) {
    throw Error("Benchmark skipped. This host lacks background support or the requested trace.");
  }
}
