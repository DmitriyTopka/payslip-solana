// Fetch with bounded memory + disk cache, per-host pacing, 429 retries and a per-request budget. Server only.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BudgetError, type Budget } from "./budget";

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
  if (host === "api.mainnet-beta.solana.com") return 250; // public limit is 40 calls per 10 s per method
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

const NOT_FOUND_TTL_MS = 3600_000; // a 404 may turn into data later
const CALL_TIMEOUT_MS = 10_000;

// Transient failure: rate limit, server error or timeout. A retry later can succeed.
export function isTransient(e: unknown): boolean {
  return e instanceof HttpError && (e.status === 408 || e.status === 429 || e.status >= 500);
}

const fresh = (entry: { t: number; data: unknown }, ttlMs: number) =>
  Date.now() - entry.t <= (entry.data === null ? Math.min(ttlMs, NOT_FOUND_TTL_MS) : ttlMs);

async function readCache(k: string, ttlMs: number) {
  const m = memGet(k);
  if (m && fresh(m, ttlMs)) return m;
  const d = await diskGet(k, FOREVER);
  if (d && fresh(d, ttlMs)) {
    memSet(k, d);
    return d;
  }
  return null;
}
async function writeCache(k: string, data: unknown) {
  const entry = { t: Date.now(), data };
  memSet(k, entry);
  await diskSet(k, entry);
}

// Named cache entries (e.g. a frozen list of transactions for one statement).
export async function snapshotGet<T>(name: string, ttlMs: number): Promise<T | null> {
  const e = await readCache(keyOf("snapshot:" + name), ttlMs);
  return e ? (e.data as T) : null;
}
export async function snapshotSet(name: string, data: unknown) {
  await writeCache(keyOf("snapshot:" + name), data);
}

// Adaptive concurrency for the public mainnet-beta RPC: halve on 429/413, grow slowly on success.
const ADAPTIVE: Record<string, { level: number; min: number; max: number }> = {
  "api.mainnet-beta.solana.com": { level: 12, min: 2, max: 16 },
};
const active = new Map<string, number>();
const waiters = new Map<string, (() => void)[]>();
async function acquire(host: string) {
  const a = ADAPTIVE[host];
  if (!a) return;
  while ((active.get(host) ?? 0) >= Math.floor(a.level)) await new Promise<void>((r) => waiters.set(host, [...(waiters.get(host) ?? []), r]));
  active.set(host, (active.get(host) ?? 0) + 1);
}
function release(host: string, outcome: "ok" | "limited" | "other") {
  const a = ADAPTIVE[host];
  if (!a) return;
  active.set(host, (active.get(host) ?? 1) - 1);
  if (outcome === "limited") a.level = Math.max(a.min, a.level / 2);
  if (outcome === "ok") a.level = Math.min(a.max, a.level + 0.25);
  const w = waiters.get(host) ?? [];
  waiters.set(host, []);
  for (const r of w) r();
}

// Debug counters (no URLs): PAYSLIP_DEBUG_HTTP=1 prints a line per non-200 answer.
const DEBUG = process.env.PAYSLIP_DEBUG_HTTP === "1";

const inflight = new Map<string, Promise<unknown>>();

// The cache key never includes headers, so API keys stay out of it.
// Identical calls in flight at the same time share one request.
export async function cachedJson<T = unknown>(url: string, opts: Opts): Promise<T> {
  const k = keyOf(url, opts.body);
  const hit = await readCache(k, opts.ttlMs);
  if (hit) return hit.data as T;
  const running = inflight.get(k);
  if (running) return running as Promise<T>;
  const p = fetchJson<T>(url, k, opts);
  inflight.set(k, p);
  try {
    return await p;
  } finally {
    inflight.delete(k);
  }
}

async function fetchJson<T>(url: string, k: string, opts: Opts): Promise<T> {
  const host = new URL(url).host;
  const budget = opts.budget;
  for (let i = 0; i < 6; i++) {
    budget?.spend(); // counts retries too; no new call after the deadline
    await acquire(host);
    let outcome: "ok" | "limited" | "other" = "other";
    try {
      await pace(host);
      // A started call is allowed to finish (up to 10 s) even past the deadline: its answer is cached for the retry.
      const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
      let r: Response;
      try {
        r = await fetch(url, {
          method: opts.body ? "POST" : "GET",
          headers: { accept: "application/json", ...(opts.body ? { "content-type": "application/json" } : {}), ...opts.headers },
          body: opts.body,
          cache: "no-store",
          signal: budget?.signal ? AbortSignal.any([budget.signal, timeout]) : timeout,
        });
      } catch {
        if (budget?.signal?.aborted) throw new BudgetError("aborted");
        if (DEBUG) console.log(`http ${sourceLabel(url)} timeout`);
        if (!budget || budget.remainingMs() > 2000) {
          await sleep(1000 * (i + 1));
          continue;
        }
        throw new HttpError(408, url);
      }
      if (r.status === 429 || r.status === 413 || r.status >= 500) {
        outcome = r.status === 429 || r.status === 413 ? "limited" : "other";
        if (DEBUG) console.log(`http ${sourceLabel(url)} ${r.status}`);
        const ra = Number(r.headers.get("retry-after"));
        const wait = Math.min(ra > 0 ? ra * 1000 : 2000 * (i + 1), 15000);
        // Never sleep past the deadline: report the source as unavailable instead.
        if (budget && wait >= budget.remainingMs() - 500) throw new HttpError(r.status === 413 ? 429 : r.status, url);
        await sleep(wait);
        continue;
      }
      if (r.status === 404 && opts.cacheNull) {
        outcome = "ok";
        await writeCache(k, null);
        return null as T;
      }
      if (!r.ok) throw new HttpError(r.status, url);
      const data = await r.json();
      outcome = "ok";
      await writeCache(k, data);
      return data as T;
    } finally {
      release(host, outcome);
    }
  }
  throw new HttpError(429, url);
}
