// Fetch with bounded memory + disk cache, per-host pacing, 429 retries and a per-request budget. Server only.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Budget } from "./budget";

const CACHE_DIR = process.env.PAYSLIP_CACHE_DIR || path.join(process.cwd(), ".cache");
const FAST = process.env.PAYSLIP_FAST_HTTP === "1"; // tests only: no pacing or backoff
const MEM_MAX = 2000; // entries, LRU
const DISK_MAX_FILES = 5000; // ~50 MB at ~10 KB per transaction
const mem = new Map<string, { t: number; data: unknown }>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, FAST ? 0 : ms));

export const FOREVER = Number.POSITIVE_INFINITY;

function memGet(k: string) {
  const v = mem.get(k);
  if (v) {
    mem.delete(k);
    mem.set(k, v); // move to newest
  }
  return v;
}
function memSet(k: string, v: { t: number; data: unknown }) {
  mem.delete(k);
  mem.set(k, v);
  while (mem.size > MEM_MAX) mem.delete(mem.keys().next().value as string);
}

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

let writes = 0;
async function pruneDisk() {
  try {
    const files = (await readdir(CACHE_DIR)).filter((f) => f.endsWith(".json"));
    if (files.length <= DISK_MAX_FILES) return;
    const withTime = await Promise.all(files.map(async (f) => ({ f, m: (await stat(path.join(CACHE_DIR, f)).catch(() => null))?.mtimeMs ?? 0 })));
    withTime.sort((a, b) => a.m - b.m);
    const drop = withTime.slice(0, files.length - Math.floor(DISK_MAX_FILES * 0.8));
    await Promise.all(drop.map(({ f }) => unlink(path.join(CACHE_DIR, f)).catch(() => {})));
  } catch {}
}
async function diskSet(k: string, entry: { t: number; data: unknown }) {
  try {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(path.join(CACHE_DIR, k + ".json"), JSON.stringify(entry));
    if (++writes % 200 === 1) await pruneDisk();
  } catch {} // read-only fs: memory cache only
}

// Static source label only: never URL, path, query or headers (some RPC URLs carry a key in the path).
export function sourceLabel(url: string): string {
  const host = new URL(url).host;
  if (host === "api.geckoterminal.com" || url.includes("/api/v3/onchain/")) return "geckoterminal";
  if (host.endsWith("coingecko.com")) return "coingecko";
  if (host === "bank.gov.ua") return "nbu";
  return "solana-rpc";
}

export class HttpError extends Error {
  where: string;
  status: number;
  constructor(status: number, url: string) {
    const label = sourceLabel(url);
    super(`HTTP ${status} from ${label}`);
    this.where = label;
    this.status = status;
  }
}

type Opts = { ttlMs: number; headers?: Record<string, string>; body?: string; cacheNull?: boolean; budget?: Budget };

// The cache key never includes headers, so API keys stay out of it.
export async function cachedJson<T = unknown>(url: string, opts: Opts): Promise<T> {
  const k = keyOf(url, opts.body);
  const m = memGet(k);
  if (m && Date.now() - m.t <= opts.ttlMs) return m.data as T;
  const d = await diskGet(k, opts.ttlMs);
  if (d) {
    memSet(k, d);
    return d.data as T;
  }
  const host = new URL(url).host;
  for (let i = 0; i < 6; i++) {
    opts.budget?.spend(); // counts retries too
    await pace(host);
    opts.budget?.check();
    let r: Response;
    try {
      r = await fetch(url, {
        method: opts.body ? "POST" : "GET",
        headers: { accept: "application/json", ...(opts.body ? { "content-type": "application/json" } : {}), ...opts.headers },
        body: opts.body,
        cache: "no-store",
        signal: opts.budget?.signal,
      });
    } catch {
      opts.budget?.check();
      await sleep(1000 * (i + 1));
      continue;
    }
    if (r.status === 429 || r.status >= 500) {
      const ra = Number(r.headers.get("retry-after"));
      await sleep(Math.min(ra > 0 ? ra * 1000 : 2500 * (i + 1), 15000));
      continue;
    }
    if (r.status === 404 && opts.cacheNull) {
      const entry = { t: Date.now(), data: null };
      memSet(k, entry);
      await diskSet(k, entry);
      return null as T;
    }
    if (!r.ok) throw new HttpError(r.status, url);
    const data = await r.json();
    const entry = { t: Date.now(), data };
    memSet(k, entry);
    await diskSet(k, entry);
    return data as T;
  }
  throw new HttpError(429, url);
}
