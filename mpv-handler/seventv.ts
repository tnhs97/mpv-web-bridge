type Channel = { site: "Twitch" | "Kick"; key: string };
export type Emote = {
  name: string;
  id: string;
  overlay: boolean;
  width: number;
};
export type EmoteCatalogResult = {
  emotes: Emote[];
  retry: boolean;
  refreshing: boolean;
  revision: string;
};
export type CatalogCacheStatus = {
  enabled: boolean;
  dir: string;
  memoryEntries: number;
  diskEntries: number;
  hits: number;
  staleHits: number;
  misses: number;
  backgroundRefreshes: number;
  errors: number;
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
type MemoryEntry = {
  key: string;
  emotes: Emote[];
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
};
type CatalogFile = {
  version: 1;
  key: string;
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
  emotes: Emote[];
};
type KickMapEntry = {
  userId: string;
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
};
type KickMapFile = {
  version: 1;
  entries: Record<string, KickMapEntry>;
};
type LookupResult =
  | { status: "fulfilled"; value: Emote[]; refreshing: boolean; retry: boolean }
  | { status: "rejected"; refreshing: boolean };

const FRESH_MS = 15 * 60_000;
const STALE_MS = 7 * 24 * 3600_000;
const EXTENDED_FALLBACK_MS = 30 * 24 * 3600_000;
const KICK_MAP_FRESH_MS = 24 * 3600_000;
const KICK_MAP_STALE_MS = 30 * 24 * 3600_000;
const MAX_MEMORY_ENTRIES = 32;
const MAX_DISK_FILES = 256;
const CATALOG_FILE = /^(?:global|twitch-\d+|kick-[\w-]+)\.json$/;
const KICK_MAP_FILE = "kick-channel-map.json";
const EMOTE_ID_RE = /^[a-zA-Z0-9]{24,26}$/;
const NUMERIC_ID_RE = /^\d+$/;
const KICK_SLUG_RE = /^[\w-]+$/;

export function parseSet(items: Active[]): Emote[] {
  const result: Emote[] = [];
  for (const item of items) {
    // Active names include broadcaster aliases. The active flag controls layering.
    if (
      !item || !EMOTE_ID_RE.test(item.id) ||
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

function isValidEmote(item: unknown): item is Emote {
  if (!item || typeof item !== "object") return false;
  const e = item as Record<string, unknown>;
  return typeof e.name === "string" && e.name.length > 0 &&
    !/\s/.test(e.name) &&
    typeof e.id === "string" && EMOTE_ID_RE.test(e.id) &&
    typeof e.overlay === "boolean" &&
    typeof e.width === "number" && Number.isFinite(e.width) &&
    e.width >= 8 && e.width <= 160;
}

function computeRevision(emotes: Emote[]): string {
  const canonical = emotes
    .map((e) => `${e.name}:${e.id}:${e.overlay ? 1 : 0}:${e.width}`)
    .sort()
    .join("\n");
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  const trimmed = dir.replace(/[\\/]+$/, "");
  return `${trimmed}${sep}${name}`;
}

function resolveCacheConfig(): { enabled: boolean; dir: string } {
  const flag = (Deno.env.get("MPV_EMOTE_CATALOG_CACHE") ?? "").trim()
    .toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") {
    return { enabled: false, dir: "" };
  }
  const custom = (Deno.env.get("MPV_EMOTE_CATALOG_CACHE_DIR") ?? "").trim();
  if (custom) return { enabled: true, dir: custom };
  const localAppData = (Deno.env.get("LOCALAPPDATA") ?? "").trim();
  if (!localAppData) return { enabled: false, dir: "" };
  return {
    enabled: true,
    dir: joinPath(localAppData, "mpv-web-bridge\\cache\\catalogs"),
  };
}

function normalizeChannel(channel: Channel): {
  site: "Twitch" | "Kick";
  key: string;
  cacheKey: string;
  filename: string;
} {
  const raw = channel.key.trim();
  if (channel.site === "Twitch") {
    if (!NUMERIC_ID_RE.test(raw)) throw Error("Missing broadcaster ID");
    return {
      site: "Twitch",
      key: raw,
      cacheKey: `Twitch/${raw}`,
      filename: `twitch-${raw}.json`,
    };
  }
  const slug = raw.toLowerCase();
  if (!KICK_SLUG_RE.test(slug)) throw Error("Invalid channel");
  return {
    site: "Kick",
    key: slug,
    cacheKey: `Kick/${slug}`,
    filename: `kick-${slug}.json`,
  };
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
const memory = new Map<string, MemoryEntry>();
const inFlight = new Map<string, Promise<MemoryEntry>>();
const kickMapInFlight = new Map<string, Promise<string>>();
let kickMapMemory = new Map<string, KickMapEntry>();
let kickMapLoadedDir: string | null = null;
const stats = {
  hits: 0,
  staleHits: 0,
  misses: 0,
  backgroundRefreshes: 0,
  errors: 0,
};

function setMemoryEntry(entry: MemoryEntry) {
  memory.delete(entry.key);
  while (memory.size >= MAX_MEMORY_ENTRIES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
  memory.set(entry.key, entry);
}

function getMemoryEntry(key: string): MemoryEntry | undefined {
  const entry = memory.get(key);
  if (!entry) return undefined;
  // Touch for LRU ordering.
  memory.delete(key);
  memory.set(key, entry);
  return entry;
}

function removeFileBestEffort(filePath: string) {
  try {
    Deno.removeSync(filePath);
  } catch {
    // Best-effort cleanup only.
  }
}

function atomicWriteJson(dir: string, filename: string, payload: unknown) {
  const target = joinPath(dir, filename);
  const tmp = joinPath(
    dir,
    `.tmp-${Deno.pid}-${crypto.randomUUID().slice(0, 8)}.tmp`,
  );
  try {
    Deno.mkdirSync(dir, { recursive: true });
    Deno.writeTextFileSync(tmp, JSON.stringify(payload));
    Deno.renameSync(tmp, target);
  } catch {
    stats.errors++;
    removeFileBestEffort(tmp);
  }
}

function pruneDiskCatalogs(dir: string) {
  try {
    const entries: { path: string; mtime: number }[] = [];
    for (const item of Deno.readDirSync(dir)) {
      if (
        !item.isFile || !CATALOG_FILE.test(item.name) ||
        item.name === KICK_MAP_FILE
      ) continue;
      const full = joinPath(dir, item.name);
      try {
        const st = Deno.statSync(full);
        entries.push({ path: full, mtime: st.mtime?.getTime() ?? 0 });
      } catch {
        // Ignore vanished file.
      }
    }
    if (entries.length <= MAX_DISK_FILES) return;
    entries.sort((a, b) => a.mtime - b.mtime);
    const excess = entries.length - MAX_DISK_FILES;
    for (let i = 0; i < excess; i++) {
      removeFileBestEffort(entries[i].path);
    }
  } catch {
    // Cache pruning is best-effort.
  }
}

function readCatalogFromDisk(
  dir: string,
  filename: string,
  expectedKey: string,
): MemoryEntry | null {
  const filePath = joinPath(dir, filename);
  let raw: string;
  try {
    raw = Deno.readTextFileSync(filePath);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) stats.errors++;
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CatalogFile>;
    if (
      !parsed || typeof parsed !== "object" ||
      parsed.version !== 1 ||
      parsed.key !== expectedKey ||
      typeof parsed.fetchedAt !== "number" ||
      !Number.isFinite(parsed.fetchedAt) || parsed.fetchedAt <= 0 ||
      typeof parsed.freshUntil !== "number" ||
      !Number.isFinite(parsed.freshUntil) ||
      typeof parsed.staleUntil !== "number" ||
      !Number.isFinite(parsed.staleUntil) ||
      !Array.isArray(parsed.emotes) ||
      !parsed.emotes.every(isValidEmote)
    ) {
      stats.errors++;
      removeFileBestEffort(filePath);
      return null;
    }
    const entry: MemoryEntry = {
      key: expectedKey,
      emotes: parsed.emotes,
      fetchedAt: parsed.fetchedAt,
      freshUntil: parsed.freshUntil,
      staleUntil: parsed.staleUntil,
    };
    setMemoryEntry(entry);
    return entry;
  } catch {
    stats.errors++;
    removeFileBestEffort(filePath);
    return null;
  }
}

function writeCatalogToDisk(dir: string, filename: string, entry: MemoryEntry) {
  const payload: CatalogFile = {
    version: 1,
    key: entry.key,
    fetchedAt: entry.fetchedAt,
    freshUntil: entry.freshUntil,
    staleUntil: entry.staleUntil,
    emotes: entry.emotes,
  };
  atomicWriteJson(dir, filename, payload);
  pruneDiskCatalogs(dir);
}

function ensureKickMapLoaded(dir: string) {
  if (kickMapLoadedDir === dir) return;
  kickMapLoadedDir = dir;
  kickMapMemory = new Map<string, KickMapEntry>();
  const filePath = joinPath(dir, KICK_MAP_FILE);
  let raw: string;
  try {
    raw = Deno.readTextFileSync(filePath);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) stats.errors++;
    return;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<KickMapFile>;
    if (
      !parsed || typeof parsed !== "object" ||
      parsed.version !== 1 ||
      !parsed.entries || typeof parsed.entries !== "object" ||
      Array.isArray(parsed.entries)
    ) {
      stats.errors++;
      removeFileBestEffort(filePath);
      return;
    }
    for (const [slug, val] of Object.entries(parsed.entries)) {
      if (!KICK_SLUG_RE.test(slug) || slug !== slug.toLowerCase()) continue;
      if (!val || typeof val !== "object") continue;
      const e = val as Record<string, unknown>;
      if (
        typeof e.userId === "string" && NUMERIC_ID_RE.test(e.userId) &&
        typeof e.fetchedAt === "number" && Number.isFinite(e.fetchedAt) &&
        e.fetchedAt > 0 &&
        typeof e.freshUntil === "number" && Number.isFinite(e.freshUntil) &&
        typeof e.staleUntil === "number" && Number.isFinite(e.staleUntil)
      ) {
        kickMapMemory.set(slug, {
          userId: e.userId,
          fetchedAt: e.fetchedAt,
          freshUntil: e.freshUntil,
          staleUntil: e.staleUntil,
        });
      }
    }
  } catch {
    stats.errors++;
    removeFileBestEffort(filePath);
  }
}

function persistKickMap(dir: string) {
  const entries: Record<string, KickMapEntry> = {};
  for (const [slug, entry] of kickMapMemory.entries()) {
    entries[slug] = entry;
  }
  const payload: KickMapFile = { version: 1, entries };
  atomicWriteJson(dir, KICK_MAP_FILE, payload);
}

function refreshKickUserId(slug: string, dir: string): Promise<string> {
  const existing = kickMapInFlight.get(slug);
  if (existing) return existing;
  const task = (async () => {
    const channel = await get("https://kick.com/api/v2/channels/" + slug);
    // Kick replay uses channel_id. 7TV connections use the account's user_id.
    const id = String(channel?.user_id ?? channel?.user?.id ?? "");
    if (!NUMERIC_ID_RE.test(id)) throw Error("Missing broadcaster ID");
    const now = Date.now();
    kickMapMemory.set(slug, {
      userId: id,
      fetchedAt: now,
      freshUntil: now + KICK_MAP_FRESH_MS,
      staleUntil: now + KICK_MAP_STALE_MS,
    });
    if (dir) persistKickMap(dir);
    return id;
  })();
  kickMapInFlight.set(slug, task);
  task.finally(() => {
    if (kickMapInFlight.get(slug) === task) kickMapInFlight.delete(slug);
  }).catch(() => {});
  return task;
}

async function resolveKickUserId(slug: string): Promise<string> {
  const cfg = resolveCacheConfig();
  if (cfg.enabled && cfg.dir) ensureKickMapLoaded(cfg.dir);
  const now = Date.now();
  const cached = kickMapMemory.get(slug);
  if (cached) {
    if (now < cached.freshUntil) return cached.userId;
    if (now < cached.staleUntil) {
      refreshKickUserId(slug, cfg.enabled ? cfg.dir : "").catch(() => {
        stats.errors++;
      });
      return cached.userId;
    }
  }
  return await refreshKickUserId(slug, cfg.enabled ? cfg.dir : "");
}

function startCatalogRefresh(
  key: string,
  filename: string,
  load: () => Promise<Emote[]>,
  background: boolean,
): Promise<MemoryEntry> {
  const existing = inFlight.get(key);
  if (existing) return existing;
  if (background) stats.backgroundRefreshes++;
  const task = (async () => {
    const emotes = await load();
    const now = Date.now();
    const entry: MemoryEntry = {
      key,
      emotes,
      fetchedAt: now,
      freshUntil: now + FRESH_MS,
      staleUntil: now + STALE_MS,
    };
    setMemoryEntry(entry);
    const cfg = resolveCacheConfig();
    if (cfg.enabled && cfg.dir) writeCatalogToDisk(cfg.dir, filename, entry);
    return entry;
  })();
  inFlight.set(key, task);
  task.finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }).catch(() => {});
  return task;
}

async function lookupCatalog(
  key: string,
  filename: string,
  load: () => Promise<Emote[]>,
): Promise<LookupResult> {
  const now = Date.now();
  let entry = getMemoryEntry(key);
  if (!entry) {
    const cfg = resolveCacheConfig();
    if (cfg.enabled && cfg.dir) {
      entry = readCatalogFromDisk(cfg.dir, filename, key) ?? undefined;
    }
  }

  if (entry) {
    if (now < entry.freshUntil) {
      stats.hits++;
      return {
        status: "fulfilled",
        value: entry.emotes,
        refreshing: false,
        retry: false,
      };
    }
    if (now < entry.staleUntil) {
      stats.staleHits++;
      startCatalogRefresh(key, filename, load, true).catch(() => {
        stats.errors++;
      });
      return {
        status: "fulfilled",
        value: entry.emotes,
        refreshing: true,
        retry: false,
      };
    }
  }

  stats.misses++;
  try {
    const refreshed = await startCatalogRefresh(key, filename, load, false);
    return {
      status: "fulfilled",
      value: refreshed.emotes,
      refreshing: false,
      retry: false,
    };
  } catch {
    if (entry && now < entry.fetchedAt + EXTENDED_FALLBACK_MS) {
      return {
        status: "fulfilled",
        value: entry.emotes,
        refreshing: false,
        retry: true,
      };
    }
    return { status: "rejected", refreshing: false };
  }
}

async function channelSet(site: "Twitch" | "Kick", key: string) {
  let id = key;
  if (site === "Kick") {
    id = await resolveKickUserId(key);
  }
  if (!NUMERIC_ID_RE.test(id)) throw Error("Missing broadcaster ID");
  const user = await get(
    "https://7tv.io/v3/users/" + site.toLowerCase() + "/" + id,
  );
  return parseSet(user?.emote_set?.emotes ?? []);
}

export async function emotesFor(
  channel: Channel,
): Promise<EmoteCatalogResult> {
  const globalPromise = lookupCatalog("global", "global.json", async () => {
    const set = await get("https://7tv.io/v3/emote-sets/global");
    if (!set?.emotes) throw Error("Missing global set");
    return parseSet(set.emotes);
  });

  let localPromise: Promise<LookupResult>;
  try {
    const norm = normalizeChannel(channel);
    localPromise = lookupCatalog(
      norm.cacheKey,
      norm.filename,
      () => channelSet(norm.site, norm.key),
    );
  } catch {
    localPromise = Promise.resolve({ status: "rejected", refreshing: false });
  }

  const [global, local] = await Promise.all([globalPromise, localPromise]);
  const byName = new Map<string, Emote>();
  for (const set of [global, local]) {
    if (set.status === "fulfilled") {
      for (const item of set.value) byName.set(item.name, item);
    }
  }
  const emotes = [...byName.values()];
  return {
    emotes,
    retry: global.status === "rejected" || global.retry ||
      local.status === "rejected" || local.retry,
    refreshing: global.refreshing || local.refreshing,
    revision: computeRevision(emotes),
  };
}

export function catalogCacheStatus(): CatalogCacheStatus {
  const cfg = resolveCacheConfig();
  let diskEntries = 0;
  if (cfg.enabled && cfg.dir) {
    try {
      for (const item of Deno.readDirSync(cfg.dir)) {
        if (item.isFile && (CATALOG_FILE.test(item.name) || item.name === KICK_MAP_FILE)) diskEntries++;
      }
    } catch {
      // Directory may not exist yet.
    }
  }
  return {
    enabled: cfg.enabled,
    dir: cfg.dir,
    memoryEntries: memory.size,
    diskEntries,
    hits: stats.hits,
    staleHits: stats.staleHits,
    misses: stats.misses,
    backgroundRefreshes: stats.backgroundRefreshes,
    errors: stats.errors,
  };
}

export function resetEmoteCatalogMemoryForTests() {
  memory.clear();
  inFlight.clear();
  kickMapInFlight.clear();
  kickMapMemory.clear();
  kickMapLoadedDir = null;
  stats.hits = 0;
  stats.staleHits = 0;
  stats.misses = 0;
  stats.backgroundRefreshes = 0;
  stats.errors = 0;
}
