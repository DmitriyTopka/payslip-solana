"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import SignPanel from "./SignPanel";
import type { Computing, Currency, Payslip, PayslipRow, PriceSource } from "@/lib/types";
import { amountHint, amountHintText } from "@/lib/invoice";

const CURRENCIES: Currency[] = ["UAH", "EUR", "NGN", "INR", "PHP"];
const iso = (d: Date) => d.toISOString().slice(0, 10);

function fmtTime(ts: number) {
  return new Date(ts * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";
}
function fmtShort(ts: number) {
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
function hhmm(ts: number) {
  return new Date(ts * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
}
function fmtAmount(n: number) {
  return n.toLocaleString("en-US", { maximumSignificantDigits: n >= 1 ? 10 : 6, maximumFractionDigits: n >= 1 ? 4 : 10 });
}
function money(n: number | null | undefined, c: string) {
  if (n == null) return "-";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: c, maximumFractionDigits: 2 }).format(n);
}
function usdPrice(n: number) {
  return "$" + n.toLocaleString("en-US", { maximumSignificantDigits: 5 });
}
function gapText(gap: number) {
  const a = Math.abs(gap);
  if (a === 0) return "same minute as the payment";
  const span = a < 90 ? `${a} min` : a < 2880 ? `${Math.round(a / 60)} h` : `${Math.round(a / 1440)} days`;
  return `${span} ${gap > 0 ? "before" : "after"} the payment`;
}
const short = (s: string) => s.slice(0, 4) + "..." + s.slice(-4);

// Why a total is incomplete, saying only what is true of this statement.
function incompleteWhy(data: Payslip, rowGap: string, missing: number): string {
  const parts = [
    data.scan.truncated ? "not every transaction of the period is covered" : "",
    data.totals.counts.not_priced ? `${data.totals.counts.not_priced} payments could not be priced` : "",
    missing ? `${missing} ${missing === 1 ? "payment has" : "payments have"} ${rowGap}` : "",
  ].filter(Boolean);
  return parts.join(", ") + ".";
}

function SourceText({ p }: { p: PriceSource }) {
  if (p.status !== "ok" || !p.usd || p.pointTs == null) return null;
  const where = p.route === "pool" ? `pool ${p.poolName}` : `CoinGecko (${p.coinId})`;
  const help = p.route === "pool" ? <Help k="pool" /> : null;
  return (
    <span>
      {usdPrice(p.usd)} from{" "}
      <a className="underline decoration-slate-300 underline-offset-2 hover:decoration-slate-700" href={p.link} target="_blank" rel="noreferrer">
        {where}
      </a>
      {help}{" "}
      at {hhmm(p.pointTs)}, {gapText(p.gapMin ?? 0)}
    </span>
  );
}

function HintLine({ n }: { n: number | null }) {
  if (!n) return null;
  return (
    <div className="mt-0.5 max-w-xs text-xs text-slate-400">
      {amountHintText(n)} Check it on the <a className="underline underline-offset-2" href="/invoice">invoice page</a>.
    </div>
  );
}

function Row({ r, currency }: { r: PayslipRow; currency: Currency }) {
  return (
    <tr className="border-t border-slate-100 align-top">
      <td className="py-3 pr-4 whitespace-nowrap text-slate-600">
        {fmtTime(r.time)}
        <div>
          <a className="text-xs text-slate-400 underline underline-offset-2 hover:text-slate-700" href={`https://solscan.io/tx/${r.signature}`} target="_blank" rel="noreferrer">
            View payment on Solscan
          </a>
        </div>
      </td>
      <td className="py-3 pr-4">
        <div className="font-medium text-slate-900 tabular-nums">
          {fmtAmount(r.amount)} {r.symbol}
        </div>
        <div className="text-xs text-slate-500">
          {r.sender && (
            <>
              from <a className="underline underline-offset-2" href={`https://solscan.io/account/${r.sender}`} target="_blank" rel="noreferrer">{short(r.sender)}</a>{" "}
            </>
          )}
          {r.invoice ? (
            <span className="ml-1 rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-800">
              {r.senderLabel}
              <Help k="invoice" />
            </span>
          ) : (
            r.senderLabel && <span className="text-slate-400">({r.senderLabel})</span>
          )}
        </div>
        <HintLine n={amountHint(r.mint, r.amount, r.invoice || r.senderLabel)} />
      </td>
      <td className="py-3 pr-4 text-xs text-slate-600 max-w-xs">
        {r.status === "not_priced" ? (
          <span className="inline-block rounded bg-amber-50 px-2 py-0.5 text-amber-800">Not priced: {r.reason}</span>
        ) : (
          <>
            <SourceText p={r.price} />
            {r.note && <div className="mt-1 inline-block rounded bg-slate-100 px-2 py-0.5 text-slate-600">{r.note}</div>}
            {r.fxMarket && <div className="mt-1 text-slate-400">1 USD = {r.fxMarket.rate.toFixed(4)} {currency} on {r.fxMarket.date} (CoinGecko market)</div>}
            {r.fxNbu && <div className="text-slate-400">1 USD = {r.fxNbu.rate.toFixed(4)} UAH (National Bank of Ukraine)</div>}
          </>
        )}
      </td>
      <td className="py-3 pr-4 text-right font-medium tabular-nums text-slate-900">
        {money(r.valueFiatMarket, currency)}
        {r.status === "ok" && r.nowFiat != null && <NowLine then={r.valueFiatMarket} now={r.nowFiat} currency={currency} />}
      </td>
      {currency === "UAH" && <td className="py-3 pr-4 text-right tabular-nums text-slate-700">{money(r.valueFiatNbu, currency)}</td>}
      <td className="py-3 text-right tabular-nums text-slate-700">
        {money(r.realisableFiat, currency)}
        {r.status === "ok" && !r.listed && r.realisableNote && <div className="text-[11px] text-slate-400" title={r.realisableNote}>{r.realisableFiat == null ? r.realisableNote : "limited by that day's trading"}</div>}
      </td>
    </tr>
  );
}

// The same row as a card for narrow screens: the value in the user's currency comes first.
function RowCard({ r, currency }: { r: PayslipRow; currency: Currency }) {
  return (
    <li className="border-t border-slate-100 py-3 first:border-t-0">
      <div className="flex items-baseline justify-between gap-3">
        <div className="min-w-0">
          <div className="font-medium tabular-nums text-slate-900">{fmtAmount(r.amount)} {r.symbol}</div>
          <div className="text-xs text-slate-500">
            {fmtTime(r.time)},{" "}
            <a className="underline underline-offset-2" href={`https://solscan.io/tx/${r.signature}`} target="_blank" rel="noreferrer">Solscan</a>
          </div>
        </div>
        <div className="shrink-0 text-right">
          {r.status === "not_priced" ? (
            <span className="text-sm text-amber-700">Not priced</span>
          ) : (
            <>
              <div className="font-semibold tabular-nums text-slate-900">{money(r.valueFiatMarket, currency)}</div>
              {r.status === "ok" && r.nowFiat != null && <NowLine then={r.valueFiatMarket} now={r.nowFiat} currency={currency} />}
              {currency === "UAH" && r.valueFiatNbu != null && <div className="text-xs tabular-nums text-slate-500">NBU {money(r.valueFiatNbu, currency)}</div>}
            </>
          )}
        </div>
      </div>
      <div className="mt-1 text-xs text-slate-500">
        {r.sender && (
          <>
            from <a className="underline underline-offset-2" href={`https://solscan.io/account/${r.sender}`} target="_blank" rel="noreferrer">{short(r.sender)}</a>{" "}
          </>
        )}
        {r.invoice ? (
          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-800">
            {r.senderLabel}
            <Help k="invoice" />
          </span>
        ) : (
          r.senderLabel && <span className="text-slate-400">({r.senderLabel})</span>
        )}
      </div>
      <HintLine n={amountHint(r.mint, r.amount, r.invoice || r.senderLabel)} />
      <div className="mt-1 text-xs text-slate-500">
        {r.status === "not_priced" ? r.reason : <SourceText p={r.price} />}
        {r.note && <div className="mt-1 inline-block rounded bg-slate-100 px-2 py-0.5 text-slate-600">{r.note}</div>}
        {r.status === "ok" && !r.listed && <div className="mt-1">If sold: {money(r.realisableFiat, currency)}{r.realisableNote && r.realisableFiat == null ? `, ${r.realisableNote}` : ""}<Help k="realisable" /></div>}
        {r.fxMarket && <div className="mt-1 text-slate-400">1 USD = {r.fxMarket.rate.toFixed(4)} {currency} on {r.fxMarket.date} (CoinGecko market)</div>}
        {r.fxNbu && <div className="text-slate-400">1 USD = {r.fxNbu.rate.toFixed(4)} UAH (National Bank of Ukraine)</div>}
      </div>
    </li>
  );
}

const HELP = {"invoice": "Invoice: the payment link of this invoice adds a reference key to the transaction, derived from your wallet and the invoice number, and asks for the memo 'Invoice n' for wallets that drop the key. The key moves no money and signs nothing. Finding it here means the payment refers to this invoice, not that the invoice is paid in full: the amount asked is not on chain, so check it on the invoice page. It does not show who paid: anyone can pay with the link.", "realisable": "If sold: roughly what you could have sold this for. Tokens listed on CoinGecko count at market value. Other tokens count at no more than 2% of what their pool traded in the day before the payment.", "nbu": "NBU rate: the official US dollar rate of the National Bank of Ukraine for the payment day (Kyiv date).", "pool": "Pool: a place on a Solana exchange where this token trades. Small tokens are priced from the last trade in their main pool.", "excluded": "Left out: tiny amounts under one cent and tokens that look like spam (not listed on CoinGecko and barely traded). They are not counted in totals.", "now": "Worth today: the same amount of each token at its CoinGecko price right now (for a token nobody trades any more, its last trade), converted at today's market rate. It shows what holding the payment did since; it is not income and not part of the signed statement.", "market": "Market value: the token price near the payment time, converted with the CoinGecko market rate of the US dollar for that day."} as const;

// Small "?" that opens a plain-language note on tap, click or keyboard (a title tooltip never shows on a phone).
// On a phone the note sits at the bottom of the screen, so it never runs off the edge. A tap outside or
// Escape closes it. `align="right"` for a "?" near the right edge of a wide screen.
export function Help({ k, align = "left" }: { k: keyof typeof HELP; align?: "left" | "right" }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  return (
    <span ref={box} className="relative inline-block normal-case tracking-normal">
      <button
        type="button"
        aria-label={`What is this: ${HELP[k].split(":")[0]}`}
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        className="ml-1 inline-flex h-5 w-5 items-center justify-center rounded-full border border-slate-300 align-middle text-[10px] font-normal text-slate-500 hover:border-slate-500 hover:text-slate-800"
      >
        ?
      </button>
      {open && (
        <span role="note" className={`fixed inset-x-4 bottom-4 z-30 block rounded-lg border border-slate-200 bg-white p-3 text-left text-xs font-normal leading-relaxed text-slate-700 shadow-lg sm:absolute sm:inset-x-auto sm:bottom-auto sm:top-6 sm:w-64 ${align === "right" ? "sm:right-0" : "sm:left-0"}`}>
          {HELP[k]}
        </span>
      )}
    </span>
  );
}

function Attribution() {
  return (
    <a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer" className="text-sm text-slate-500 underline underline-offset-2 hover:text-slate-800">
      Data by Coingecko API
    </a>
  );
}

export type Sample = {
  from: string; to: string; currency: Currency; count: number; market: string; nbu: string | null;
  row: { amount: string; symbol: string; ts: string; usdPrice: string | null; pointTs: string | null; route: string | null; value: string | null } | null;
};
export type Demo = { wallet: string; from: string; to: string; currency: Currency; example: boolean; sample?: Sample | null };

// What a statement looks like, from the signed example, shown before anything is pasted.
function SampleCard({ s }: { s: Sample }) {
  const when = new Date(Number(s.row?.ts ?? 0) * 1000).toISOString().slice(0, 16).replace("T", " ");
  const gap = s.row?.pointTs ? Math.round(Math.abs(Number(s.row.pointTs) - Number(s.row.ts)) / 60) : null;
  return (
    <div className="mb-6 rounded-xl border border-emerald-200 bg-emerald-50/60 p-4 text-sm">
      <div className="text-xs font-medium uppercase tracking-wide text-emerald-800">What you get, from the demo wallet</div>
      <p className="mt-1 text-base text-slate-900">
        {s.count} payments from {s.from} to {s.to}: <span className="font-semibold">{money(Number(s.market), s.currency)}</span> at the market rate
        {s.nbu != null && <>, <span className="font-semibold">{money(Number(s.nbu), s.currency)}</span> at the National Bank of Ukraine rate</>}.
      </p>
      {s.row && s.row.usdPrice && (
        <p className="mt-1 text-slate-600">
          One row: {Number(s.row.amount)} {s.row.symbol} on {when} UTC, {usdPrice(Number(s.row.usdPrice))} from the {s.row.route === "pool" ? "GeckoTerminal pool" : "CoinGecko"} price point {gap == null ? "nearest the payment" : gap < 1 ? "of that minute" : `${gap} min from the payment`}, {s.row.value != null ? money(Number(s.row.value), s.currency) : "-"}. Every priced row links to its price source.
        </p>
      )}
      <p className="mt-1 text-slate-600">Send the statement as a link: your accountant opens it, and every number is checked again against Solana, CoinGecko{s.nbu != null ? " and the National Bank of Ukraine" : ""}. Change one number and that row turns red.</p>
    </div>
  );
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export default function Statement({ demo }: { demo?: Demo | null }) {
  const params = useSearchParams();
  const [address, setAddress] = useState(() => params.get("address") ?? "");
  // Rendered at request time (see page.tsx Suspense), so the clock is fresh.
  const [today] = useState(() => iso(new Date()));
  const [from, setFrom] = useState(() => { const f = params.get("from"); return f && DATE.test(f) ? f : iso(new Date(Date.now() - 30 * 86400_000)); });
  const [to, setTo] = useState(() => { const t = params.get("to"); return t && DATE.test(t) ? t : today; });
  const [currency, setCurrency] = useState<Currency>(() => { const c = (params.get("currency") || "").toUpperCase() as Currency; return CURRENCIES.includes(c) ? c : "UAH"; });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<Payslip | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const resultRef = useRef<HTMLElement>(null);
  const scrollOnData = useRef(false);

  // After "Build statement" or "Try a demo wallet" the result starts below the form: on a phone
  // that is off screen, so bring it into view once it is ready.
  useEffect(() => {
    if (!data || !scrollOnData.current) return;
    scrollOnData.current = false;
    resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [data]);

  // A link with ?address=&from=&to=&currency= builds the statement on open (the demo link uses it).
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !params.get("address")) return;
    started.current = true;
    void build({ address, from, to, currency });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    scrollOnData.current = true;
    void build({ address, from, to, currency });
  }

  function tryDemo() {
    if (!demo) return;
    setAddress(demo.wallet);
    setFrom(demo.from);
    setTo(demo.to);
    setCurrency(demo.currency);
    scrollOnData.current = true;
    window.history.replaceState(null, "", `/?${new URLSearchParams({ address: demo.wallet, from: demo.from, to: demo.to, currency: demo.currency })}`);
    void build({ address: demo.wallet, from: demo.from, to: demo.to, currency: demo.currency });
  }

  async function build(f: { address: string; from: string; to: string; currency: Currency }) {
    setLoading(true);
    setError(null);
    setData(null);
    try {
      const q = new URLSearchParams({ address: f.address.trim(), from: f.from, to: f.to, currency: f.currency });
      // 202 = still computing: the server keeps what it fetched, so asking again continues the work.
      // Give up only when nothing has moved for 90 seconds.
      let lastKey = "";
      let lastMove = Date.now();
      for (;;) {
        const r = await fetch(`/api/payslip?${q}`);
        const j = await r.json();
        if (r.status === 202 || r.status === 429) {
          // Only a 202 that reports progress counts as movement. A 429 (no free slot) or an
          // empty progress keeps the previous key, so the 90 s clock keeps running.
          const p = r.status === 202 ? (j as Computing).progress : null;
          const moved = p != null && Object.values(p).some((v) => v != null);
          const key = moved ? JSON.stringify(p) : lastKey;
          if (key !== lastKey) {
            lastKey = key;
            lastMove = Date.now();
          } else if (Date.now() - lastMove > 90_000) {
            throw new Error("No progress for 90 seconds. Try again in a few minutes, the work done so far is kept.");
          }
          if (r.status === 429) setProgress("Waiting for a free slot...");
          else if (p?.rowsTotal != null) setProgress(`Pricing payments: ${p.rowsPriced ?? 0} of ${p.rowsTotal}`);
          else if (p?.transactionsTotal != null) setProgress(`Reading transactions: ${p.transactionsRead ?? 0} of ${p.transactionsTotal}`);
          else setProgress("Listing transactions of the period...");
          await new Promise((res) => setTimeout(res, 2500));
          continue;
        }
        if (!r.ok) throw new Error(j.error || "Something went wrong.");
        setData(j as Payslip);
        break;
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
      setProgress(null);
    }
  }

  const main = data?.rows.filter((r) => r.status !== "excluded") ?? [];
  const excluded = data?.rows.filter((r) => r.status === "excluded") ?? [];
  const cur = data?.currency ?? currency;

  return (
    <main className="mx-auto w-full max-w-5xl px-5 py-10 text-slate-800">
      <header className="mb-8 flex flex-wrap items-end justify-between gap-3 border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Payslip</h1>
          <p className="mt-1 text-sm text-slate-500">Crypto payments you received, in your own currency. Every rate has a source you can check.</p>
          <p className="mt-1 text-sm text-slate-500">For freelancers paid in USDC or SOL who report income in hryvnia, euro, naira, rupees or pesos. Your accountant checks it without a wallet.</p>
        </div>
        <Attribution />
      </header>

      {demo?.sample && !data && !loading && <SampleCard s={demo.sample} />}

      <form onSubmit={submit} className="grid gap-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm sm:grid-cols-4 sm:items-end lg:grid-cols-[1fr_auto_auto_auto_auto]">
        <label className="text-sm sm:col-span-4 lg:col-span-1">
          <span className="mb-1 block text-slate-600">Solana wallet address</span>
          <input value={address} onChange={(e) => setAddress(e.target.value)} required placeholder="Paste the address that received the payments" className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm outline-none focus:border-slate-500" />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-slate-600">From</span>
          <input type="date" value={from} required max={to || undefined} onChange={(e) => setFrom(e.target.value)} className="w-full rounded-lg border border-slate-300 px-3 py-2" />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-slate-600">To</span>
          <input type="date" value={to} required min={from || undefined} max={today || undefined} onChange={(e) => setTo(e.target.value)} className="w-full rounded-lg border border-slate-300 px-3 py-2" />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-slate-600">Currency</span>
          <select value={currency} onChange={(e) => setCurrency(e.target.value as Currency)} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2">
            {CURRENCIES.map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <button disabled={loading} className="rounded-lg bg-slate-900 px-5 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50">
          {loading ? "Building..." : "Build statement"}
        </button>
        <p className="-mt-2 text-xs text-slate-400 sm:col-span-4 lg:col-span-5">Where to find the address: in Phantom or Solflare, tap your account name at the top, then Copy address. Reading needs no wallet connection.</p>
        {demo && (
          <div className="flex flex-wrap items-center gap-3 text-sm sm:col-span-4 lg:col-span-5">
            <button type="button" disabled={loading} onClick={tryDemo} className="rounded-lg border border-slate-300 px-4 py-2 font-medium hover:bg-slate-50 disabled:opacity-50">
              Try a demo wallet
            </button>
            {demo.example && (
              <a href="/example" className="rounded-lg border border-slate-300 px-4 py-2 font-medium hover:bg-slate-50">
                See what your accountant sees
              </a>
            )}
            <span className="text-xs text-slate-500">Demo wallet: the payments in it were sent by the author of Payslip for this demo.</span>
          </div>
        )}
      </form>

      {loading && <p className="mt-6 text-sm text-slate-500">{progress ?? "Reading payments from Solana and looking up prices. A long period can take a minute or two."}</p>}
      {error && <p className="mt-6 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}

      {data && (
        <section ref={resultRef} className="mt-8 scroll-mt-4">
          <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-lg font-semibold text-slate-900">
              Requested period <span className="whitespace-nowrap">{data.from}</span> to <span className="whitespace-nowrap">{data.to}</span>
            </h2>
            <p className="break-all font-mono text-xs text-slate-500">
              {data.address}{" "}
              <a href={`/invoice#to=${data.address}&currency=${data.currency}`} className="ml-2 font-sans text-slate-600 underline underline-offset-2 hover:text-slate-900">Send an invoice</a>
            </p>
          </div>

          <p className="mb-3 text-base text-slate-900">
            {data.totals.counts.ok} {data.totals.counts.ok === 1 ? "payment" : "payments"} received, worth <span className="font-semibold">{money(data.totals.market, cur)}</span> at the market rate
            {data.totals.nbu != null && <> and <span className="font-semibold">{money(data.totals.nbu, cur)}</span> at the NBU rate</>}
            {data.totals.counts.excluded > 0 && <>. {data.totals.counts.excluded} spam or tiny {data.totals.counts.excluded === 1 ? "transfer" : "transfers"} left out</>}.
          </p>
          <p className={`mb-3 rounded-lg px-4 py-2 text-xs ${data.scan.truncated ? "bg-amber-50 text-amber-800" : "bg-slate-100 text-slate-600"}`}>
            {data.scan.coverage ? (
              <>
                Covers {fmtShort(data.scan.coverage.from)} to {fmtShort(data.scan.coverage.to)} UTC, {data.scan.truncated ? `the ${data.scan.coverage.count} newest transactions` : `all ${data.scan.coverage.count} transactions of the period`}.
                {data.scan.truncated && data.scan.narrow && " A shorter period covers more of it."}
              </>
            ) : (
              <>
                {data.scan.unreached
                  ? "This period could not be reached: too many newer transactions came after it, and no transaction of the period was read."
                  : data.scan.truncated
                    ? "No transaction of this period could be read."
                    : "No transactions found in this period."}
              </>
            )}
            {data.scan.asOf != null && <> Period ends today: as of {hhmm(data.scan.asOf)} UTC, newer payments appear after about 10 minutes.</>}
            {data.scan.reasons.length > 0 && <> {data.scan.reasons.join(". ")}.</>}
          </p>
          <div className={`mb-6 grid gap-3 ${(data.totals.nbu != null ? 3 : 2) + (data.totals.now ? 1 : 0) === 4 ? "sm:grid-cols-2 lg:grid-cols-4" : (data.totals.nbu != null || data.totals.now) ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
            <Total label="Total at market rate" help="market" value={money(data.totals.market, cur)} hint={[
                `${data.totals.counts.ok} payments, CoinGecko USD to ${cur}.`,
                data.totals.marketIncomplete ? `Incomplete: ${[data.scan.truncated ? "not every transaction of the period is covered" : "", data.totals.counts.not_priced ? `${data.totals.counts.not_priced} payments could not be priced` : ""].filter(Boolean).join(", ")}.` : "",
                data.totals.nbu == null ? `Central bank rates are shown for UAH only.` : "",
                data.totals.unlistedCount ? `Includes ${data.totals.unlistedCount} unlisted ${data.totals.unlistedCount === 1 ? "token" : "tokens"} at market price, see If sold.` : "",
              ].filter(Boolean).join(" ")} />
            {data.totals.nbu != null && (
              <Total label="Total at NBU rate" help="nbu" value={money(data.totals.nbu, cur)} hint={data.totals.nbuIncomplete ? `Incomplete: ${incompleteWhy(data, "no NBU rate for its day", data.rows.filter((r) => r.status === "ok" && r.valueFiatNbu == null).length)}` : "Official rate of the National Bank of Ukraine on each day"} />
            )}
            <Total label="If sold" help="realisable" value={money(data.totals.realisable, cur)} hint={data.totals.realisableIncomplete ? `Incomplete: ${incompleteWhy(data, "no trading history", data.rows.filter((r) => r.status === "ok" && r.realisableFiat == null).length)}` : "Roughly what selling would have brought, given how much the token traded"} />
            {data.totals.now && (
              <Total label="Worth today" help="now" value={money(data.totals.now.value, cur)} hint={`The same tokens at their CoinGecko price on ${data.totals.now.at.slice(0, 16).replace("T", " ")} UTC (a token nobody trades: its last trade)${data.totals.now.complete ? "" : data.scan.truncated ? ", for the payments this statement covers" : ", for the tokens that have a price"}. Not part of the signed statement.`} />
            )}
          </div>

          <SignPanel payslip={data} />

          {main.length === 0 ? (
            <p className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
              {data.scan.truncated && data.scan.coverage
                ? `No incoming payments in the covered part (${fmtShort(data.scan.coverage.from)} to ${fmtShort(data.scan.coverage.to)} UTC).`
                : data.scan.truncated
                  ? "No incoming payments in the part that could be read."
                  : "No incoming payments in this period."}
            </p>
          ) : (
            <>
            <ul className="rounded-xl border border-slate-200 bg-white px-4 text-sm shadow-sm sm:hidden">
              {main.map((r) => <RowCard key={r.signature + r.mint} r={r} currency={cur} />)}
            </ul>
            <div className="hidden overflow-x-auto rounded-xl border border-slate-200 bg-white px-4 shadow-sm sm:block">
              <table className="w-full text-sm">
                <thead className="text-left text-xs uppercase tracking-wide text-slate-400">
                  <tr>
                    <th className="py-3 pr-4 font-medium">Date</th>
                    <th className="py-3 pr-4 font-medium">Received</th>
                    <th className="py-3 pr-4 font-medium">How it was priced</th>
                    <th className="py-3 pr-4 text-right font-medium">Market value<Help k="market" align="right" /></th>
                    {cur === "UAH" && <th className="py-3 pr-4 text-right font-medium">At NBU rate<Help k="nbu" align="right" /></th>}
                    <th className="py-3 text-right font-medium">If sold<Help k="realisable" align="right" /></th>
                  </tr>
                </thead>
                <tbody>
                  {main.map((r) => <Row key={r.signature + r.mint} r={r} currency={cur} />)}
                </tbody>
              </table>
            </div>
            </>
          )}

          {excluded.length > 0 && (
            <details className="mt-4 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm">
              <summary className="cursor-pointer text-slate-600">Left out (spam, tiny amounts): {excluded.length} {excluded.length === 1 ? "payment" : "payments"}, not counted in totals</summary>
              <p className="mt-2 text-xs text-slate-500">{HELP.excluded}</p>
              <ul className="mt-3 divide-y divide-slate-200">
                {excluded.map((r) => (
                  <li key={r.signature + r.mint} className="flex flex-wrap justify-between gap-2 py-2 text-xs text-slate-500">
                    <span>
                      {fmtTime(r.time)}: {fmtAmount(r.amount)} {r.symbol}{" "}
                      <a className="underline underline-offset-2" href={`https://solscan.io/tx/${r.signature}`} target="_blank" rel="noreferrer">Solscan</a>
                    </span>
                    <span>{r.reason}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {data.scan.rowLimitHit && (
            <p className="mt-4 text-xs text-amber-700">
              Only the first {data.totals.counts.ok} priced payments in tokens other than USDC, USDT and SOL are counted. Narrow the period to price the rest.
            </p>
          )}

          {data.attribution.endpoints.length > 0 && (
            <div className="mt-6 rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-500">
              <div className="mb-2 font-medium text-slate-700">Data sources used for this statement</div>
              <ul className="space-y-1 break-all font-mono">
                {data.attribution.endpoints.map((e) => <li key={e}>CoinGecko API {e}</li>)}
                <li>Solana RPC getSignaturesForAddress, getTransaction, getTokenAccountsByOwner</li>
                {cur === "UAH" && <li>National Bank of Ukraine NBUStatService exchange</li>}
              </ul>
            </div>
          )}

          <footer className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 text-xs text-slate-500">
            <span>Not tax advice. Values are estimates for your own records. Generated {new Date(data.generatedAt).toUTCString()}.</span>
            <Attribution />
          </footer>
        </section>
      )}

      {!data && (
        <footer className="mt-10 text-xs text-slate-400">Not tax advice. Building a statement is read-only and needs no wallet. Signing it afterwards is optional and free: your wallet stamps the statement like a seal, no money moves.</footer>
      )}
    </main>
  );
}

// Today's value of the same amount, with the change since the payment.
function NowLine({ then, now, currency }: { then: number | null; now: number; currency: string }) {
  const pct = then ? ((now - then) / then) * 100 : null;
  const tone = pct == null || Math.abs(pct) < 0.5 ? "text-slate-400" : pct > 0 ? "text-emerald-700" : "text-red-700";
  return (
    <div className={`text-[11px] font-normal ${tone}`}>
      today {money(now, currency)}{pct != null && Math.abs(pct) >= 0.5 ? ` (${pct > 0 ? "+" : ""}${pct.toFixed(0)}%)` : ""}
    </div>
  );
}

function Total({ label, value, hint, help }: { label: string; value: string; hint: string; help?: keyof typeof HELP }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="text-xs uppercase tracking-wide text-slate-400">{label}{help && <Help k={help} />}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums text-slate-900">{value}</div>
      <div className="mt-1 text-xs text-slate-500">{hint}</div>
    </div>
  );
}
