// Incoming payments of a wallet for a period, read from Solana RPC.
import { cachedJson, FOREVER } from "./http";
import { incomingFromTx, type ParsedTx } from "./incomeRule";
import type { IncomingTransfer } from "./types";

export { incomingFromTx, SOL_MINT } from "./incomeRule";

const RPC = () => process.env.SOLANA_RPC || "https://solana-rpc.publicnode.com";
export const MAX_SIGNATURES = 300; // MVP cap per request

type SigInfo = { signature: string; blockTime: number | null; err: unknown };

async function rpc<T>(method: string, params: unknown[], ttlMs: number): Promise<T> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const j = await cachedJson<{ result?: T; error?: unknown }>(RPC(), { ttlMs, body });
  if (j.error) throw new Error(`RPC ${method}: ${JSON.stringify(j.error)}`);
  return j.result as T;
}

export async function fetchIncoming(wallet: string, fromTs: number, toTs: number) {
  const sigs: SigInfo[] = [];
  let before: string | undefined;
  let truncated = false;
  // Walk back from newest until the period start.
  for (;;) {
    const page = await rpc<SigInfo[]>(
      "getSignaturesForAddress",
      [wallet, { limit: 100, ...(before ? { before } : {}) }],
      before ? 10 * 60_000 : 60_000,
    );
    if (!page.length) break;
    let reachedStart = false;
    for (const s of page) {
      if (s.blockTime == null) continue;
      if (s.blockTime < fromTs) { reachedStart = true; break; }
      if (s.blockTime <= toTs && !s.err) sigs.push(s);
    }
    if (reachedStart || page.length < 100) break;
    if (sigs.length >= MAX_SIGNATURES) { truncated = true; break; }
    before = page[page.length - 1].signature;
  }
  if (sigs.length > MAX_SIGNATURES) { sigs.length = MAX_SIGNATURES; truncated = true; }

  const out: IncomingTransfer[] = [];
  const queue = [...sigs];
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const tx = await rpc<ParsedTx | null>(
        "getTransaction",
        [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "finalized" }],
        FOREVER,
      );
      if (tx) out.push(...incomingFromTx(tx, wallet));
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  out.sort((a, b) => a.time - b.time);
  return { transfers: out, signaturesScanned: sigs.length, truncated };
}
