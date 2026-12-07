import { Suspense } from "react";
import { connection } from "next/server";
import Statement, { type Demo } from "./Statement";
import type { Currency } from "@/lib/types";

// Demo wallet with a fixed period, so the example does not slide out of a rolling 30-day window.
function demo(): Demo | null {
  const wallet = process.env.DEMO_WALLET;
  if (!wallet) return null;
  const today = new Date().toISOString().slice(0, 10);
  return {
    wallet,
    from: process.env.DEMO_FROM || new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10),
    to: process.env.DEMO_TO || today,
    currency: (process.env.DEMO_CURRENCY || "UAH") as Currency,
    example: !!process.env.DEMO_VERIFY_LINK,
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
  return <Statement demo={demo()} />;
}
