// Spam and dust filter, applied after the price is known. Pure, no runtime imports (scripts/check.mjs runs it directly).

export const DUST_USD = 0.01;
export const MIN_VOLUME_24H_USD = 1000;
export const RECENT_TRADE_HOURS = 6;
export const MIN_UNLISTED_VALUE_USD = 1;
export const EMPTY_POOL_USD = 500;

// Trading history of the best pool in the 24 h before the payment (hourly candles).
export type PoolHistory = { volume24hUsd: number; lastTradeHoursBefore: number | null };

// candles: [ts, open, high, low, close, volume] as returned by ohlcv/hour.
export function historyFromCandles(candles: number[][], paymentTs: number): PoolHistory {
  const inDay = candles.filter((c) => c[0] <= paymentTs && c[0] > paymentTs - 86400);
  const volume24hUsd = inDay.reduce((s, c) => s + (Number(c[5]) || 0), 0);
  const traded = inDay.filter((c) => (Number(c[5]) || 0) > 0).map((c) => c[0]);
  const last = traded.length ? Math.max(...traded) : null;
  return { volume24hUsd, lastTradeHoursBefore: last == null ? null : (paymentTs - last) / 3600 };
}

// Returns a human reason if the row should go to "Excluded", else null.
export function exclusionReason(input: { coinId: string | null; valueUsd: number | null; history?: PoolHistory | null }): string | null {
  const { coinId, valueUsd, history } = input;
  if (valueUsd != null && valueUsd < DUST_USD) return `Dust: worth less than $${DUST_USD}`;
  if (coinId) return null;
  // Not listed on CoinGecko: keep only if its pool really traded around the payment.
  if (!history) return "Unlisted token with no trading history before the payment";
  if (history.volume24hUsd < MIN_VOLUME_24H_USD)
    return `Unlisted token: its pool traded only $${history.volume24hUsd.toFixed(0)} in the 24 h before the payment (under $${MIN_VOLUME_24H_USD})`;
  if (history.lastTradeHoursBefore == null || history.lastTradeHoursBefore > RECENT_TRADE_HOURS)
    return `Unlisted token: no trades in the ${RECENT_TRADE_HOURS} h before the payment`;
  if (valueUsd != null && valueUsd < MIN_UNLISTED_VALUE_USD) return `Unlisted token worth under $${MIN_UNLISTED_VALUE_USD}`;
  return null;
}

// Rows without a price and no CoinGecko listing and no pool at all are spam, not "not priced".
export function noPoolReason(coinId: string | null, poolCount: number): string | null {
  return !coinId && poolCount === 0 ? "Unlisted token with no trading pool" : null;
}
