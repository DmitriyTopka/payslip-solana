// What the payment would fetch if sold now into the pool (constant product, x*y=k).
import type { PriceSource } from "./types";

export const POOL_FEE = 0.0025;
const EMPTY_POOL_USD = 500; // same threshold as spam.ts, kept local so this file has no runtime imports

// Pure math: sell `amount` tokens priced `priceUsd` into a pool holding `reserveUsd` in total
// (half on each side). Returns USD out.
export function constantProductOutUsd(amount: number, priceUsd: number, reserveUsd: number, fee = POOL_FEE) {
  if (!(amount > 0) || !(priceUsd > 0) || !(reserveUsd > 0)) return 0;
  const y = reserveUsd / 2; // USD side
  const x = y / priceUsd; // token side, in tokens
  const dx = amount * (1 - fee);
  return (y * dx) / (x + dx);
}

export function realisableUsd(amount: number, price: PriceSource): { usd: number | null; note: string | null } {
  if (price.status !== "ok" || !price.usd) return { usd: null, note: null };
  if (price.route === "coin") return { usd: amount * price.usd, note: "Liquid market, same as market value" };
  if ((price.reserveUsdNow ?? 0) < EMPTY_POOL_USD) return { usd: null, note: "Pool is empty now, so a sale price cannot be estimated" };
  const out = constantProductOutUsd(amount, price.usd, price.reserveUsdNow ?? 0);
  return { usd: out, note: "Estimated sale into this pool at today's liquidity (historical liquidity not available)" };
}

// USD that goes into totals. Pool volume and price of an unlisted token can be pumped,
// so it counts at no more than what its pool could actually pay (today's depth if nothing else).
export function countedUsd(amount: number, price: PriceSource, listed: boolean): { usd: number; capped: boolean } | null {
  if (price.status !== "ok" || !price.usd) return null;
  const market = amount * price.usd;
  if (listed || price.route !== "pool") return { usd: market, capped: false };
  const pay = constantProductOutUsd(amount, price.usd, price.reserveUsdNow ?? 0);
  return { usd: Math.min(market, pay), capped: true };
}
