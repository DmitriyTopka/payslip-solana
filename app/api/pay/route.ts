// Solana Pay transaction request for an invoice (lib/txRequest). GET: what the wallet shows.
// POST {account}: the unsigned USDC transfer with the invoice key and memo, for the wallet to sign.
import { ADDRESS, allow, bad, clientIp, safeLog } from "@/lib/guard";
import { MAX_USDC, validInvoiceNumber, validUsdc } from "@/lib/invoice";
import { invoiceTransaction, PayError } from "@/lib/txRequest";

export const maxDuration = 30;
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
const withCors = (r: Response) => {
  for (const [k, v] of Object.entries(CORS)) r.headers.set(k, v);
  return r;
};

function params(req: Request): { recipient: string; n: number; amount: string } | Response {
  const q = new URL(req.url).searchParams;
  const recipient = (q.get("recipient") || "").trim();
  const n = Number(q.get("number"));
  const amount = q.get("amount") || "";
  if (!ADDRESS.test(recipient)) return bad("That does not look like a Solana wallet address.");
  if (!validInvoiceNumber(n)) return bad("The invoice number must be a whole number from 1 to 500.");
  if (validUsdc(amount) == null) return bad(`The USDC amount must be a plain number above zero and at most ${MAX_USDC.toLocaleString("en-US")}.`);
  return { recipient, n, amount };
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export function GET(req: Request) {
  const p = params(req);
  if (p instanceof Response) return withCors(p);
  return withCors(Response.json({ label: `Payslip invoice ${p.n}`, icon: `${new URL(req.url).origin}/pay-icon.svg` }));
}

export async function POST(req: Request) {
  const p = params(req);
  if (p instanceof Response) return withCors(p);
  const ip = clientIp(req);
  if (!ip) return withCors(bad("Could not identify the client."));
  if (!allow(ip)) return withCors(bad("Too many requests in a minute. Wait a little and try again.", 429));
  let account = "";
  try {
    account = String(((await req.json()) as { account?: unknown }).account ?? "").trim();
  } catch {
    return withCors(bad("The request body must be JSON with the payer account."));
  }
  if (!ADDRESS.test(account)) return withCors(bad("The payer account does not look like a Solana address."));
  try {
    return withCors(Response.json(await invoiceTransaction({ payer: account, ...p }, req.signal)));
  } catch (e) {
    if (e instanceof PayError) return withCors(bad(e.message, 422));
    safeLog(e);
    return withCors(bad("Could not build the payment right now. Try again in a minute.", 503));
  }
}
