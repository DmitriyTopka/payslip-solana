// Incoming payments of a wallet for a period, read from Solana RPC.
import { Budget, BudgetError } from "./budget";
import { orderTokenAccounts, parseTokenAccounts, type TokenAccountInfo } from "./accounts";
import { cachedJson, FOREVER } from "./http";
import { incomingFromTx, type ParsedTx } from "./incomeRule";
import type { IncomingTransfer } from "./types";

export { incomingFromTx, SOL_MINT } from "./incomeRule";

const RPC = () => process.env.SOLANA_RPC || "https://solana-rpc.publicnode.com";
// publicnode blocks getTokenAccountsByOwner, so that one call can go to a second endpoint.
const RPC_ACCOUNTS = () => process.env.SOLANA_RPC_ACCOUNTS || "https://api.mainnet-beta.solana.com";
export const PAGE_SIZE = 100;
export const MAX_PAGES = 3; // at most 300 signatures looked at, in or out of the period
export const MAX_TX = 300;
export const DEADLINE_MS = 25_000;

type SigInfo = { signature: string; blockTime: number | null; err: unknown };

async function rpc<T>(method: string, params: unknown[], ttlMs: number, budget: Budget, url = RPC()): Promise<T> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const j = await cachedJson<{ result?: T; error?: { code?: number } }>(url, { ttlMs, body, budget });
  if (j.error) throw new Error(`RPC ${method} error ${j.error.code ?? ""}`);
  return j.result as T;
}

const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
export const MAX_TOTAL_PAGES = 40; // signature pages per request, wallet and token accounts together
const ACCOUNT_LOOKUPS = TOKEN_PROGRAMS.length * 2; // two programs, primary RPC plus fallback

type TokenAccounts = { value: Parameters<typeof parseTokenAccounts>[0] };

// Signatures of one address inside the period, newest first, up to MAX_PAGES pages.
async function signaturesOf(addr: string, fromTs: number, toTs: number, budget: Budget, pageCounter: { n: number }) {
  const sigs: SigInfo[] = [];
  let before: string | undefined;
  for (let pages = 0; ; pages++) {
    if (pages >= MAX_PAGES || pageCounter.n >= MAX_TOTAL_PAGES) return { sigs, complete: false };
    pageCounter.n++;
    const page = await rpc<SigInfo[]>(
      "getSignaturesForAddress",
      [addr, { limit: PAGE_SIZE, ...(before ? { before } : {}) }],
      before ? 10 * 60_000 : 60_000,
      budget,
    );
    for (const s of page) {
      if (s.blockTime == null) continue;
      if (s.blockTime < fromTs) return { sigs, complete: true };
      if (s.blockTime <= toTs && !s.err) sigs.push(s);
    }
    if (page.length < PAGE_SIZE) return { sigs, complete: true };
    before = page[page.length - 1].signature;
  }
}

// `parent` is the request budget; this phase gets its own call cap and deadline inside it.
// Transfers to a token account do not list the wallet itself, so token accounts are scanned too.
export async function fetchIncoming(wallet: string, fromTs: number, toTs: number, parent: Budget) {
  const budget = parent.child(ACCOUNT_LOOKUPS + MAX_TOTAL_PAGES + MAX_TX, DEADLINE_MS);
  const bySig = new Map<string, SigInfo>();
  let truncated = false;
  const pageCounter = { n: 0 };
  try {
    const accounts: TokenAccountInfo[] = [];
    for (const programId of TOKEN_PROGRAMS) {
      const params = [wallet, { programId }, { encoding: "jsonParsed" }];
      let r: TokenAccounts | null = null;
      for (const url of [RPC(), RPC_ACCOUNTS()]) {
        try {
          r = await rpc<TokenAccounts>("getTokenAccountsByOwner", params, 10 * 60_000, budget, url);
          break;
        } catch (e) {
          if (e instanceof BudgetError) throw e;
        }
      }
      if (r) accounts.push(...parseTokenAccounts(r.value));
      else truncated = true; // token accounts unknown: only direct transfers are seen
    }
    // Wallet first, then stablecoin and larger accounts; the page cap cuts the tail.
    const addrs = [wallet, ...orderTokenAccounts(accounts).map((a) => a.pubkey)];
    for (const a of addrs) {
      const { sigs, complete } = await signaturesOf(a, fromTs, toTs, budget, pageCounter);
      if (!complete) truncated = true;
      for (const s of sigs) bySig.set(s.signature, s);
    }
  } catch (e) {
    if (!(e instanceof BudgetError)) throw e;
    truncated = true;
  }
  const sigs = [...bySig.values()].sort((a, b) => (b.blockTime ?? 0) - (a.blockTime ?? 0));
  if (sigs.length > MAX_TX) { sigs.length = MAX_TX; truncated = true; }

  const out: IncomingTransfer[] = [];
  const queue = [...sigs];
  let read = 0;
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      try {
        const tx = await rpc<ParsedTx | null>(
          "getTransaction",
          [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "finalized" }],
          (s.blockTime ?? 0) > Date.now() / 1000 - 300 ? 60_000 : FOREVER, // fresh tx may not be final yet
          budget,
        );
        read++;
        if (tx) out.push(...incomingFromTx(tx, wallet));
      } catch (e) {
        if (!(e instanceof BudgetError)) throw e;
        truncated = true;
        queue.length = 0;
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (parent.signal?.aborted) throw new BudgetError("aborted"); // client gone: stop here
  out.sort((a, b) => a.time - b.time);
  return { transfers: out, signaturesScanned: read, truncated };
}
