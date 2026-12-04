// Incoming payments of a wallet for a period, read from Solana RPC.
// Coverage is fixed by count (newest MAX_TX transactions of the period), not by time,
// so the same request always covers the same transactions.
import { orderTokenAccounts, parseTokenAccounts, type TokenAccountInfo } from "./accounts";
import { Budget, BudgetError } from "./budget";
import { cachedJson, FOREVER, snapshotGet, snapshotSet } from "./http";
import { incomingFromTx, type ParsedTx } from "./incomeRule";
import { JobsBusy, runWorkers, startOrJoin } from "./jobs";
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
      10 * 60_000, // as long as the frozen list lives; a shorter life made long listings start over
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

type Snapshot = { sigs: { signature: string; blockTime: number }[]; truncated: boolean; reasons: string[]; takenAt: number };

// Lists the covered transactions once and freezes the list (10 min for a period that ends now).
async function coveredSignatures(wallet: string, fromTs: number, toTs: number, budget: Budget): Promise<Snapshot> {
  const name = `scan:v3:${RPC_HISTORY()}:${wallet}:${fromTs}:${toTs}`;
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
  // Addresses in batches, in order: a page of mainnet-beta takes about 6 s, one by one a wallet
  // with 20 token accounts needed two minutes just to list. The page cap still cuts the tail.
  for (let i = 0; i < addrs.length; i += LIST_PARALLEL) {
    if (pages.n >= MAX_TOTAL_PAGES) {
      truncated = true; // addresses left unread
      break;
    }
    const batch = addrs.slice(i, i + LIST_PARALLEL);
    const results = await Promise.allSettled(batch.map((a) => signaturesOf(a, fromTs, toTs, budget, pages)));
    results.forEach((r, j) => {
      if (r.status === "rejected") {
        if (!(r.reason instanceof RpcError) || batch[j] === wallet) throw r.reason;
        skipped++;
        truncated = true;
        return;
      }
      const { sigs, complete, oldestSeen } = r.value;
      if (!complete) {
        truncated = true;
        if (oldestSeen != null && oldestSeen > fromTs) historyFrom = Math.max(historyFrom ?? 0, oldestSeen);
      }
      for (const s of sigs) bySig.set(s.signature, s);
    });
  }
  if (historyFrom != null) reasons.push(`History before ${ddmm(historyFrom)} is not available from this data source`);
  if (skipped) reasons.push(`${skipped} token ${skipped === 1 ? "account" : "accounts"} could not be read`);
  if (pages.n >= MAX_TOTAL_PAGES) reasons.push("Too many token accounts to read in one statement");
  const sorted = [...bySig.values()].sort((x, y) => (y.blockTime ?? 0) - (x.blockTime ?? 0) || (x.signature < y.signature ? -1 : 1));
  if (sorted.length > MAX_TX) {
    sorted.length = MAX_TX;
    truncated = true;
  }
  const out: Snapshot = { sigs: sorted.map((s) => ({ signature: s.signature, blockTime: s.blockTime ?? 0 })), truncated, reasons, takenAt: Math.floor(Date.now() / 1000) };
  await snapshotSet(name, out);
  return out;
}

export type ScanProgress = { transactionsRead: number | null; transactionsTotal: number | null };

type ReadResult = { out: IncomingTransfer[]; unreadable: number };
export const TX_WORKERS = 16; // mainnet-beta concurrency is capped adaptively in lib/http
const JOB_DEADLINE_MS = 10 * 60_000;

// One background reader per client and frozen transaction list (lib/jobs). It outlives the HTTP
// request: the request waits up to its own deadline, the next poll joins the same job.
// Signatures with an error and duplicates were already dropped when the list was frozen.
function readTransactions(client: string, key: string, wallet: string, snap: Snapshot) {
  return startOrJoin<ReadResult>(client, key, async (signal, progress) => {
    const budget = new Budget(MAX_TX * 2 * 6, JOB_DEADLINE_MS, signal); // primary + archival, with retries
    progress.read = 0;
    progress.total = snap.sigs.length;
    const out: IncomingTransfer[] = [];
    let unreadable = 0;
    await runWorkers(snap.sigs, TX_WORKERS, signal, async (s, workerSignal) => {
      // The shared worker signal stops every worker on the first fatal error.
      const b = new Budget(12, JOB_DEADLINE_MS, workerSignal, budget);
      const fresh = s.blockTime > Date.now() / 1000 - 300; // may not be final yet
      try {
        const params = [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "finalized" }];
        const ttl = fresh ? 60_000 : FOREVER;
        // Fast RPC first; it keeps only recent transactions, older ones come from the archival RPC.
        let tx = await rpc<ParsedTx | null>("getTransaction", params, ttl, b);
        if (!tx && RPC_TX() !== RPC()) tx = await rpc<ParsedTx | null>("getTransaction", params, ttl, b, RPC_TX());
        if (tx) out.push(...incomingFromTx(tx, wallet));
        else unreadable++;
      } catch (e) {
        if (!(e instanceof RpcError)) throw e;
        unreadable++;
      }
      progress.read++;
    });
    return { out, unreadable };
  });
}

// Throws BudgetError or a transient HttpError when the scan cannot finish now: the caller answers "retry".
// `progress` is filled as the scan goes, so a "retry" answer can say how far it got.
export async function fetchIncoming(wallet: string, fromTs: number, toTs: number, budget: Budget, progress?: ScanProgress, client = "local") {
  const snap = await coveredSignatures(wallet, fromTs, toTs, budget);
  const key = `${wallet}:${fromTs}:${toTs}:${snap.takenAt}`;
  let job;
  try {
    job = readTransactions(client, key, wallet, snap); // joining refreshes the job's "last polled" time
  } catch (e) {
    if (e instanceof JobsBusy) throw new BudgetError("calls"); // busy: the caller answers "retry"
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
  try {
    res = await Promise.race([
      // A job cancelled by a newer request of the same client: this request just answers "retry".
      job.done.catch((e) => {
        throw job.ctrl.signal.aborted ? new BudgetError("deadline") : e;
      }),
      new Promise<never>((_, reject) => {
        stop = setTimeout(() => reject(new BudgetError("deadline")), Math.max(0, budget.remainingMs()));
        budget.signal?.addEventListener("abort", () => reject(new BudgetError("aborted")), { once: true });
      }),
    ]);
  } finally {
    clearInterval(timer);
    clearTimeout(stop);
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
  const live = toTs * 1000 > Date.now() - 3600_000;
  return {
    transfers: out,
    signaturesScanned: snap.sigs.length,
    truncated,
    reasons,
    asOf: live ? snap.takenAt : null, // the list was frozen at this moment
    coverage: times.length ? { from: Math.min(...times), to: Math.max(...times), count: times.length } : null,
  };
}
