// Fetch public playlist text only. No media or page scripts are loaded.
import { replay } from "../.agents/skills/fix-stream/scripts/replay.mjs";

for (const path of ["bipbop_adv_example_hevc/master", "adv_dv_atmos/main", "av1-sample/av1-sample"]) {
  const url = "https://devstreaming-cdn.apple.com/videos/streaming/examples/" + path + ".m3u8";
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw Error(String(res.status));
  const bytes = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  const child = text.split(/\r?\n/).find(line => line && !line.startsWith("#"));
  if (!child || !text.startsWith("#EXTM3U")) throw Error("Unexpected playlist");
  const row = { via: "manifest", url, head: new TextDecoder().decode(bytes.slice(0, 4096)) };
  console.log(JSON.stringify({
    path,
    mediaTag: text.indexOf("#EXT-X-MEDIA:"),
    variantTag: text.indexOf("#EXT-X-STREAM-INF"),
    masterThenChild: replay([row, { via: "resource", url: new URL(child, url).href }]),
    resourceThenBody: replay([{ via: "resource", url }, row]),
  }));
}
