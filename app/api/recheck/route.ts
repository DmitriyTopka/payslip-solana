import { admit, aborted, ADDRESS, bad, clientIp, periodError, safeLog } from "@/lib/guard";
import { duplicateRows } from "@/lib/statement";
import { MAX_RECHECK_ROWS, recheck, type RecheckInput } from "@/lib/recheck";
import { CURRENCIES, type Currency } from "@/lib/types";

export const maxDuration = 300;

// POST /api/recheck: reads the listed transactions from the chain again and fetches their
// prices and rates again. Body: { address, from, to, currency, rows: [{ signature, mint, ts }] }.
// Only these keys are sent; the signed link itself stays in the browser.
// Same limits, budget and cache as the statement. Logs: only error kinds (lib/guard safeLog).
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

export async function POST(req: Request) {
  let body: Partial<RecheckInput>;
  try {
    body = await req.json();
  } catch {
    return bad("Body must be JSON.");
  }
  const { address = "", from = "", to = "", rows } = body;
  const currency = String(body.currency ?? "").toUpperCase() as Currency;
  if (!ADDRESS.test(address)) return bad("That does not look like a Solana wallet address.");
  const periodBad = periodError(from, to);
  if (periodBad) return bad(periodBad);
  if (!CURRENCIES.includes(currency)) return bad(`Currency must be one of ${CURRENCIES.join(", ")}.`);
  if (!Array.isArray(rows) || !rows.length) return bad("No rows to recheck.");
  if (rows.length > MAX_RECHECK_ROWS) return bad(`At most ${MAX_RECHECK_ROWS} rows can be rechecked at once.`);
  const fromTs = Date.parse(from + "T00:00:00Z") / 1000;
  const toTs = Date.parse(to + "T23:59:59Z") / 1000;
  for (const r of rows) {
    if (!r || !SIG.test(String(r.signature)) || !ADDRESS.test(String(r.mint)) || !Number.isInteger(r.ts) || r.ts < fromTs || r.ts > toTs) {
      return bad("Each row needs a transaction signature, a token mint and a time inside the period.");
    }
  }
  // A signed statement must not count one payment twice.
  if (duplicateRows(rows.map((r) => ({ signature: String(r?.signature), mint: String(r?.mint) }))).length) return bad("A row repeats: the same transaction and token appear twice.");
  const ip = clientIp(req);
  if (!ip) return bad("Could not identify the client.");
  const release = admit(ip, `recheck:${address}:${from}:${to}:${currency}`, "Too many rechecks in a minute. Wait a little and try again.");
  if (release instanceof Response) return release;
  try {
    const clean = rows.map((r) => ({ signature: String(r.signature), mint: String(r.mint), ts: r.ts }));
    const result = await recheck({ address, from, to, currency, rows: clean }, req.signal);
    return Response.json(result, { status: result.status === "computing" ? 202 : 200 });
  } catch (e) {
    safeLog(e);
    if (aborted(e)) return bad("Request cancelled.", 499);
    return bad("Could not recheck right now. Try again in a minute.", 502);
  } finally {
    release();
  }
}
