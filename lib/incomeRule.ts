// Pure income rule, no imports at runtime (scripts/check.mjs runs it directly).
import type { IncomingTransfer } from "./types";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280; // rent of one token account (0.00204 SOL)

type TokenBalance = { accountIndex: number; owner?: string; mint: string; uiTokenAmount: { amount: string; decimals: number } };
type AccountKey = string | { pubkey: string };
export type ParsedIx = { program?: string; programId?: string; parsed?: { type?: string; info?: Record<string, unknown> } | string };
export type ParsedTx = {
  blockTime?: number | null;
  transaction: { signatures: string[]; message: { accountKeys: AccountKey[]; instructions?: ParsedIx[] } };
  meta: {
    err: unknown;
    fee?: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBalance[] | null;
    postTokenBalances?: TokenBalance[] | null;
    innerInstructions?: { instructions: ParsedIx[] }[] | null;
  } | null;
};

function allIxs(tx: ParsedTx): ParsedIx[] {
  return [...(tx.transaction.message.instructions ?? []), ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)];
}
const ixType = (ix: ParsedIx) => (typeof ix.parsed === "object" ? ix.parsed?.type : undefined);
const ixInfo = (ix: ParsedIx) => (typeof ix.parsed === "object" ? ix.parsed?.info ?? {} : {}) as Record<string, string>;

// Who sent `mint` to the wallet: owner of the source account of a transfer instruction.
function senderOf(tx: ParsedTx, wallet: string, mint: string, keys: string[]): string | null {
  const owners = new Map<string, { owner?: string; mint: string }>();
  for (const b of [...(tx.meta?.preTokenBalances ?? []), ...(tx.meta?.postTokenBalances ?? [])]) owners.set(keys[b.accountIndex], { owner: b.owner, mint: b.mint });
  for (const ix of allIxs(tx)) {
    const t = ixType(ix);
    const info = ixInfo(ix);
    if (mint === SOL_MINT && ix.program === "system" && t === "transfer" && info.destination === wallet && info.source !== wallet) return info.source;
    if ((t === "transfer" || t === "transferChecked") && ix.program?.startsWith("spl-token")) {
      const dest = owners.get(info.destination);
      if (!dest || dest.owner !== wallet || dest.mint !== mint) continue;
      const src = owners.get(info.source)?.owner || info.authority || info.multisigAuthority;
      if (src && src !== wallet) return src;
    }
  }
  return null;
}

// Income = a mint balance of the wallet went up, and nothing else went down in the same
// transaction. The wallet may lose SOL only for its own fee plus one account rent.
// A SOL gain no bigger than the balances of token accounts the tx closes into the wallet is a refund,
// and SOL withdrawn from a stake account is the wallet's own: neither is income.
export function incomingFromTx(tx: ParsedTx, wallet: string): IncomingTransfer[] {
  const m = tx.meta;
  if (!m || m.err) return [];
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const raw = new Map<string, { units: bigint; decimals: number }>();
  const add = (mint: string, units: bigint, decimals: number) => raw.set(mint, { units: (raw.get(mint)?.units ?? BigInt(0)) + units, decimals });
  for (const b of m.postTokenBalances ?? []) if (b.owner === wallet) add(b.mint, BigInt(b.uiTokenAmount.amount), b.uiTokenAmount.decimals);
  for (const b of m.preTokenBalances ?? []) if (b.owner === wallet) add(b.mint, -BigInt(b.uiTokenAmount.amount), b.uiTokenAmount.decimals);
  const idx = keys.indexOf(wallet);
  const solLamports = idx >= 0 ? BigInt(m.postBalances[idx] - m.preBalances[idx]) : BigInt(0);
  // Wrapped SOL counts together with native SOL.
  const wsol = raw.get(SOL_MINT);
  const solTotal = solLamports + (wsol?.units ?? BigInt(0));
  raw.delete(SOL_MINT);

  const feePaid = keys[0] === wallet ? BigInt(m.fee ?? 5000) : BigInt(0);
  const solAllowance = feePaid + BigInt(TOKEN_ACCOUNT_RENT_LAMPORTS);
  // Rent returned to the wallet by closing token accounts: the closed account's lamports minus any
  // wrapped SOL it held (that SOL is a real transfer when the account was someone else's).
  let refundLamports = BigInt(0);
  const closed = new Set<number>();
  for (const ix of allIxs(tx)) {
    if (ixType(ix) !== "closeAccount" || ixInfo(ix).destination !== wallet || !ix.program?.startsWith("spl-token")) continue;
    const i = keys.indexOf(ixInfo(ix).account);
    if (i < 0 || closed.has(i)) continue;
    closed.add(i);
    // Only the wallet's own token accounts give rent back: lamports of someone else's account are a payment.
    const bal = (m.preTokenBalances ?? []).find((b) => b.accountIndex === i);
    if (bal?.owner !== wallet) continue;
    const wrapped = bal.mint === SOL_MINT ? bal : undefined;
    const rent = BigInt(m.preBalances[i] ?? 0) - BigInt(wrapped?.uiTokenAmount.amount ?? "0");
    if (rent > BigInt(0)) refundLamports += rent;
  }
  // SOL the wallet withdraws from its own stake account is its own money coming back, not a payment.
  let stakeBack = BigInt(0);
  for (const ix of allIxs(tx)) {
    const info = ixInfo(ix) as Record<string, unknown>;
    if (ix.program === "stake" && ixType(ix) === "withdraw" && info.destination === wallet && info.withdrawAuthority === wallet) stakeBack += BigInt(Number(info.lamports ?? 0));
  }

  const ups: [string, number][] = [];
  for (const [mint, v] of raw) {
    if (v.units < BigInt(0)) return []; // another token went out: swap or payment
    if (v.units > BigInt(0)) ups.push([mint, Number(v.units) / 10 ** v.decimals]);
  }
  if (solTotal < -solAllowance) return []; // paid more SOL than fee + rent: a purchase
  const solIncome = solTotal - refundLamports - stakeBack;
  if (solIncome > BigInt(0)) ups.push([SOL_MINT, Number(solIncome) / 1e9]);
  return ups.map(([mint, amount]) => ({
    signature: tx.transaction.signatures[0],
    time: tx.blockTime ?? 0,
    mint,
    amount,
    sender: senderOf(tx, wallet, mint, keys),
  }));
}
