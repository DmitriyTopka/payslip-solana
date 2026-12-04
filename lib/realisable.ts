// "Realisable": what a payment could have been sold for. Pure, no runtime imports (scripts/check.mjs runs it directly).
import type { PriceSource } from "./types";

// An unlisted token is assumed sellable up to 2% of what its pool traded in the 24 h before the payment.
export const VOLUME_SHARE = 0.02;

export function realisableUsd(
  amount: number,
  price: PriceSource,
  ctx: { listed: boolean; volume24hUsd: number | null },
): { usd: number | null; note: string | null } {
  if (price.status !== "ok" || !price.usd) return { usd: null, note: null };
  const market = amount * price.usd;
  if (ctx.listed) return { usd: market, note: "Listed on CoinGecko, liquid market: same as market value" };
  if (ctx.volume24hUsd == null) return { usd: null, note: "No trading history to estimate a sale" };
  const cap = VOLUME_SHARE * ctx.volume24hUsd;
  if (market <= cap) return { usd: market, note: "Small next to what the pool traded that day: same as market value" };
  return { usd: cap, note: `Capped at ${VOLUME_SHARE * 100}% of the pool's trading volume in the 24 h before the payment` };
}
