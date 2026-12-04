import { admit, aborted, ADDRESS, bad, clientIp, periodError, safeLog } from "@/lib/guard";
import { statementKey } from "@/lib/jobs";
import { buildPayslip } from "@/lib/payslip";
import { CURRENCIES, type Currency } from "@/lib/types";

export const maxDuration = 300;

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
  const release = admit(ip, statementKey(address, from, to, currency), "Too many statements in a minute. Wait a little and try again.");
  if (release instanceof Response) return release;
  try {
    const result = await buildPayslip(address, from, to, currency, req.signal, ip);
    // 202: not every covered transaction is priced yet; the same request continues from cache.
    return Response.json(result, { status: result.status === "computing" ? 202 : 200 });
  } catch (e) {
    safeLog(e);
    if (aborted(e)) return bad("Request cancelled.", 499);
    return bad("Could not build the statement right now. Try again in a minute.", 502);
  } finally {
    release();
  }
}
