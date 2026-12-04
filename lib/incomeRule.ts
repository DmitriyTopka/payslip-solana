// Pure income rule, no imports at runtime (scripts/check.mjs runs it directly).
import type { IncomingTransfer } from "./types";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
const FEE_TOLERANCE_SOL = 0.01; // fees and account rent the wallet may pay

type TokenBalance = { owner?: string; mint: string; uiTokenAmount: { uiAmountString?: string; amount: string; decimals: number } };
type AccountKey = string | { pubkey: string };
export type ParsedTx = {
  blockTime?: number | null;
  transaction: { signatures: string[]; message: { accountKeys: AccountKey[] } };
  meta: {
    err: unknown;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBalance[] | null;
    postTokenBalances?: TokenBalance[] | null;
  } | null;
};

function ui(b: TokenBalance) {
  return Number(b.uiTokenAmount.amount) / 10 ** b.uiTokenAmount.decimals;
}

// Income = a mint balance of the wallet went up, and no other mint went down
// in the same transaction (a small SOL drop for fees is allowed).
export function incomingFromTx(tx: ParsedTx, wallet: string): IncomingTransfer[] {
  const m = tx.meta;
  if (!m || m.err) return [];
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const deltas = new Map<string, number>();
  const add = (mint: string, v: number) => deltas.set(mint, (deltas.get(mint) ?? 0) + v);
  for (const b of m.postTokenBalances ?? []) if (b.owner === wallet) add(b.mint, ui(b));
  for (const b of m.preTokenBalances ?? []) if (b.owner === wallet) add(b.mint, -ui(b));
  const idx = keys.indexOf(wallet);
  if (idx >= 0) add(SOL_MINT, (m.postBalances[idx] - m.preBalances[idx]) / 1e9);

  const eps = 1e-12;
  const ups = [...deltas].filter(([, d]) => d > eps);
  const downs = [...deltas].filter(([mint, d]) => d < -eps && !(mint === SOL_MINT && d > -FEE_TOLERANCE_SOL));
  if (!ups.length || downs.length) return [];
  const sender = keys[0] && keys[0] !== wallet ? keys[0] : null;
  return ups.map(([mint, amount]) => ({
    signature: tx.transaction.signatures[0],
    time: tx.blockTime ?? 0,
    mint,
    amount: Number(amount.toPrecision(12)),
    sender,
  }));
}
