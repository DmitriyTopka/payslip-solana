// Builds one payslip: incoming payments -> USD price with source -> fiat (market, NBU) -> realisable.
// Deterministic: the result is returned only when every covered transaction is read and priced.
// If time runs out or a source is temporarily down, the answer is "computing" and a retry
// continues from cache.
import { Budget, BudgetError } from "./budget";
import { hasKey } from "./coingecko";
import { dateOf, kyivDateOf, marketRate, nbuRate } from "./fiat";
import { isTransient } from "./http";
import { ambiguousText } from "./invoice";
import { fetchIncoming } from "./incoming";
import { statementKey } from "./jobs";
import { poolHistory, priceFromSeries, priceUsdAt, stableSeries, tokenMeta, type Series, type TokenInfo } from "./price";
import { realisableUsd } from "./realisable";
import { NOW_ENDPOINT, nowPricesUsd } from "./now";
import { kopek } from "./statement";
import { EMPTY_POOL_USD, exclusionReason, lastTradeNote, noPoolReason, rowWarnings, type PoolHistory } from "./spam";
import { SERIES_COINS, isSeriesPriced } from "./stables";
import type { Computing, Currency, FxRate, IncomingTransfer, Payslip, PayslipRow, PriceSource } from "./types";

export const MAX_PRICED_ROWS = 60; // non-stablecoin rows priced per statement
export const maxCalls = () => (hasKey() ? 1500 : 450); // all external calls, retries included
export const REQUEST_DEADLINE_MS = 25_000;
export const PARALLEL = 4;
export const SOURCE_UNAVAILABLE = "Price source unavailable, retry in a minute";

// Thrown inside the build when it must stop and answer "computing".
class NotReady extends Error {}

// Per-request memo of promises.
function memo<T>(fn: (k: string) => Promise<T>) {
  const m = new Map<string, Promise<T>>();
  return (k: string) => {
    if (!m.has(k)) m.set(k, fn(k));
    return m.get(k)!;
  };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

// Turns a failure into: stop and retry later (transient, out of time), or a final row-level fact.
function classify(e: unknown): "retry" | "unavailable" {
  if (e instanceof BudgetError) {
    if (e.kind === "aborted") throw e;
    return "retry";
  }
  if (isTransient(e)) return "retry";
  return "unavailable"; // e.g. a 400 that will not change on retry
}

function emptyRow(t: IncomingTransfer): PayslipRow {
  return {
    signature: t.signature, time: t.time, mint: t.mint, symbol: t.mint.slice(0, 4) + "...", amount: t.amount,
    sender: t.sender, senderLabel: t.invoice ? `For invoice ${t.invoice}` : t.invoiceRefs ? ambiguousText(t.invoiceRefs) : "", invoice: t.invoice ? String(t.invoice) : null,
    price: { status: "not_priced" }, valueUsd: null, valueFiatMarket: null, valueFiatNbu: null,
    realisableFiat: null, realisableNote: null, nowFiat: null, note: null, listed: true, fxMarket: null, fxNbu: null, status: "not_priced", reason: null,
  };
}

// `client` (the caller IP) and the statement own the background transaction reader, see lib/jobs.
export async function buildPayslip(address: string, from: string, to: string, currency: Currency, signal?: AbortSignal, client = "local"): Promise<Payslip | Computing> {
  const budget = new Budget(maxCalls(), REQUEST_DEADLINE_MS, signal);
  const fromTs = Date.parse(from + "T00:00:00Z") / 1000;
  const toTs = Date.parse(to + "T23:59:59Z") / 1000; // fixed per request, part of the cache key
  const progress: Computing["progress"] = { transactionsRead: null, transactionsTotal: null, rowsPriced: null, rowsTotal: null };
  const notReady = (): Computing => ({
    status: "computing",
    message: "Still computing, retry in a few seconds",
    progress: { ...progress },
  });

  try {
    // 1. Fixed coverage: the newest transactions of the period.
    let scan;
    try {
      scan = await fetchIncoming(address, fromTs, toTs, budget, progress, { client, statement: statementKey(address, from, to, currency) });
    } catch (e) {
      if (classify(e) === "retry") throw new NotReady();
      throw e; // the wallet itself could not be read
    }
    const transfers = scan.transfers;
    const endpoints = new Set<string>();

    // 2. Token info for each distinct mint.
    const mints = [...new Set(transfers.map((t) => t.mint))];
    const metaByMint = new Map<string, TokenInfo | "unavailable">();
    await mapLimit(mints, PARALLEL, async (m) => {
      try {
        metaByMint.set(m, await tokenMeta(m, budget));
      } catch (e) {
        if (classify(e) === "retry") throw new NotReady();
        metaByMint.set(m, "unavailable");
      }
    });
    endpoints.add("/onchain/networks/solana/tokens/{mint}/info");
    endpoints.add("/onchain/networks/solana/tokens/{mint}/pools");

    // 3. USDC, USDT and SOL: one CoinGecko price series per coin for the whole period.
    const series = new Map<string, Series>();
    for (const [mint, coinId] of Object.entries(SERIES_COINS)) {
      if (!transfers.some((t) => t.mint === mint)) continue;
      try {
        const s = await stableSeries(coinId, fromTs, toTs, budget);
        series.set(mint, s);
        endpoints.add("/coins/{id}/market_chart/range");
      } catch (e) {
        if (classify(e) === "retry") throw new NotReady();
      }
    }

    // 4. Decide, in time order, which rows get a price (the row limit is deterministic).
    const rows = transfers.map(emptyRow);
    progress.rowsTotal = rows.length;
    const toPrice: number[] = [];
    let rowLimitHit = false;
    transfers.forEach((t, i) => {
      const info = metaByMint.get(t.mint);
      if (info === "unavailable" || !info) {
        rows[i] = { ...rows[i], reason: SOURCE_UNAVAILABLE };
        return;
      }
      rows[i].symbol = info.meta.symbol;
      rows[i].listed = Boolean(info.meta.coinId);
      const early = noPoolReason(info.meta.coinId, info.pools.length);
      if (early) {
        rows[i] = { ...rows[i], status: "excluded", reason: early };
        return;
      }
      if (isSeriesPriced(t.mint)) return;
      if (toPrice.length >= MAX_PRICED_ROWS) {
        rowLimitHit = true;
        rows[i] = { ...rows[i], reason: `Only the first ${MAX_PRICED_ROWS} payments in tokens other than USDC, USDT and SOL are priced in one statement. Narrow the period.` };
        return;
      }
      toPrice.push(i);
    });

    // 5. Prices of other tokens, 4 at a time.
    const prices = new Map<number, PriceSource | "unavailable">();
    const settled = rows.filter((r) => r.reason || r.status === "excluded").length + transfers.filter((t) => isSeriesPriced(t.mint) && series.has(t.mint)).length;
    progress.rowsPriced = settled;
    await mapLimit(toPrice, PARALLEL, async (i) => {
      const info = metaByMint.get(transfers[i].mint) as TokenInfo;
      try {
        prices.set(i, await priceUsdAt(info, transfers[i].time, budget));
        progress.rowsPriced = (progress.rowsPriced ?? 0) + 1;
      } catch (e) {
        if (classify(e) === "retry") throw new NotReady();
        prices.set(i, "unavailable");
      }
    });
    transfers.forEach((t, i) => {
      const s = series.get(t.mint);
      if (s && rows[i].status === "not_priced" && !rows[i].reason) prices.set(i, priceFromSeries(s, t.time));
      else if (isSeriesPriced(t.mint) && !s && !rows[i].reason) prices.set(i, "unavailable");
    });

    // 6. Fiat rates per day, then pool history for unlisted tokens, then each row.
    const fx = memo<FxRate | null>((d) => marketRate(currency, d, budget));
    const nbu = memo<FxRate | null>((d) => nbuRate(d, budget));
    const fiatFailed = new Set<string>();
    const pricedIdx = [...prices.keys()].sort((a, b) => a - b);
    const days = [...new Set(pricedIdx.map((i) => dateOf(transfers[i].time)))];
    const kyivDays = currency === "UAH" ? [...new Set(pricedIdx.map((i) => kyivDateOf(transfers[i].time)))] : [];
    const fxBy = new Map<string, FxRate | null>();
    const nbuBy = new Map<string, FxRate | null>();
    await mapLimit([...days.map((d) => ["fx", d]), ...kyivDays.map((d) => ["nbu", d])], PARALLEL, async ([kind, d]) => {
      try {
        if (kind === "fx") fxBy.set(d, await fx(d));
        else nbuBy.set(d, await nbu(d));
      } catch (e) {
        if (classify(e) === "retry") throw new NotReady();
        fiatFailed.add(kind + d);
      }
    });

    const unlisted = new Set<string>();
    await mapLimit(pricedIdx, PARALLEL, async (i) => {
      const t = transfers[i];
      const info = metaByMint.get(t.mint) as TokenInfo;
      const price = prices.get(i)!;
      let row = rows[i];
      if (price === "unavailable") {
        rows[i] = { ...row, reason: SOURCE_UNAVAILABLE };
        return;
      }
      row.price = price;
      if (price.endpoint && price.route === "pool") endpoints.add("/onchain/networks/solana/pools/{pool}/ohlcv/minute");
      if (price.endpoint && price.route === "coin") endpoints.add("/coins/{id}/market_chart/range");
      if (price.status !== "ok" || !price.usd) {
        const dead = lastTradeNote(info.meta.lastTradeTs, t.time, "payment");
        rows[i] = { ...row, status: "not_priced", reason: [price.reason ?? "No price found near the payment time", dead].filter(Boolean).join(". ") };
        return;
      }
      const day = dateOf(t.time);
      const m = fxBy.get(day) ?? null;
      const n = currency === "UAH" ? nbuBy.get(kyivDateOf(t.time)) ?? null : null;
      const usd = t.amount * price.usd;
      const notes = rowWarnings(info.meta.gtScore);
      let history: PoolHistory | null = null;
      if (!row.listed) {
        try {
          history = await poolHistory(info, t.time, budget, price.pool);
        } catch (e) {
          if (classify(e) === "retry") throw new NotReady();
          rows[i] = { ...row, reason: SOURCE_UNAVAILABLE };
          return;
        }
        endpoints.add("/onchain/networks/solana/pools/{pool}/ohlcv/hour");
        const deadNow = lastTradeNote(info.meta.lastTradeTs, Math.floor(Date.now() / 1000), "today");
        if (deadNow) notes.push(deadNow);
        else if (price.route === "pool" && (price.reserveUsdNow ?? 0) < EMPTY_POOL_USD) notes.push("Pool is empty today, price from its history");
      }
      const real = realisableUsd(t.amount, price, { listed: row.listed, volume24hUsd: history ? history.volume24hUsd : null });
      row = {
        ...row,
        valueUsd: usd,
        fxMarket: m,
        fxNbu: n,
        valueFiatMarket: m ? usd * m.rate : null,
        valueFiatNbu: n ? usd * n.rate : null,
        realisableFiat: m && real.usd != null ? real.usd * m.rate : null,
        realisableNote: real.note,
        note: notes.length ? notes.join(". ") : null,
      };
      if (m) endpoints.add(m.endpoint.replace(/coins\/[^/]+/, "coins/{id}"));
      const why = exclusionReason({ coinId: info.meta.coinId, valueUsd: usd, history });
      if (why) rows[i] = { ...row, status: "excluded", reason: [why, lastTradeNote(info.meta.lastTradeTs, t.time, "payment")].filter(Boolean).join(". ") };
      else if (!m) rows[i] = { ...row, status: "not_priced", reason: fiatFailed.has("fx" + day) ? SOURCE_UNAVAILABLE : `No ${currency} market rate for ${day}` };
      else {
        if (!row.listed) unlisted.add(t.mint);
        rows[i] = { ...row, status: "ok" };
      }
    });

    // 7. Worth today, next to the value at payment time. Optional: any failure here only hides it.
    const ok = rows.filter((r) => r.status === "ok");
    let now: Payslip["totals"]["now"] = null;
    if (ok.length) {
      try {
        // At most 4 s: an optional extra must not hold the statement up (e.g. 429s on the public API).
        const late = new Promise<null>((res) => setTimeout(() => res(null), 4000));
        const both = Promise.all([nowPricesUsd(ok.map((r) => r.mint), budget), marketRate(currency, new Date().toISOString().slice(0, 10), budget)]);
        both.catch(() => {}); // a late failure after the timeout must not be unhandled
        const got = await Promise.race([both, late]);
        if (!got) throw new Error("worth today: timeout");
        const [usd, fx] = got;
        if (fx && usd.size) {
          for (const r of ok) {
            const p = usd.get(r.mint);
            r.nowFiat = p != null ? r.amount * p * fx.rate : null;
          }
          const priced = ok.filter((r) => r.nowFiat != null);
          now = { value: kopek(priced.reduce((s, r) => s + kopek(r.nowFiat ?? 0), 0)), at: new Date().toISOString(), complete: priced.length === ok.length && !scan.truncated };
          endpoints.add(NOW_ENDPOINT);
        }
      } catch (e) {
        if (e instanceof BudgetError && e.kind === "aborted") throw e; // the visitor cancelled
        now = null;
      }
    }

    // 8. Totals: the sum of the row values as shown, each rounded to the kopek, so a total
    // always equals the sum of its rows and repeated runs compare exactly.
    const notPriced = rows.filter((r) => r.status === "not_priced").length;
    const sum = (f: (r: PayslipRow) => number | null) => kopek(ok.reduce((s, r) => s + kopek(f(r) ?? 0), 0));
    const cut = scan.truncated;
    return {
      status: "ready",
      address, from, to, currency,
      generatedAt: new Date().toISOString(),
      rows,
      totals: {
        market: sum((r) => r.valueFiatMarket),
        marketIncomplete: cut || notPriced > 0,
        unlistedCount: unlisted.size,
        nbu: currency === "UAH" ? sum((r) => r.valueFiatNbu) : null,
        nbuIncomplete: currency === "UAH" && (cut || notPriced > 0 || ok.some((r) => r.valueFiatNbu == null)),
        realisable: sum((r) => r.realisableFiat),
        realisableIncomplete: cut || notPriced > 0 || ok.some((r) => r.realisableFiat == null),
        now,
        counts: { ok: ok.length, not_priced: notPriced, excluded: rows.filter((r) => r.status === "excluded").length },
      },
      scan: { signaturesScanned: scan.signaturesScanned, truncated: cut, narrow: scan.narrow, unreached: scan.unreached, rowLimitHit, reasons: scan.reasons, coverage: scan.coverage, asOf: scan.asOf },
      attribution: { text: "Data by Coingecko API", url: "https://www.coingecko.com/en/api", endpoints: [...endpoints].sort() },
      notice: "Not tax advice. Values are estimates for your own records.",
    };
  } catch (e) {
    if (e instanceof NotReady) return notReady();
    throw e;
  }
}
