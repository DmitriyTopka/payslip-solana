import { BudgetError } from "@/lib/budget";
import { HttpError } from "@/lib/http";
import { jobClients } from "@/lib/jobs";
import { buildPayslip } from "@/lib/payslip";
import { CURRENCIES, type Currency } from "@/lib/types";

export const maxDuration = 300;

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Simple in-memory limit per client IP and minute.
const RATE_LIMIT = 30; // "computing" answers are retried by the page, so allow a few more
const WINDOW_MS = 60_000;
const hits = new Map<string, number[]>();
function allow(ip: string) {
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
// Platform-set headers only; the left X-Forwarded-For entry is client-controlled.
function clientIp(req: Request): string | null {
  const ip = req.headers.get("x-vercel-forwarded-for")?.split(",")[0].trim() || req.headers.get("x-real-ip")?.trim();
  if (ip) return ip;
  return process.env.NODE_ENV !== "production" ? "local" : null;
}

// Global cap on statements built at the same time.
// At most 3 clients at once, counting both requests in progress and background
// transaction readers (lib/jobs) that outlive a request.
const MAX_CONCURRENT = 3;
const runningByIp = new Set<string>(); // at most 1 statement per client at a time

function bad(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}

// Our code logs only the error kind, status and source label: never the address, query, headers or API key.
// The Next.js dev server (next dev) prints every request URL, address included; next start does not.
function safeLog(e: unknown) {
  if (e instanceof HttpError) console.error(`payslip failed: HTTP ${e.status} ${e.where}`);
  else if (e instanceof BudgetError) console.error(`payslip stopped: ${e.kind}`);
  else console.error(`payslip failed: ${(e as Error)?.name ?? "Error"}`);
}

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const address = (q.get("address") || "").trim();
  const today = new Date().toISOString().slice(0, 10);
  const to = q.get("to") || today;
  const from = q.get("from") || new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
  const currency = (q.get("currency") || "UAH").toUpperCase() as Currency;

  if (!ADDRESS.test(address)) return bad("That does not look like a Solana wallet address.");
  if (!DATE.test(from) || !DATE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) return bad("Dates must look like 2026-11-30.");
  if (from > to) return bad("The start date is after the end date.");
  if (to > today) return bad("The end date is in the future.");
  if ((Date.parse(to) - Date.parse(from)) / 86400_000 > 366) return bad("Pick a period of one year or less.");
  if (!CURRENCIES.includes(currency)) return bad(`Currency must be one of ${CURRENCIES.join(", ")}.`);
  const ip = clientIp(req);
  if (!ip) return bad("Could not identify the client.");
  if (!allow(ip)) return bad("Too many statements in a minute. Wait a little and try again.", 429);
  if (runningByIp.has(ip)) return bad("Your previous statement is still being built. Wait for it to finish.", 429);

  const busy = new Set([...runningByIp, ...jobClients()]);
  if (!busy.has(ip) && busy.size >= MAX_CONCURRENT) return bad("The service is busy building other statements. Try again in a minute.", 429);
  runningByIp.add(ip);
  try {
    const result = await buildPayslip(address, from, to, currency, req.signal, ip);
    // 202: not every covered transaction is priced yet; the same request continues from cache.
    return Response.json(result, { status: result.status === "computing" ? 202 : 200 });
  } catch (e) {
    safeLog(e);
    if (e instanceof BudgetError && e.kind === "aborted") return bad("Request cancelled.", 499);
    return bad("Could not build the statement right now. Try again in a minute.", 502);
  } finally {
    runningByIp.delete(ip);
  }
}
