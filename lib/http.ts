// Fetch with memory + disk cache, per-host pacing and 429 retries. Server only.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const CACHE_DIR = path.join(process.cwd(), ".cache");
const mem = new Map<string, { t: number; data: unknown }>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const FOREVER = Number.POSITIVE_INFINITY;

// Minimum gap between calls per host (public limits are tight).
function hostGapMs(host: string): number {
  const keyed = Boolean(process.env.COINGECKO_API_KEY);
  if (host === "pro-api.coingecko.com") return 150;
  if (host === "api.geckoterminal.com") return 2100; // ~30/min
  if (host === "api.coingecko.com") return keyed ? 150 : 2500;
  if (host === "bank.gov.ua") return 200;
  return 120; // Solana RPC
}
const nextSlot = new Map<string, number>();
async function pace(host: string) {
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + hostGapMs(host));
  if (at > now) await sleep(at - now);
}

function keyOf(url: string, body?: string) {
  return createHash("sha1").update(url + "\n" + (body ?? "")).digest("hex");
}

async function diskGet(k: string, ttlMs: number) {
  try {
    const raw = JSON.parse(await readFile(path.join(CACHE_DIR, k + ".json"), "utf8"));
    if (Date.now() - raw.t <= ttlMs) return raw;
  } catch {}
  return null;
}
async function diskSet(k: string, entry: { t: number; data: unknown }) {
  try {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(path.join(CACHE_DIR, k + ".json"), JSON.stringify(entry));
  } catch {} // read-only fs: memory cache only
}

export class HttpError extends Error {
  constructor(public status: number, public url: string) {
    super(`HTTP ${status} for ${url}`);
  }
}

type Opts = { ttlMs: number; headers?: Record<string, string>; body?: string; cacheNull?: boolean };

// The cache key never includes headers, so API keys stay out of it.
export async function cachedJson<T = unknown>(url: string, opts: Opts): Promise<T> {
  const k = keyOf(url, opts.body);
  const m = mem.get(k);
  if (m && Date.now() - m.t <= opts.ttlMs) return m.data as T;
  const d = await diskGet(k, opts.ttlMs);
  if (d) {
    mem.set(k, d);
    return d.data as T;
  }
  const host = new URL(url).host;
  for (let i = 0; i < 6; i++) {
    await pace(host);
    let r: Response;
    try {
      r = await fetch(url, {
        method: opts.body ? "POST" : "GET",
        headers: { accept: "application/json", ...(opts.body ? { "content-type": "application/json" } : {}), ...opts.headers },
        body: opts.body,
        cache: "no-store",
      });
    } catch {
      await sleep(1000 * (i + 1));
      continue;
    }
    if (r.status === 429 || r.status >= 500) {
      const ra = Number(r.headers.get("retry-after"));
      await sleep(ra > 0 ? ra * 1000 : 2500 * (i + 1));
      continue;
    }
    if (r.status === 404 && opts.cacheNull) {
      const entry = { t: Date.now(), data: null };
      mem.set(k, entry);
      await diskSet(k, entry);
      return null as T;
    }
    if (!r.ok) throw new HttpError(r.status, url);
    const data = await r.json();
    const entry = { t: Date.now(), data };
    mem.set(k, entry);
    await diskSet(k, entry);
    return data as T;
  }
  throw new HttpError(429, url);
}
