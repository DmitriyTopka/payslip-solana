import { buildPayslip } from "@/lib/payslip";
import { CURRENCIES, type Currency } from "@/lib/types";

export const maxDuration = 300;

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function bad(message: string) {
  return Response.json({ error: message }, { status: 400 });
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

  try {
    return Response.json(await buildPayslip(address, from, to, currency));
  } catch (e) {
    console.error("payslip failed", e);
    return Response.json({ error: "Could not build the statement right now. Try again in a minute." }, { status: 502 });
  }
}
