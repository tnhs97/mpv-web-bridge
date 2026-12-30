type Channel = { site: "Twitch" | "Kick"; key: string };
export type Emote = {
  name: string;
  id: string;
  overlay: boolean;
  width: number;
};
type Active = {
  name: string;
  id: string;
  flags?: number;
  data?: {
    flags?: number;
    host?: { files?: { name: string; width: number; height: number }[] };
  };
};

export function parseSet(items: Active[]): Emote[] {
  const result: Emote[] = [];
  for (const item of items) {
    // Active names include broadcaster aliases. The active flag controls layering.
    if (
      !item || !/^[a-zA-Z0-9]{24,26}$/.test(item.id) ||
      typeof item.name !== "string" || !item.name || /\s/.test(item.name)
    ) continue;
    const file = item.data?.host?.files?.find((f) => f.name === "2x.webp");
    const aspect = file?.height && file.width ? file.width / file.height : 1;
    result.push({
      name: item.name,
      id: item.id,
      overlay: Boolean((item.flags ?? 0) & 1),
      width: Math.min(160, Math.max(8, Math.round(28 * aspect))),
    });
  }
  return result;
}

async function get(url: string) {
  const res = await fetch(url, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(6000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw Error("Emote service unavailable");
  return await res.json();
}

// Bound the number of retained sets and share requests across players.
const cache = new Map<string, { expires: number; data: Promise<Emote[]> }>();
function cached(key: string, load: () => Promise<Emote[]>) {
  const existing = cache.get(key);
  if (existing && existing.expires > Date.now()) return existing.data;
  cache.delete(key);
  if (cache.size >= 24) cache.delete(cache.keys().next().value!);
  const entry = { expires: Date.now() + 15 * 60_000, data: load() };
  cache.set(key, entry);
  entry.data.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry.data;
}

async function channelSet({ site, key }: Channel) {
  let id = key;
  if (site === "Kick") {
    if (!/^[\w-]+$/.test(key)) throw Error("Invalid channel");
    const channel = await get("https://kick.com/api/v2/channels/" + key);
    // Kick replay uses channel_id. 7TV connections use the account's user_id.
    id = String(channel?.user_id ?? channel?.user?.id);
  }
  if (!/^\d+$/.test(id)) throw Error("Missing broadcaster ID");
  const user = await get(
    "https://7tv.io/v3/users/" + site.toLowerCase() + "/" + id,
  );
  return parseSet(user?.emote_set?.emotes ?? []);
}

export async function emotesFor(channel: Channel) {
  const [global, local] = await Promise.allSettled([
    cached("global", async () => {
      const set = await get("https://7tv.io/v3/emote-sets/global");
      if (!set?.emotes) throw Error("Missing global set");
      return parseSet(set.emotes);
    }),
    cached(channel.site + "/" + channel.key, () => channelSet(channel)),
  ]);
  const byName = new Map<string, Emote>();
  for (const set of [global, local]) {
    if (set.status === "fulfilled") {
      for (const item of set.value) byName.set(item.name, item);
    }
  }
  return {
    emotes: [...byName.values()],
    retry: global.status === "rejected" || local.status === "rejected",
  };
}
