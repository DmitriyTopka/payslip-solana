// Recheck of a signed statement. The route checks the signature first, so this is never a free
// price oracle. Each row's transaction is read again from the chain; its price, rates, the
// statement's own spam and dust rules and the realisable value are computed again by the same
// routes the statement used. The comparison with the link happens in lib/statement.
import { Budget, BudgetError } from "./budget";
import { dateOf, kyivDateOf, marketRate, nbuRate } from "./fiat";
import { isTransient } from "./http";
import { incomingFromTx } from "./incomeRule";
import { fetchIncoming, readTransaction, RpcError } from "./incoming";
import { invoiceNumbers } from "./invoice";
import { maxCalls, REQUEST_DEADLINE_MS } from "./payslip";
import { poolHistory, priceFromSeries, priceUsdAt, stableSeries, tokenMeta, type Series, type TokenInfo } from "./price";
import { realisableUsd } from "./realisable";
import { exclusionReason, noPoolReason, type PoolHistory } from "./spam";
import { SERIES_COINS } from "./stables";
import { periodBounds, type Canon, type FreshCoverage, type FreshRow, type RecheckReply } from "./statement";
import type { FxRate, PriceSource } from "./types";

const PARALLEL = 8;

export type RecheckResult = ({ status: "ready" } & RecheckReply) | { status: "computing"; message: string; progress: { rowsChecked: number; rowsTotal: number } };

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

export async function recheck(c: Canon, signal?: AbortSignal, client = "local"): Promise<RecheckResult> {
  const budget = new Budget(maxCalls(), REQUEST_DEADLINE_MS, signal);
  const { lo: fromTs, hi: toTs } = periodBounds(c);
  // Rows and excluded payments are rechecked the same way: an excluded payment must really fail
  // the statement's rules, or it was hidden from the totals.
  const items: { signature: string; mint: string; ts?: string }[] = [...c.rows, ...c.excluded];
  const out: FreshRow[] = items.map((r) => ({
    signature: r.signature, mint: r.mint, found: false, ts: null, amount: null, symbol: null,
    usdPrice: null, priceRoute: null, pointTs: null, fiatRate: null, nbuRate: null, realisableFiat: null, excludedReason: null, invoices: null, error: null,
  }));
  let done = 0;
  const memo = new Map<string, Promise<unknown>>();
  const once = <T>(k: string, f: () => Promise<T>) => {
    if (!memo.has(k)) memo.set(k, f());
    return memo.get(k) as Promise<T>;
  };
  try {
    await mapLimit(items, PARALLEL, async (r, i) => {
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
      // The invoice references are hashed again from the wallet and looked up among the keys; with none, the memo "Invoice n".
      row.invoices = invoiceNumbers(tx, c.wallet);
      const ts = row.ts ?? Number(r.ts ?? 0);
      const mine = incomingFromTx(tx, c.wallet).filter((t) => t.mint === r.mint);
      row.amount = mine.reduce((s, t) => s + t.amount, 0);
      // Anyone can sign a statement for their own key, so the signature does not limit what is
      // asked for. Prices and token info are fetched only for a payment the chain really shows:
      // an incoming transfer of this mint to the statement's wallet. Otherwise the row simply
      // fails (amount 0) and CoinGecko is not called.
      if (!(row.amount > 0)) {
        done++;
        return;
      }
      try {
        // 2. Token info and the statement's "no pool" rule.
        const info = await once<TokenInfo>("meta:" + r.mint, () => tokenMeta(r.mint, budget));
        row.symbol = info.meta.symbol;
        const early = noPoolReason(info.meta.coinId, info.pools.length);
        if (early) {
          row.excludedReason = early;
          done++;
          return;
        }
        // 3. Price by the statement's route, and the day's rates.
        const coinId = SERIES_COINS[r.mint];
        const price: PriceSource = coinId
          ? priceFromSeries(await once<Series>("series:" + coinId, () => stableSeries(coinId, fromTs, toTs, budget)), ts)
          : await priceUsdAt(info, ts, budget);
        const fx = await once<FxRate | null>("fx:" + dateOf(ts), () => marketRate(c.currency, dateOf(ts), budget));
        row.fiatRate = fx?.rate ?? null;
        if (c.currency === "UAH") row.nbuRate = (await once<FxRate | null>("nbu:" + kyivDateOf(ts), () => nbuRate(kyivDateOf(ts), budget)))?.rate ?? null;
        if (price.status !== "ok" || price.usd == null) {
          row.error = price.reason ?? "no price found near the payment time";
          done++;
          return;
        }
        row.usdPrice = price.usd;
        row.priceRoute = price.route ?? null;
        row.pointTs = price.pointTs ?? null;
        // 4. Spam and dust rules, and the realisable value, as in the statement.
        const listed = Boolean(info.meta.coinId);
        const history: PoolHistory | null = listed ? null : await poolHistory(info, ts, budget, price.pool);
        const usd = row.amount * price.usd;
        row.excludedReason = exclusionReason({ coinId: info.meta.coinId, valueUsd: usd, history });
        const real = realisableUsd(row.amount, price, { listed, volume24hUsd: history ? history.volume24hUsd : null });
        row.realisableFiat = fx && real.usd != null ? real.usd * fx.rate : null;
      } catch (e) {
        if (retryable(e)) throw new NotReady();
        if (e instanceof BudgetError) throw e;
        row.error = "price source could not answer";
      }
      done++;
    });
    // 5. Coverage: the period's transactions on chain, listed and read as the statement does
    // (the same background reader and cache), up to the end of the period, whatever as-of time
    // the link carries.
    // A statement that says it is cut is checked too: everything after its cut point must be in it.
    let coverage: FreshCoverage = null;
    try {
      const scan = await fetchIncoming(c.wallet, fromTs, toTs, budget, undefined, { client, statement: `verify:${c.wallet}:${c.from}:${c.to}` });
      coverage = {
        onChain: scan.signaturesScanned,
        capped: scan.truncated,
        incoming: scan.transfers.map((t) => ({ signature: t.signature, mint: t.mint, ts: t.time })),
        times: scan.sigTimes,
        listedFrom: scan.listedFrom,
        unread: scan.unreadTimes,
        reasons: scan.reasons,
      };
    } catch (e) {
      if (retryable(e)) throw new NotReady();
      if (!(e instanceof RpcError)) throw e;
    }
    return { status: "ready", rows: out.slice(0, c.rows.length), excluded: out.slice(c.rows.length), coverage };
  } catch (e) {
    if (e instanceof NotReady) return { status: "computing", message: "Still rechecking, retry in a few seconds", progress: { rowsChecked: done, rowsTotal: items.length } };
    throw e;
  }
}

