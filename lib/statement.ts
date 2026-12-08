// Signed statement: canonical form, hash, wallet message, link encoding, row and totals checks,
// and the verdict shown to the accountant. Pure and shared by the browser (sign, check page) and
// the server (recheck). No secrets here.
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { ambiguousText, MAX_INVOICE, USDC_MINT } from "./invoice";
import { DUST_USD } from "./spam";
import { STABLES } from "./stables";
import { CURRENCIES, type Currency, type Payslip, type PayslipRow } from "./types";

const STABLE_MINTS = new Set(Object.keys(STABLES));

export const VERSION = "payslip-v1";
export const MAX_LINK_BYTES = 16 * 1024; // compressed payload, before base64url
export const MAX_FRAGMENT_CHARS = 24 * 1024; // refused before decoding
export const MAX_INFLATED_BYTES = 1024 * 1024; // refused while decompressing
export const MAX_ROWS = 150;
export const DAMAGED = "This link is damaged or incomplete. Ask the sender to copy it again.";

// Numbers are strings with a fixed number of decimals, so the same statement always hashes the same.
const fixed = (n: number | null | undefined, d: number) => (n == null || !Number.isFinite(n) ? null : n.toFixed(d));
export const AMOUNT_DP = 9; // SPL tokens have at most 9 decimals
export const PRICE_DP = 12; // small tokens trade far below a cent
export const RATE_DP = 6;
export const FIAT_DP = 2;
// A row value as it appears in the statement and its totals: rounded to the kopek.
export const kopek = (n: number) => Number(n.toFixed(FIAT_DP));

export type CanonRow = {
  signature: string;
  mint: string;
  symbol: string;
  amount: string;
  ts: string;
  usdPrice: string | null;
  priceRoute: string | null;
  pointTs: string | null;
  fiatRate: string | null;
  nbuRate: string | null;
  fiatValue: string | null;
  nbuValue: string | null;
  realisableValue: string | null;
  status: "ok" | "not_priced";
  invoice?: string; // invoice number the payment refers to (lib/invoice); absent when none
};

export type Canon = {
  version: string;
  wallet: string;
  from: string;
  to: string;
  currency: Currency;
  coverage: { from: string; to: string; count: string; asOf: string | null } | null;
  excluded: { signature: string; mint: string }[]; // payments left out as spam or dust, not in rows
  incomplete: { market: boolean; nbu: boolean; realisable: boolean; scan: boolean };
  totals: { market: string; nbu: string | null; realisable: string };
  rows: CanonRow[];
};

export function canonRow(r: PayslipRow): CanonRow {
  const priced = r.status === "ok";
  return {
    signature: r.signature,
    mint: r.mint,
    symbol: r.symbol,
    amount: fixed(r.amount, AMOUNT_DP)!,
    ts: String(r.time),
    usdPrice: priced ? fixed(r.price.usd, PRICE_DP) : null,
    priceRoute: priced ? r.price.route ?? null : null,
    pointTs: priced && r.price.pointTs != null ? String(r.price.pointTs) : null,
    fiatRate: priced ? fixed(r.fxMarket?.rate, RATE_DP) : null,
    nbuRate: priced ? fixed(r.fxNbu?.rate, RATE_DP) : null,
    fiatValue: priced ? fixed(r.valueFiatMarket, FIAT_DP) : null,
    nbuValue: priced ? fixed(r.valueFiatNbu, FIAT_DP) : null,
    realisableValue: priced ? fixed(r.realisableFiat, FIAT_DP) : null,
    status: priced ? "ok" : "not_priced",
    ...(r.invoice ? { invoice: r.invoice } : {}),
  };
}

// Excluded rows (spam, dust) are not part of the totals, so only their count is signed.
export function canonical(p: Payslip): Canon {
  const c = p.scan.coverage;
  return {
    version: VERSION,
    wallet: p.address,
    from: p.from,
    to: p.to,
    currency: p.currency,
    coverage: c ? { from: String(c.from), to: String(c.to), count: String(c.count), asOf: p.scan.asOf != null ? String(p.scan.asOf) : null } : null,
    excluded: p.rows.filter((r) => r.status === "excluded").map((r) => ({ signature: r.signature, mint: r.mint })),
    incomplete: { market: p.totals.marketIncomplete, nbu: p.totals.nbuIncomplete, realisable: p.totals.realisableIncomplete, scan: p.scan.truncated },
    totals: { market: fixed(p.totals.market, FIAT_DP)!, nbu: fixed(p.totals.nbu, FIAT_DP), realisable: fixed(p.totals.realisable, FIAT_DP)! },
    rows: p.rows.filter((r) => r.status !== "excluded").map(canonRow),
  };
}

// JSON with keys sorted at every level.
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

export async function statementHash(c: Canon): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(c)));
  return "sha256:" + [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// What the wallet shows before signing. Readable by a person, rebuilt exactly by the check page.
export function signMessage(c: Canon, hash: string): string {
  return [
    "Payslip v1",
    `Wallet: ${c.wallet}`,
    `Period: ${c.from} to ${c.to}`,
    `Currency: ${c.currency}`,
    `Rows: ${c.rows.length}`,
    `Market total: ${c.totals.market}`,
    `NBU total: ${c.totals.nbu ?? "n/a"}`,
    `Statement hash: ${hash}`,
  ].join("\n");
}

export function verifySignature(message: string, signatureB58: string, walletB58: string): boolean {
  try {
    const pk = bs58.decode(walletB58);
    // Strict RFC 8032 check: a small-order key (32 zero bytes and a few others) would accept a forged signature.
    if (ed25519.Point.fromBytes(pk).isSmallOrder()) return false;
    return ed25519.verify(bs58.decode(signatureB58), new TextEncoder().encode(message), pk, { zip215: false });
  } catch {
    return false;
  }
}

export async function verifyStatement(c: Canon, sig: string): Promise<boolean> {
  return verifySignature(signMessage(c, await statementHash(c)), sig, c.wallet);
}

// ---------- Schema: a statement read from a link or a request is checked field by field ----------

export class DamagedLink extends Error {}

const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DEC = /^-?\d{1,15}(\.\d{1,12})?$/;
const INT = /^\d{1,12}$/;
const MIN_TS = Date.UTC(2020, 2, 16) / 1000; // Solana mainnet beta launch
const isStr = (v: unknown, re: RegExp, max = 100): v is string => typeof v === "string" && v.length <= max && re.test(v);
const decOrNull = (v: unknown) => v === null || isStr(v, DEC, 30);
const tsOk = (v: unknown) => isStr(v, INT, 12) && Number(v) >= MIN_TS && Number(v) <= Date.now() / 1000 + 86400;

function validPair(r: unknown): boolean {
  const x = r as Record<string, unknown>;
  return !!x && typeof x === "object" && Object.keys(x).length === 2 && isStr(x.signature, B58, 100) && x.signature.length >= 64 && isStr(x.mint, B58, 44) && x.mint.length >= 32;
}

function validRow(r: unknown): r is CanonRow {
  if (!r || typeof r !== "object") return false;
  const x = r as Record<string, unknown>;
  return (
    isStr(x.signature, B58, 100) && x.signature.length >= 64 &&
    isStr(x.mint, B58, 44) && x.mint.length >= 32 &&
    typeof x.symbol === "string" && x.symbol.length <= 20 &&
    isStr(x.amount, DEC, 30) && Number(x.amount) >= 0 &&
    tsOk(x.ts) &&
    decOrNull(x.usdPrice) && (x.priceRoute === null || x.priceRoute === "coin" || x.priceRoute === "pool") &&
    (x.pointTs === null || tsOk(x.pointTs)) &&
    decOrNull(x.fiatRate) && decOrNull(x.nbuRate) && decOrNull(x.fiatValue) && decOrNull(x.nbuValue) && decOrNull(x.realisableValue) &&
    (x.status === "ok" || x.status === "not_priced") &&
    (x.invoice === undefined || (isStr(x.invoice, /^[1-9]\d{0,2}$/, 3) && Number(x.invoice) <= MAX_INVOICE))
  );
}

// 2026-02-30 parses as 2 March in V8: a date is real only if it reads back the same.
export const realDate = (d: string) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;

// Throws DamagedLink unless `v` has exactly the shape of a signed statement.
export function validateCanon(v: unknown): Canon {
  const c = v as Canon;
  const ok =
    !!c && typeof c === "object" && c.version === VERSION &&
    isStr(c.wallet, B58, 44) && c.wallet.length >= 32 &&
    isStr(c.from, DATE, 10) && isStr(c.to, DATE, 10) && realDate(c.from) && realDate(c.to) && c.from <= c.to &&
    CURRENCIES.includes(c.currency) &&
    (c.coverage === null || (!!c.coverage && tsOk(c.coverage.from) && tsOk(c.coverage.to) && isStr(c.coverage.count, INT, 6) && (c.coverage.asOf === null || tsOk(c.coverage.asOf)))) &&
    Array.isArray(c.excluded) && c.excluded.length <= 400 && c.excluded.every(validPair) &&
    !!c.incomplete && ["market", "nbu", "realisable", "scan"].every((k) => typeof (c.incomplete as Record<string, unknown>)[k] === "boolean") &&
    !!c.totals && isStr(c.totals.market, DEC, 30) && decOrNull(c.totals.nbu) && isStr(c.totals.realisable, DEC, 30) &&
    Array.isArray(c.rows) && c.rows.length <= MAX_ROWS && c.rows.every(validRow);
  if (!ok) throw new DamagedLink(DAMAGED);
  return c;
}

export function validatePayload(v: unknown): LinkPayload {
  const p = v as LinkPayload;
  if (!p || typeof p !== "object" || !isStr(p.sig, B58, 100)) throw new DamagedLink(DAMAGED);
  return { c: validateCanon(p.c), sig: p.sig };
}

// ---------- Link: everything lives after "#", which browsers do not send to the server ----------

export type LinkPayload = { c: Canon; sig: string };

const toB64url = (b: Uint8Array) => {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64url = (s: string) => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new DamagedLink(DAMAGED);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
};

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const out = new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw")));
  return new Uint8Array(await out.arrayBuffer());
}

// Inflates with a running byte count, so a small link cannot unpack into something huge.
async function inflateLimited(bytes: Uint8Array, limit: number): Promise<Uint8Array> {
  const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > limit) {
      await reader.cancel();
      throw new DamagedLink(DAMAGED);
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// Returns no fragment when the compressed statement is over MAX_LINK_BYTES.
export async function encodeLink(p: LinkPayload): Promise<{ fragment: string; bytes: number } | { fragment: null; bytes: number }> {
  const z = await deflate(new TextEncoder().encode(canonicalJson(p)));
  if (z.length > MAX_LINK_BYTES) return { fragment: null, bytes: z.length };
  return { fragment: toB64url(z), bytes: z.length };
}

// Any problem with the link becomes one plain DamagedLink message, never a raw browser error.
export async function decodeLink(fragment: string): Promise<LinkPayload> {
  const f = fragment.replace(/^#/, "");
  if (!f || f.length > MAX_FRAGMENT_CHARS) throw new DamagedLink(DAMAGED);
  try {
    const raw = await inflateLimited(fromB64url(f), MAX_INFLATED_BYTES);
    return validatePayload(JSON.parse(new TextDecoder().decode(raw)));
  } catch {
    throw new DamagedLink(DAMAGED);
  }
}

// ---------- Recheck results and comparison ----------

// What the server found again for one row. Raw numbers; the comparison formats them.
export type FreshRow = {
  signature: string;
  mint: string;
  found: boolean;
  ts: number | null;
  amount: number | null; // incoming amount of this mint to the wallet in that transaction
  symbol: string | null;
  usdPrice: number | null;
  priceRoute: string | null;
  pointTs: number | null;
  fiatRate: number | null;
  nbuRate: number | null;
  realisableFiat: number | null;
  excludedReason: string | null; // the statement's own spam and dust rules, applied again
  invoices?: number[] | null; // invoice numbers of the wallet whose reference is in the transaction
  error: string | null; // e.g. a price source that could not answer
};

// What the chain shows for the signed period, listed and read the same way the statement does
// (wallet and token accounts): the number of transactions and every incoming (signature, mint)
// pair. It does not rely on the count or the as-of time the signer put in the link: the period
// is checked up to its own end.
// `times` holds the block time of every listed transaction and `ts` the time of each payment: a
// statement cut to its newest transactions is checked from its cut point on.
// `listedFrom`: every transaction at or after it was listed (null: a hole no time bounds);
// `unread`: block times of listed transactions that could not be read; `reasons`: why the listing
// is cut (page limit, unreadable transactions, accounts not listed).
export type FreshCoverage = {
  onChain: number;
  capped: boolean;
  incoming: { signature: string; mint: string; ts?: number }[];
  times?: number[];
  listedFrom?: number | null;
  unread?: number[];
  reasons?: string[];
} | null;

export type RecheckReply = { rows: FreshRow[]; excluded: FreshRow[]; coverage: FreshCoverage };

const TOL = 1e-4; // 0.01%
const near = (a: number, b: number, absTol = 0) => Math.abs(a - b) <= Math.max(absTol, TOL * Math.max(Math.abs(a), Math.abs(b)));

// ---------- Numbers for people ----------
export const show = (s: string | number | null) => (s == null ? "none" : String(Number(s)));
export function fmtPrice(v: string | number | null): string {
  if (v == null) return "-";
  const n = Number(v);
  if (n === 0) return "0";
  // 4 to 6 significant digits: enough to read, not a wall of decimals.
  const sig = Math.abs(n) >= 1 ? Math.max(4, Math.min(6, Math.floor(Math.log10(Math.abs(n))) + 3)) : 4;
  return String(Number(n.toPrecision(sig)));
}
export const fmtFiat = (v: string | number | null) => (v == null ? "-" : Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
export const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
export const KNOWN_SYMBOLS: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  So11111111111111111111111111111111111111112: "SOL",
};
export const symbolOf = (r: { mint: string; symbol?: string | null }) =>
  KNOWN_SYMBOLS[r.mint] ?? (r.symbol && !r.symbol.endsWith("...") ? r.symbol : `${r.mint.slice(0, 4)}...${r.mint.slice(-4)}`);

// rateOnly: the row differs only by the market exchange rate (under 0.1%), and the signed values
// follow from the signed rate. A day's rate can still move after signing while the day is not over.
export type RowCheck = { ok: boolean; reasons: string[]; rateOnly?: boolean };

export function compareRow(link: CanonRow, fresh: FreshRow | undefined): RowCheck {
  const reasons: string[] = [];
  if (!fresh || !fresh.found) return { ok: false, reasons: ["transaction not found on chain"] };
  if (fresh.ts != null && String(fresh.ts) !== link.ts) reasons.push(`time on chain is ${fresh.ts}, link says ${link.ts}`);
  if (link.invoice != null) {
    const n = Number(link.invoice);
    if (link.mint !== USDC_MINT) reasons.push(`invoice ${n} is set on a payment that is not USDC`);
    else if (!(fresh.invoices ?? []).includes(n)) reasons.push(`this transaction does not refer to invoice ${n}`);
    else if ((fresh.invoices ?? []).length > 1) reasons.push(`invoice ${n} is not counted: ${ambiguousText(fresh.invoices!)}`);
  }
  const amt = fixed(fresh.amount ?? 0, AMOUNT_DP)!;
  if (amt !== link.amount) reasons.push(`amount on chain is ${show(amt)}, link says ${show(link.amount)}`);
  if (link.status === "ok") {
    if (fresh.excludedReason) reasons.push(`token would be excluded: ${fresh.excludedReason}`);
    if (fresh.error) reasons.push(fresh.error);
    const cmp = (name: string, linkV: string | null, freshV: number | null, absTol = 0, fmt = fmtPrice) => {
      if (linkV == null && freshV == null) return;
      if (linkV == null || freshV == null || !near(Number(linkV), freshV, absTol)) reasons.push(`${name} rechecked is ${freshV == null ? "none" : fmt(freshV)}, link says ${linkV == null ? "none" : fmt(linkV)}`);
    };
    cmp("USD price", link.usdPrice, fresh.usdPrice);
    if ((link.priceRoute ?? null) !== (fresh.priceRoute ?? null)) reasons.push(`price route rechecked is ${fresh.priceRoute ?? "none"}, link says ${link.priceRoute ?? "none"}`);
    cmp("market rate", link.fiatRate, fresh.fiatRate);
    cmp("NBU rate", link.nbuRate, fresh.nbuRate);
    const value = (rate: number | null) => (fresh.amount != null && fresh.usdPrice != null && rate != null ? kopek(fresh.amount * fresh.usdPrice * rate) : null);
    cmp("value", link.fiatValue, value(fresh.fiatRate), 0.01, fmtFiat);
    cmp("NBU value", link.nbuValue, value(fresh.nbuRate), 0.01, fmtFiat);
    cmp("if-sold value", link.realisableValue, fresh.realisableFiat == null ? null : kopek(fresh.realisableFiat), 0.01, fmtFiat);
    const lr = Number(link.fiatRate);
    const fr = fresh.fiatRate;
    if (reasons.length > 0 && reasons.every((t) => /^(market rate|value|if-sold value) rechecked/.test(t)) &&
      link.fiatRate != null && fr != null && fr > 0 && fresh.amount != null && fresh.usdPrice != null && Math.abs(lr - fr) <= 0.001 * fr) {
      const close = (a: string | null, b: number | null) => (a == null && b == null) || (a != null && b != null && Math.abs(Number(a) - b) <= 0.01 + 1e-9);
      const own = kopek(fresh.amount * fresh.usdPrice * lr);
      const sold = fresh.realisableFiat == null ? null : kopek((fresh.realisableFiat * lr) / fr);
      if (close(link.fiatValue, own) && close(link.realisableValue, sold)) return { ok: false, reasons, rateOnly: true };
    }
  } else if (fresh.usdPrice != null && fresh.fiatRate != null && !fresh.excludedReason) {
    // Marked "not priced", which lowers the total: a price found now means the row was left out.
    reasons.push(`a price is available for this payment: $${fmtPrice(fresh.usdPrice)}`);
  }
  return { ok: reasons.length === 0, reasons };
}

// Excluded payments are rechecked as strictly as rows: each must still fail the statement's own
// rules (dust at the fresh price, spam, no pool). Otherwise a real payment was hidden from the totals.
export function checkExcluded(c: Canon, fresh: (FreshRow | undefined)[]): RowCheck[] {
  return c.excluded.map((e, i) => {
    const f = fresh[i];
    if (!f || !f.found) return { ok: false, reasons: ["this excluded payment was not found on chain"] };
    const amount = f.amount ?? 0;
    if (!(amount > 0)) return { ok: true, reasons: [] }; // not a payment to this wallet, nothing hidden
    if (f.excludedReason) return { ok: true, reasons: [] };
    const sym = symbolOf({ mint: e.mint, symbol: f.symbol });
    // A stablecoin needs no price: its amount alone says whether it is dust.
    const regular = f.usdPrice != null ? amount * f.usdPrice >= DUST_USD : STABLE_MINTS.has(e.mint) ? amount >= DUST_USD : false;
    if (regular) return { ok: false, reasons: [`this payment was excluded, but it is a regular payment of ${show(amount)} ${sym}`] };
    return { ok: false, reasons: [`this excluded payment of ${show(amount)} ${sym} could not be rechecked: ${f.error ?? "no price"}`] };
  });
}

// Indexes of rows whose (signature, mint) pair already appeared earlier in the list.
export function duplicateRows(rows: { signature: string; mint: string }[]): number[] {
  const seen = new Set<string>();
  const out: number[] = [];
  rows.forEach((r, i) => {
    const k = `${r.signature}|${r.mint}`;
    if (seen.has(k)) out.push(i);
    seen.add(k);
  });
  return out;
}

export const periodBounds = (c: Canon) => ({ lo: Date.parse(c.from + "T00:00:00Z") / 1000, hi: Date.parse(c.to + "T23:59:59Z") / 1000 });

// Every row of a statement against what was found again. A repeated row fails, so a signer cannot
// count one payment twice; a transaction outside the signed period fails too.
export function checkRows(c: Canon, fresh: (FreshRow | undefined)[]): RowCheck[] {
  const dup = new Set(duplicateRows(c.rows));
  const { lo, hi } = periodBounds(c);
  return c.rows.map((r, i) => {
    const k = compareRow(r, fresh[i]);
    const ts = fresh[i]?.ts ?? Number(r.ts);
    const extra: string[] = [];
    if (dup.has(i)) extra.push("row repeats");
    if (!(ts >= lo && ts <= hi)) extra.push("outside the signed period");
    return extra.length ? { ok: false, reasons: [...extra, ...k.reasons] } : k;
  });
}

export type TotalsCheck = { ok: boolean; reasons: string[] };

// Totals and "incomplete" flags rebuilt from the rows of the link. Each total must equal the sum of
// its rows, each already rounded to the kopek (the statement adds them up the same way). With the
// rows found again, the NBU total is also rebuilt from the fresh amounts, prices and NBU rates.
export function compareTotals(c: Canon, fresh?: (FreshRow | undefined)[]): TotalsCheck {
  const reasons: string[] = [];
  const ok = c.rows.filter((r) => r.status === "ok");
  const sum = (f: (r: CanonRow) => string | null) => ok.reduce((s, r) => s + Number(f(r) ?? 0), 0).toFixed(FIAT_DP);
  const market = sum((r) => r.fiatValue);
  if (market !== c.totals.market) reasons.push(`rows add up to ${fmtFiat(market)}, the total says ${fmtFiat(c.totals.market)}`);
  if (c.totals.nbu != null) {
    const nbu = sum((r) => r.nbuValue);
    if (nbu !== c.totals.nbu) reasons.push(`rows add up to ${fmtFiat(nbu)} at the NBU rate, the total says ${fmtFiat(c.totals.nbu)}`);
  } else if (c.currency === "UAH" && c.rows.some((r, i) => r.nbuRate != null || fresh?.[i]?.nbuRate != null)) {
    reasons.push("NBU total is missing");
  }
  if (c.currency === "UAH" && c.totals.nbu != null && fresh) {
    let total = 0;
    let tol = 0;
    let whole = true;
    c.rows.forEach((r, i) => {
      if (r.status !== "ok") return;
      const f = fresh[i];
      if (!f?.found || f.usdPrice == null || f.amount == null) return void (whole = false);
      if (f.nbuRate == null) return;
      const v = kopek(f.amount * f.usdPrice * f.nbuRate);
      total += v;
      tol += Math.max(0.01, TOL * Math.abs(v));
    });
    const fromChain = kopek(total);
    if (whole && Math.abs(fromChain - Number(c.totals.nbu)) > tol + 1e-9) {
      reasons.push(`payments found again add up to ${fmtFiat(fromChain)} at the NBU rate, the total says ${fmtFiat(c.totals.nbu)}`);
    }
  }
  const real = sum((r) => r.realisableValue);
  if (real !== c.totals.realisable) reasons.push(`if-sold values add up to ${fmtFiat(real)}, the total says ${fmtFiat(c.totals.realisable)}`);
  const notPriced = c.rows.some((r) => r.status === "not_priced");
  const want = {
    market: c.incomplete.scan || notPriced,
    nbu: c.currency === "UAH" && (c.incomplete.scan || notPriced || ok.some((r) => r.nbuValue == null)),
    realisable: c.incomplete.scan || notPriced || ok.some((r) => r.realisableValue == null),
  };
  for (const k of ["market", "nbu", "realisable"] as const) {
    if (want[k] && !c.incomplete[k]) reasons.push(`the ${k} total is marked complete, but some rows have no value`);
  }
  return { ok: reasons.length === 0, reasons };
}

export type CoverageCheck = { ok: boolean; partial?: boolean; text: string; missing: { signature: string; mint: string }[] };

// Coverage is tied to the rows: every incoming payment found on chain for the period must be a
// row or one of the excluded payments, and the transaction count must be the same.
export function checkCoverage(c: Canon, cov: FreshCoverage, signed = true): CoverageCheck {
  const count = Number(c.coverage?.count ?? 0);
  if (!signed) return { ok: false, missing: [], text: "not checked, because the signature does not match" };
  if (!cov) return { ok: false, missing: [], text: "could not list the transactions of the period on chain" };
  // A statement cut to its newest transactions is checked from its cut point on: every incoming
  // payment after the cut must be in it, and the count since the cut must be the one it states.
  // Only then is it shown as incomplete (yellow) and not as a failure.
  if (c.incomplete.scan) return checkCut(c, cov, count);
  if (cov.capped) return { ok: false, missing: [], text: "The period has more transactions than one statement can cover" };
  const known = new Set([...c.rows, ...c.excluded].map((r) => `${r.signature}|${r.mint}`));
  const missing = cov.incoming.filter((r) => !known.has(`${r.signature}|${r.mint}`));
  if (missing.length) {
    const list = missing.slice(0, 5).map((r) => `${r.signature.slice(0, 8)}... (${symbolOf(r)})`).join(", ");
    return { ok: false, missing, text: `${plural(missing.length, "incoming payment")} in this period ${missing.length === 1 ? "is" : "are"} not in the statement: ${list}${missing.length > 5 ? ", ..." : ""}` };
  }
  if (cov.onChain !== count) return { ok: false, missing, text: `on chain ${plural(cov.onChain, "transaction")} in the period, the statement says ${count}` };
  const all = count === 1 ? "the only transaction of the period is covered" : `all ${count} transactions of the period are covered`;
  return { ok: true, missing, text: `${all}, ${plural(c.excluded.length, "payment")} left out as spam or tiny amounts` };
}

const utc = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

function checkCut(c: Canon, cov: NonNullable<FreshCoverage>, count: number): CoverageCheck {
  const cut = Number(c.coverage?.from);
  const says = `the statement says it covers the newest ${plural(count, "transaction")}`;
  if (!c.coverage || !Number.isFinite(cut) || !count) return { ok: false, missing: [], text: `${says}, but it has no cut point` };
  // Only a dated listing that reaches back to the cut point counts, and every transaction after the
  // cut must have been read. A block time of 0 or none says nothing. Otherwise: not checked.
  const why = cov.reasons?.length ? ` (${cov.reasons.join("; ")})` : "";
  const reached = cov.listedFrom === undefined ? (cov.capped ? null : periodBounds(c).lo) : cov.listedFrom;
  if (!(reached != null && reached > 0 && reached <= cut)) {
    return { ok: false, missing: [], text: `not checked, because the transactions after ${utc(cut)} could not all be listed on chain${why}` };
  }
  const unread = (cov.unread ?? []).filter((t) => !(t > 0) || t >= cut).length;
  if (unread) {
    return { ok: false, missing: [], text: `not checked, because ${plural(unread, "transaction")} after ${utc(cut)} could not be read${why}` };
  }
  const times = (cov.times ?? []).filter((t) => t > 0);
  const known = new Set([...c.rows, ...c.excluded].map((r) => `${r.signature}|${r.mint}`));
  const missing = cov.incoming.filter((r) => (r.ts ?? Infinity) >= cut && !known.has(`${r.signature}|${r.mint}`));
  if (missing.length) {
    return { ok: false, missing, text: `${says}, but ${plural(missing.length, "incoming payment")} after ${utc(cut)} ${missing.length === 1 ? "is" : "are"} missing` };
  }
  const since = times.filter((t) => t >= cut).length;
  if (since !== count) return { ok: false, missing, text: `${says}, but on chain there ${since === 1 ? "is" : "are"} ${plural(since, "transaction")} since ${utc(cut)}` };
  return { ok: true, partial: true, missing, text: `${says} of the period; every incoming payment after ${utc(cut)} is in it` };
}

export type Tone = "green" | "yellow" | "red";
export type Verdict = { ok: boolean; tone: Tone; headline: string; lines: { state: "ok" | "warn" | "fail"; text: string }[] };

const rowsWord = (n: number) => (n === 1 ? "row" : "rows");

// What the statement itself says is missing. Shown in yellow: checked and matching, but not whole.
export function incompleteReasons(c: Canon): string[] {
  const out: string[] = [];
  const np = c.rows.filter((r) => r.status === "not_priced").length;
  if (np) out.push(`${plural(np, "payment")} without a price`);
  if (c.incomplete.scan) out.push(`it covers only the newest ${plural(Number(c.coverage?.count ?? 0), "transaction")} of the period`);
  if (!np && !c.incomplete.scan && c.incomplete.nbu) out.push("some payments have no NBU rate");
  if (!np && !c.incomplete.scan && c.incomplete.realisable) out.push("some payments have no if-sold value");
  return out;
}

// The one line the accountant reads first. Green only for a complete statement where everything
// holds; yellow when everything holds but the statement says it is incomplete; red otherwise,
// naming the first problem.
export function verdict(c: Canon, signed: boolean, rows: RowCheck[], excluded: RowCheck[], totals: TotalsCheck, coverage: CoverageCheck): Verdict {
  const n = rows.length;
  const bad = rows.filter((k) => !k.ok).length;
  const ex = excluded.length;
  const exBad = excluded.filter((k) => !k.ok).length;
  const gaps = incompleteReasons(c);
  const lines: Verdict["lines"] = [
    { state: signed ? "ok" : "fail", text: signed ? `Signed by ${c.wallet}` : "Signature does not match" },
    {
      state: bad ? "fail" : "ok",
      text: bad
        ? `Rows recomputed from Solana and CoinGecko: ${bad} of ${n} ${rowsWord(n)} ${bad === 1 ? "does" : "do"} not match`
        : `Rows recomputed from Solana and CoinGecko: ${n === 1 ? "the only row matches" : `all ${n} rows match`}`,
    },
    {
      state: exBad ? "fail" : "ok",
      text: !ex
        ? "Left-out payments: none"
        : exBad
          ? `Left-out payments: ${exBad} of ${ex} should not have been left out`
          : `Left-out payments rechecked: ${ex === 1 ? "the only one is" : `all ${ex} are`} really spam or tiny amounts`,
    },
    { state: totals.ok ? "ok" : "fail", text: totals.ok ? "Totals add up from the rows" : `Totals do not add up: ${totals.reasons.join("; ")}` },
    { state: !coverage.ok ? "fail" : coverage.partial ? "warn" : "ok", text: `Coverage: ${coverage.text}` },
  ];
  let headline = `${n} of ${n} ${rowsWord(n)} recomputed and ${n === 1 ? "matches" : "match"}`;
  let tone: Tone = "green";
  if (!signed) headline = "Changed after signing, or not signed by this wallet";
  else if (bad) headline = `${bad} of ${n} ${rowsWord(n)} ${bad === 1 ? "does" : "do"} not match`;
  else if (exBad) headline = exBad === 1 ? "1 excluded payment is a regular payment left out of the totals" : `${exBad} excluded payments are regular payments left out of the totals`;
  else if (!totals.ok) headline = totals.reasons.includes("NBU total is missing") ? "NBU total is missing" : "Totals do not add up from the rows";
  else if (!coverage.ok) headline = "The statement does not cover every transaction";
  else if (gaps.length) {
    tone = "yellow";
    headline = `Matches, but the statement is incomplete: ${gaps.join("; ")}`;
  }
  if (lines.some((l) => l.state === "fail")) tone = "red";
  return { ok: tone === "green", tone, headline, lines };
}

// For the demo button: one amount changed in memory, its fiat values recomputed from the row's own
// price and rates, totals left as signed. The row, the totals and the signature then all fail.
export function editAmount(c: Canon, i: number, delta: number): Canon {
  const e: Canon = JSON.parse(JSON.stringify(c));
  const r = e.rows[i];
  if (!r) return e;
  const old = Number(r.amount);
  const amount = old + delta;
  r.amount = amount.toFixed(AMOUNT_DP);
  const val = (rate: string | null) => (r.usdPrice != null && rate != null ? (amount * Number(r.usdPrice) * Number(rate)).toFixed(FIAT_DP) : null);
  if (r.status === "ok") {
    r.fiatValue = val(r.fiatRate);
    r.nbuValue = val(r.nbuRate);
    if (r.realisableValue != null && old > 0) r.realisableValue = (Number(r.realisableValue) * (amount / old)).toFixed(FIAT_DP);
  }
  return e;
}
