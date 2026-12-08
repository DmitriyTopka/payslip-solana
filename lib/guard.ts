// Limits shared by the statement and the recheck API: requests per IP and minute, statements
// per IP, and statements built at once across all clients. In memory, per server instance.
import { BudgetError } from "./budget";
import { realDate } from "./statement";
import { HttpError, maskKey } from "./http";
import { jobId, jobIds, MAX_PER_CLIENT, statementsOf } from "./jobs";

export const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Simple in-memory limit per client IP and minute.
const RATE_LIMIT = 30; // "computing" answers are retried by the page, so allow a few more
const WINDOW_MS = 60_000;
const hits = new Map<string, number[]>();
export function allow(ip: string) {
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= RATE_LIMIT) {
    hits.set(ip, list);
    return false;
  }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
  return true;
}
// Who the client is, for the limits. Proxy headers are trusted only where a proxy sets them:
// x-vercel-forwarded-for on Vercel, x-real-ip on Vercel or with TRUST_PROXY=1. X-Forwarded-For
// is client-controlled and never read. Without a trusted header, production fails closed; every
// request counts as one client "local" only in development or with PAYSLIP_LOCAL=1 (running on
// your own machine, as .env.example sets it).
export function clientIp(req: Request): string | null {
  const vercel = Boolean(process.env.VERCEL);
  const trustProxy = vercel || process.env.TRUST_PROXY === "1";
  const ip = (vercel ? req.headers.get("x-vercel-forwarded-for")?.split(",")[0].trim() : "") || (trustProxy ? req.headers.get("x-real-ip")?.trim() : "");
  if (ip) return ip;
  if (process.env.PAYSLIP_LOCAL === "1" || process.env.NODE_ENV !== "production") return "local";
  return null;
}

// Global cap on statements built at the same time: at most 3, counting both requests in
// progress and background transaction readers (lib/jobs) that outlive a request.
// A statement is a client IP plus address, period and currency. People behind one NAT share
// an IP, so one IP may build up to MAX_PER_CLIENT different statements at once.
const MAX_CONCURRENT = 3;
const runningByIp = new Map<string, Map<string, number>>(); // requests in progress per IP and statement

export function bad(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}

// Our code logs only the error kind, status and source label: never the address, query, headers or API key.
// The Next.js dev server (next dev) prints every request URL, address included; next start does not.
export function safeLog(e: unknown) {
  const log = (s: string) => console.error(maskKey(s)); // an api-key never reaches the log
  if (e instanceof HttpError) log(`request failed: HTTP ${e.status} ${e.where}`);
  else if (e instanceof BudgetError) log(`request stopped: ${e.kind}`);
  else log(`request failed: ${(e as Error)?.name ?? "Error"}`);
}

// Admits one request for `statement` (a key from lib/jobs statementKey, or a recheck key).
// A second tab with the same statement joins it: same slot, and the work underneath is shared
// (one background reader per statement, in-flight RPC calls shared), so it is not refused.
// Returns an error Response, or a release function to call when the request ends.
export function admit(ip: string, statement: string, rateMessage: string): Response | (() => void) {
  if (!allow(ip)) return bad(rateMessage, 429);
  const mineRunning = runningByIp.get(ip) ?? new Map<string, number>();
  const mine = new Set([...mineRunning.keys(), ...statementsOf(ip)]);
  if (!mine.has(statement) && mine.size >= MAX_PER_CLIENT) return bad("Another statement from your network is being built, retry shortly.", 429);
  const busy = new Set(jobIds());
  for (const [who, set] of runningByIp) for (const st of set.keys()) busy.add(jobId(who, st));
  if (!busy.has(jobId(ip, statement)) && busy.size >= MAX_CONCURRENT) return bad("The service is busy building other statements. Try again in a minute.", 429);
  mineRunning.set(statement, (mineRunning.get(statement) ?? 0) + 1);
  runningByIp.set(ip, mineRunning);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (mineRunning.get(statement) ?? 1) - 1;
    if (left > 0) mineRunning.set(statement, left);
    else mineRunning.delete(statement);
    if (!mineRunning.size && runningByIp.get(ip) === mineRunning) runningByIp.delete(ip);
  };
}

// Period check shared by the statement and the recheck API. Returns an error text or null.
export function periodError(from: string, to: string, today = new Date().toISOString().slice(0, 10)): string | null {
  if (!DATE.test(from) || !DATE.test(to) || !realDate(from) || !realDate(to)) return "Dates must look like 2026-11-30.";
  if (from > to) return "The start date is after the end date.";
  if (to > today) return "The end date is in the future.";
  if ((Date.parse(to) - Date.parse(from)) / 86400_000 > 366) return "Pick a period of one year or less.";
  return null;
}

// Reads the body with a running byte count and stops as soon as it passes `limit`,
// before anything is decoded or parsed. Returns null when it is too large.
export async function readLimited(req: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const part of parts) {
    out.set(part, o);
    o += part.length;
  }
  return out;
}

export const aborted = (e: unknown) => e instanceof BudgetError && e.kind === "aborted";
