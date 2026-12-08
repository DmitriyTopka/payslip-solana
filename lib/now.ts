// What the received tokens are worth today: one CoinGecko onchain call for up to 30 tokens,
// including tokens whose pools no longer trade (their last swap price). Shown next to the value at
// payment time; it is not part of the signed statement, because it changes every minute.
import type { Budget } from "./budget";
import { onchain, onchainPath } from "./coingecko";

const CHUNK = 30;
type TokenPrice = { data?: { attributes?: { token_prices?: Record<string, string | null> } } } | null;

export const NOW_ENDPOINT = onchainPath("/simple/networks/solana/token_price/{addresses}");

// USD price now per mint. Missing tokens are left out. Errors propagate to the caller.
export async function nowPricesUsd(mints: string[], budget: Budget): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const list = [...new Set(mints)];
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    const j = await onchain<TokenPrice>(`/simple/networks/solana/token_price/${part.join(",")}?include_inactive_source=true`, 5 * 60_000, budget);
    const prices = j?.data?.attributes?.token_prices ?? {};
    // Keys may come back lower-cased. Base58 is case-sensitive, so the lower-case match is used only
    // when the exact key is absent and no other key of the answer lower-cases to the same text.
    const byLower = new Map<string, string | null>();
    const clash = new Set<string>();
    for (const [k, v] of Object.entries(prices)) {
      const l = k.toLowerCase();
      if (byLower.has(l)) clash.add(l);
      byLower.set(l, v);
    }
    for (const m of part) {
      const l = m.toLowerCase();
      const v = Number(m in prices ? prices[m] : clash.has(l) ? undefined : byLower.get(l));
      if (Number.isFinite(v) && v > 0) out.set(m, v);
    }
  }
  return out;
}
