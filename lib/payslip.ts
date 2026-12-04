// Builds one payslip: incoming payments -> USD price with source -> fiat (market, NBU) -> realisable.
import { Budget, BudgetError } from "./budget";
import { hasKey } from "./coingecko";
import { dateOf, kyivDateOf, marketRate, nbuRate } from "./fiat";
import { fetchIncoming } from "./incoming";
import { poolHistory, priceUsdAt, tokenMeta, type TokenInfo } from "./price";
import { realisableUsd } from "./realisable";
import { EMPTY_POOL_USD, exclusionReason, noPoolReason, rowWarnings, type PoolHistory } from "./spam";
import type { Currency, FxRate, Payslip, PayslipRow } from "./types";

export const MAX_PRICED_ROWS = 60;
// All external calls in one request (RPC + CoinGecko + NBU), retries included.
export const maxCalls = () => (hasKey() ? 1500 : 450);
export const REQUEST_DEADLINE_MS = 25_000; // whole request; a rerun continues from cache
export const SOURCE_UNAVAILABLE = "Price source unavailable, retry in a minute";

// Per-request memo. Errors are remembered for this request, budget errors are not.
function memo<T>(fn: (k: string) => Promise<T>) {
  const m = new Map<string, Promise<T>>();
  return (k: string) => {
    if (!m.has(k)) {
      const p = fn(k);
      p.catch((e) => { if (e instanceof BudgetError) m.delete(k); });
      m.set(k, p);
    }
    return m.get(k)!;
  };
}

export async function buildPayslip(address: string, from: string, to: string, currency: Currency, signal?: AbortSignal): Promise<Payslip> {
  const budget = new Budget(maxCalls(), REQUEST_DEADLINE_MS, signal);
  const fromTs = Date.parse(from + "T00:00:00Z") / 1000;
  const toTs = Date.parse(to + "T23:59:59Z") / 1000;
  const scan = await fetchIncoming(address, fromTs, toTs, budget);
  let truncated = scan.truncated;

  const meta = memo<TokenInfo>((m) => tokenMeta(m, budget));
  const fx = memo<FxRate | null>((d) => marketRate(currency, d, budget));
  const nbu = memo<FxRate | null>((d) => nbuRate(d, budget));
  const endpoints = new Set<string>();
  const rows: PayslipRow[] = [];
  const unlisted = new Set<string>();
  let priced = 0;
  let rowLimitHit = false;
  let stopped: string | null = null;

  for (const t of scan.transfers) {
    const row: PayslipRow = {
      signature: t.signature, time: t.time, mint: t.mint, symbol: t.mint.slice(0, 4) + "...", amount: t.amount,
      sender: t.sender, senderLabel: "unknown sender", invoice: null,
      price: { status: "not_priced" }, valueUsd: null, valueFiatMarket: null, valueFiatNbu: null,
      realisableFiat: null, realisableNote: null, note: null, listed: true, fxMarket: null, fxNbu: null, status: "not_priced", reason: null,
    };
    if (stopped) {
      rows.push({ ...row, reason: stopped });
      continue;
    }
    try {
      // tokenMeta returns empty data only on a real 404 (token unknown); other failures throw.
      const info = await meta(t.mint);
      row.symbol = info.meta.symbol;
      row.listed = Boolean(info.meta.coinId);
      endpoints.add("/onchain/networks/solana/tokens/{mint}/info");
      endpoints.add("/onchain/networks/solana/tokens/{mint}/pools");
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
      const notes = rowWarnings(info.meta.gtScore);
      let history: PoolHistory | null = null;
      if (!row.listed) {
        history = await poolHistory(info, t.time, budget, price.pool);
        endpoints.add("/onchain/networks/solana/pools/{pool}/ohlcv/hour");
        if (price.route === "pool" && (price.reserveUsdNow ?? 0) < EMPTY_POOL_USD) notes.push("Pool is empty today, price from its history");
      }
      const real = realisableUsd(t.amount, price, { listed: row.listed, volume24hUsd: history ? history.volume24hUsd : null });
      row.valueUsd = usd;
      row.fxMarket = m;
      row.fxNbu = n;
      if (m) endpoints.add(m.endpoint.replace(/coins\/[^/]+/, "coins/{id}"));
      row.valueFiatMarket = m ? usd * m.rate : null;
      row.valueFiatNbu = n ? usd * n.rate : null;
      row.realisableFiat = m && real.usd != null ? real.usd * m.rate : null;
      row.realisableNote = real.note;
      row.note = notes.length ? notes.join(". ") : null;
      const why = exclusionReason({ coinId: info.meta.coinId, valueUsd: usd, history });
      if (why) rows.push({ ...row, status: "excluded", reason: why });
      else if (!m) rows.push({ ...row, status: "not_priced", reason: `No ${currency} market rate for ${day}` });
      else {
        if (!row.listed) unlisted.add(t.mint);
        rows.push({ ...row, status: "ok" });
      }
    } catch (e) {
      if (e instanceof BudgetError) {
        if (e.kind === "aborted") throw e;
        truncated = true;
        stopped = "Statement hit its size limit before this payment was priced. Narrow the period.";
        rows.push({ ...row, reason: stopped });
      } else {
        // 429 after retries, 5xx, other 4xx: say so, never exclude or guess.
        rows.push({ ...row, status: "not_priced", reason: SOURCE_UNAVAILABLE });
      }
    }
  }

  const ok = rows.filter((r) => r.status === "ok");
  const notPriced = rows.filter((r) => r.status === "not_priced").length;
  const sum = (f: (r: PayslipRow) => number | null) => ok.reduce((s, r) => s + (f(r) ?? 0), 0);
  return {
    address, from, to, currency,
    generatedAt: new Date().toISOString(),
    rows,
    totals: {
      market: sum((r) => r.valueFiatMarket),
      marketIncomplete: notPriced > 0,
      unlistedCount: unlisted.size,
      nbu: currency === "UAH" ? sum((r) => r.valueFiatNbu) : null,
      nbuIncomplete: currency === "UAH" && (notPriced > 0 || ok.some((r) => r.valueFiatNbu == null)),
      realisable: sum((r) => r.realisableFiat),
      realisableIncomplete: notPriced > 0 || ok.some((r) => r.realisableFiat == null),
      counts: { ok: ok.length, not_priced: notPriced, excluded: rows.filter((r) => r.status === "excluded").length },
    },
    scan: { signaturesScanned: scan.signaturesScanned, truncated, rowLimitHit },
    attribution: { text: "Data by Coingecko API", url: "https://www.coingecko.com/en/api", endpoints: [...endpoints] },
    notice: "Not tax advice. Values are estimates for your own records.",
  };
}
