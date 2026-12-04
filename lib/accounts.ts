// Order in which a wallet's token accounts are scanned. Pure.

import { isStable } from "./stables";

export type TokenAccountInfo = { pubkey: string; mint: string; uiAmount: number };

type ParsedAccount = { pubkey: string; account?: { data?: { parsed?: { info?: { mint?: string; tokenAmount?: { uiAmount?: number | null; uiAmountString?: string } } } } } };

export function parseTokenAccounts(value: ParsedAccount[]): TokenAccountInfo[] {
  return value.map((v) => {
    const info = v.account?.data?.parsed?.info;
    const amt = info?.tokenAmount;
    return { pubkey: v.pubkey, mint: info?.mint ?? "", uiAmount: Number(amt?.uiAmountString ?? amt?.uiAmount ?? 0) || 0 };
  });
}

// Non-empty first; among them stablecoins first, then larger balances. Empty accounts last.
export function orderTokenAccounts(list: TokenAccountInfo[]): TokenAccountInfo[] {
  const rank = (a: TokenAccountInfo) => (a.uiAmount > 0 ? 0 : 2) + (isStable(a.mint) ? 0 : 1);
  return [...list].sort((a, b) => rank(a) - rank(b) || b.uiAmount - a.uiAmount);
}
