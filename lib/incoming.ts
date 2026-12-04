// Incoming payments of a wallet for a period, read from Solana RPC.
import { Budget, BudgetError } from "./budget";
import { cachedJson, FOREVER } from "./http";
import { incomingFromTx, type ParsedTx } from "./incomeRule";
import type { IncomingTransfer } from "./types";

export { incomingFromTx, SOL_MINT } from "./incomeRule";

const RPC = () => process.env.SOLANA_RPC || "https://solana-rpc.publicnode.com";
export const PAGE_SIZE = 100;
export const MAX_PAGES = 3; // at most 300 signatures looked at, in or out of the period
export const MAX_TX = 300;
export const DEADLINE_MS = 25_000;

type SigInfo = { signature: string; blockTime: number | null; err: unknown };

async function rpc<T>(method: string, params: unknown[], ttlMs: number, budget: Budget): Promise<T> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const j = await cachedJson<{ result?: T; error?: { code?: number } }>(RPC(), { ttlMs, body, budget });
  if (j.error) throw new Error(`RPC ${method} error ${j.error.code ?? ""}`);
  return j.result as T;
}

// `parent` is the request budget; this phase gets its own call cap and deadline inside it.
export async function fetchIncoming(wallet: string, fromTs: number, toTs: number, parent: Budget) {
  const budget = parent.child(MAX_PAGES + MAX_TX, DEADLINE_MS);
  const sigs: SigInfo[] = [];
  let before: string | undefined;
  let truncated = false;
  let pages = 0;
  try {
    // Walk back from newest until the period start.
    for (;;) {
      if (pages >= MAX_PAGES) { truncated = true; break; }
      pages++;
      const page = await rpc<SigInfo[]>(
        "getSignaturesForAddress",
        [wallet, { limit: PAGE_SIZE, ...(before ? { before } : {}) }],
        before ? 10 * 60_000 : 60_000,
        budget,
      );
      let reachedStart = false;
      for (const s of page) {
        if (s.blockTime == null) continue;
        if (s.blockTime < fromTs) { reachedStart = true; break; }
        if (s.blockTime <= toTs && !s.err) sigs.push(s);
      }
      if (reachedStart || page.length < PAGE_SIZE) break;
      before = page[page.length - 1].signature;
    }
  } catch (e) {
    if (!(e instanceof BudgetError)) throw e;
    truncated = true;
  }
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
