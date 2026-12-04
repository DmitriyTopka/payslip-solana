// Invoice helpers: the current USDC price in the invoice currency, and the payment status of one
// invoice. Read-only; nothing is stored. Same limits and call budget as the statement.
import { Budget, BudgetError } from "@/lib/budget";
import { usdcQuote } from "@/lib/fiat";
import { aborted, admit, ADDRESS, allow, bad, clientIp, safeLog } from "@/lib/guard";
import { isTransient } from "@/lib/http";
import { checkInvoice } from "@/lib/incoming";
import { MAX_USDC, validInvoiceNumber, validUsdc } from "@/lib/invoice";
import { maxCalls, REQUEST_DEADLINE_MS } from "@/lib/payslip";
import { CURRENCIES, type Currency } from "@/lib/types";

export const maxDuration = 60;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const ip = clientIp(req);
  if (!ip) return bad("Could not identify the client.");
  const budget = new Budget(maxCalls(), REQUEST_DEADLINE_MS, req.signal);

  // Quote: ?currency=UAH
  if (!q.has("recipient")) {
    const currency = (q.get("currency") || "").toUpperCase() as Currency;
    if (!CURRENCIES.includes(currency)) return bad(`Currency must be one of ${CURRENCIES.join(", ")}.`);
    if (!allow(ip)) return bad("Too many requests in a minute. Wait a little and try again.", 429);
    try {
      const quote = await usdcQuote(currency, budget);
      if (!quote) return bad("CoinGecko has no USDC price in this currency right now.", 502);
      return Response.json({ currency, ...quote });
    } catch (e) {
      safeLog(e);
      if (aborted(e)) return bad("Request cancelled.", 499);
      return bad("The price source did not answer. Try again in a minute.", 503);
    }
  }

  // Status: ?recipient=&number=&amount=
  const recipient = (q.get("recipient") || "").trim();
  const n = Number(q.get("number"));
  const amount = validUsdc(q.get("amount"));
  if (!ADDRESS.test(recipient)) return bad("That does not look like a Solana wallet address.");
  if (!validInvoiceNumber(n)) return bad("The invoice number must be a whole number from 1 to 500.");
  if (amount == null) return bad(`The USDC amount must be a plain number above zero and at most ${MAX_USDC.toLocaleString("en-US")}.`);
  const release = admit(ip, `invoice:${recipient}:${n}`, "Too many checks in a minute. Wait a little and try again.");
  if (release instanceof Response) return release;
  try {
    return Response.json(await checkInvoice(recipient, n, amount, budget));
  } catch (e) {
    safeLog(e);
    if (aborted(e)) return bad("Request cancelled.", 499);
    if (isTransient(e) || e instanceof BudgetError) return bad("The Solana RPC is busy. Try again in a minute.", 503);
    return bad("Could not check the payment right now. Try again in a minute.", 502);
  } finally {
    release();
  }
}
