// Signed statement: canonical form, hash, wallet message, link encoding and row comparison.
// Pure and shared by the browser (sign, verify page) and the server (recheck). No secrets here.
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import type { Currency, Payslip, PayslipRow } from "./types";

export const VERSION = "payslip-v1";
export const MAX_LINK_BYTES = 16 * 1024; // compressed payload, before base64url

// Numbers are strings with a fixed number of decimals, so the same statement always hashes the same.
const fixed = (n: number | null | undefined, d: number) => (n == null || !Number.isFinite(n) ? null : n.toFixed(d));
export const AMOUNT_DP = 9; // SPL tokens have at most 9 decimals
export const PRICE_DP = 12; // small tokens trade far below a cent
export const RATE_DP = 6;
export const FIAT_DP = 2;

export type CanonRow = {
  signature: string;
  mint: string;
  amount: string;
  ts: string;
  usdPrice: string | null;
  priceRoute: string | null;
  pointTs: string | null;
  fiatRate: string | null;
  nbuRate: string | null;
  fiatValue: string | null;
  nbuValue: string | null;
  status: "ok" | "not_priced";
};

export type Canon = {
  version: string;
  wallet: string;
  from: string;
  to: string;
  currency: Currency;
  coverage: { from: string; to: string; count: string } | null;
  incomplete: { market: boolean; nbu: boolean; realisable: boolean; scan: boolean };
  totals: { market: string; nbu: string | null; realisable: string };
  rows: CanonRow[];
};

export function canonRow(r: PayslipRow): CanonRow {
  const priced = r.status === "ok";
  return {
    signature: r.signature,
    mint: r.mint,
    amount: fixed(r.amount, AMOUNT_DP)!,
    ts: String(r.time),
    usdPrice: priced ? fixed(r.price.usd, PRICE_DP) : null,
    priceRoute: priced ? r.price.route ?? null : null,
    pointTs: priced && r.price.pointTs != null ? String(r.price.pointTs) : null,
    fiatRate: priced ? fixed(r.fxMarket?.rate, RATE_DP) : null,
    nbuRate: priced ? fixed(r.fxNbu?.rate, RATE_DP) : null,
    fiatValue: priced ? fixed(r.valueFiatMarket, FIAT_DP) : null,
    nbuValue: priced ? fixed(r.valueFiatNbu, FIAT_DP) : null,
    status: priced ? "ok" : "not_priced",
  };
}

// Excluded rows (spam, dust) are not part of the totals, so they are not part of the signed statement.
export function canonical(p: Payslip): Canon {
  const c = p.scan.coverage;
  return {
    version: VERSION,
    wallet: p.address,
    from: p.from,
    to: p.to,
    currency: p.currency,
    coverage: c ? { from: String(c.from), to: String(c.to), count: String(c.count) } : null,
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

// What the wallet shows before signing. Readable by a person, rebuilt exactly by the verify page.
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
    return ed25519.verify(bs58.decode(signatureB58), new TextEncoder().encode(message), bs58.decode(walletB58));
  } catch {
    return false;
  }
}

// Link payload: everything lives after "#", so the server never receives it.
export type LinkPayload = { c: Canon; sig: string };

const toB64url = (b: Uint8Array) => {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64url = (s: string) => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
};

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

// Returns null when the compressed statement is over MAX_LINK_BYTES.
export async function encodeLink(p: LinkPayload): Promise<{ fragment: string; bytes: number } | { fragment: null; bytes: number }> {
  const raw = new TextEncoder().encode(canonicalJson(p));
  const z = await pipe(raw, new CompressionStream("deflate-raw"));
  if (z.length > MAX_LINK_BYTES) return { fragment: null, bytes: z.length };
  return { fragment: toB64url(z), bytes: z.length };
}

export async function decodeLink(fragment: string): Promise<LinkPayload> {
  const z = fromB64url(fragment.replace(/^#/, ""));
  const raw = await pipe(z, new DecompressionStream("deflate-raw"));
  const p = JSON.parse(new TextDecoder().decode(raw)) as LinkPayload;
  if (!p?.c || p.c.version !== VERSION || !Array.isArray(p.c.rows) || typeof p.sig !== "string") throw new Error("Not a Payslip link");
  return p;
}

// What the server found again for one row. Raw numbers; the comparison formats them.
export type FreshRow = {
  signature: string;
  mint: string;
  found: boolean;
  ts: number | null;
  amount: number | null; // incoming amount of this mint to the wallet in that transaction
  usdPrice: number | null;
  priceRoute: string | null;
  pointTs: number | null;
  fiatRate: number | null;
  nbuRate: number | null;
  error: string | null; // e.g. a price source that could not answer
};

const TOL = 1e-4; // 0.01%
const near = (a: number, b: number, absTol = 0) => Math.abs(a - b) <= Math.max(absTol, TOL * Math.max(Math.abs(a), Math.abs(b)));
// Plain number for people: no trailing zeros.
export const show = (s: string | number | null) => (s == null ? "none" : String(Number(s)));

export type RowCheck = { ok: boolean; reasons: string[]; fiatValue: number | null; nbuValue: number | null };

export function compareRow(link: CanonRow, fresh: FreshRow | undefined): RowCheck {
  const reasons: string[] = [];
  if (!fresh || !fresh.found) return { ok: false, reasons: ["transaction not found on chain"], fiatValue: null, nbuValue: null };
  if (fresh.ts != null && String(fresh.ts) !== link.ts) reasons.push(`time on chain is ${fresh.ts}, link says ${link.ts}`);
  const amt = fixed(fresh.amount ?? 0, AMOUNT_DP)!;
  if (amt !== link.amount) reasons.push(`amount on chain is ${show(amt)}, link says ${show(link.amount)}`);
  let fiatValue: number | null = null;
  let nbuValue: number | null = null;
  if (link.status === "ok") {
    if (fresh.error) reasons.push(fresh.error);
    const cmp = (name: string, linkV: string | null, freshV: number | null, absTol = 0) => {
      if (linkV == null && freshV == null) return;
      if (linkV == null || freshV == null || !near(Number(linkV), freshV, absTol)) reasons.push(`${name} rechecked is ${show(freshV)}, link says ${show(linkV)}`);
    };
    cmp("USD price", link.usdPrice, fresh.usdPrice);
    if ((link.priceRoute ?? null) !== (fresh.priceRoute ?? null)) reasons.push(`price route rechecked is ${fresh.priceRoute ?? "none"}, link says ${link.priceRoute ?? "none"}`);
    cmp("market rate", link.fiatRate, fresh.fiatRate);
    cmp("NBU rate", link.nbuRate, fresh.nbuRate);
    if (fresh.amount != null && fresh.usdPrice != null && fresh.fiatRate != null) fiatValue = fresh.amount * fresh.usdPrice * fresh.fiatRate;
    if (fresh.amount != null && fresh.usdPrice != null && fresh.nbuRate != null) nbuValue = fresh.amount * fresh.usdPrice * fresh.nbuRate;
    cmp("value", link.fiatValue, fiatValue == null ? null : Math.round(fiatValue * 100) / 100, 0.01);
    cmp("NBU value", link.nbuValue, nbuValue == null ? null : Math.round(nbuValue * 100) / 100, 0.01);
  }
  return { ok: reasons.length === 0, reasons, fiatValue, nbuValue };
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

// Every row of a statement against what was found again. A repeated row fails, so a signer cannot
// count one payment twice; a transaction outside the signed period fails too.
export function checkRows(c: Canon, fresh: (FreshRow | undefined)[]): RowCheck[] {
  const dup = new Set(duplicateRows(c.rows));
  const lo = Date.parse(c.from + "T00:00:00Z") / 1000;
  const hi = Date.parse(c.to + "T23:59:59Z") / 1000;
  return c.rows.map((r, i) => {
    const k = compareRow(r, fresh[i]);
    const ts = fresh[i]?.ts ?? Number(r.ts);
    const extra: string[] = [];
    if (dup.has(i)) extra.push("row repeats");
    if (!(ts >= lo && ts <= hi)) extra.push("outside the signed period");
    return extra.length ? { ...k, ok: false, reasons: [...extra, ...k.reasons] } : k;
  });
}

export type TotalsCheck = { ok: boolean; reasons: string[] };

// Totals rebuilt from the rows: the rows in the link must add up, and the rechecked rows must too.
export function compareTotals(c: Canon, checks: RowCheck[]): TotalsCheck {
  const reasons: string[] = [];
  const okRows = c.rows.map((r, i) => [r, checks[i]] as const).filter(([r]) => r.status === "ok");
  const round = (n: number) => Math.round(n * 100) / 100;
  const linkMarket = round(okRows.reduce((s, [r]) => s + Number(r.fiatValue ?? 0), 0));
  const freshMarket = round(okRows.reduce((s, [, k]) => s + (k?.fiatValue ?? 0), 0));
  const slack = 0.005 * okRows.length + 0.01; // each row was rounded to the kopek on its own
  const total = Number(c.totals.market);
  if (!near(linkMarket, total, slack)) reasons.push(`rows in the link add up to ${linkMarket.toFixed(2)}, link total says ${c.totals.market}`);
  if (!near(freshMarket, total, slack)) reasons.push(`rechecked rows add up to ${freshMarket.toFixed(2)}, link total says ${c.totals.market}`);
  if (c.totals.nbu != null) {
    const linkNbu = round(okRows.reduce((s, [r]) => s + Number(r.nbuValue ?? 0), 0));
    const freshNbu = round(okRows.reduce((s, [, k]) => s + (k?.nbuValue ?? 0), 0));
    const t = Number(c.totals.nbu);
    if (!near(linkNbu, t, slack)) reasons.push(`rows in the link add up to ${linkNbu.toFixed(2)} at the NBU rate, link total says ${c.totals.nbu}`);
    if (!near(freshNbu, t, slack)) reasons.push(`rechecked rows add up to ${freshNbu.toFixed(2)} at the NBU rate, link total says ${c.totals.nbu}`);
  }
  return { ok: reasons.length === 0, reasons };
}
