import { admit, aborted, bad, clientIp, periodError, readLimited, safeLog } from "@/lib/guard";
import { recheck } from "@/lib/recheck";
import { DamagedLink, duplicateRows, MAX_INFLATED_BYTES, validatePayload, verifyStatement, type LinkPayload } from "@/lib/statement";

export const maxDuration = 300;

// POST /api/recheck with the signed statement { c, sig } from the link. The signature is checked
// here before any external call: only a statement its wallet signed is rechecked, so this is not
// a free price service. Rows are read again from the chain, prices and rates fetched again.
// Same limits, budget and cache as the statement. Logs: only error kinds (lib/guard safeLog).
export async function POST(req: Request) {
  const raw = await readLimited(req, MAX_INFLATED_BYTES);
  if (!raw) return bad("The statement is too large.", 413);
  let p: LinkPayload;
  try {
    p = validatePayload(JSON.parse(new TextDecoder().decode(raw)));
  } catch (e) {
    return bad(e instanceof DamagedLink ? e.message : "Body must be the signed statement as JSON.");
  }
  const { c, sig } = p;
  const periodBad = periodError(c.from, c.to);
  if (periodBad) return bad(periodBad);
  if (!c.rows.length && !c.excluded.length) return bad("Nothing to recheck.");
  // A signed statement must not count one payment twice. (A row outside the period is not refused
  // here: the check page marks just that row.)
  if (duplicateRows([...c.rows, ...c.excluded]).length) return bad("A row repeats: the same transaction and token appear twice.");
  // The signature only filters out junk and edited links. It is not access control: anyone can
  // sign a statement with their own key. lib/recheck therefore fetches prices only for payments
  // the chain really shows.
  if (!(await verifyStatement(c, sig))) return bad("The signature does not match this statement, so it is not rechecked.", 403);
  const ip = clientIp(req);
  if (!ip) return bad("Could not identify the client.");
  const release = admit(ip, `recheck:${c.wallet}:${c.from}:${c.to}:${c.currency}`, "Too many rechecks in a minute. Wait a little and try again.");
  if (release instanceof Response) return release;
  try {
    const result = await recheck(c, req.signal, ip);
    return Response.json(result, { status: result.status === "computing" ? 202 : 200 });
  } catch (e) {
    safeLog(e);
    if (aborted(e)) return bad("Request cancelled.", 499);
    return bad("Could not recheck right now. Try again in a minute.", 502);
  } finally {
    release();
  }
}
