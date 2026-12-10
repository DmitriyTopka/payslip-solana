"use client";
// Check page for a signed statement. Needs no wallet. The statement is read from the link
// fragment (after "#"); the signature is checked here and again by the server, which then reads
// every row again from Solana and CoinGecko.
import { useEffect, useMemo, useState } from "react";
import {
  checkCoverage, checkExcluded, checkRows, compareTotals, DAMAGED, DamagedLink, decodeLink, editAmount, fmtFiat, fmtPrice, show, symbolOf,
  statementHash, verdict, verifyStatement, type Canon, type LinkPayload, type RecheckReply, type Verdict,
} from "@/lib/statement";
import Link from "next/link";
import { amountHint, amountHintText } from "@/lib/invoice";

async function fetchFresh(p: LinkPayload, onProgress: (s: string) => void): Promise<RecheckReply> {
  const body = JSON.stringify(p);
  let lastKey = "";
  let lastMove = Date.now();
  for (;;) {
    const r = await fetch("/api/recheck", { method: "POST", headers: { "content-type": "application/json" }, body });
    const j = await r.json();
    if (r.status === 200) return { rows: j.rows, excluded: j.excluded ?? [], coverage: j.coverage };
    if (r.status !== 202 && r.status !== 429) throw new Error(j.error || "The recheck failed.");
    const prog = r.status === 202 ? j.progress : null;
    const key = prog ? JSON.stringify(prog) : lastKey;
    if (key !== lastKey) {
      lastKey = key;
      lastMove = Date.now();
    } else if (Date.now() - lastMove > 90_000) throw new Error("No progress for 90 seconds. Reload the page to continue, the work done so far is kept.");
    onProgress(prog ? `Rechecking rows: ${prog.rowsChecked} of ${prog.rowsTotal}` : "Waiting for a free slot...");
    await new Promise((res) => setTimeout(res, 2500));
  }
}

// The example's recheck as it came back from production, kept in public/example-recheck.json.
// Used only on /example, only for the statement it was taken from, and only when the live recheck
// fails (Solana or CoinGecko down): the page then says the result is a saved one and when it was taken.
async function savedExample(p: LinkPayload): Promise<{ savedAt: string; reply: RecheckReply } | null> {
  try {
    const r = await fetch("/example-recheck.json", { cache: "no-store" });
    if (!r.ok) return null;
    const j = await r.json();
    if (typeof j.savedAt !== "string" || !j.savedAt) return null; // never show a saved result unlabeled
    if (j.sig !== p.sig || j.statement !== (await statementHash(p.c))) return null;
    return { savedAt: j.savedAt, reply: { rows: j.rows, excluded: j.excluded ?? [], coverage: j.coverage } };
  } catch {
    return null;
  }
}

const TONE = { green: "text-emerald-700", yellow: "text-amber-600", red: "text-red-700" } as const;
const STATE = {
  ok: { cls: "text-emerald-700", mark: "✓" },
  warn: { cls: "text-amber-600", mark: "!" },
  fail: { cls: "text-red-700", mark: "✗" },
} as const;

// The statement as the accountant sees it, with the recheck result of each row, for a spreadsheet.
function toCsv(c: Canon, checks: { ok: boolean; reasons: string[] }[] | null): string {
  const q = (v: string | number | null | undefined) => {
    // A token symbol comes from its creator: a leading = + - @ would run as a spreadsheet formula.
    const s = v == null ? "" : /^[=+\-@\t\r]/.test(String(v)) ? `'${v}` : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ["time_utc", "token", "mint", "amount", "usd_price", "price_route", "price_point_utc", `market_rate_${c.currency}`, `market_value_${c.currency}`, "nbu_rate_UAH", "nbu_value_UAH", `if_sold_value_${c.currency}`, "invoice", "recheck", "transaction"];
  const lines = c.rows.map((r, i) => [
    when(r.ts), symbolOf(r), r.mint, r.amount, r.usdPrice, r.priceRoute, r.pointTs ? when(r.pointTs) : null, r.fiatRate, r.fiatValue, r.nbuRate, r.nbuValue, r.realisableValue, r.invoice ?? null,
    !checks?.[i] ? "not rechecked" : checks[i].ok ? "matches" : checks[i].reasons.join("; "), `https://solscan.io/tx/${r.signature}`,
  ].map(q).join(","));
  return [head.join(","), ...lines].join("\n") + "\n";
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const when = (ts: string) => new Date(Number(ts) * 1000).toISOString().slice(0, 16).replace("T", " ");


const INVOICE_HELP = "The transaction carries the reference key of this invoice, derived from the wallet and the invoice number. The recheck derives it again and looks for it; when the wallet left the key out, it reads the memo 'Invoice n'. It shows which invoice the payment refers to, not who paid.";
export default function Verify() {
  const [payload, setPayload] = useState<LinkPayload | null>(null);
  const [edited, setEdited] = useState<{ c: Canon; row: number } | null>(null);
  const [fresh, setFresh] = useState<RecheckReply | null>(null);
  const [result, setResult] = useState<Verdict | null>(null);
  const [rowChecks, setRowChecks] = useState<{ ok: boolean; reasons: string[]; rateOnly?: boolean }[] | null>(null);
  const [exChecks, setExChecks] = useState<{ ok: boolean; reasons: string[] }[]>([]);
  const [status, setStatus] = useState("Reading the link...");
  const [error, setError] = useState<string | null>(null);
  const [example, setExample] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  // /example opens this page with ?example=1: say what the page is, for someone who did not get a link.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once from the URL
    setExample(new URLSearchParams(window.location.search).get("example") === "1");
  }, []);

  // A new link pasted into the same tab only changes the hash: start over with it.
  useEffect(() => {
    const again = () => window.location.reload();
    window.addEventListener("hashchange", again);
    return () => window.removeEventListener("hashchange", again);
  }, []);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const hash = window.location.hash.slice(1);
        if (!hash) throw new Error("This page checks a signed statement. Open it with the link you received.");
        const p = await decodeLink(hash);
        if (!live) return;
        setPayload(p);
        if (!(await verifyStatement(p.c, p.sig))) {
          // The server rechecks only signed statements; show what can be said without it.
          setFresh({ rows: [], excluded: [], coverage: null });
          return;
        }
        setStatus(`Rechecking ${p.c.rows.length} rows against Solana and CoinGecko...`);
        let f: RecheckReply;
        try {
          f = await fetchFresh(p, (s) => live && setStatus(s));
        } catch (e) {
          const saved = new URLSearchParams(window.location.search).get("example") === "1" ? await savedExample(p) : null;
          if (!saved) throw e;
          f = saved.reply;
          if (live) setSavedAt(saved.savedAt);
        }
        if (live) setFresh(f);
      } catch (e) {
        if (live) setError(e instanceof DamagedLink ? DAMAGED : (e as Error)?.message || DAMAGED);
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  const shown = useMemo(() => edited?.c ?? payload?.c ?? null, [edited, payload]);
  useEffect(() => {
    if (!payload || !fresh || !shown) return;
    let live = true;
    (async () => {
      const signed = await verifyStatement(shown, payload.sig);
      const rechecked = fresh.rows.length === payload.c.rows.length && fresh.excluded.length === payload.c.excluded.length && (fresh.rows.length > 0 || fresh.excluded.length > 0 || fresh.coverage != null);
      const checks = rechecked ? checkRows(shown, fresh.rows) : shown.rows.map(() => ({ ok: false, reasons: ["not rechecked, because the signature does not match"] }));
      const ex = rechecked ? checkExcluded(shown, fresh.excluded) : [];
      const v = verdict(shown, signed, checks, ex, compareTotals(shown, fresh.rows), checkCoverage(shown, fresh.coverage, signed));
      if (!live) return;
      setRowChecks(checks);
      setExChecks(ex);
      setResult(v);
    })();
    return () => {
      live = false;
    };
  }, [payload, fresh, shown]);

  // Changes one amount in memory: the row's value is recomputed, the signed totals stay.
  function tryEdit() {
    if (!payload) return;
    const i = Math.max(0, payload.c.rows.findIndex((r) => r.status === "ok"));
    if (!payload.c.rows[i]) return;
    setEdited({ c: editAmount(payload.c, i, 100), row: i });
  }

  const c = shown;
  const nbu = c != null && c.currency === "UAH" && c.totals.nbu != null;
  const failed = rowChecks?.filter((k) => !k.ok) ?? [];
  // The note only explains red rows: every other line of the verdict must pass, the link must be
  // unedited, and each red row must fall on the last day of the period (a day that may not have been
  // over at signing).
  const rateOnly = result != null && !edited && c != null && rowChecks != null && failed.length > 0 &&
    result.lines.every((l, i) => i === 1 || l.state === "ok") &&
    rowChecks.every((k, i) => k.ok || (k.rateOnly && when(c.rows[i].ts).slice(0, 10) === c.to));
  return (
    <main className="mx-auto w-full max-w-5xl px-5 py-10 text-slate-800">
      <header className="mb-8 flex flex-wrap items-end justify-between gap-3 border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Payslip check</h1>
          <p className="mt-1 text-sm text-slate-500">Every row of a signed statement, rechecked against Solana and CoinGecko.</p>
        </div>
        <a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer" className="text-sm text-slate-500 underline underline-offset-2 hover:text-slate-800">Data by Coingecko API</a>
      </header>

      {example && (
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900">
          <span>Example: this is what your accountant sees when you send the link. It rechecks every row on its own, without your wallet.</span>
          <Link href="/" className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700">Make your own statement</Link>
        </div>
      )}

      {savedAt && (
        <p className="mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          The live recheck did not finish just now (Solana, CoinGecko or our server did not answer). The result below is not live: it is the recheck of this example saved from production on {savedAt.slice(0, 16).replace("T", " ")} UTC. Reload the page to try the live recheck again.
        </p>
      )}

      {error && <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}

      {c && !error && (
        <>
          <section className="mb-5">
            {result ? (
              <>
                <p className={`text-2xl font-semibold ${TONE[result.tone]}`}>{result.headline}</p>
                <ul className="mt-2 space-y-1 text-sm">
                  {result.lines.map((l) => (
                    <li key={l.text} className={STATE[l.state].cls}>
                      <span aria-hidden className="mr-2 font-semibold">{STATE[l.state].mark}</span>
                      {l.text}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-lg text-slate-600">{status}</p>
            )}
          </section>

          {rateOnly && (
            <div className="mb-5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              Only the market exchange rate differs, by less than 0.1%, on {failed.length === 1 ? "1 row" : `${failed.length} rows`}. Amounts, token prices and NBU rates match. CoinGecko can still revise the rate of a day that was not over when the statement was signed: ask for a statement of a closed period.
            </div>
          )}

          <div className={`mb-5 grid gap-3 text-sm ${c.totals.nbu != null ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
            <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs uppercase text-slate-400">Period</div>{c.from} to {c.to}</div>
            <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs uppercase text-slate-400">Market total</div>{c.currency} {fmtFiat(c.totals.market)}{c.incomplete.market ? " (marked incomplete)" : ""}</div>
            {c.totals.nbu != null && <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs uppercase text-slate-400">NBU total</div>UAH {fmtFiat(c.totals.nbu)}{c.incomplete.nbu ? " (marked incomplete)" : ""}</div>}
          </div>

          {fresh && fresh.rows.length > 0 && (
            <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
              {edited ? (
                <>
                  <span className="text-amber-700">Row {edited.row + 1}: amount changed in this page only. The link is unchanged.</span>
                  <button type="button" className="rounded-lg border border-slate-300 px-3 py-1.5 hover:bg-slate-50" onClick={() => setEdited(null)}>Undo the edit</button>
                </>
              ) : (
                <button type="button" className="rounded-lg border border-slate-300 px-3 py-1.5 hover:bg-slate-50" onClick={tryEdit}>Try editing a number</button>
              )}
              {rowChecks && !edited && (
                <button type="button" className="rounded-lg border border-slate-300 px-3 py-1.5 hover:bg-slate-50" onClick={() => download(`payslip_${c.wallet.slice(0, 6)}_${c.from}_${c.to}.csv`, toCsv(c, rowChecks))}>Download CSV</button>
              )}
            </div>
          )}

          <ul className="rounded-xl border border-slate-200 bg-white text-sm shadow-sm sm:hidden">
            {c.rows.map((r, i) => {
              const k = rowChecks?.[i];
              const n = amountHint(r.mint, r.amount, r.invoice);
              return (
                <li key={r.signature + r.mint + i} className={`border-t border-slate-100 px-4 py-3 first:border-t-0 ${k && !k.ok ? "bg-red-50" : ""}`}>
                  <div className="flex items-baseline justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium">{show(r.amount)} {symbolOf(r)}</div>
                      <div className="text-xs text-slate-500">
                        <a className="underline underline-offset-2" href={`https://solscan.io/tx/${r.signature}`} target="_blank" rel="noreferrer">{when(r.ts)} UTC</a>
                        {r.usdPrice ? `, $${fmtPrice(r.usdPrice)}` : ""}
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-semibold tabular-nums">{r.fiatValue != null ? `${c.currency} ${fmtFiat(r.fiatValue)}` : "not priced"}</div>
                  </div>
                  {nbu && r.nbuValue != null && <div className="text-xs text-slate-500">NBU rate {show(r.nbuRate)}: UAH {fmtFiat(r.nbuValue)}</div>}
                  {r.invoice && <div className="text-xs text-slate-500">For invoice {r.invoice}: the payment carries this invoice&apos;s key or memo on chain.</div>}
                  {n && <div className="text-xs text-slate-400">{amountHintText(n)} Shown by this page only.</div>}
                  <div className={`mt-1 text-xs ${k && !k.ok ? "text-red-700" : "text-emerald-700"}`}>{!k ? "Rechecking..." : k.ok ? "Matches" : k.reasons.join("; ")}</div>
                </li>
              );
            })}
          </ul>

          <div className="hidden overflow-x-auto rounded-xl border border-slate-200 bg-white px-4 shadow-sm sm:block">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="py-3 pr-4 font-medium">Time, UTC</th>
                  <th className="py-3 pr-4 font-medium">Token</th>
                  <th className="py-3 pr-4 text-right font-medium">Amount</th>
                  <th className="py-3 pr-4 text-right font-medium">USD price</th>
                  <th className="py-3 pr-4 text-right font-medium">{nbu ? "Market, UAH" : `Value, ${c.currency}`}</th>
                  {nbu && <th className="py-3 pr-4 text-right font-medium">NBU rate</th>}
                  {nbu && <th className="py-3 pr-4 text-right font-medium">NBU, UAH</th>}
                  <th className="py-3 font-medium">Recheck</th>
                </tr>
              </thead>
              <tbody>
                {c.rows.map((r, i) => {
                  const k = rowChecks?.[i];
                  return (
                    <tr key={r.signature + r.mint + i} className={`border-t border-slate-100 ${k && !k.ok ? "bg-red-50" : ""}`}>
                      <td className="py-2 pr-4 whitespace-nowrap">
                        <a className="underline underline-offset-2" href={`https://solscan.io/tx/${r.signature}`} target="_blank" rel="noreferrer">{when(r.ts)}</a>
                      </td>
                      <td className="py-2 pr-4" title={r.mint}>
                        {symbolOf(r)}
                        {r.invoice && <div className="text-xs text-slate-500" title={INVOICE_HELP}>For invoice {r.invoice}</div>}
                        {(() => { const n = amountHint(r.mint, r.amount, r.invoice); return n && <div className="max-w-xs text-xs text-slate-400">{amountHintText(n)} Shown by this page only.</div>; })()}
                      </td>
                      <td className="py-2 pr-4 text-right">{show(r.amount)}</td>
                      <td className="py-2 pr-4 text-right">{r.usdPrice ? `$${fmtPrice(r.usdPrice)}` : "-"}</td>
                      <td className="py-2 pr-4 text-right">{r.fiatValue != null ? fmtFiat(r.fiatValue) : "not priced"}</td>
                      {nbu && <td className="py-2 pr-4 text-right">{r.nbuRate != null ? show(r.nbuRate) : "-"}</td>}
                      {nbu && <td className="py-2 pr-4 text-right">{r.nbuValue != null ? fmtFiat(r.nbuValue) : "-"}</td>}
                      <td className={`py-2 text-xs ${k && !k.ok ? "text-red-700" : "text-emerald-700"}`}>{!k ? "..." : k.ok ? "Matches" : k.reasons.join("; ")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {exChecks.some((k) => !k.ok) && (
            <div className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
              <div className="mb-1 font-medium">Left-out payments that do not look like spam or tiny amounts</div>
              <ul className="space-y-1 text-xs">
                {c.excluded.map((e, i) =>
                  exChecks[i] && !exChecks[i].ok ? (
                    <li key={e.signature + e.mint}>
                      <a className="underline underline-offset-2" href={`https://solscan.io/tx/${e.signature}`} target="_blank" rel="noreferrer">{e.signature.slice(0, 8)}...</a>: {exChecks[i].reasons.join("; ")}
                    </li>
                  ) : null,
                )}
              </ul>
            </div>
          )}
        </>
      )}

      <p className="mt-6 text-xs text-slate-500">A signature shows who issued this statement and that it was not changed. It does not show where the money came from. Not tax advice.</p>
    </main>
  );
}
