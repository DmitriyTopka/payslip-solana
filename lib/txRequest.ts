// Solana Pay transaction request for an invoice. Some wallets drop the reference key and the memo
// from a plain transfer link (seen with Phantom on mainnet, 8 Dec 2026). With a transaction
// request our server builds the transaction itself, with the key and the memo inside, and the
// wallet only signs it. Nothing is stored and nothing is signed here: the payer signs in the wallet.
// Built by hand (legacy message, one signer) so the app needs no Solana SDK.
import bs58 from "bs58";
import { invoiceMemo, invoiceRef, USDC_DP, USDC_MINT } from "./invoice";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"; // checked on mainnet: executable
const RPC = () => process.env.SOLANA_RPC || (process.env.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}` : "https://api.mainnet-beta.solana.com");

export class PayError extends Error {}

async function call<T>(method: string, params: unknown[], signal?: AbortSignal): Promise<T> {
  const r = await fetch(RPC(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal, cache: "no-store" });
  const j = (await r.json()) as { result?: T; error?: { message?: string } };
  if (!r.ok || j.error) throw new Error(`RPC ${method}: ${j.error?.message ?? r.status}`);
  return j.result as T;
}

type Parsed = { value: { pubkey: string; account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] };
// The owner's USDC account holding the most, with its balance in base units.
async function usdcAccount(owner: string, signal?: AbortSignal): Promise<{ address: string; units: bigint } | null> {
  const r = await call<Parsed>("getTokenAccountsByOwner", [owner, { mint: USDC_MINT }, { encoding: "jsonParsed", commitment: "confirmed" }], signal);
  let best: { address: string; units: bigint } | null = null;
  for (const a of r.value) {
    const units = BigInt(a.account.data.parsed.info.tokenAmount.amount);
    if (!best || units > best.units) best = { address: a.pubkey, units };
  }
  return best;
}

function shortVec(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if (!n) return [...out, b];
    out.push(b | 0x80);
  }
}
const u64 = (v: bigint) => Array.from({ length: 8 }, (_, i) => Number((v >> BigInt(8 * i)) & BigInt(255)));

export type PayTx = { transaction: string; message: string };

// USDC transfer of `amount` from `payer` to the invoice recipient, with the reference key of the
// invoice as a read-only account of the transfer and the invoice memo.
export async function invoiceTransaction(o: { payer: string; recipient: string; n: number; amount: string }, signal?: AbortSignal): Promise<PayTx> {
  const units = BigInt(Math.round(Number(o.amount) * 10 ** USDC_DP));
  if (units <= BigInt(0)) throw new PayError("The amount must be above zero.");
  const [from, to, bh] = await Promise.all([
    usdcAccount(o.payer, signal),
    usdcAccount(o.recipient, signal),
    call<{ value: { blockhash: string } }>("getLatestBlockhash", [{ commitment: "confirmed" }], signal),
  ]);
  if (!from) throw new PayError("This wallet has no USDC account.");
  if (from.units < units) throw new PayError("This wallet does not hold enough USDC for the invoice.");
  if (!to) throw new PayError("The invoice recipient has no USDC account yet: pay with the plain link.");
  const reference = invoiceRef(o.recipient, o.n);
  const memo = invoiceMemo(o.recipient, o.n);

  // Account order of a legacy message: signer and writable, writable, then read-only.
  const keys = [o.payer, from.address, to.address, USDC_MINT, reference, TOKEN_PROGRAM, MEMO_PROGRAM];
  if (new Set(keys).size !== keys.length) throw new PayError("The payer cannot be the invoice recipient.");
  const idx = (k: string) => keys.indexOf(k);
  const transfer = [
    idx(TOKEN_PROGRAM),
    ...shortVec(5), idx(from.address), idx(USDC_MINT), idx(to.address), idx(o.payer), idx(reference),
    ...shortVec(10), 12, ...u64(units), USDC_DP, // TransferChecked
  ];
  const memoBytes = [...new TextEncoder().encode(memo)];
  const memoIx = [idx(MEMO_PROGRAM), ...shortVec(0), ...shortVec(memoBytes.length), ...memoBytes];
  const message = [
    1, 0, 4, // one signer (the payer), no read-only signers, four read-only accounts
    ...shortVec(keys.length), ...keys.flatMap((k) => [...bs58.decode(k)]),
    ...bs58.decode(bh.value.blockhash),
    ...shortVec(2), ...transfer, ...memoIx,
  ];
  const tx = Uint8Array.from([...shortVec(1), ...new Array(64).fill(0), ...message]);
  return { transaction: Buffer.from(tx).toString("base64"), message: `Invoice ${o.n}: ${o.amount} USDC` };
}

// solana: link for the wallet: the https URL of the request, URL-encoded because it has a query.
export function transactionRequestUrl(origin: string, recipient: string, n: number, amount: string): string {
  const u = `${origin}/api/pay?${new URLSearchParams({ recipient, number: String(n), amount })}`;
  return `solana:${encodeURIComponent(u)}`;
}
