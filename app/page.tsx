import { Suspense } from "react";
import { connection } from "next/server";
import Statement, { type Demo } from "./Statement";
import { decodeLink } from "@/lib/statement";
import type { Currency } from "@/lib/types";

// Demo wallet with a fixed period, so the example does not slide out of a rolling 30-day window.
// The home page shows a few numbers of the signed example (DEMO_VERIFY_LINK), so a visitor sees
// what they will get before pasting anything. Taken from the signed link itself: the same numbers
// the accountant's page rechecks.
async function sample(): Promise<Demo["sample"]> {
  const link = process.env.DEMO_VERIFY_LINK;
  if (!link) return null;
  try {
    const { c } = await decodeLink(link.split("#")[1] ?? "");
    if (c.wallet !== process.env.DEMO_WALLET) return null; // the card says "from the demo wallet"
    const row = c.rows.find((r) => r.status === "ok" && r.symbol === "USDC") ?? c.rows.find((r) => r.status === "ok");
    return {
      from: c.from, to: c.to, currency: c.currency, count: c.rows.filter((r) => r.status === "ok").length,
      market: c.totals.market, nbu: c.totals.nbu,
      row: row ? { amount: row.amount, symbol: row.symbol, ts: row.ts, usdPrice: row.usdPrice, pointTs: row.pointTs, route: row.priceRoute, value: row.fiatValue } : null,
    };
  } catch {
    return null;
  }
}

async function demo(): Promise<Demo | null> {
  const wallet = process.env.DEMO_WALLET;
  if (!wallet) return null;
  const today = new Date().toISOString().slice(0, 10);
  return {
    wallet,
    from: process.env.DEMO_FROM || new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10),
    to: process.env.DEMO_TO || today,
    currency: (process.env.DEMO_CURRENCY || "UAH") as Currency,
    example: !!process.env.DEMO_VERIFY_LINK,
    sample: await sample(),
  };
}

export default function Home() {
  return (
    <Suspense fallback={<main className="mx-auto max-w-5xl px-5 py-10 text-sm text-slate-400">Loading...</main>}>
      <WithDemo />
    </Suspense>
  );
}

// Rendered at request time, so the demo settings and today's date are read per request.
async function WithDemo() {
  await connection();
  return <Statement demo={await demo()} />;
}
