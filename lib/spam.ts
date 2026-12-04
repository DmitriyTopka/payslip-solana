// Spam and dust filter. Pure, no runtime imports (scripts/check.mjs runs it directly).
import type { TokenMeta } from "./types";

export const DUST_USD = 0.01;
export const MIN_GT_SCORE = 20;
export const MIN_LIQUIDITY_USD = 500;

// Returns a human reason if the row should go to "Excluded", else null.
export function exclusionReason(meta: Pick<TokenMeta, "coinId" | "gtScore" | "maxReserveUsd">, valueUsd: number | null): string | null {
  if (!meta.coinId) {
    if (meta.gtScore == null || meta.gtScore < MIN_GT_SCORE)
      return `Unverified token: not listed on CoinGecko and trust score ${meta.gtScore == null ? "unknown" : meta.gtScore.toFixed(0)} is below ${MIN_GT_SCORE}`;
    if (meta.maxReserveUsd < MIN_LIQUIDITY_USD)
      return `Unverified token: not listed on CoinGecko and every pool holds under $${MIN_LIQUIDITY_USD}`;
  }
  if (valueUsd != null && valueUsd < DUST_USD) return `Dust: worth less than $${DUST_USD}`;
  return null;
}
