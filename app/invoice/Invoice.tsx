"use client";

import Link from "next/link";
import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState } from "react";
import { invoiceRef, invoiceUrl, MAX_INVOICE, MAX_USDC, parseAmount, taggedAmount, usdcFor, validInvoiceNumber, type InvoiceStatus } from "@/lib/invoice";
import { CURRENCIES, type Currency } from "@/lib/types";

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
type Quote = { price: number; at: number };

const hhmm = (ts: number) => new Date(ts * 1000).toISOString().slice(11, 16);
const when = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const fiat = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
const usdc = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });

// QR drawn as SVG rectangles from the module grid, on the client.
function Qr({ text }: { text: string }) {
  const cells = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const out: string[] = [];
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) out.push(`M${x + 4} ${y + 4}h1v1h-1z`);
    return { n: n + 8, d: out.join("") };
  }, [text]);
  return (
    <svg viewBox={`0 0 ${cells.n} ${cells.n}`} className="h-56 w-56 rounded-lg border border-slate-200 bg-white" shapeRendering="crispEdges" role="img" aria-label="Solana Pay QR code">
      <path d={cells.d} fill="#0f172a" />
    </svg>
  );
}

export default function Invoice() {
  const [recipient, setRecipient] = useState("");
  const [number, setNumber] = useState("1");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState<Currency>("UAH");
  const [description, setDescription] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState<InvoiceStatus | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  // Defaults from the statement page: /invoice#to=<address>&currency=UAH (after "#", not sent to the server).
  useEffect(() => {
    const h = new URLSearchParams(window.location.hash.slice(1));
    const to = h.get("to");
    const cur = (h.get("currency") || "").toUpperCase() as Currency;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once from the URL fragment
    if (to && ADDRESS.test(to)) setRecipient(to);
    if (CURRENCIES.includes(cur)) setCurrency(cur);
  }, []);

  useEffect(() => {
    let live = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a new currency needs a new quote
    setQuote(null);
    setQuoteError(null);
    fetch(`/api/invoice?currency=${currency}`)
      .then(async (r) => {
        const j = await r.json();
        if (!live) return;
        if (r.ok) setQuote(j);
        else setQuoteError(j.error ?? "Could not get the USDC price.");
      })
      .catch(() => live && setQuoteError("Could not get the USDC price."));
    return () => {
      live = false;
    };
  }, [currency]);

  const n = Number(number);
  const fiatAmount = parseAmount(amount) ?? 0;
  const okRecipient = ADDRESS.test(recipient.trim());
  const okNumber = validInvoiceNumber(n);
  const rawUsdc = quote && fiatAmount > 0 ? usdcFor(fiatAmount, quote.price) : null;
  // The last digits carry the invoice number, so a wallet that drops the reference still pays a findable amount.
  const tagged = rawUsdc && okNumber ? taggedAmount(rawUsdc, n) : null;
  const tooBig = rawUsdc != null && Number(tagged ?? rawUsdc) > MAX_USDC;
  const usdcAmount = tooBig ? null : tagged;
  const badAmount = amount.trim() !== "" && !(fiatAmount > 0);
  const link = okRecipient && okNumber && usdcAmount ? invoiceUrl(recipient.trim(), n, usdcAmount) : null;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a changed invoice has an unknown status
    setStatus(null);
    setCheckError(null);
  }, [link]);

  async function copy() {
    if (!link) return;
    await navigator.clipboard.writeText(link);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  async function check() {
    if (!link || !usdcAmount) return;
    setChecking(true);
    setCheckError(null);
    try {
      const q = new URLSearchParams({ recipient: recipient.trim(), number: String(n), amount: usdcAmount });
      const r = await fetch(`/api/invoice?${q}`);
      const j = await r.json();
      if (r.ok) setStatus(j);
      else setCheckError(j.error ?? "Could not check the payment.");
    } catch {
      setCheckError("Could not check the payment.");
    } finally {
      setChecking(false);
    }
  }

  const input = "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-500";
  return (
    <main className="mx-auto w-full max-w-4xl px-5 py-10 text-slate-800">
      <header className="mb-8 border-b border-slate-200 pb-5">
        <Link href="/" className="text-xs text-slate-500 underline-offset-2 hover:text-slate-800 hover:underline">Payslip: crypto income statement</Link>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">Invoice</h1>
        <p className="mt-1 text-sm text-slate-500">A Solana Pay link for a USDC payment. Your statement marks the payment with the invoice number.</p>
      </header>

      <div className="grid gap-8 md:grid-cols-[1fr_auto]">
        <form onSubmit={(e) => e.preventDefault()} className="grid content-start gap-4 self-start rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <label className="text-sm">
            <span className="mb-1 block text-slate-600">Paid to (Solana wallet address)</span>
            <input value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="Your wallet address" className={`${input} font-mono`} />
            {recipient && !okRecipient && <span className="mt-1 block text-xs text-red-700">That does not look like a Solana wallet address.</span>}
          </label>
          <div className="grid gap-4 sm:grid-cols-[8rem_1fr_7rem]">
            <label className="text-sm">
              <span className="mb-1 block text-slate-600">Invoice number</span>
              <input type="number" min={1} max={MAX_INVOICE} step={1} value={number} onChange={(e) => setNumber(e.target.value)} className={input} />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-slate-600">Amount</span>
              <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="20000" className={input} />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-slate-600">Currency</span>
              <select value={currency} onChange={(e) => setCurrency(e.target.value as Currency)} className={`${input} bg-white`}>
                {CURRENCIES.map((c) => <option key={c}>{c}</option>)}
              </select>
            </label>
          </div>
          {!okNumber && <p className="text-xs text-red-700">The invoice number must be a whole number from 1 to {MAX_INVOICE}.</p>}
          {badAmount && <p className="text-xs text-red-700">Type the amount as 1500,50 or 1 500.50: one decimal separator, up to 2 decimals.</p>}
          {tooBig && <p className="text-xs text-red-700">An invoice can be at most {MAX_USDC.toLocaleString("en-US")} USDC.</p>}
          <label className="text-sm">
            <span className="mb-1 block text-slate-600">Description</span>
            <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={120} placeholder="Logo design, November" className={input} />
            <span className="mt-1 block text-xs text-slate-400">Shown on this page only. The payment link carries the invoice number.</span>
          </label>
          <p className="text-sm text-slate-600">
            {quoteError ? (
              <span className="text-red-700">{quoteError}</span>
            ) : !quote ? (
              "Getting the USDC price from CoinGecko..."
            ) : usdcAmount ? (
              <>
                <span className="font-medium text-slate-900">{fiat(fiatAmount)} {currency} = {usdc(Number(usdcAmount))} USDC</span> at CoinGecko rate, {hhmm(quote.at)} UTC
              </>
            ) : (
              <>1 USDC = {fiat(quote.price)} {currency} at CoinGecko rate, {hhmm(quote.at)} UTC</>
            )}
          </p>
        </form>

        <section className="flex w-full flex-col items-center gap-3 md:w-64">
          {link ? (
            <>
              <Qr text={link} />
              <p className="text-center text-sm text-slate-700">
                Invoice {n}: {usdc(Number(usdcAmount))} USDC
                {description && <span className="block text-xs text-slate-500">{description}</span>}
              </p>
              <button type="button" onClick={copy} className="w-full rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700">
                {copied ? "Copied" : "Copy payment link"}
              </button>
              <code className="w-full break-all rounded bg-slate-100 p-2 text-[11px] text-slate-600">{link}</code>
              <button type="button" onClick={check} disabled={checking} className="w-full rounded-lg border border-slate-300 px-4 py-2 text-sm hover:bg-slate-50 disabled:opacity-50">
                {checking ? "Checking..." : "Check payment"}
              </button>
              {checkError && <p className="text-sm text-red-700">{checkError}</p>}
              {status?.status === "paid" && (
                <p className="w-full rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
                  Paid: {usdc(status.amount)} USDC, {when(status.time)},{" "}
                  <a className="underline underline-offset-2" href={`https://solscan.io/tx/${status.signature}`} target="_blank" rel="noreferrer">tx</a>
                </p>
              )}
              {status?.status === "less" && (
                <p className="w-full rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
                  Paid less: {usdc(status.amount)} of {usdc(status.expected)} USDC,{" "}
                  <a className="underline underline-offset-2" href={`https://solscan.io/tx/${status.signature}`} target="_blank" rel="noreferrer">tx</a>
                </p>
              )}
              {status?.status === "none" && <p className="w-full rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700">{status.complete ? "Not paid yet" : "Not checked fully: no payment found in what was looked at. The notes below say why."}</p>}
              {status && status.notes.length > 0 && (
                <ul className="w-full list-disc pl-5 text-xs text-slate-500">
                  {status.notes.map((t) => <li key={t}>{t}</li>)}
                </ul>
              )}
            </>
          ) : (
            <p className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">Fill in the address and the amount to get the payment link.</p>
          )}
        </section>
      </div>

      <footer className="mt-10 border-t border-slate-200 pt-5 text-xs leading-relaxed text-slate-500">
        <p>
          The link adds a reference key to the payment: {okRecipient && okNumber ? <code className="break-all">{invoiceRef(recipient.trim(), n)}</code> : "a key"}, made from the wallet and the invoice number. It moves no money and signs nothing.
          A transaction that carries it refers to this invoice. That does not show who paid: anyone with the link can pay it.
          The link also asks the wallet to write a memo with the invoice number, and the last digits of the amount repeat the invoice number ({okNumber ? `0.${String(n).padStart(6, "0")}` : "a few millionths"} USDC): some wallets drop the key and keep the rest.
        </p>
        <p className="mt-2">Statements recognise invoice numbers 1 to {MAX_INVOICE} for USDC payments. Not tax advice.</p>
        <p className="mt-2"><a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-slate-800">Data by Coingecko API</a></p>
      </footer>
    </main>
  );
}
