// Incoming payments of a wallet for a period, read from Solana RPC.
// Coverage is fixed by count (newest MAX_TX transactions of the period), not by time,
// so the same request always covers the same transactions.
import { ACCOUNT_SLICE, orderTokenAccounts, parseTokenAccounts, type TokenAccountInfo } from "./accounts";
import { Budget, BudgetError } from "./budget";
import { cachedJson, cachedRpcBatch, FOREVER, maskKey, snapshotGet, snapshotSet, TooLargeError } from "./http";
import { incomingFromTx, type ParsedTx } from "./incomeRule";
import { invoiceNumbers, invoicesByMemo, invoiceRef, invoiceStatus, paidForInvoice, USDC_DP, USDC_MINT, type InvoiceStatus } from "./invoice";
import { ClientBusy, JobsBusy, runWorkers, startOrJoin } from "./jobs";
import type { IncomingTransfer } from "./types";

export { incomingFromTx, SOL_MINT } from "./incomeRule";

const MAINNET_BETA = "https://api.mainnet-beta.solana.com";
// Helius, when HELIUS_API_KEY is set: one fast archival source for history and transactions. The
// URL carries the key, so it is built here and never logged (lib/http masks api-key everywhere).
const HELIUS = () => (process.env.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}` : null);
const RPC = () => process.env.SOLANA_RPC || HELIUS() || "https://solana-rpc.publicnode.com";
// publicnode blocks getTokenAccountsByOwner, so that one call can go to a second endpoint.
const RPC_ACCOUNTS = () => process.env.SOLANA_RPC_ACCOUNTS || MAINNET_BETA;
// publicnode keeps only about two days of signatures and transactions. The public mainnet-beta
// endpoint keeps the full history, so signature lists and older transactions come from it.
const RPC_HISTORY = () => process.env.SOLANA_RPC_HISTORY || HELIUS() || MAINNET_BETA;
const RPC_TX = () => process.env.SOLANA_RPC_TX || HELIUS() || MAINNET_BETA;
// The end of history is trusted only from an archival source (mainnet-beta and Helius keep it all).
const HISTORY_ARCHIVAL = () =>
  process.env.SOLANA_RPC_HISTORY_ARCHIVAL
    ? process.env.SOLANA_RPC_HISTORY_ARCHIVAL === "1"
    : RPC_HISTORY() === MAINNET_BETA || RPC_HISTORY() === HELIUS();
// 1000 per page: busy wallets have many failed transactions, and pages of 100 ran out before
// MAX_TX good ones (3 pages gave 191 of 300 on a bot wallet). The cap stays MAX_TX either way.
export const PAGE_SIZE = 1000;
export const MAX_PAGES = 3; // per address
export const MAX_TX = 300;
const LIST_PARALLEL = 8; // addresses listed at once
export const MAX_TOTAL_PAGES = 40; // signature pages per statement, wallet and token accounts together
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const ACCOUNT_LOOKUPS = TOKEN_PROGRAMS.length * 2; // two programs, primary RPC plus fallback

type SigInfo = { signature: string; blockTime: number | null; err: unknown };
type TokenAccounts = { value: Parameters<typeof parseTokenAccounts>[0] };

// The RPC answered with an error object: deterministic, retrying gives the same answer.
export class RpcError extends Error {}

async function rpc<T>(method: string, params: unknown[], ttlMs: number, budget: Budget, url = RPC()): Promise<T> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const j = await cachedJson<{ result?: T; error?: { code?: number } }>(url, { ttlMs, body, budget });
  if (j.error) throw new RpcError(`RPC ${method} error ${j.error.code ?? ""}`);
  return j.result as T;
}

// For a past period: signatures newer than its end are skipped first, 1000 per call, without
// counting towards MAX_TX, so coverage starts at the end of the period, not today. Only the
// wallet and its first REWIND_ADDRESSES - 1 token accounts are skipped this way, and the
// REWIND_TOTAL pages are shared by all of them in address order (see coveredSignatures).
// Returns the cursor (the last newer signature) and the pages it took, or reached=false.
export const REWIND_PAGE = 1000;
export const REWIND_TOTAL = 50; // pages per statement, all addresses together (50 000 signatures)
export const REWIND_ADDRESSES = 6; // the wallet and its first 5 token accounts
async function rewind(addr: string, toTs: number, budget: Budget, maxPages: number, start?: string): Promise<{ before?: string; pages: number; reached: boolean }> {
  let before = start;
  for (let i = 0; i < maxPages; i++) {
    const page = await rpc<SigInfo[]>("getSignaturesForAddress", [addr, { limit: REWIND_PAGE, ...(before ? { before } : {}) }], 10 * 60_000, budget, RPC_HISTORY());
    let k = -1;
    while (k + 1 < page.length && (page[k + 1].blockTime == null || page[k + 1].blockTime! > toTs)) k++;
    if (k >= 0) before = page[k].signature;
    if (k < page.length - 1 || !page.length) return { before, pages: i + 1, reached: true };
  }
  return { before, pages: maxPages, reached: false };
}

// Pages of signatures of one address, newest first, fetched until the answer is known
// (an empty page, a signature older than the period, MAX_TX collected) or maxPages.
// Which of these pages count is decided later by replay(), in a fixed address order.
async function pagesOf(addr: string, fromTs: number, toTs: number, budget: Budget, maxPages: number, start?: string): Promise<{ pages: SigInfo[][]; unreached: boolean }> {
  const pages: SigInfo[][] = [];
  let before = start;
  let inPeriod = 0;
  while (pages.length < maxPages && inPeriod < MAX_TX) {
    const page = await rpc<SigInfo[]>(
      "getSignaturesForAddress",
      [addr, { limit: PAGE_SIZE, ...(before ? { before } : {}) }],
      10 * 60_000, // as long as the frozen list lives; a shorter life made long listings start over
      budget,
      RPC_HISTORY(),
    );
    pages.push(page);
    if (!page.length) break;
    if (page.some((s) => s.blockTime != null && s.blockTime < fromTs)) break;
    inPeriod += page.filter((s) => s.blockTime != null && s.blockTime <= toTs && !s.err).length;
    before = page[page.length - 1].signature;
  }
  return { pages, unreached: false };
}

// Signatures of one address inside the period from its first `allowed` pages. Pure.
// complete = every signature of the period is seen: either one older than the period start was reached,
// MAX_TX were collected, or an archival source returned an empty page after the last one.
// oldestSeen tells how far back the source went when it is not complete. used = pages counted.
// atMax = stopped at MAX_TX, so older transactions of the period may exist. undated = signatures
// seen without a block time (they cannot be placed in the period).
export function replay(pages: SigInfo[][], allowed: number, fromTs: number, toTs: number, archival: boolean) {
  const sigs: SigInfo[] = [];
  let oldestSeen: number | null = null;
  let undated = 0;
  for (let p = 0; ; p++) {
    if (sigs.length >= MAX_TX) return { sigs, complete: true, oldestSeen, used: p, atMax: true, undated, sourceEnd: false };
    if (p >= allowed || p >= pages.length) return { sigs, complete: false, oldestSeen, used: p, atMax: false, undated, sourceEnd: false };
    const page = pages[p];
    // A short or empty page does not mean history ended: some RPCs prune old signatures.
    // sourceEnd: the source has nothing older; it returned every transaction it has at or after oldestSeen.
    if (!page.length) return { sigs, complete: archival, oldestSeen, used: p + 1, atMax: false, undated, sourceEnd: true };
    for (const s of page) {
      if (!s.blockTime) {
        undated++;
        continue;
      }
      oldestSeen = s.blockTime;
      if (s.blockTime < fromTs) return { sigs, complete: true, oldestSeen, used: p + 1, atMax: false, undated, sourceEnd: false };
      if (s.blockTime <= toTs && !s.err) sigs.push(s);
    }
  }
}

const ddmm = (ts: number) => {
  const d = new Date(ts * 1000);
  return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

// narrow: the statement was cut by our own limits (transaction or page cap), so a shorter period helps.
// listedFrom: every transaction of the period at or after this time is in `sigs` (null: there is a
// hole that no time bounds, e.g. token accounts that could not be listed). When a listing stops at
// block time t, other transactions of that same second may be unseen, so every transaction at t
// and older is dropped and listedFrom is t + 1: the statement covers exactly what it promises.
type Snapshot = { sigs: { signature: string; blockTime: number }[]; truncated: boolean; reasons: string[]; takenAt: number; listedFrom: number | null; narrow: boolean; unreached: boolean };

// Lists the covered transactions once and freezes the list (10 min for a period that ends now).
export async function coveredSignatures(wallet: string, fromTs: number, toTs: number, budget: Budget): Promise<Snapshot> {
  const name = `scan:v8:${maskKey(RPC_HISTORY())}:${wallet}:${fromTs}:${toTs}`;
  const live = toTs * 1000 > Date.now() - 3600_000;
  const snap = await snapshotGet<Snapshot>(name, live ? 10 * 60_000 : FOREVER);
  if (snap) return snap;

  const reasons: string[] = [];
  let truncated = false;
  let hole = false; // something is missing that no time bounds
  let boundary: number | null = null; // latest block time at which our own limits stopped a listing
  let sourceFrom: number | null = null; // latest start of history among pruned sources (inclusive)
  const bound = (t: number | null) => {
    if (t && t > 0) boundary = Math.max(boundary ?? 0, t);
    else hole = true;
  };
  const accounts: TokenAccountInfo[] = [];
  const lookups = budget.child(ACCOUNT_LOOKUPS * 6, 60_000); // 4 lookups, each with up to 6 tries
  for (const programId of TOKEN_PROGRAMS) {
    let r: TokenAccounts | null = null;
    let lastErr: unknown = null;
    for (const url of [RPC(), RPC_ACCOUNTS()]) {
      try {
        r = await rpc<TokenAccounts>("getTokenAccountsByOwner", [wallet, { programId }, { encoding: "base64", dataSlice: ACCOUNT_SLICE }], 10 * 60_000, lookups, url);
        break;
      } catch (e) {
        if (e instanceof BudgetError && e.kind === "aborted") throw e; // the caller left
        lastErr = e;
        if (e instanceof TooLargeError) break; // the other source would send as much
      }
    }
    if (r) accounts.push(...parseTokenAccounts(r.value));
    else {
      // Any failure here gives an honest partial statement (the wallet's own transfers), never an error.
      truncated = true;
      bound(null);
      const why = lastErr instanceof TooLargeError ? "Too many token accounts to list" : "Token accounts could not be listed";
      if (!reasons.some((x) => x.startsWith(why))) reasons.push(`${why}: only payments straight to the wallet are included`);
    }
  }
  // Wallet first, then stablecoin and larger accounts; the page cap cuts the tail.
  const addrs = [wallet, ...orderTokenAccounts(accounts).map((a) => a.pubkey)];
  let pagesUsed = 0;
  let capped = false; // the page cap, not the data, ended the listing
  const bySig = new Map<string, SigInfo>();
  let skipped = 0;
  let unreached = 0; // addresses whose newer signatures could not all be skipped
  // A past period: skip newer signatures for the wallet and its first token accounts. The shared
  // page budget is taken before each fetch: one page per address in parallel, then the rest one
  // address at a time in address order, so no more than REWIND_TOTAL pages are ever fetched and
  // the result never depends on who answers first. Pages spent on an address that does not get
  // through come from that budget alone, and that address is not listed: its part of the period is unknown.
  const cursors = new Map<string, string | undefined>();
  const blocked = new Set<string>();
  if (toTs < Date.now() / 1000 - 300) {
    const targets = addrs.slice(0, Math.min(REWIND_ADDRESSES, REWIND_TOTAL));
    let left = REWIND_TOTAL - targets.length; // the first page of each, taken before it is fetched
    const failed = (a: string, e: unknown) => {
      if (!(e instanceof RpcError) || a === wallet) throw e;
      blocked.add(a);
      skipped++;
    };
    const rs = await Promise.allSettled(targets.map((a) => rewind(a, toTs, budget, 1)));
    for (let j = 0; j < targets.length; j++) {
      const a = targets[j];
      const r = rs[j];
      if (r.status === "rejected") {
        failed(a, r.reason);
        continue;
      }
      const st = { ...r.value };
      if (!st.reached && left > 0) {
        let more;
        try {
          more = await rewind(a, toTs, budget, left, st.before);
        } catch (e) {
          left = 0; // the call that failed may have been counted by the RPC: stop skipping
          failed(a, e);
          continue;
        }
        left -= more.pages;
        st.pages += more.pages;
        st.before = more.before ?? st.before;
        st.reached = more.reached;
      }
      if (st.reached) cursors.set(a, st.before);
      else {
        blocked.add(a); // its pages came from the skip budget, not from MAX_TOTAL_PAGES
        unreached++;
      }
    }
    if (blocked.size) {
      truncated = true;
      bound(null);
    }
  }
  let historyFrom: number | null = null; // latest start of history among non-archival sources that ended
  let pageCap = false; // a listing stopped at its page limit
  let txCap = false; // MAX_TX transactions reached
  // Addresses are fetched LIST_PARALLEL at a time (a mainnet-beta page takes about 6 s), but the
  // MAX_TOTAL_PAGES pages are handed out in address order, as if read one by one: who answers
  // first never changes which pages count, so the same wallet always gives the same coverage.
  let i = 0;
  while (i < addrs.length) {
    const left = MAX_TOTAL_PAGES - pagesUsed;
    if (left <= 0) {
      // Token accounts left unread. Blocked ones already have their own cause.
      if (addrs.slice(i).some((a) => !blocked.has(a))) {
        truncated = true;
        capped = true;
        bound(null);
      }
      break;
    }
    const batch = addrs.slice(i, i + Math.min(LIST_PARALLEL, left));
    i += batch.length;
    const maxPages = Math.min(MAX_PAGES, left);
    const results = await Promise.allSettled(
      batch.map((a) => (blocked.has(a) ? Promise.resolve({ pages: [], unreached: true }) : pagesOf(a, fromTs, toTs, budget, maxPages, cursors.get(a)))),
    );
    results.forEach((r, j) => {
      if (r.status === "rejected") {
        if (!(r.reason instanceof RpcError) || batch[j] === wallet) throw r.reason;
        skipped++;
        truncated = true;
        bound(null);
        return;
      }
      if (r.value.unreached) return; // counted when the newer signatures were skipped
      const allowed = Math.min(MAX_PAGES, MAX_TOTAL_PAGES - pagesUsed);
      const { sigs, complete, oldestSeen, used, atMax, undated, sourceEnd } = replay(r.value.pages, allowed, fromTs, toTs, HISTORY_ARCHIVAL());
      pagesUsed += used;
      if (undated) bound(null);
      if (!complete && sourceEnd) {
        if (oldestSeen && oldestSeen > 0) sourceFrom = Math.max(sourceFrom ?? 0, oldestSeen);
        else if (sigs.length) hole = true;
      } else if (!complete || atMax) bound(oldestSeen);
      if (atMax) txCap = true;
      if (!complete) {
        truncated = true;
        if (allowed < MAX_PAGES && used >= allowed && batch[j] !== wallet) capped = true;
        else if (!sourceEnd) pageCap = true;
        // Only a source that keeps part of history, answering an empty page, means history is missing.
        if (sourceEnd && oldestSeen != null && oldestSeen > fromTs) historyFrom = Math.max(historyFrom ?? 0, oldestSeen);
      }
      for (const s of sigs) bySig.set(s.signature, s);
    });
  }
  if (historyFrom != null) reasons.push(`History before ${ddmm(historyFrom)} is not available from this data source`);
  if (unreached) reasons.push(`More than ${(REWIND_TOTAL * REWIND_PAGE).toLocaleString("en-US")} newer transactions on ${unreached === 1 ? "one address" : `${unreached} addresses`}: this period could not be reached`);
  if (skipped) reasons.push(`${skipped} token ${skipped === 1 ? "account" : "accounts"} could not be read`);
  if (capped) reasons.push("Too many token accounts to read in one statement");
  const sorted = [...bySig.values()].sort((x, y) => (y.blockTime ?? 0) - (x.blockTime ?? 0) || (x.signature < y.signature ? -1 : 1));
  if (sorted.length > MAX_TX) {
    sorted.length = MAX_TX;
    truncated = true;
    txCap = true;
    bound(sorted[MAX_TX - 1].blockTime);
  }
  // The real cause first: our own limits, then what the data source could not give.
  if (txCap) reasons.unshift(`The period has more than ${MAX_TX} transactions: the statement reads the newest ${MAX_TX}`);
  else if (pageCap) reasons.unshift("The list of transactions was read up to its page limit: older ones in the period are not covered");
  let listedFrom: number | null = hole ? null : Math.max(fromTs, sourceFrom ?? 0);
  let kept = sorted;
  if (!hole && boundary != null) {
    kept = sorted.filter((s) => (s.blockTime ?? 0) > boundary!);
    listedFrom = Math.max(listedFrom!, boundary + 1);
    truncated = true; // older transactions of the period exist and are not listed
  }
  const out: Snapshot = { sigs: kept.map((s) => ({ signature: s.signature, blockTime: s.blockTime ?? 0 })), truncated, reasons, takenAt: Math.floor(Date.now() / 1000), listedFrom, narrow: txCap || pageCap, unreached: unreached > 0 };
  await snapshotSet(name, out);
  return out;
}

// One transaction, fast RPC first, then the archival one. Used by the recheck of a signed statement.
export async function readTransaction(signature: string, budget: Budget): Promise<ParsedTx | null> {
  const params = [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "finalized" }];
  let tx = await rpc<ParsedTx | null>("getTransaction", params, FOREVER, budget);
  if (!tx && RPC_TX() !== RPC()) tx = await rpc<ParsedTx | null>("getTransaction", params, FOREVER, budget, RPC_TX());
  return tx;
}

// Payment status of invoice n. Anyone can send junk transactions that mention a reference, so
// the reference alone is not read through: its signatures are listed (no transaction reads), the
// recipient's USDC accounts are listed back to the oldest of them, and only transactions in both
// lists are read. Junk can also put the recipient's USDC account in as a read-only key, so reads go
// newest first in waves and stop once the invoice is paid; a read that pays nothing for invoice n
// counts against a separate, larger cap (`junkReads`), so junk cannot push an older real payment
// out of the 50 useful reads. When a limit stops the search, the answer says "not checked fully".
export const INVOICE_LIMITS = { page: 1000, refPages: 10, accountPages: 10, reads: 50, junkReads: 300, wave: 25 };
type Limits = typeof INVOICE_LIMITS;

async function signaturePages(addr: string, budget: Budget, lim: Limits, maxPages: number, stopBefore?: number) {
  const sigs: SigInfo[] = [];
  let before: string | undefined;
  for (let p = 0; p < maxPages; p++) {
    let page: SigInfo[];
    try {
      page = await rpc<SigInfo[]>("getSignaturesForAddress", [addr, { limit: lim.page, ...(before ? { before } : {}) }], 30_000, budget, RPC_HISTORY());
    } catch (e) {
      if (outOfBudget(e)) return { sigs, complete: false }; // keep what was listed
      throw e;
    }
    if (!page.length) return { sigs, complete: HISTORY_ARCHIVAL() };
    sigs.push(...page);
    if (stopBefore != null && page.some((s) => s.blockTime && s.blockTime < stopBefore)) return { sigs, complete: true };
    before = page[page.length - 1].signature;
  }
  return { sigs, complete: false };
}

const outOfBudget = (e: unknown) => e instanceof BudgetError && e.kind !== "aborted";

async function usdcAccountsOf(owner: string, budget: Budget): Promise<string[] | null> {
  for (const url of [RPC(), RPC_ACCOUNTS()]) {
    try {
      const r = await rpc<TokenAccounts>("getTokenAccountsByOwner", [owner, { mint: USDC_MINT }, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }], 60_000, budget, url);
      return r.value.map((v) => v.pubkey);
    } catch (e) {
      if (outOfBudget(e) || e instanceof TooLargeError) return null;
      if (!(e instanceof RpcError)) throw e;
    }
  }
  return null;
}

// A wallet may drop the reference and keep the amount (lib/invoice, taggedAmount). Unless the
// reference already shows the invoice paid in full, the newest USDC transactions of the recipient
// are read too, at most `reads` of them, and a payment of exactly the amount asked counts.
// `complete` is false when the accounts could not be listed or hold more transactions than were read.
export const MEMO_NOTE = "Found by the memo on the payment: the payer's wallet dropped the invoice key. The statement still labels this payment with the invoice.";
export const AMOUNT_NOTE = "Found by the exact amount asked: the payer's wallet dropped the invoice key and the memo. Your signed statement lists this payment without the invoice label and notes that its last digits match.";
export const capNote = (n: number) => `only the newest ${n} USDC payments were looked at for a payment without the reference key`;
async function newestUsdcTxs(recipient: string, budget: Budget, lim: Limits): Promise<{ txs: ParsedTx[]; complete: boolean; capped: boolean }> {
  const accounts = await usdcAccountsOf(recipient, budget);
  if (accounts == null) return { txs: [], complete: false, capped: false };
  let complete = true;
  let capped = false; // a full page: older payments exist and were not looked at
  const sigs = new Map<string, number>();
  for (const a of accounts) {
    const hist = await signaturePages(a, budget, { ...lim, page: lim.reads }, 1);
    if (hist.sigs.length >= lim.reads) capped = true;
    else if (!hist.complete && hist.sigs.length === 0) complete = false;
    for (const s of hist.sigs) if (!s.err) sigs.set(s.signature, s.blockTime ?? 0);
  }
  const all = [...sigs.keys()].sort((x, y) => (sigs.get(y) ?? 0) - (sigs.get(x) ?? 0));
  if (all.length > lim.reads) capped = true;
  const newest = all.slice(0, lim.reads);
  const txs: ParsedTx[] = [];
  for (let i = 0; i < newest.length; i += lim.wave) {
    const got = await Promise.all(
      newest.slice(i, i + lim.wave).map((sig) =>
        readTransaction(sig, budget).catch((e) => {
          if (!outOfBudget(e) && !(e instanceof RpcError)) throw e;
          complete = false;
          return null;
        }),
      ),
    );
    for (const tx of got) if (tx) txs.push(tx);
  }
  return { txs, complete, capped };
}

async function withAmountSearch(byRef: ParsedTx[], recipient: string, n: number, expected: number, budget: Budget, lim: Limits, complete: boolean, notes: string[]): Promise<InvoiceStatus> {
  const first = invoiceStatus(byRef, recipient, n, expected, complete, notes);
  if (first.status === "paid") return first;
  const more = await newestUsdcTxs(recipient, budget, lim);
  const known = new Set(byRef.map((t) => t.transaction.signatures[0]));
  const extra = more.txs.filter((t) => !known.has(t.transaction.signatures[0]) && paidForInvoice(t, recipient, n, expected) > 0);
  // A capped window is not a full check: junk sent after the payment could push it out of view.
  const r = invoiceStatus([...byRef, ...extra], recipient, n, expected, complete && more.complete && (!more.capped || first.status !== "none"), notes);
  if (extra.length && r.status !== "none") r.notes.unshift(extra.some((t) => invoicesByMemo(t, recipient).includes(n)) ? MEMO_NOTE : AMOUNT_NOTE);
  if (more.capped && r.status !== "paid") r.notes.push(capNote(lim.reads));
  return r;
}

export async function checkInvoice(recipient: string, n: number, expected: number, budget: Budget, lim: Limits = INVOICE_LIMITS): Promise<InvoiceStatus> {
  let complete = true;
  const ref = await signaturePages(invoiceRef(recipient, n), budget, lim, lim.refPages);
  if (!ref.complete) complete = false;
  const refSigs = new Map(ref.sigs.filter((s) => !s.err).map((s) => [s.signature, s.blockTime ?? 0]));
  if (!refSigs.size) return withAmountSearch([], recipient, n, expected, budget, lim, complete, []);
  const times = [...refSigs.values()];
  const oldest = times.every((t) => t > 0) ? Math.min(...times) : undefined;
  const accounts = await usdcAccountsOf(recipient, budget);
  let candidates: string[];
  if (accounts == null) {
    complete = false; // the USDC accounts could not be listed: read the reference's own list instead
    candidates = [...refSigs.keys()];
  } else {
    const inBoth = new Set<string>();
    for (const a of accounts) {
      const hist = await signaturePages(a, budget, lim, lim.accountPages, oldest);
      if (!hist.complete) complete = false;
      for (const s of hist.sigs) if (!s.err && refSigs.has(s.signature)) inBoth.add(s.signature);
    }
    candidates = [...inBoth];
  }
  candidates.sort((x, y) => (refSigs.get(y) ?? 0) - (refSigs.get(x) ?? 0));
  const txs: ParsedTx[] = [];
  const notes: string[] = [];
  let paying = 0;
  let junk = 0;
  let next = 0;
  const wanted = Math.round(expected * 10 ** USDC_DP);
  const paidUnits = () => txs.reduce((s, t) => s + Math.round(paidForInvoice(t, recipient, n) * 10 ** USDC_DP), 0);
  while (next < candidates.length) {
    if (paying >= lim.reads || junk >= lim.junkReads) {
      complete = false;
      if (junk >= lim.junkReads) notes.push(`${junk} transactions mention this invoice and pay nothing for it: older ones were not looked at`);
      break;
    }
    const wave = candidates.slice(next, next + Math.min(lim.wave, lim.reads - paying, lim.junkReads - junk));
    next += wave.length;
    const got = await Promise.all(
      wave.map((sig) =>
        readTransaction(sig, budget).catch((e) => {
          if (!outOfBudget(e) && !(e instanceof RpcError)) throw e;
          complete = false;
          return null;
        }),
      ),
    );
    for (const tx of got) {
      if (!tx) continue;
      txs.push(tx);
      if (paidForInvoice(tx, recipient, n) > 0) paying++;
      else junk++;
    }
    if (paidUnits() >= wanted) break; // paid in full: older transactions cannot change that
  }
  return withAmountSearch(txs, recipient, n, expected, budget, lim, complete, notes);
}

export type ScanProgress = { transactionsRead: number | null; transactionsTotal: number | null };

type ReadResult = { out: IncomingTransfer[]; unreadable: number; unreadTimes: number[] };
export const TX_WORKERS = 16; // mainnet-beta concurrency is capped adaptively in lib/http
export const TX_BATCH = 10; // getTransaction per Helius request
const BATCH_WORKERS = 4;
const JOB_DEADLINE_MS = 10 * 60_000;

// Who a background reader belongs to: the client IP and its statement (address, period, currency).
export type JobOwner = { client: string; statement: string };

// One background reader per client and statement, on one frozen transaction list (lib/jobs). It outlives the HTTP
// request: the request waits up to its own deadline, the next poll joins the same job.
// Signatures with an error and duplicates were already dropped when the list was frozen.
function readTransactions(owner: JobOwner, key: string, wallet: string, snap: Snapshot) {
  return startOrJoin<ReadResult>(owner.client, owner.statement, key, async (signal, progress) => {
    const budget = new Budget(MAX_TX * 2 * 6, JOB_DEADLINE_MS, signal); // primary + archival, with retries
    progress.read = 0;
    progress.total = snap.sigs.length;
    const out: IncomingTransfer[] = [];
    let unreadable = 0;
    const unreadTimes: number[] = [];
    const collect = (tx: ParsedTx | null, s: { blockTime: number }) => {
      if (tx) {
        for (const t of incomingFromTx(tx, wallet)) {
          const refs = t.mint === USDC_MINT ? invoiceNumbers(tx, wallet) : [];
          out.push({ ...t, invoice: refs.length === 1 ? refs[0] : null, ...(refs.length > 1 ? { invoiceRefs: refs } : {}) });
        }
      } else {
        unreadable++;
        unreadTimes.push(s.blockTime);
      }
      progress.read++;
    };
    const txParams = (signature: string) => [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "finalized" }];
    const ttlOf = (s: { blockTime: number }) => (s.blockTime > Date.now() / 1000 - 300 ? 60_000 : FOREVER); // a fresh one may not be final yet
    if (process.env.HELIUS_BATCH === "1" && RPC() === HELIUS() && RPC_TX() === RPC()) {
      // Helius takes getTransaction in batches of 10 per request. Off by default: measured on
      // 04.12 on the free plan, a statement of 276 transactions got 456 answers 429 out of 484
      // batch requests, so single calls with the adaptive rate are faster.
      const chunks: (typeof snap.sigs)[] = [];
      for (let i = 0; i < snap.sigs.length; i += TX_BATCH) chunks.push(snap.sigs.slice(i, i + TX_BATCH));
      await runWorkers(chunks, BATCH_WORKERS, signal, async (chunk, workerSignal) => {
        const b = new Budget(chunk.length * 6, JOB_DEADLINE_MS, workerSignal, budget);
        const answers = await cachedRpcBatch<ParsedTx | null>(RPC(), "getTransaction", chunk.map((s) => ({ params: txParams(s.signature), ttlMs: ttlOf(s) })), b);
        chunk.forEach((s, k) => collect(answers[k].error ? null : answers[k].result ?? null, s));
      });
    } else {
      await runWorkers(snap.sigs, TX_WORKERS, signal, async (s, workerSignal) => {
        // The shared worker signal stops every worker on the first fatal error.
        const b = new Budget(12, JOB_DEADLINE_MS, workerSignal, budget);
        let tx: ParsedTx | null = null;
        try {
          const ttl = ttlOf(s);
          // Fast RPC first; it keeps only recent transactions, older ones come from the archival RPC.
          tx = await rpc<ParsedTx | null>("getTransaction", txParams(s.signature), ttl, b);
          if (!tx && RPC_TX() !== RPC()) tx = await rpc<ParsedTx | null>("getTransaction", txParams(s.signature), ttl, b, RPC_TX());
        } catch (e) {
          if (!(e instanceof RpcError)) throw e;
        }
        collect(tx, s);
      });
    }
    return { out, unreadable, unreadTimes };
  });
}

// Throws BudgetError or a transient HttpError when the scan cannot finish now: the caller answers "retry".
// `progress` is filled as the scan goes, so a "retry" answer can say how far it got.
export async function fetchIncoming(wallet: string, fromTs: number, toTs: number, budget: Budget, progress?: ScanProgress, owner?: JobOwner) {
  const snap = await coveredSignatures(wallet, fromTs, toTs, budget);
  const key = `${wallet}:${fromTs}:${toTs}:${snap.takenAt}`;
  let job;
  try {
    // Joining refreshes the job's "last polled" time.
    job = readTransactions(owner ?? { client: "local", statement: `${wallet}:${fromTs}:${toTs}` }, key, wallet, snap);
  } catch (e) {
    // Busy: the caller answers "retry". The route normally stops these before they get here.
    if (e instanceof JobsBusy || e instanceof ClientBusy) throw new BudgetError("calls");
    throw e;
  }
  const tick = () => {
    if (progress) {
      progress.transactionsRead = job.progress.read ?? 0;
      progress.transactionsTotal = job.progress.total ?? snap.sigs.length;
    }
  };
  tick();
  const timer = setInterval(tick, 250);
  let res: ReadResult;
  let stop: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    res = await Promise.race([
      // A job cancelled (unpolled, or replaced after its list expired): this request just answers "retry".
      job.done.catch((e) => {
        throw job.ctrl.signal.aborted ? new BudgetError("deadline") : e;
      }),
      new Promise<never>((_, reject) => {
        stop = setTimeout(() => reject(new BudgetError("deadline")), Math.max(0, budget.remainingMs()));
        onAbort = () => reject(new BudgetError("aborted"));
        budget.signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearInterval(timer);
    clearTimeout(stop);
    if (onAbort) budget.signal?.removeEventListener("abort", onAbort);
    tick();
  }
  const reasons = [...snap.reasons];
  let truncated = snap.truncated;
  if (res.unreadable) {
    truncated = true;
    reasons.push(`${res.unreadable} ${res.unreadable === 1 ? "transaction" : "transactions"} could not be read from the RPC`);
  }
  const out = [...res.out].sort((a, b) => a.time - b.time || (a.signature < b.signature ? -1 : 1) || (a.mint < b.mint ? -1 : 1));
  const times = snap.sigs.map((s) => s.blockTime);
  // "As of" only when the period ends today (UTC): older periods are final.
  const endsToday = new Date(toTs * 1000).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10);
  return {
    transfers: out,
    signaturesScanned: snap.sigs.length,
    narrow: snap.narrow, // a shorter period would cover more
    unreached: snap.unreached, // newer transactions kept an address from reaching the period
    sigTimes: times, // block time of every listed transaction, for checking a cut statement
    listedFrom: snap.listedFrom, // every transaction at or after this time was listed (null: unknown)
    unreadTimes: res.unreadTimes, // block times of listed transactions that could not be read
    truncated,
    reasons,
    asOf: endsToday ? snap.takenAt : null, // the list was frozen at this moment
    coverage: times.length ? { from: Math.min(...times), to: Math.max(...times), count: times.length } : null,
  };
}
