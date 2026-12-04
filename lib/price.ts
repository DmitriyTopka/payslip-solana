// USD price of a token at a moment, with the source a human can recheck.
import { BudgetError, type Budget } from "./budget";
import { cg, cgPath, hasKey, onchain, onchainPath } from "./coingecko";
import { FOREVER } from "./http";
import type { PriceSource, TokenMeta } from "./types";

const HOUR = 3600_000;

type GtToken = { data?: { attributes?: { symbol?: string; name?: string; coingecko_coin_id?: string | null; gt_score?: number | null } } } | null;
type GtPool = {
  id: string;
  attributes: { address: string; name: string; reserve_in_usd: string };
  relationships: { base_token: { data: { id: string } }; quote_token: { data: { id: string } } };
};
type GtPools = { data?: GtPool[] } | null;
type GtOhlcv = { data?: { attributes?: { ohlcv_list?: number[][] } } } | null;
type Chart = { prices?: [number, number][] };

export type TokenInfo = { meta: TokenMeta; pools: GtPool[] };

// Token info + pools sorted by liquidity (best first). HTTP responses are cached in lib/http.
export async function tokenMeta(mint: string, budget: Budget): Promise<TokenInfo> {
  const info = await onchain<GtToken>(`/networks/solana/tokens/${mint}/info`, 24 * HOUR, budget);
  const pr = await onchain<GtPools>(`/networks/solana/tokens/${mint}/pools?page=1`, HOUR, budget);
  const a = info?.data?.attributes ?? {};
  const pools = [...(pr?.data ?? [])].sort((x, y) => Number(y.attributes.reserve_in_usd) - Number(x.attributes.reserve_in_usd));
  const meta: TokenMeta = {
    mint,
    symbol: a.symbol || mint.slice(0, 4) + "...",
    name: a.name || "Unknown token",
    coinId: a.coingecko_coin_id || null,
    gtScore: typeof a.gt_score === "number" ? a.gt_score : null,
    maxReserveUsd: pools.length ? Number(pools[0].attributes.reserve_in_usd) || 0 : 0,
  };
  return { meta, pools };
}

function nearest(points: number[][], ts: number) {
  return points.reduce((x, y) => (Math.abs(y[0] - ts) < Math.abs(x[0] - ts) ? y : x));
}

async function coinRoute(coinId: string, ts: number, budget: Budget): Promise<PriceSource | null> {
  // Hour-aligned window so payments in the same hour share one call.
  const start = Math.floor(ts / 3600) * 3600 - 3600;
  const end = start + 3 * 3600;
  const q = `/coins/${coinId}/market_chart/range?vs_currency=usd&from=${start}&to=${end}${hasKey() ? "&interval=5m" : ""}`;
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

// Route coin first (CoinGecko id), else the most liquid pool. Never returns a zero price.
// Budget errors propagate so the caller can stop the whole statement.
export async function priceUsdAt(token: TokenInfo, ts: number, budget: Budget): Promise<PriceSource> {
  const { meta, pools } = token;
  if (meta.coinId) {
    try {
      const p = await coinRoute(meta.coinId, ts, budget);
      if (p && p.usd) return p;
    } catch (e) {
      if (e instanceof BudgetError) throw e;
    }
  }
  if (!pools.length) return { status: "not_priced", reason: "No CoinGecko price and no trading pool found" };
  try {
    const p = await poolRoute(meta.mint, pools[0], ts, budget);
    if (p.status === "ok" && !p.usd) return { ...p, status: "not_priced", usd: undefined, reason: "Pool price was zero" };
    return p;
  } catch (e) {
    if (e instanceof BudgetError) throw e;
    return { status: "not_priced", reason: "Price lookup failed, try again later" };
  }
}
