// Spam and dust filter, applied after the price is known. Pure, no runtime imports (scripts/check.mjs runs it directly).

export const DUST_USD = 0.01;
export const MIN_VOLUME_24H_USD = 1000;
export const RECENT_TRADE_HOURS = 6;
export const MIN_UNLISTED_VALUE_USD = 1;
export const EMPTY_POOL_USD = 500;
export const MIN_ACTIVE_HOURS = 3; // one big candle is easy to fake, three separate hours less so
export const LOW_TRUST_SCORE = 20;

// Trading history of the best pool in the 24 h before the payment (hourly candles).
export type PoolHistory = { volume24hUsd: number; activeHours: number; lastTradeHoursBefore: number | null };

// candles: [ts, open, high, low, close, volume] as returned by ohlcv/hour.
export function historyFromCandles(candles: number[][], paymentTs: number): PoolHistory {
  // Only hourly candles that closed before the payment, within the 24 h before it.
  const inDay = candles.filter((c) => c[0] + 3600 <= paymentTs && c[0] >= paymentTs - 86400);
  const traded = inDay.filter((c) => (Number(c[5]) || 0) > 0).map((c) => c[0]);
  // Volume counts only when trading was spread over at least 3 hours.
  const volume24hUsd = traded.length >= MIN_ACTIVE_HOURS ? inDay.reduce((s, c) => s + (Number(c[5]) || 0), 0) : 0;
  const last = traded.length ? Math.max(...traded) : null;
  return { volume24hUsd, activeHours: traded.length, lastTradeHoursBefore: last == null ? null : (paymentTs - last) / 3600 };
}

// Returns a human reason if the row should go to "Excluded", else null.
export function exclusionReason(input: { coinId: string | null; valueUsd: number | null; history?: PoolHistory | null }): string | null {
  const { coinId, valueUsd, history } = input;
  if (valueUsd != null && valueUsd < DUST_USD) return `Tiny amount: worth less than $${DUST_USD}`;
  if (coinId) return null;
  // Not listed on CoinGecko: keep only if its pool really traded around the payment.
  if (!history) return "Unlisted token with no trading history before the payment";
  if (history.activeHours < MIN_ACTIVE_HOURS)
    return `Unlisted token: its pool traded in only ${history.activeHours} of the 24 hours before the payment (need ${MIN_ACTIVE_HOURS})`;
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

// A token whose pools stopped trading: the date of the last swap anywhere (CoinGecko onchain),
// when it is more than a week before `at` (the payment, or now). Null for a token that trades.
export const DEAD_AFTER_S = 7 * 86400; // CoinGecko calls a pool inactive after 7 days without a swap
export function lastTradeNote(lastTradeTs: number | null, at: number, what: "payment" | "today"): string | null {
  if (lastTradeTs == null || at - lastTradeTs <= DEAD_AFTER_S) return null;
  const date = new Date(lastTradeTs * 1000).toISOString().slice(0, 10);
  const days = Math.floor((at - lastTradeTs) / 86400);
  return what === "payment"
    ? `Its last trade in any of its listed pools was on ${date}, ${days} days before the payment (CoinGecko onchain data)`
    : `No trades since ${date}: the token is dead today, its price comes from the pool's history`;
}

// Visible warnings that do not exclude a row.
export function rowWarnings(gtScore: number | null): string[] {
  return gtScore != null && gtScore < LOW_TRUST_SCORE ? [`Low trust score (${gtScore.toFixed(0)} of 100 on GeckoTerminal)`] : [];
}
