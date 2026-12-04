// Fetch with bounded memory + disk cache, per-host pacing, 429 retries and a per-request budget. Server only.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BudgetError, type Budget } from "./budget";

// The cache folder is run-time data: turbopackIgnore keeps it (and the whole project) out of the build trace.
const CACHE_DIR = process.env.PAYSLIP_CACHE_DIR || path.join(/* turbopackIgnore: true */ process.cwd(), ".cache");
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

// Helius free plan: 10 requests per second for the whole key. One token bucket for the whole
// server (every job and request shares it), bursts of 2 at most. The rate adapts: it starts at
// 8 per second, halves on a 429 and goes up by one after 10 answers in a row without one.
export const HELIUS_HOST = "mainnet.helius-rpc.com";
export const HELIUS_RPS = 8;
const HELIUS_MIN_RPS = 1;
const HELIUS_BURST = 2;
const bucket = { tokens: HELIUS_BURST, at: Date.now() };
const helius = { rps: HELIUS_RPS, streak: 0 };
export const heliusRate = () => helius.rps;
export function noteHelius(outcome: "ok" | "limited" | "other") {
  if (outcome === "limited") {
    helius.rps = Math.max(HELIUS_MIN_RPS, helius.rps / 2);
    helius.streak = 0;
  } else if (outcome === "ok" && ++helius.streak >= 10) {
    helius.rps = Math.min(HELIUS_RPS, helius.rps + 1);
    helius.streak = 0;
  }
}
export async function takeToken(rps?: number, now = () => Date.now()): Promise<void> {
  for (;;) {
    const r = rps ?? helius.rps; // read again on every turn: a 429 elsewhere slows this caller too
    const t = now();
    bucket.tokens = Math.min(HELIUS_BURST, bucket.tokens + ((t - bucket.at) / 1000) * r);
    bucket.at = t;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return;
    }
    await sleep(Math.ceil(((1 - bucket.tokens) / r) * 1000));
  }
}

const nextSlot = new Map<string, number>();
async function pace(host: string) {
  if (host === HELIUS_HOST) return takeToken();
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + hostGapMs(host));
  if (at > now) await sleep(at - now);
}

// Any api-key in a URL or a text, replaced by ***. Used for cache keys and anything that may be logged.
export function maskKey(s: string): string {
  return s.replace(/(api[-_]?key=)[A-Za-z0-9_-]+/gi, "$1***");
}

// The key is masked out of the cache key: entries survive a key change and never depend on it.
function keyOf(url: string, body?: string) {
  return createHash("sha1").update(maskKey(url) + "\n" + (body ?? "")).digest("hex");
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
  if (host === HELIUS_HOST) return "helius";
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

// An answer larger than the cap was cut off while it streamed in. Not transient: the same call
// would be as large again, so the caller treats the data as unavailable.
export class TooLargeError extends Error {
  where: string;
  constructor(url: string) {
    super(`answer from ${sourceLabel(url)} over ${MAX_BODY_BYTES} bytes`);
    this.where = sourceLabel(url);
  }
}

// Largest answer read from any source. A page of 1000 signatures is about 0.3 MB; the token
// accounts of an exchange wallet ran to 845 MB in jsonParsed.
export const MAX_BODY_BYTES = Number(process.env.PAYSLIP_MAX_BODY_BYTES) || 32 * 1024 * 1024;

// Reads the body as a stream and cancels it as soon as it passes `max` bytes.
async function readCapped(r: Response, url: string, max = MAX_BODY_BYTES): Promise<unknown> {
  const declared = Number(r.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await r.body?.cancel().catch(() => {});
    throw new TooLargeError(url);
  }
  if (!r.body) return JSON.parse(await r.text());
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel().catch(() => {});
      throw new TooLargeError(url);
    }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return JSON.parse(new TextDecoder().decode(all));
}

type Opts = { ttlMs: number; headers?: Record<string, string>; body?: string; cacheNull?: boolean; budget?: Budget; noStore?: boolean };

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
  [HELIUS_HOST]: { level: 8, min: 2, max: 8 },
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
  if (host === HELIUS_HOST) noteHelius(outcome);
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
// PAYSLIP_COUNT_FILE=<path>: calls counted by source, RPC method and status (no URL, no key),
// written to that file once a second. Used to measure the cost of one statement.
const COUNT_FILE = process.env.PAYSLIP_COUNT_FILE;
const counts: Record<string, number> = {};
let countTimer: ReturnType<typeof setInterval> | null = null;
function count(url: string, body: string | undefined, status: number | string) {
  if (!COUNT_FILE) return;
  let method = "GET";
  try {
    if (body) method = JSON.parse(body).method ?? "POST";
  } catch {}
  const k = `${sourceLabel(url)} ${method} ${status}`;
  counts[k] = (counts[k] ?? 0) + 1;
  countTimer ??= setInterval(() => void writeFile(COUNT_FILE, JSON.stringify(counts, null, 1)).catch(() => {}), 1000);
}

const inflight = new Map<string, Promise<unknown>>();
export const inflightCount = () => inflight.size;
// A shared call stops retrying after this long, whoever asked for it.
const SHARED_DEADLINE_MS = 60_000;

// The cache key never includes headers, so API keys stay out of it.
// Identical calls in flight at the same time share one request. The shared request belongs to
// nobody: it has no caller's signal or budget and its own timeout, so one caller giving up
// does not fail the others. Each caller pays one call from its own budget and waits for the
// shared answer only as long as its own deadline and signal allow.
export async function cachedJson<T = unknown>(url: string, opts: Opts): Promise<T> {
  const k = keyOf(url, opts.body);
  const hit = await readCache(k, opts.ttlMs);
  if (hit) return hit.data as T;
  const budget = opts.budget;
  budget?.spend(); // every caller, first or joining, pays for the call
  let shared = inflight.get(k) as Promise<T> | undefined;
  if (!shared) {
    const p = fetchJson<T>(url, k, opts);
    shared = p;
    inflight.set(k, p);
    const drop = () => {
      if (inflight.get(k) === p) inflight.delete(k);
    };
    p.then(drop, drop);
  }
  if (!budget) return shared;
  return waitFor(shared, budget);
}

// The shared promise raced against one caller's deadline and abort signal.
function waitFor<T>(shared: Promise<T>, budget: Budget): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (budget.signal?.aborted) return reject(new BudgetError("aborted"));
    const onAbort = () => finish(() => reject(new BudgetError("aborted")));
    const timer = setTimeout(() => finish(() => reject(new BudgetError("deadline"))), Math.max(0, budget.remainingMs()));
    let done = false;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      budget.signal?.removeEventListener("abort", onAbort);
      f();
    };
    budget.signal?.addEventListener("abort", onAbort, { once: true });
    shared.then(
      (v) => finish(() => resolve(v)),
      (e) => finish(() => reject(e)),
    );
  });
}

type Attempt<T> = { done: true; value: T } | { done: false; backoffMs: number };

async function fetchJson<T>(url: string, k: string, opts: Opts): Promise<T> {
  const host = new URL(url).host;
  const started = Date.now();
  const left = () => SHARED_DEADLINE_MS - (Date.now() - started);
  for (let i = 0; i < 6; i++) {
    await acquire(host);
    let outcome: "ok" | "limited" | "other" = "other";
    let a: Attempt<T>;
    try {
      a = await attempt<T>(url, k, opts, i, left, (o) => (outcome = o));
    } finally {
      release(host, outcome);
    }
    if (a.done) return a.value;
    // Back off with the adaptive slot released, so other calls to the host can use it.
    await sleep(a.backoffMs);
  }
  throw new HttpError(429, url);
}

// One try. Holds the host slot only while the request is on the wire.
async function attempt<T>(url: string, k: string, opts: Opts, i: number, left: () => number, mark: (o: "ok" | "limited" | "other") => void): Promise<Attempt<T>> {
  await pace(new URL(url).host);
  // A started call finishes (up to 10 s) even after its callers gave up: the answer is cached for the retry.
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  let r: Response;
  try {
    r = await fetch(url, {
      method: opts.body ? "POST" : "GET",
      headers: { accept: "application/json", ...(opts.body ? { "content-type": "application/json" } : {}), ...opts.headers },
      body: opts.body,
      cache: "no-store",
      signal: timeout,
    });
  } catch {
    count(url, opts.body, "timeout");
    if (DEBUG) console.log(maskKey(`http ${sourceLabel(url)} timeout`));
    if (left() > 2000) return { done: false, backoffMs: 1000 * (i + 1) };
    throw new HttpError(408, url);
  }
  count(url, opts.body, r.status);
  if (r.status === 429 || r.status === 413 || r.status >= 500) {
    mark(r.status === 429 || r.status === 413 ? "limited" : "other");
    if (DEBUG) console.log(maskKey(`http ${sourceLabel(url)} ${r.status}`));
    const ra = Number(r.headers.get("retry-after"));
    const wait = Math.min(ra > 0 ? ra * 1000 : 2000 * (i + 1), 15000);
    // Never sleep past the shared deadline: report the source as unavailable instead.
    if (wait >= left() - 500) throw new HttpError(r.status === 413 ? 429 : r.status, url);
    return { done: false, backoffMs: wait };
  }
  if (r.status === 404 && opts.cacheNull) {
    mark("ok");
    await writeCache(k, null);
    return { done: true, value: null as T };
  }
  if (!r.ok) throw new HttpError(r.status, url);
  let data: unknown;
  try {
    data = await readCapped(r, url); // the 10 s timeout covers the body too
  } catch (e) {
    if (e instanceof TooLargeError) throw e;
    count(url, opts.body, "timeout");
    if (left() > 2000) return { done: false, backoffMs: 1000 * (i + 1) };
    throw new HttpError(408, url); // a body cut by the timeout or the network: transient
  }
  mark("ok");
  if (!opts.noStore) await writeCache(k, data);
  return { done: true, value: data as T };
}

// JSON-RPC batch: several calls of one method in one HTTP request (Helius accepts up to 100
// getTransaction per request). Each call is cached under the same key as when sent alone, so
// single and batched reads share the cache. Each call not in cache pays one call of the budget.
export type RpcItem<T> = { jsonrpc?: string; id?: number; result?: T; error?: { code?: number } };
export async function cachedRpcBatch<T>(url: string, method: string, items: { params: unknown[]; ttlMs: number }[], budget?: Budget): Promise<RpcItem<T>[]> {
  const singles = items.map((it) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: it.params }));
  const out: RpcItem<T>[] = new Array(items.length);
  const miss: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const hit = await readCache(keyOf(url, singles[i]), items[i].ttlMs);
    if (hit) out[i] = hit.data as RpcItem<T>;
    else miss.push(i);
  }
  if (!miss.length) return out;
  for (let j = 0; j < miss.length; j++) budget?.spend();
  const body = JSON.stringify(miss.map((i, j) => ({ jsonrpc: "2.0", id: j, method, params: items[i].params })));
  const p = fetchJson<RpcItem<T>[] | RpcItem<T>>(url, keyOf(url, body), { ttlMs: 0, body, noStore: true });
  const answer = budget ? await waitFor(p, budget) : await p;
  // A batch refused as a whole comes back as one error object: every call gets it.
  const list = Array.isArray(answer) ? answer : miss.map(() => answer);
  const byId = new Map(list.map((x, j) => [typeof x.id === "number" ? x.id : j, x]));
  for (let j = 0; j < miss.length; j++) {
    const i = miss[j];
    const x = byId.get(j) ?? { error: { code: -1 } };
    const single = { jsonrpc: "2.0", id: 1, ...(x.error ? { error: x.error } : { result: x.result ?? null }) } as RpcItem<T>;
    out[i] = single;
    if (!x.error) await writeCache(keyOf(url, singles[i]), single);
  }
  return out;
}
