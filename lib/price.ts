// USD price of a token at a moment, with the source a human can recheck.
import type { Budget } from "./budget";
import { cg, cgPath, onchain, onchainPath } from "./coingecko";
import { historyFromCandles, type PoolHistory } from "./spam";
import { isStable } from "./stables";
import { FOREVER } from "./http";
import type { PriceSource, TokenMeta } from "./types";

const HOUR = 3600_000;

type GtToken = { data?: { attributes?: { symbol?: string; name?: string; coingecko_coin_id?: string | null; gt_score?: number | null } } } | null;
type GtPool = {
  id: string;
  attributes: { address: string; name: string; reserve_in_usd: string; last_trade_timestamp?: number | string | null };
  relationships: { base_token: { data: { id: string } }; quote_token: { data: { id: string } } };
};
type GtPools = { data?: GtPool[] } | null;
type GtOhlcv = { data?: { attributes?: { ohlcv_list?: number[][] } } } | null;
type Chart = { prices?: [number, number][] };

export type TokenInfo = { meta: TokenMeta; pools: GtPool[] };

// Token info + pools sorted by liquidity (best first). HTTP responses are cached in lib/http.
export async function tokenMeta(mint: string, budget: Budget): Promise<TokenInfo> {
  const info = await onchain<GtToken>(`/networks/solana/tokens/${mint}/info`, 24 * HOUR, budget);
  // include_inactive_source: pools of a token nobody trades any more are listed too, each with the
  // time of its last swap. That date is what a statement shows for a dead token.
  const pr = await onchain<GtPools>(`/networks/solana/tokens/${mint}/pools?page=1&include_inactive_source=true`, HOUR, budget);
  const a = info?.data?.attributes ?? {};
  const pools = [...(pr?.data ?? [])].sort((x, y) => Number(y.attributes.reserve_in_usd) - Number(x.attributes.reserve_in_usd));
  const meta: TokenMeta = {
    mint,
    symbol: a.symbol || mint.slice(0, 4) + "...",
    name: a.name || "Unknown token",
    coinId: a.coingecko_coin_id || null,
    gtScore: typeof a.gt_score === "number" ? a.gt_score : null,
    maxReserveUsd: pools.length ? Number(pools[0].attributes.reserve_in_usd) || 0 : 0,
    lastTradeTs: lastTrade(pools),
  };
  return { meta, pools };
}

// Newest swap across the pools, in seconds. The field is a unix time or an ISO date.
export function lastTrade(pools: GtPool[]): number | null {
  const ts = pools
    .map((p) => p.attributes.last_trade_timestamp)
    .map((v) => (typeof v === "number" ? v : typeof v === "string" ? (/^\d+$/.test(v) ? Number(v) : Date.parse(v) / 1000) : NaN))
    .filter((v) => Number.isFinite(v) && v > 0);
  return ts.length ? Math.max(...ts) : null;
}

function nearest(points: number[][], ts: number) {
  return points.reduce((x, y) => (Math.abs(y[0] - ts) < Math.abs(x[0] - ts) ? y : x));
}

async function coinRoute(coinId: string, ts: number, budget: Budget): Promise<PriceSource | null> {
  // Hour-aligned window so payments in the same hour share one call. interval=hourly always: without
  // it CoinGecko gives 5-minute points for the last day and hourly ones later, so a row signed on the
  // payment day would be rechecked against a different point the next day.
  const start = Math.floor(ts / 3600) * 3600 - 3600;
  const end = start + 3 * 3600;
  const q = `/coins/${coinId}/market_chart/range?vs_currency=usd&from=${start}&to=${end}&interval=hourly`;
  const isPast = end * 1000 < Date.now() - HOUR;
  const r = await cg<Chart>(q, isPast ? FOREVER : 5 * 60_000, budget);
  const pts = (r.prices ?? []).map(([t, v]) => [Math.round(t / 1000), v]);
  if (!pts.length) return null;
  const best = nearest(pts, ts);
  return {
    status: "ok",
    route: "coin",
    usd: best[1],
    endpoint: cgPath(q),
    coinId,
    pointTs: best[0],
    gapMin: Math.round((ts - best[0]) / 60),
    link: `https://www.coingecko.com/en/coins/${coinId}`,
  };
}

async function poolRoute(mint: string, pool: GtPool, ts: number, budget: Budget): Promise<PriceSource> {
  const a = pool.attributes;
  const isBase = pool.relationships.base_token.data.id === `solana_${mint}`;
  const q = `/networks/solana/pools/${a.address}/ohlcv/minute?aggregate=1&before_timestamp=${ts + 60}&limit=30&currency=usd&token=${isBase ? "base" : "quote"}`;
  const isPast = ts * 1000 < Date.now() - HOUR;
  const o = await onchain<GtOhlcv>(q, isPast ? FOREVER : 5 * 60_000, budget);
  const list = o?.data?.attributes?.ohlcv_list ?? [];
  const base = { route: "pool" as const, endpoint: onchainPath(q), pool: a.address, poolName: a.name, link: `https://www.geckoterminal.com/solana/pools/${a.address}`, reserveUsdNow: Number(a.reserve_in_usd) || 0 };
  if (!list.length) return { status: "not_priced", ...base, reason: "No trades in this pool before the payment" };
  const best = nearest(list, ts);
  return { status: "ok", ...base, usd: best[4], pointTs: best[0], gapMin: Math.round((ts - best[0]) / 60) };
}

export const MAX_GAP_MIN = 60;

// A price point more than an hour away from the payment is not used.
function checkGap(p: PriceSource): PriceSource {
  if (p.status !== "ok" || p.gapMin == null || Math.abs(p.gapMin) <= MAX_GAP_MIN) return p;
  const h = Math.abs(p.gapMin) / 60;
  const span = h < 48 ? `${h.toFixed(1)} h` : `${Math.round(h / 24)} days`;
  return { ...p, status: "not_priced", usd: undefined, reason: `Nearest price is ${span} away from the payment (limit ${MAX_GAP_MIN} min)` };
}

// Hourly candles of the pool that priced the payment, for the 24 h before it. Past data never changes.
export async function poolHistory(token: TokenInfo, ts: number, budget: Budget, poolAddress?: string): Promise<PoolHistory | null> {
  const pool = token.pools.find((p) => p.attributes.address === poolAddress) ?? token.pools[0];
  if (!pool) return null;
  const isBase = pool.relationships.base_token.data.id === `solana_${token.meta.mint}`;
  const hourEnd = Math.floor(ts / 3600) * 3600; // only candles closed before the payment hour
  const q = `/networks/solana/pools/${pool.attributes.address}/ohlcv/hour?aggregate=1&before_timestamp=${hourEnd}&limit=25&currency=usd&token=${isBase ? "base" : "quote"}`;
  const isPast = hourEnd * 1000 < Date.now() - HOUR;
  const o = await onchain<GtOhlcv>(q, isPast ? FOREVER : 5 * 60_000, budget);
  return historyFromCandles(o?.data?.attributes?.ohlcv_list ?? [], ts);
}

export const MAX_POOLS_TRIED = 3;

// Pools to try for a payment at `ts`: those that still traded at that time first (their last swap
// is not earlier than an hour before the payment), each group by liquidity. Today's biggest pool
// may have stopped trading long before the payment, while the one that priced it is small now.
export function poolsAt(pools: GtPool[], ts: number): GtPool[] {
  const lastOf = (p: GtPool) => lastTrade([p]);
  const alive = (p: GtPool) => {
    const t = lastOf(p);
    return t == null || t >= ts - 3600 - 60; // same 60 min window as checkGap, which rounds
  };
  return [...pools.filter(alive), ...pools.filter((p) => !alive(p))];
}

// Minute candles of up to 3 pools (most liquid today first: it may not have existed back then),
// then the CoinGecko coin price (hourly points for older dates). Never returns a zero price.
// Fetch errors propagate: the caller shows "price source unavailable", not a guess.
export async function priceUsdAt(token: TokenInfo, ts: number, budget: Budget): Promise<PriceSource> {
  const { meta, pools } = token;
  if (meta.coinId && isStable(meta.mint)) {
    const p = await coinRoute(meta.coinId, ts, budget);
    if (p && p.usd) return checkGap(p);
  }
  let last: PriceSource | null = null;
  for (const pool of poolsAt(pools, ts).slice(0, MAX_POOLS_TRIED)) {
    const p = checkGap(await poolRoute(meta.mint, pool, ts, budget));
    if (p.status === "ok" && p.usd) return p;
    last = p;
  }
  if (meta.coinId) {
    const p = await coinRoute(meta.coinId, ts, budget);
    if (p && p.usd) return checkGap(p);
  }
  if (last) return { ...last, status: "not_priced", usd: undefined, reason: last.reason ?? "No trades near the payment time" };
  return { status: "not_priced", reason: "No CoinGecko price and no trading pool found" };
}

// Stablecoins: one market_chart/range call per 89 days of the period (hourly points), shared by all rows.
export type Series = { coinId: string; points: number[][]; endpoints: string[] };
const CHUNK_S = 89 * 86400;

export async function stableSeries(coinId: string, fromTs: number, toTs: number, budget: Budget): Promise<Series> {
  const points: number[][] = [];
  const endpoints: string[] = [];
  for (let start = fromTs; start <= toTs; start += CHUNK_S) {
    const end = Math.min(start + CHUNK_S, toTs);
    const q = `/coins/${coinId}/market_chart/range?vs_currency=usd&from=${start - 3600}&to=${end + 3600}&interval=hourly`;
    const isPast = (end + 3600) * 1000 < Date.now() - HOUR;
    const r = await cg<Chart>(q, isPast ? FOREVER : 5 * 60_000, budget);
    for (const [t, v] of r.prices ?? []) points.push([Math.round(t / 1000), v]);
    endpoints.push(cgPath(q));
  }
  return { coinId, points, endpoints };
}

export function priceFromSeries(s: Series, ts: number): PriceSource {
  if (!s.points.length) return { status: "not_priced", reason: "No CoinGecko price for this period" };
  const best = nearest(s.points, ts);
  return checkGap({
    status: "ok",
    route: "coin",
    usd: best[1],
    endpoint: s.endpoints[0],
    coinId: s.coinId,
    pointTs: best[0],
    gapMin: Math.round((ts - best[0]) / 60),
    link: `https://www.coingecko.com/en/coins/${s.coinId}`,
  });
}
