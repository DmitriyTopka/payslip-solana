// Builds one payslip: incoming payments -> USD price with source -> fiat (market, NBU) -> realisable.
import { dateOf, marketRate, nbuRate } from "./fiat";
import { fetchIncoming } from "./incoming";
import { priceUsdAt, tokenMeta } from "./price";
import { realisableUsd } from "./realisable";
import { exclusionReason } from "./spam";
import type { Currency, FxRate, Payslip, PayslipRow } from "./types";

export const MAX_PRICED_ROWS = 60;

function memo<T>(fn: (k: string) => Promise<T>) {
  const m = new Map<string, Promise<T>>();
  return (k: string) => {
    if (!m.has(k)) m.set(k, fn(k).catch(() => null as T));
    return m.get(k)!;
  };
}

export async function buildPayslip(address: string, from: string, to: string, currency: Currency): Promise<Payslip> {
  const fromTs = Date.parse(from + "T00:00:00Z") / 1000;
  const toTs = Date.parse(to + "T23:59:59Z") / 1000;
  const { transfers, signaturesScanned, truncated } = await fetchIncoming(address, fromTs, toTs);

  const fx = memo<FxRate | null>((d) => marketRate(currency, d));
  const nbu = memo<FxRate | null>((d) => nbuRate(d));
  const endpoints = new Set<string>();
  const rows: PayslipRow[] = [];
  let priced = 0;

  for (const t of transfers) {
    const { meta } = await tokenMeta(t.mint).catch(() => ({ meta: { mint: t.mint, symbol: t.mint.slice(0, 4) + "...", name: "Unknown token", coinId: null, gtScore: null, maxReserveUsd: 0 } }));
    endpoints.add("/onchain/networks/solana/tokens/{mint}/info");
    endpoints.add("/onchain/networks/solana/tokens/{mint}/pools");
    const row: PayslipRow = {
      signature: t.signature, time: t.time, mint: t.mint, symbol: meta.symbol, amount: t.amount,
      sender: t.sender, senderLabel: "unknown sender", invoice: null,
      price: { status: "not_priced" }, valueUsd: null, valueFiatMarket: null, valueFiatNbu: null,
      realisableFiat: null, realisableNote: null, fxMarket: null, fxNbu: null, status: "not_priced", reason: null,
    };
    // Unverified tokens are excluded before spending API calls on a price.
    const early = exclusionReason(meta, null);
    if (early) {
      rows.push({ ...row, status: "excluded", reason: early });
      continue;
    }
    if (priced >= MAX_PRICED_ROWS) {
      rows.push({ ...row, reason: `Only the first ${MAX_PRICED_ROWS} payments are priced in one statement. Narrow the period.` });
      continue;
    }
    priced++;
    const { price } = await priceUsdAt(t.mint, t.time);
    row.price = price;
    if (price.endpoint) endpoints.add(price.endpoint.replace(/\/(coins|pools)\/[^/]+/, (_m, k) => `/${k}/{${k === "coins" ? "id" : "pool"}}`));
    if (price.status !== "ok" || !price.usd) {
      rows.push({ ...row, status: "not_priced", reason: price.reason ?? "No price found near the payment time" });
      continue;
    }
    const day = dateOf(t.time);
    const [m, n] = await Promise.all([fx(day), currency === "UAH" ? nbu(day) : Promise.resolve(null)]);
    const usd = t.amount * price.usd;
    const real = realisableUsd(t.amount, price);
    row.valueUsd = usd;
    row.fxMarket = m;
    row.fxNbu = n;
    if (m) endpoints.add(m.endpoint.replace(/coins\/[^/]+/, "coins/{id}"));
    row.valueFiatMarket = m ? usd * m.rate : null;
    row.valueFiatNbu = n ? usd * n.rate : null;
    row.realisableFiat = m && real.usd != null ? real.usd * m.rate : null;
    row.realisableNote = real.note;
    const dust = exclusionReason(meta, usd);
    if (dust) rows.push({ ...row, status: "excluded", reason: dust });
    else if (!m) rows.push({ ...row, status: "not_priced", reason: `No ${currency} market rate for ${day}` });
    else rows.push({ ...row, status: "ok" });
  }

  const ok = rows.filter((r) => r.status === "ok");
  const sum = (f: (r: PayslipRow) => number | null) => ok.reduce((s, r) => s + (f(r) ?? 0), 0);
  return {
    address, from, to, currency,
    generatedAt: new Date().toISOString(),
    rows,
    totals: {
      market: sum((r) => r.valueFiatMarket),
      nbu: currency === "UAH" ? sum((r) => r.valueFiatNbu) : null,
      realisable: sum((r) => r.realisableFiat),
      counts: { ok: ok.length, not_priced: rows.filter((r) => r.status === "not_priced").length, excluded: rows.filter((r) => r.status === "excluded").length },
    },
    scan: { signaturesScanned, truncated, rowLimitHit: priced >= MAX_PRICED_ROWS && rows.some((r) => r.reason?.startsWith("Only the first")) },
    attribution: { text: "Data by Coingecko API", url: "https://www.coingecko.com/en/api", endpoints: [...endpoints] },
    notice: "Not tax advice. Values are estimates for your own records.",
  };
}
