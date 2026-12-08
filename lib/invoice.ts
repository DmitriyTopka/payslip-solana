// Invoices paid with a Solana Pay transfer request. No database: the reference key of invoice n
// for a recipient is derived from both, so the statement finds the invoice in a transaction by
// itself. A reference is any 32 bytes put into the transaction as a read-only account; it moves
// nothing and signs nothing. It shows that the transaction points at this invoice, not who paid.
// Pure and isomorphic: used by the page, the statement and the recheck.
import { sha256 } from "@noble/hashes/sha2.js";
import bs58 from "bs58";
import { incomingFromTx, type ParsedTx } from "./incomeRule";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const MAX_INVOICE = 500; // invoice numbers a statement looks for, 1..500
const REF_PREFIX = "payslip-invoice-v1:";
export const USDC_DP = 6;

export const validInvoiceNumber = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_INVOICE;

export function invoiceRef(recipient: string, n: number): string {
  return bs58.encode(sha256(new TextEncoder().encode(`${REF_PREFIX}${recipient}:${n}`)));
}

// ref -> invoice number for one wallet, 500 local hashes, kept for the last few wallets.
const refMaps = new Map<string, Map<string, number>>();
function refsOf(wallet: string): Map<string, number> {
  let m = refMaps.get(wallet);
  if (!m) {
    m = new Map();
    for (let n = 1; n <= MAX_INVOICE; n++) m.set(invoiceRef(wallet, n), n);
    if (refMaps.size >= 50) refMaps.delete(refMaps.keys().next().value!);
    refMaps.set(wallet, m);
  }
  return m;
}

const keysOf = (tx: ParsedTx) => tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));

// Every invoice number of `wallet` the transaction refers to, smallest first.
export function invoicesIn(tx: ParsedTx, wallet: string): number[] {
  const refs = refsOf(wallet);
  const out = new Set<number>();
  for (const k of keysOf(tx)) {
    const n = refs.get(k);
    if (n) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

// Some wallets drop the reference key of a Solana Pay link and keep the rest (Phantom on
// 08.12.2026). Two more traces cover that:
// - the memo "Invoice n ref <start of the reference>", which the link asks the wallet to write on chain. A statement reads it
//   when the transaction has no reference of the wallet.
// - the amount: the page asks for the cents plus n millionths of a USDC (invoice 7 of 1.34 USDC
//   asks 1.340007). Only the invoice check uses it, and only for a payment of exactly the amount
//   asked: many ordinary amounts end in such digits, so a statement never labels a row by them.
export const TAG_UNITS = 10_000; // below a cent, in USDC base units
export function taggedAmount(cents: string | number, n: number): string {
  const units = Math.round(Number(cents) * 10 ** USDC_DP) + n;
  return (units / 10 ** USDC_DP).toFixed(USDC_DP);
}
// Invoice number in an amount asked by the page: at least a cent, last digits 1..MAX_INVOICE.
export function invoiceTag(amount: number): number | null {
  const units = Math.round(amount * 10 ** USDC_DP);
  const tail = units % TAG_UNITS;
  return units >= TAG_UNITS && tail >= 1 && tail <= MAX_INVOICE ? tail : null;
}

// Unsigned hint for a USDC row without an invoice label whose last digits look like an invoice
// number. About 1 in 20 ordinary 6-digit amounts match by chance, so it never enters the signed part.
export function amountHint(mint: string, amount: number | string, invoice: unknown): number | null {
  if (invoice || mint !== USDC_MINT) return null;
  return invoiceTag(Number(amount));
}
export const amountHintText = (n: number) => `The last digits of the amount match invoice ${n}. This is a guess, not a record on chain, so the signed statement leaves it out.`;

// "Invoice 7 ref GAKKGctX": the number and the start of this wallet's reference, so another
// service's "Invoice 7" memo does not count.
export const invoiceMemo = (recipient: string, n: number) => `Invoice ${n} ref ${invoiceRef(recipient, n).slice(0, 8)}`;
const MEMO_RE = /^Invoice ([1-9]\d{0,2}) ref ([1-9A-HJ-NP-Za-km-z]{8})$/;
const memoTexts = (tx: ParsedTx) =>
  [...(tx.transaction.message.instructions ?? []), ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)]
    .filter((ix) => ix.program === "spl-memo" && typeof ix.parsed === "string")
    .map((ix) => (ix.parsed as string).trim());

// Invoice numbers named by a memo of a transaction that pays `wallet` USDC.
export function invoicesByMemo(tx: ParsedTx, wallet: string): number[] {
  if (!incomingFromTx(tx, wallet).some((t) => t.mint === USDC_MINT)) return [];
  const out = new Set<number>();
  for (const m of memoTexts(tx)) {
    const hit = MEMO_RE.exec(m);
    const n = Number(hit?.[1]);
    if (hit && validInvoiceNumber(n) && invoiceRef(wallet, n).startsWith(hit[2])) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

// The reference keys decide when there are any; the memo only when the wallet left them out.
export function invoiceNumbers(tx: ParsedTx, wallet: string): number[] {
  const byRef = invoicesIn(tx, wallet);
  return byRef.length ? byRef : invoicesByMemo(tx, wallet);
}

// A transaction counts for an invoice only when it refers to exactly one invoice of the wallet.
// One that refers to several is ambiguous and counts for none of them.
export const ambiguousText = (ns: number[]) => `ambiguous: references invoices ${ns.join(", ")}`;

// The invoice a USDC payment to `wallet` was made for, or null (none, or ambiguous).
export function invoiceOf(tx: ParsedTx, wallet: string, mint: string): number | null {
  if (mint !== USDC_MINT) return null;
  const ns = invoiceNumbers(tx, wallet);
  return ns.length === 1 ? ns[0] : null;
}

// Largest invoice in USDC. Far below the point where a number would be written with an exponent.
export const MAX_USDC = 10_000_000;

// A typed amount: comma or point as the decimal separator, spaces between thousands, up to 2
// decimals. "1500,50" and "1 500.50" are 1500.5. Anything else, both separators included, is null.
export function parseAmount(text: string): number | null {
  const s = text.replace(/[\s\u00a0\u202f]/g, "");
  if (!/^\d{1,15}([.,]\d{1,2})?$/.test(s)) return null;
  const n = Number(s.replace(",", "."));
  return n > 0 ? n : null;
}

// The USDC amount a status check takes: a plain decimal up to 6 places, above 0, at most MAX_USDC.
export function validUsdc(text: string | null): number | null {
  if (!text || !/^\d{1,9}(\.\d{1,6})?$/.test(text)) return null;
  const n = Number(text);
  return n > 0 && n <= MAX_USDC ? n : null;
}

// USDC for a fiat amount at a USDC price in that fiat, rounded up to the cent so the payment is
// never below the invoice.
export function usdcFor(fiat: number, usdcPrice: number): string {
  if (!(fiat > 0) || !(usdcPrice > 0)) return "0";
  return (Math.ceil((fiat / usdcPrice) * 100 - 1e-9) / 100).toFixed(2);
}

// Decimal without exponent or trailing zeros, as the Solana Pay spec asks.
export function payAmount(amount: string | number): string {
  const s = Number(amount).toFixed(USDC_DP).replace(/0+$/, "").replace(/\.$/, "");
  return s;
}

// Solana Pay transfer request: solana:<recipient>?amount=&spl-token=&reference=&label=&message=&memo=
// The memo repeats the message on chain, a second trace for wallets that drop the reference.
export function solanaPayUrl(o: { recipient: string; amount: string | number; reference: string; label: string; message: string; memo?: string }): string {
  const q = [
    `amount=${payAmount(o.amount)}`,
    `spl-token=${USDC_MINT}`,
    `reference=${o.reference}`,
    `label=${encodeURIComponent(o.label)}`,
    `message=${encodeURIComponent(o.message)}`,
    `memo=${encodeURIComponent(o.memo ?? o.message)}`,
  ];
  return `solana:${o.recipient}?${q.join("&")}`;
}

export const invoiceUrl = (recipient: string, n: number, amount: string | number) =>
  solanaPayUrl({ recipient, amount, reference: invoiceRef(recipient, n), label: "Payslip", message: `Invoice ${n}`, memo: invoiceMemo(recipient, n) });

// USDC this transaction pays `recipient` for invoice n: 0 unless invoice n is the only invoice of
// the recipient it refers to.
// With `expected` (the amount the page asked, carrying n in its last digits), a transaction that
// names no invoice of the recipient counts when it pays exactly that amount.
export function paidForInvoice(tx: ParsedTx, recipient: string, n: number, expected?: number): number {
  const ns = invoiceNumbers(tx, recipient);
  const usdc = incomingFromTx(tx, recipient).filter((t) => t.mint === USDC_MINT);
  if (ns.length === 1 && ns[0] === n) return usdc.reduce((s, t) => s + t.amount, 0);
  if (ns.length || expected == null || invoiceTag(expected) !== n) return 0;
  const want = Math.round(expected * 10 ** USDC_DP);
  return usdc.some((t) => Math.round(t.amount * 10 ** USDC_DP) === want) ? expected : 0;
}

// `notes`: transactions that were left out (ambiguous), and a search that could not finish
// ("not checked fully"), so "none" or "less" may not be the whole story.
type Common = { expected: number; complete: boolean; notes: string[] };
export type InvoiceStatus =
  | ({ status: "paid"; amount: number; time: number; signature: string } & Common)
  | ({ status: "less"; amount: number; time: number; signature: string } & Common)
  | ({ status: "none" } & Common);

// Payments found for one invoice, summed; compared in USDC base units.
export function invoiceStatus(txs: ParsedTx[], recipient: string, n: number, expected: number, complete = true, notes: string[] = []): InvoiceStatus {
  notes = [...notes];
  let units = 0;
  let last: { time: number; signature: string } | null = null;
  const seen = new Set<string>();
  for (const tx of txs) {
    if (!tx.meta || tx.meta.err || seen.has(tx.transaction.signatures[0])) continue;
    seen.add(tx.transaction.signatures[0]);
    const ns = invoiceNumbers(tx, recipient);
    if (ns.length > 1 && ns.includes(n)) notes.push(`${tx.transaction.signatures[0].slice(0, 8)}... left out, ${ambiguousText(ns)}`);
    const paid = paidForInvoice(tx, recipient, n, expected);
    if (!(paid > 0)) continue;
    units += Math.round(paid * 10 ** USDC_DP);
    const time = tx.blockTime ?? 0;
    if (!last || time >= last.time) last = { time, signature: tx.transaction.signatures[0] };
  }
  if (!complete) notes.push("not checked fully: the call budget ran out before every transaction was looked at");
  if (!last) return { status: "none", expected, complete, notes };
  const amount = units / 10 ** USDC_DP;
  const status = units >= Math.round(expected * 10 ** USDC_DP) ? "paid" : "less";
  return { status, amount, expected, complete, notes, ...last };
}
