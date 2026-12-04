// Incoming payments of a wallet for a period, read from Solana RPC.
// Coverage is fixed by count (newest MAX_TX transactions of the period), not by time,
// so the same request always covers the same transactions.
import { orderTokenAccounts, parseTokenAccounts, type TokenAccountInfo } from "./accounts";
import { Budget } from "./budget";
import { cachedJson, FOREVER, snapshotGet, snapshotSet } from "./http";
import { incomingFromTx, type ParsedTx } from "./incomeRule";
import type { IncomingTransfer } from "./types";

export { incomingFromTx, SOL_MINT } from "./incomeRule";

const MAINNET_BETA = "https://api.mainnet-beta.solana.com";
const RPC = () => process.env.SOLANA_RPC || "https://solana-rpc.publicnode.com";
// publicnode blocks getTokenAccountsByOwner, so that one call can go to a second endpoint.
const RPC_ACCOUNTS = () => process.env.SOLANA_RPC_ACCOUNTS || MAINNET_BETA;
// publicnode keeps only about two days of signatures and transactions. The public mainnet-beta
// endpoint keeps the full history, so signature lists and older transactions come from it.
const RPC_HISTORY = () => process.env.SOLANA_RPC_HISTORY || MAINNET_BETA;
const RPC_TX = () => process.env.SOLANA_RPC_TX || MAINNET_BETA;
// The end of history is trusted only from an archival source.
const HISTORY_ARCHIVAL = () =>
  process.env.SOLANA_RPC_HISTORY_ARCHIVAL ? process.env.SOLANA_RPC_HISTORY_ARCHIVAL === "1" : RPC_HISTORY() === MAINNET_BETA;
export const PAGE_SIZE = 100;
export const MAX_PAGES = 3; // per address
export const MAX_TX = 300;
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

// Signatures of one address inside the period, newest first. Stops at MAX_TX: older ones cannot be in the newest MAX_TX overall.
// complete = every signature of the period is seen: either one older than the period start was reached,
// MAX_TX were collected, or an archival source returned an empty page after the last one.
// oldestSeen tells how far back the source went when it is not complete.
async function signaturesOf(addr: string, fromTs: number, toTs: number, budget: Budget, pages: { n: number }) {
  const sigs: SigInfo[] = [];
  let before: string | undefined;
  let oldestSeen: number | null = null;
  for (let p = 0; ; p++) {
    if (sigs.length >= MAX_TX) return { sigs, complete: true, oldestSeen };
    if (p >= MAX_PAGES || pages.n >= MAX_TOTAL_PAGES) return { sigs, complete: false, oldestSeen };
    pages.n++;
    const page = await rpc<SigInfo[]>(
      "getSignaturesForAddress",
      [addr, { limit: PAGE_SIZE, ...(before ? { before } : {}) }],
      before ? 10 * 60_000 : 60_000,
      budget,
      RPC_HISTORY(),
    );
    // A short or empty page is not proof that history ended: some RPCs prune old signatures.
    if (!page.length) return { sigs, complete: HISTORY_ARCHIVAL(), oldestSeen };
    for (const s of page) {
      if (s.blockTime == null) continue;
      oldestSeen = s.blockTime;
      if (s.blockTime < fromTs) return { sigs, complete: true, oldestSeen };
      if (s.blockTime <= toTs && !s.err) sigs.push(s);
    }
    before = page[page.length - 1].signature;
  }
}

const ddmm = (ts: number) => {
  const d = new Date(ts * 1000);
  return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

type Snapshot = { sigs: { signature: string; blockTime: number }[]; truncated: boolean; reasons: string[] };

// Lists the covered transactions once and freezes the list (10 min for a period that ends now).
async function coveredSignatures(wallet: string, fromTs: number, toTs: number, budget: Budget): Promise<Snapshot> {
  const name = `scan:v2:${RPC_HISTORY()}:${wallet}:${fromTs}:${toTs}`;
  const live = toTs * 1000 > Date.now() - 3600_000;
  const snap = await snapshotGet<Snapshot>(name, live ? 10 * 60_000 : FOREVER);
  if (snap) return snap;

  const reasons: string[] = [];
  let truncated = false;
  const accounts: TokenAccountInfo[] = [];
  const lookups = budget.child(ACCOUNT_LOOKUPS * 6, 60_000); // 4 lookups, each with up to 6 tries
  for (const programId of TOKEN_PROGRAMS) {
    let r: TokenAccounts | null = null;
    let lastErr: unknown = null;
    for (const url of [RPC(), RPC_ACCOUNTS()]) {
      try {
        r = await rpc<TokenAccounts>("getTokenAccountsByOwner", [wallet, { programId }, { encoding: "jsonParsed" }], 10 * 60_000, lookups, url);
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (r) accounts.push(...parseTokenAccounts(r.value));
    else if (lastErr instanceof RpcError) {
      truncated = true;
      reasons.push("Token accounts could not be listed, only direct transfers to the wallet are included");
    } else throw lastErr; // transient: the statement is retried
  }
  // Wallet first, then stablecoin and larger accounts; the page cap cuts the tail.
  const addrs = [wallet, ...orderTokenAccounts(accounts).map((a) => a.pubkey)];
  const pages = { n: 0 };
  const bySig = new Map<string, SigInfo>();
  let skipped = 0;
  let historyFrom: number | null = null; // latest "history starts here" among incomplete addresses
  for (const a of addrs) {
    try {
      const { sigs, complete, oldestSeen } = await signaturesOf(a, fromTs, toTs, budget, pages);
      if (!complete) {
        truncated = true;
        if (oldestSeen != null && oldestSeen > fromTs) historyFrom = Math.max(historyFrom ?? 0, oldestSeen);
      }
      for (const s of sigs) bySig.set(s.signature, s);
    } catch (e) {
      if (!(e instanceof RpcError) || a === wallet) throw e;
      skipped++;
      truncated = true;
    }
  }
  if (historyFrom != null) reasons.push(`History before ${ddmm(historyFrom)} is not available from this data source`);
  if (skipped) reasons.push(`${skipped} token ${skipped === 1 ? "account" : "accounts"} could not be read`);
  if (pages.n >= MAX_TOTAL_PAGES) reasons.push("Too many token accounts to read in one statement");
  const sorted = [...bySig.values()].sort((x, y) => (y.blockTime ?? 0) - (x.blockTime ?? 0) || (x.signature < y.signature ? -1 : 1));
  if (sorted.length > MAX_TX) {
    sorted.length = MAX_TX;
    truncated = true;
  }
  const out: Snapshot = { sigs: sorted.map((s) => ({ signature: s.signature, blockTime: s.blockTime ?? 0 })), truncated, reasons };
  await snapshotSet(name, out);
  return out;
}

// Throws BudgetError or a transient HttpError when the scan cannot finish now: the caller answers "retry".
export async function fetchIncoming(wallet: string, fromTs: number, toTs: number, budget: Budget) {
  const snap = await coveredSignatures(wallet, fromTs, toTs, budget);
  const reasons = [...snap.reasons];
  let truncated = snap.truncated;
  const out: IncomingTransfer[] = [];
  let unreadable = 0;
  const queue = [...snap.sigs];
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const fresh = s.blockTime > Date.now() / 1000 - 300; // may not be final yet
      try {
        const params = [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "finalized" }];
        const ttl = fresh ? 60_000 : FOREVER;
        // Fast RPC first; it has only recent transactions, older ones come from the archival RPC.
        let tx = await rpc<ParsedTx | null>("getTransaction", params, ttl, budget);
        if (!tx && RPC_TX() !== RPC()) tx = await rpc<ParsedTx | null>("getTransaction", params, ttl, budget, RPC_TX());
        if (tx) out.push(...incomingFromTx(tx, wallet));
        else unreadable++;
      } catch (e) {
        if (!(e instanceof RpcError)) throw e;
        unreadable++;
      }
    }
  };
  // mainnet-beta answers old getTransaction in ~4 s each, so 8 in flight (its limit is 40 connections).
  await Promise.all(Array.from({ length: 8 }, worker));
  if (unreadable) {
    truncated = true;
    reasons.push(`${unreadable} ${unreadable === 1 ? "transaction" : "transactions"} could not be read from the RPC`);
  }
  out.sort((a, b) => a.time - b.time || (a.signature < b.signature ? -1 : 1) || (a.mint < b.mint ? -1 : 1));
  const times = snap.sigs.map((s) => s.blockTime);
  return {
    transfers: out,
    signaturesScanned: snap.sigs.length,
    truncated,
    reasons,
    coverage: times.length ? { from: Math.min(...times), to: Math.max(...times), count: times.length } : null,
  };
}
