// Recheck of a signed statement's rows: each transaction is read again from the chain, and its
// price and rates are fetched again by the same route the statement used. The server gets only
// the row keys (signature, mint, time) and the statement's address, period and currency; the
// comparison with the link happens in the browser (lib/statement compareRow).
import { Budget, BudgetError } from "./budget";
import { dateOf, kyivDateOf, marketRate, nbuRate } from "./fiat";
import { isTransient } from "./http";
import { incomingFromTx } from "./incomeRule";
import { readTransaction, RpcError } from "./incoming";
import { maxCalls, REQUEST_DEADLINE_MS } from "./payslip";
import { priceFromSeries, priceUsdAt, stableSeries, tokenMeta, type Series } from "./price";
import { SERIES_COINS } from "./stables";
import type { FreshRow } from "./statement";
import type { Currency, FxRate, PriceSource } from "./types";

export const MAX_RECHECK_ROWS = 150;
const PARALLEL = 8;

export type RecheckInput = { address: string; from: string; to: string; currency: Currency; rows: { signature: string; mint: string; ts: number }[] };
export type RecheckResult = { status: "ready"; rows: FreshRow[] } | { status: "computing"; message: string; progress: { rowsChecked: number; rowsTotal: number } };

class NotReady extends Error {}
// Out of time or a source briefly down: answer "computing", the next call continues from cache.
const retryable = (e: unknown) => (e instanceof BudgetError && e.kind !== "aborted") || isTransient(e);

async function mapLimit<T>(items: T[], n: number, fn: (t: T, i: number) => Promise<void>) {
  let next = 0;
  const run = async () => {
    for (let i = next++; i < items.length; i = next++) await fn(items[i], i);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

export async function recheck(input: RecheckInput, signal?: AbortSignal): Promise<RecheckResult> {
  const budget = new Budget(maxCalls(), REQUEST_DEADLINE_MS, signal);
  const fromTs = Date.parse(input.from + "T00:00:00Z") / 1000;
  const toTs = Date.parse(input.to + "T23:59:59Z") / 1000;
  const out: FreshRow[] = input.rows.map((r) => ({
    signature: r.signature, mint: r.mint, found: false, ts: null, amount: null,
    usdPrice: null, priceRoute: null, pointTs: null, fiatRate: null, nbuRate: null, error: null,
  }));
  let done = 0;
  const series = new Map<string, Promise<Series>>();
  const fx = new Map<string, Promise<FxRate | null>>();
  const nbu = new Map<string, Promise<FxRate | null>>();
  const once = <T>(m: Map<string, Promise<T>>, k: string, f: () => Promise<T>) => {
    if (!m.has(k)) m.set(k, f());
    return m.get(k)!;
  };
  try {
    await mapLimit(input.rows, PARALLEL, async (r, i) => {
      const row = out[i];
      // 1. The transaction, read again.
      let tx;
      try {
        tx = await readTransaction(r.signature, budget);
      } catch (e) {
        if (retryable(e)) throw new NotReady();
        if (!(e instanceof RpcError)) throw e;
        tx = null;
      }
      if (!tx) {
        done++;
        return;
      }
      row.found = true;
      row.ts = tx.blockTime ?? null;
      const mine = incomingFromTx(tx, input.address).filter((t) => t.mint === r.mint);
      row.amount = mine.reduce((s, t) => s + t.amount, 0);
      // 2. Price at the time in the link, by the statement's own route.
      let price: PriceSource;
      try {
        const coinId = SERIES_COINS[r.mint];
        if (coinId) price = priceFromSeries(await once(series, coinId, () => stableSeries(coinId, fromTs, toTs, budget)), r.ts);
        else price = await priceUsdAt(await tokenMeta(r.mint, budget), r.ts, budget);
        // 3. Rates for that day.
        row.fiatRate = (await once(fx, dateOf(r.ts), () => marketRate(input.currency, dateOf(r.ts), budget)))?.rate ?? null;
        if (input.currency === "UAH") row.nbuRate = (await once(nbu, kyivDateOf(r.ts), () => nbuRate(kyivDateOf(r.ts), budget)))?.rate ?? null;
      } catch (e) {
        if (retryable(e)) throw new NotReady();
        if (e instanceof BudgetError) throw e;
        row.error = "price source could not answer";
        done++;
        return;
      }
      if (price.status === "ok" && price.usd != null) {
        row.usdPrice = price.usd;
        row.priceRoute = price.route ?? null;
        row.pointTs = price.pointTs ?? null;
      } else row.error = price.reason ?? "no price found near the payment time";
      done++;
    });
  } catch (e) {
    if (e instanceof NotReady) return { status: "computing", message: "Still rechecking, retry in a few seconds", progress: { rowsChecked: done, rowsTotal: input.rows.length } };
    throw e;
  }
  return { status: "ready", rows: out };
}
