// Order in which a wallet's token accounts are scanned. Pure.

import bs58 from "bs58";
import { isStable } from "./stables";

export type TokenAccountInfo = { pubkey: string; mint: string; uiAmount: number };

type ParsedAccount = { pubkey: string; account?: { data?: [string, string] | { parsed?: { info?: { mint?: string; tokenAmount?: { uiAmount?: number | null; uiAmountString?: string } } } } } };

// The first 72 bytes of a token account (SPL Token and Token-2022 alike): mint (32), owner (32),
// amount (u64, little endian). Asked for with dataSlice, so a wallet with many accounts answers
// in a fraction of the jsonParsed size.
export const ACCOUNT_SLICE = { offset: 0, length: 72 };

export function parseTokenAccounts(value: ParsedAccount[]): TokenAccountInfo[] {
  return value.map((v) => {
    const data = v.account?.data;
    if (Array.isArray(data)) {
      const b = Buffer.from(data[0] ?? "", "base64");
      if (b.length < 72) return { pubkey: v.pubkey, mint: "", uiAmount: 0 };
      // Raw base units: only the order uses it (non-empty first, larger first).
      return { pubkey: v.pubkey, mint: bs58.encode(b.subarray(0, 32)), uiAmount: Number(b.readBigUInt64LE(64)) };
    }
    const info = data?.parsed?.info;
    const amt = info?.tokenAmount;
    return { pubkey: v.pubkey, mint: info?.mint ?? "", uiAmount: Number(amt?.uiAmountString ?? amt?.uiAmount ?? 0) || 0 };
  });
}

// Non-empty first; among them stablecoins first, then larger balances. Empty accounts last.
export function orderTokenAccounts(list: TokenAccountInfo[]): TokenAccountInfo[] {
  const rank = (a: TokenAccountInfo) => (a.uiAmount > 0 ? 0 : 2) + (isStable(a.mint) ? 0 : 1);
  return [...list].sort((a, b) => rank(a) - rank(b) || b.uiAmount - a.uiAmount);
}
