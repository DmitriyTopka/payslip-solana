"use client";
// Check page for a signed statement. Needs no wallet. The statement is read from the link
// fragment (after "#"), the signature is checked here, and only the row keys go to the server
// to be rechecked against the chain, CoinGecko and the NBU.
import { useEffect, useState } from "react";
import {
  checkRows, compareTotals, duplicateRows, decodeLink, show, signMessage, statementHash, verifySignature, AMOUNT_DP,
  type Canon, type FreshRow, type LinkPayload, type RowCheck, type TotalsCheck,
} from "@/lib/statement";

type Result = { signed: boolean; checks: RowCheck[]; totals: TotalsCheck };

async function evaluate(c: Canon, sig: string, fresh: FreshRow[]): Promise<Result> {
  const signed = verifySignature(signMessage(c, await statementHash(c)), sig, c.wallet);
  const checks = checkRows(c, fresh);
  return { signed, checks, totals: compareTotals(c, checks) };
}

async function fetchFresh(c: Canon, onProgress: (s: string) => void): Promise<FreshRow[]> {
  // The server refuses repeated rows, so each pair is sent once; repeats are failed in checkRows.
  const dup = new Set(duplicateRows(c.rows));
  const unique = c.rows.filter((_, i) => !dup.has(i));
  const byKey = (rows: FreshRow[]) => new Map(rows.map((f) => [`${f.signature}|${f.mint}`, f]));
  const body = JSON.stringify({
    address: c.wallet, from: c.from, to: c.to, currency: c.currency,
    rows: unique.map((r) => ({ signature: r.signature, mint: r.mint, ts: Number(r.ts) })),
  });
  let lastKey = "";
  let lastMove = Date.now();
  for (;;) {
    const r = await fetch("/api/recheck", { method: "POST", headers: { "content-type": "application/json" }, body });
    const j = await r.json();
    if (r.status === 200) {
      const m = byKey(j.rows as FreshRow[]);
      return c.rows.map((row) => m.get(`${row.signature}|${row.mint}`)!);
    }
    if (r.status !== 202 && r.status !== 429) throw new Error(j.error || "The recheck failed.");
    const p = r.status === 202 ? j.progress : null;
    const key = p ? JSON.stringify(p) : lastKey;
    if (key !== lastKey) {
      lastKey = key;
      lastMove = Date.now();
    } else if (Date.now() - lastMove > 90_000) throw new Error("No progress for 90 seconds. Reload the page to continue, the work done so far is kept.");
    onProgress(p ? `Rechecking rows: ${p.rowsChecked} of ${p.rowsTotal}` : "Waiting for a free slot...");
    await new Promise((res) => setTimeout(res, 2500));
  }
}

const when = (ts: string) => new Date(Number(ts) * 1000).toISOString().slice(0, 16).replace("T", " ");
const short = (a: string) => `${a.slice(0, 4)}...${a.slice(-4)}`;

export default function Verify() {
  const [payload, setPayload] = useState<LinkPayload | null>(null);
  const [edited, setEdited] = useState<Canon | null>(null);
  const [fresh, setFresh] = useState<FreshRow[] | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [status, setStatus] = useState("Reading the link...");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const hash = window.location.hash.slice(1);
        if (!hash) throw new Error("This page checks a signed statement. Open it with the link you received.");
        const p = await decodeLink(hash);
        if (!live) return;
        setPayload(p);
        setStatus(`Rechecking ${p.c.rows.length} rows against the chain and the price sources...`);
        const f = await fetchFresh(p.c, (s) => live && setStatus(s));
        if (!live) return;
        setFresh(f);
      } catch (e) {
        if (live) setError((e as Error)?.message || "This link could not be read.");
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  const shown = edited ?? payload?.c ?? null;
  useEffect(() => {
    if (!payload || !fresh || !shown) return;
    let live = true;
    evaluate(shown, payload.sig, fresh).then((r) => live && setResult(r));
    return () => {
      live = false;
    };
  }, [payload, fresh, shown]);

  // Changes one number in memory only. The link stays as it is.
  function tryEdit() {
    if (!payload) return;
    const c: Canon = JSON.parse(JSON.stringify(payload.c));
    const i = Math.max(0, c.rows.findIndex((r) => r.status === "ok"));
    if (!c.rows[i]) return;
    c.rows[i].amount = (Number(c.rows[i].amount) + 100).toFixed(AMOUNT_DP);
    setEdited(c);
  }

  const c = shown;
  const bad = result ? result.checks.filter((k) => !k.ok).length : 0;
  const n = c?.rows.length ?? 0;
  return (
    <main className="mx-auto w-full max-w-5xl px-5 py-10 text-slate-800">
      <header className="mb-8 flex items-end justify-between border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Payslip check</h1>
          <p className="mt-1 text-sm text-slate-500">Every row of a signed statement, rechecked against the chain and the price sources.</p>
        </div>
        <a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer" className="text-sm text-slate-500 underline underline-offset-2 hover:text-slate-800">Data by Coingecko API</a>
      </header>

      {error && <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}

      {c && (
        <>
          <section className="mb-5">
            {result ? (
              <p className={`text-2xl font-semibold ${bad ? "text-red-700" : "text-emerald-700"}`}>
                {bad ? `${bad} of ${n} ${bad === 1 ? "row does" : "rows do"} not match` : `${n} of ${n} rows recomputed and match`}
              </p>
            ) : (
              !error && <p className="text-lg text-slate-600">{status}</p>
            )}
            {result && duplicateRows(c.rows).length > 0 && (
              <p className="mt-1 text-sm font-medium text-red-700">This statement failed the check: a row repeats, so one payment would be counted twice.</p>
            )}
            {result && (
              <p className={`mt-1 text-sm ${result.signed ? "text-emerald-700" : "text-red-700"}`}>
                {result.signed ? <>Signed by <span className="font-mono">{c.wallet}</span></> : "Signature does not match"}
              </p>
            )}
            {result && (
              <p className={`mt-1 text-sm ${result.totals.ok ? "text-slate-600" : "text-red-700"}`}>
                {result.totals.ok ? "Totals add up from the rows." : `Totals: ${result.totals.reasons.join("; ")}.`}
              </p>
            )}
          </section>

          <div className="mb-5 grid gap-3 text-sm sm:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs uppercase text-slate-400">Period</div>{c.from} to {c.to}</div>
            <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs uppercase text-slate-400">Market total</div>{c.currency} {c.totals.market}{c.incomplete.market ? " (marked incomplete)" : ""}</div>
            <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="text-xs uppercase text-slate-400">NBU total</div>{c.totals.nbu != null ? `UAH ${c.totals.nbu}${c.incomplete.nbu ? " (marked incomplete)" : ""}` : "n/a"}</div>
          </div>

          {fresh && (
            <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
              {edited ? (
                <>
                  <span className="text-amber-700">One amount was changed in this page only. The link is unchanged.</span>
                  <button type="button" className="rounded-lg border border-slate-300 px-3 py-1.5 hover:bg-slate-50" onClick={() => setEdited(null)}>Undo the edit</button>
                </>
              ) : (
                <button type="button" className="rounded-lg border border-slate-300 px-3 py-1.5 hover:bg-slate-50" onClick={tryEdit}>Try editing a number</button>
              )}
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white px-4 shadow-sm">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="py-3 pr-4 font-medium">Time, UTC</th>
                  <th className="py-3 pr-4 font-medium">Token</th>
                  <th className="py-3 pr-4 text-right font-medium">Amount</th>
                  <th className="py-3 pr-4 text-right font-medium">USD price</th>
                  <th className="py-3 pr-4 text-right font-medium">Value, {c.currency}</th>
                  <th className="py-3 font-medium">Recheck</th>
                </tr>
              </thead>
              <tbody>
                {c.rows.map((r, i) => {
                  const k = result?.checks[i];
                  return (
                    <tr key={r.signature + r.mint} className={`border-t border-slate-100 ${k && !k.ok ? "bg-red-50" : ""}`}>
                      <td className="py-2 pr-4 whitespace-nowrap">
                        <a className="underline underline-offset-2" href={`https://solscan.io/tx/${r.signature}`} target="_blank" rel="noreferrer">{when(r.ts)}</a>
                      </td>
                      <td className="py-2 pr-4 font-mono text-xs">{short(r.mint)}</td>
                      <td className="py-2 pr-4 text-right">{show(r.amount)}</td>
                      <td className="py-2 pr-4 text-right">{r.usdPrice ? show(r.usdPrice) : "-"}</td>
                      <td className="py-2 pr-4 text-right">{r.fiatValue ?? "not priced"}</td>
                      <td className={`py-2 text-xs ${k && !k.ok ? "text-red-700" : "text-emerald-700"}`}>{!k ? "..." : k.ok ? "Matches" : k.reasons.join("; ")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      <p className="mt-6 text-xs text-slate-500">A signature shows who issued this statement and that it was not changed. It does not show where the money came from. Not tax advice.</p>
    </main>
  );
}
