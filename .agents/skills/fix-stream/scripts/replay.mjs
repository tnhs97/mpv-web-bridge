// Offline only. Execute the trusted checkout, never page code.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { pathToFileURL } from "node:url";

const source = readFileSync(
  new URL("../../../../userscript/mpv-forwarder.user.js", import.meta.url),
  "utf8",
);
const noop = () => {};

export function replay(events) {
  const frames = new Map();
  const ids = new Map();
  let winner = null;
  function createFrame(name) {
    const location = new URL("https://" + name + ".invalid/watch");
    const window = { location };
    window.self = window;
    window.top = window;
    const listeners = {};
    const on = (key, fn) => (listeners[key] ??= []).push(fn);
    const fire = (key, value) => listeners[key]?.forEach((fn) => fn(value));
    const frame = { fire };
    if (name !== "top") {
      window.top = {
        postMessage: (data) => {
          frame.report = data;
          frames.get("top").fire("message", { data, source: window });
        },
      };
    }
    window.addEventListener = on;
    window.dispatchEvent = (e) => {
      frame.report = e.detail;
      fire(e.type, e);
    };
    const toast = { classList: { toggle: noop, add: noop } };
    const document = {
      addEventListener: on,
      getElementById: (id) => id === "mpv-forwarder-toast" ? toast : null,
      querySelectorAll: (selector) =>
        selector === "video, video source" ? [{ src: frame.src }] : [],
      querySelector: () => null,
    };
    const context = {
      window,
      document,
      location,
      URL,
      navigator: { userAgent: "fixture" },
      CustomEvent: class {
        constructor(type, init) {
          this.type = type;
          this.detail = init.detail;
        }
      },
      setInterval: noop,
      setTimeout: noop,
      clearTimeout: noop,
      GM_getValue: () => ["top.invalid"],
      GM_setValue: noop,
      GM_registerMenuCommand: (label, fn) => {
        if (label.startsWith("Play detected")) frame.play = fn;
      },
      GM_xmlhttpRequest: (request) => {
        winner = JSON.parse(request.data).url;
      },
    };
    // Expose closure-local entry points in memory only. Fail on incompatible refactors.
    const anchor =
      'document.addEventListener("loadstart", scanVideoTags, true);';
    if (!source.includes(anchor)) throw Error("Update replay hook");
    runInNewContext(
      source.replace(
        anchor,
        "window.hooks = {reportStream, inspectManifestContent, scanVideoTags, reported, IGNORE_URL_RE, isAudioOnlyHlsPath};\n" +
          anchor,
      ).replace(
        "let detectedStream = null;",
        "let detectedStream = null; window.selected = () => detectedStream;",
      ),
      context,
    );
    frame.hooks = window.hooks;
    frame.selected = window.selected;
    frames.set(name, frame);
    return frame;
  }
  const top = createFrame("top");
  return events.map(
    ({ frame = "top", via, url, type = "", head = "" }, index) => {
      if (
        !/^[a-z][a-z0-9-]{0,30}$/.test(frame) || typeof frame !== "string" ||
        ![url, type, head].every((x) => typeof x === "string")
      ) throw Error();
      const f = frames.get(frame) ?? createFrame(frame);
      const h = f.hooks;
      const id = index + 1;
      const duplicate = h.reported.has(url);
      f.report = null;
      if (via === "resource") h.reportStream(url);
      else if (via === "manifest") h.inspectManifestContent(url, type, head);
      else if (via === "video") {
        f.src = url;
        h.scanVideoTags();
      } else throw Error();
      const data = f.report;
      if (data) ids.set(data, id);
      winner = null;
      top.play();
      if (!winner) throw Error();
      const selected = top.selected();
      const selectedId = selected ? ids.get(selected) : null;
      if (
        winner !== (selected?.url ?? "https://top.invalid/watch") ||
        (selected && !selectedId)
      ) throw Error();
      let reason;
      if (data) {
        reason = selected === data ? "selected" : "reported, lost ranking";
      } else if (!/^https?:/i.test(url)) {
        reason = "check scheme or DOM resolution";
      } else if (h.IGNORE_URL_RE.test(url)) reason = "ignore pattern";
      else if (duplicate) reason = "already reported in frame";
      else if (h.isAudioOnlyHlsPath(new URL(url).pathname)) {
        reason = "audio path";
      } else reason = "unrecognized";
      return {
        id,
        kind: data?.kind ?? null,
        priority: data?.priority ?? null,
        reason,
        selectedId,
      };
    },
  );
}

if (
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const input = JSON.parse(readFileSync(0, "utf8").replace(/^\uFEFF/, ""));
    console.log(JSON.stringify(replay(input), null, 2));
  } catch {
    console.error("Replay failed. Check fixture syntax and userscript hooks.");
    process.exitCode = 1;
  }
}
