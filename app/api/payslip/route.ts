import { admit, aborted, ADDRESS, allow, bad, clientIp, periodError, safeLog } from "@/lib/guard";
import { statementKey } from "@/lib/jobs";
import { buildPayslip } from "@/lib/payslip";
import { Shared } from "@/lib/shared";
import { CURRENCIES, type Computing, type Currency, type Payslip } from "@/lib/types";

export const maxDuration = 300;

// The same statement asked for by many people at once (the demo wallet) is built once and shared
// for 5 minutes (lib/shared).
const shared = new Shared<Payslip | Computing>(5 * 60_000);

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const address = (q.get("address") || "").trim();
  const today = new Date().toISOString().slice(0, 10);
  const to = q.get("to") || today;
  const from = q.get("from") || new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
  const currency = (q.get("currency") || "UAH").toUpperCase() as Currency;

  if (!ADDRESS.test(address)) return bad("That does not look like a Solana wallet address.");
  const periodBad = periodError(from, to, today);
  if (periodBad) return bad(periodBad);
  if (!CURRENCIES.includes(currency)) return bad(`Currency must be one of ${CURRENCIES.join(", ")}.`);
  const ip = clientIp(req);
  if (!ip) return bad("Could not identify the client.");
  const reply = (result: Payslip | Computing) => Response.json(result, { status: result.status === "computing" ? 202 : 200 });
  const key = statementKey(address, from, to, currency);
  const cached = shared.result(key);
  const live = cached ? null : shared.live(key);
  if (cached || live) {
    if (!allow(ip)) return bad("Too many statements in a minute. Wait a little and try again.", 429);
    try {
      return reply(cached ?? (await live!));
    } catch (e) {
      safeLog(e);
      return bad("Could not build the statement right now. Try again in a minute.", 502);
    }
  }
  const release = admit(ip, key, "Too many statements in a minute. Wait a little and try again.");
  if (release instanceof Response) return release;
  try {
    // 202: not every covered transaction is priced yet; the same request continues from cache.
    // Not tied to this request's signal: others may join the run while it goes on.
    return reply(await shared.start(key, () => buildPayslip(address, from, to, currency, undefined, ip), to >= today ? 60_000 : undefined));
  } catch (e) {
    safeLog(e);
    if (aborted(e)) return bad("Request cancelled.", 499);
    return bad("Could not build the statement right now. Try again in a minute.", 502);
  } finally {
    release();
  }
}
