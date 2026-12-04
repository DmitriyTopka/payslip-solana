// Builds one payslip: incoming payments -> USD price with source -> fiat (market, NBU) -> realisable.
import { Budget, BudgetError } from "./budget";
import { dateOf, kyivDateOf, marketRate, nbuRate } from "./fiat";
import { fetchIncoming } from "./incoming";
import { poolHistory, priceUsdAt, tokenMeta, type TokenInfo } from "./price";
import { countedUsd, realisableUsd } from "./realisable";
import { EMPTY_POOL_USD, exclusionReason, noPoolReason, rowWarnings } from "./spam";
import type { Currency, FxRate, Payslip, PayslipRow, TokenMeta } from "./types";

export const MAX_PRICED_ROWS = 60;
export const MAX_CALLS = 450; // all external calls in one request (RPC + CoinGecko + NBU), retries included
export const REQUEST_DEADLINE_MS = 25_000; // whole request; a rerun continues from cache

// Per-request memo. Budget errors are not cached and propagate.
function memo<T>(fn: (k: string) => Promise<T>, fallback: (k: string) => T) {
  const m = new Map<string, Promise<T>>();
  return (k: string) => {
    if (!m.has(k)) {
      const p = fn(k).catch((e) => {
        if (e instanceof BudgetError) {
          m.delete(k);
          throw e;
        }
        return fallback(k);
      });
      m.set(k, p);
    }
    return m.get(k)!;
  };
}

const unknownMeta = (mint: string): TokenMeta => ({ mint, symbol: mint.slice(0, 4) + "...", name: "Unknown token", coinId: null, gtScore: null, maxReserveUsd: 0 });

export async function buildPayslip(address: string, from: string, to: string, currency: Currency, signal?: AbortSignal): Promise<Payslip> {
  const budget = new Budget(MAX_CALLS, REQUEST_DEADLINE_MS, signal);
  const fromTs = Date.parse(from + "T00:00:00Z") / 1000;
  const toTs = Date.parse(to + "T23:59:59Z") / 1000;
  const scan = await fetchIncoming(address, fromTs, toTs, budget);
  let truncated = scan.truncated;

  const meta = memo<TokenInfo | null>((m) => tokenMeta(m, budget), () => null);
  const fx = memo<FxRate | null>((d) => marketRate(currency, d, budget), () => null);
  const nbu = memo<FxRate | null>((d) => nbuRate(d, budget), () => null);
  const endpoints = new Set<string>();
  const rows: PayslipRow[] = [];
  let priced = 0;
  let rowLimitHit = false;
  let stopped: string | null = null;

  for (const t of scan.transfers) {
    const row: PayslipRow = {
      signature: t.signature, time: t.time, mint: t.mint, symbol: t.mint.slice(0, 4) + "...", amount: t.amount,
      sender: t.sender, senderLabel: "unknown sender", invoice: null,
      price: { status: "not_priced" }, valueUsd: null, valueFiatMarket: null, valueFiatNbu: null, countedFiatMarket: null, countedFiatNbu: null,
      realisableFiat: null, realisableNote: null, note: null, fxMarket: null, fxNbu: null, status: "not_priced", reason: null,
    };
    if (stopped) {
      rows.push({ ...row, reason: stopped });
      continue;
    }
    try {
      const info = (await meta(t.mint)) ?? { meta: unknownMeta(t.mint), pools: [] };
      row.symbol = info.meta.symbol;
      endpoints.add("/onchain/networks/solana/tokens/{mint}/info");
      endpoints.add("/onchain/networks/solana/tokens/{mint}/pools");
      // A token with no listing and no pool at all is spam; everything else is judged after the price.
      const early = noPoolReason(info.meta.coinId, info.pools.length);
      if (early) {
        rows.push({ ...row, status: "excluded", reason: early });
        continue;
      }
      if (priced >= MAX_PRICED_ROWS) {
        rowLimitHit = true;
        rows.push({ ...row, reason: `Only the first ${MAX_PRICED_ROWS} payments are priced in one statement. Narrow the period.` });
        continue;
      }
      priced++;
      const price = await priceUsdAt(info, t.time, budget);
      row.price = price;
      if (price.endpoint) endpoints.add(price.endpoint.replace(/\/(coins|pools)\/[^/]+/, (_m, k) => `/${k}/{${k === "coins" ? "id" : "pool"}}`));
      if (price.status !== "ok" || !price.usd) {
        rows.push({ ...row, status: "not_priced", reason: price.reason ?? "No price found near the payment time" });
        continue;
      }
      const day = dateOf(t.time);
      const [m, n] = await Promise.all([fx(day), currency === "UAH" ? nbu(kyivDateOf(t.time)) : Promise.resolve(null)]);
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
      let history = null;
      const notes = rowWarnings(info.meta.gtScore);
      const counted = countedUsd(t.amount, price, Boolean(info.meta.coinId));
      if (counted?.capped) notes.push("Unlisted token: counted at what the pool could actually pay");
      row.countedFiatMarket = m && counted ? counted.usd * m.rate : null;
      row.countedFiatNbu = n && counted ? counted.usd * n.rate : null;
      if (!info.meta.coinId) {
        history = await poolHistory(info, t.time, budget);
        endpoints.add("/onchain/networks/solana/pools/{pool}/ohlcv/hour");
        if (price.route === "pool" && (price.reserveUsdNow ?? 0) < EMPTY_POOL_USD) notes.push("Pool is empty now, price from its history");
      }
      row.note = notes.length ? notes.join(". ") : null;
      const dust = exclusionReason({ coinId: info.meta.coinId, valueUsd: usd, history });
      if (dust) rows.push({ ...row, status: "excluded", reason: dust });
      else if (!m) rows.push({ ...row, status: "not_priced", reason: `No ${currency} market rate for ${day}` });
      else rows.push({ ...row, status: "ok" });
    } catch (e) {
      if (!(e instanceof BudgetError)) throw e;
      if (e.kind === "aborted") throw e;
      truncated = true;
      stopped = "Statement hit its size limit before this payment was priced. Narrow the period.";
      rows.push({ ...row, reason: stopped });
    }
  }

  const ok = rows.filter((r) => r.status === "ok");
  const sum = (f: (r: PayslipRow) => number | null) => ok.reduce((s, r) => s + (f(r) ?? 0), 0);
  return {
    address, from, to, currency,
    generatedAt: new Date().toISOString(),
    rows,
    totals: {
      market: sum((r) => r.countedFiatMarket),
      nbu: currency === "UAH" ? sum((r) => r.countedFiatNbu) : null,
      nbuIncomplete: currency === "UAH" && ok.some((r) => r.countedFiatNbu == null),
      realisable: sum((r) => r.realisableFiat),
      realisableIncomplete: ok.some((r) => r.realisableFiat == null),
      counts: { ok: ok.length, not_priced: rows.filter((r) => r.status === "not_priced").length, excluded: rows.filter((r) => r.status === "excluded").length },
    },
    scan: { signaturesScanned: scan.signaturesScanned, truncated, rowLimitHit },
    attribution: { text: "Data by Coingecko API", url: "https://www.coingecko.com/en/api", endpoints: [...endpoints] },
    notice: "Not tax advice. Values are estimates for your own records.",
  };
}
