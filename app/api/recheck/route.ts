import { admit, aborted, allow, bad, clientIp, periodError, readLimited, safeLog } from "@/lib/guard";
import { recheck, type RecheckResult } from "@/lib/recheck";
import { Shared } from "@/lib/shared";
import { DamagedLink, duplicateRows, MAX_INFLATED_BYTES, statementHash, validatePayload, verifyStatement, type LinkPayload } from "@/lib/statement";

export const maxDuration = 300;

// A finished recheck of one signed statement is shared for 10 minutes (lib/shared).
const shared = new Shared<RecheckResult>(10 * 60_000);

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
  const reply = (result: RecheckResult) => Response.json(result, { status: result.status === "computing" ? 202 : 200 });
  // The same signed statement opened by many people: a finished recheck is shared for a few
  // minutes and a running one is joined. Both only cost the per-minute request limit, not a slot.
  const key = `${await statementHash(c)}|${sig}`;
  const cached = shared.result(key);
  const live = cached ? null : shared.live(key);
  if (cached || live) {
    if (!allow(ip)) return bad("Too many rechecks in a minute. Wait a little and try again.", 429);
    try {
      return reply(cached ?? (await live!));
    } catch (e) {
      safeLog(e);
      return bad("Could not recheck right now. Try again in a minute.", 502);
    }
  }
  const release = admit(ip, `recheck:${c.wallet}:${c.from}:${c.to}:${c.currency}`, "Too many rechecks in a minute. Wait a little and try again.");
  if (release instanceof Response) return release;
  try {
    // Not tied to this request's signal: others may join the run while it goes on.
    return reply(await shared.start(key, () => recheck(c, undefined, ip), c.to >= new Date().toISOString().slice(0, 10) ? 60_000 : undefined));
  } catch (e) {
    safeLog(e);
    if (aborted(e)) return bad("Request cancelled.", 499);
    return bad("Could not recheck right now. Try again in a minute.", 502);
  } finally {
    release();
  }
}
