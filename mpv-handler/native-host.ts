import { Buffer } from "node:buffer";

const BACKGROUND_FLAG = "--background-benchmark-v1";

// mpv stays a direct child of the bridge for queue ownership and reconnection.
export interface TwitchHostOptions {
  channel: string;
  chatterinoExe: string;
}

export interface HostOptions {
  twitch?: TwitchHostOptions;
  background?: boolean;
}

export interface NativeHost {
  wid: number;
  close: () => void;
}

export function buildHostArgs(
  port: number,
  ipc: string,
  options?: HostOptions,
): string[] {
  const args = [String(port), ipc];
  if (options?.background) {
    if (options.twitch) throw Error("Background benchmarks cannot launch Chatterino");
    args.unshift(BACKGROUND_FLAG);
  }
  const twitch = options?.twitch;
  if (twitch?.channel && twitch.chatterinoExe) {
    args.push("--twitch", twitch.channel, twitch.chatterinoExe);
  }
  return args;
}

export async function openHost(
  dir: string,
  port: number,
  ipc: string,
  log: (s: string) => void,
  options?: HostOptions,
): Promise<NativeHost | null> {
  if (
    Deno.build.os !== "windows" || Deno.env.get("MPV_BRIDGE_PANEL") === "edge"
  ) return null;
  const exe = dir + "\\mpv-host.exe";
  const twitch = options?.twitch?.channel && options.twitch.chatterinoExe
    ? options.twitch
    : null;
  const args = buildHostArgs(port, ipc, options);
  let child: Deno.ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!(await Deno.stat(exe)).isFile) return null;
    if (options?.background && !Buffer.from(await Deno.readFile(exe)).includes(BACKGROUND_FLAG)) {
      log("Benchmark skipped. Native host lacks background support.");
      return null;
    }
    child = new Deno.Command(exe, {
      args,
      stdout: "piped",
      stderr: "null",
      stdin: "null",
      windowsRawArguments: false,
    }).spawn();
    const reader = child.stdout.pipeThrough(new TextDecoderStream())
      .getReader();
    timer = setTimeout(() => reader.cancel().catch(() => {}), 8000);
    let line = "";
    while (!line.includes("\n") && line.length < 64) {
      const { value, done } = await reader.read();
      if (done) break;
      line += value;
    }
    await reader.cancel();
    const wid = Number(line.trim());
    if (!Number.isInteger(wid) || wid <= 0 || wid > 0xffffffff) {
      throw Error("no video window");
    }
    child.unref();
    log(
      twitch
        ? `Native host ready for #${twitch.channel} (${ipc})`
        : `Native sidebar ready for ${ipc}`,
    );
    let closed = false;
    return {
      wid,
      close: () => {
        if (closed) return;
        closed = true;
        try {
          child?.kill();
        } catch { /* already closed */ }
      },
    };
  } catch (error) {
    try {
      child?.kill();
    } catch { /* already closed */ }
    if (options?.background) {
      log(`Background benchmark unavailable: ${error}`);
    } else if (!(error instanceof Deno.errors.NotFound)) {
      log(
        twitch
          ? `Native host unavailable, using standalone Chatterino: ${error}`
          : `Native sidebar unavailable, using Edge: ${error}`,
      );
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}
