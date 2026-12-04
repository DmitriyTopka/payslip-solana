// Offline checks of the income rule, spam/dust filter and pool math on synthetic fixtures.
// Run: npm run check  (Node 22.6+ strips TypeScript types natively)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { incomingFromTx, SOL_MINT } from "../lib/incomeRule.ts";
import { exclusionReason, historyFromCandles, noPoolReason, rowWarnings } from "../lib/spam.ts";
import { realisableUsd } from "../lib/realisable.ts";
import { orderTokenAccounts } from "../lib/accounts.ts";
import { SERIES_COINS, SOL_MINT as SOL } from "../lib/stables.ts";
import { Budget, BudgetError } from "../lib/budget.ts";

const fx = JSON.parse(readFileSync(new URL("./fixtures/transactions.json", import.meta.url), "utf8"));
const W = fx.wallet;
let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
  console.log("ok  " + name);
};

test("swap is not income", () => {
  assert.deepEqual(incomingFromTx(fx.txs.swap_usdc_to_bonk, W), []);
});
test("incoming USDC is income, sender is the source owner", () => {
  const r = incomingFromTx(fx.txs.incoming_usdc, W);
  assert.equal(r.length, 1);
  assert.equal(r[0].mint, fx.usdc);
  assert.equal(r[0].amount, 25);
  assert.equal(r[0].sender, fx.payer);
});
test("USDC sent to the wallet's token account (wallet not in keys) is income, sender is the source owner, not the relayer", () => {
  const r = incomingFromTx(fx.txs.incoming_usdc_to_ata_via_relayer, W);
  assert.equal(r.length, 1);
  assert.equal(r[0].amount, 40);
  assert.equal(r[0].sender, fx.payer);
  assert.notEqual(r[0].sender, fx.relayer);
});
test("buying a token for 0.008 SOL is not income", () => {
  assert.deepEqual(incomingFromTx(fx.txs.buy_bonk_for_0008_sol, W), []);
});
test("rent refund from closing a token account is not income", () => {
  assert.deepEqual(incomingFromTx(fx.txs.rent_refund_on_close, W), []);
});
test("outgoing payment is not income", () => {
  assert.deepEqual(incomingFromTx(fx.txs.outgoing_usdc, W), []);
});
test("failed transaction is ignored", () => {
  assert.deepEqual(incomingFromTx(fx.txs.failed_incoming, W), []);
});
test("claim paid by the wallet itself is income with no sender", () => {
  const r = incomingFromTx(fx.txs.self_paid_claim, W);
  assert.equal(r.length, 1);
  assert.equal(r[0].mint, fx.bonk);
  assert.equal(r[0].sender, null);
});
test("tiny SOL from a bot is income, then excluded as dust", () => {
  const r = incomingFromTx(fx.txs.incoming_sol_dust, W);
  assert.equal(r.length, 1);
  assert.equal(r[0].mint, SOL_MINT);
  assert.equal(r[0].amount, 0.00001);
  assert.equal(r[0].sender, fx.payer);
  const usd = r[0].amount * 230; // ~$0.0023
  const reason = exclusionReason({ coinId: "solana", valueUsd: usd });
  assert.match(reason, /Dust/);
});
test("USDC worth $25 is kept", () => {
  assert.equal(exclusionReason({ coinId: "usd-coin", valueUsd: 25 }), null);
});

// Hourly candles [ts, o, h, l, c, volumeUsd] before a payment at T.
const T = 1763635320;
const hourly = (vols, lastOffsetH = 1) => vols.map((v, i) => [T - (lastOffsetH + i) * 3600, 1, 1, 1, 1, v]);
test("unlisted token from a pool that is dead now is kept when it traded before the payment", () => {
  const h = historyFromCandles(hourly([400, 300, 500]), T);
  assert.equal(h.volume24hUsd, 1200);
  assert.equal(exclusionReason({ coinId: null, valueUsd: 812, history: h }), null);
  // pool empty today: realisable comes from that day's volume, not today's reserve
  const r = realisableUsd(100, { status: "ok", route: "pool", usd: 8.12, reserveUsdNow: 52.9 }, { listed: false, volume24hUsd: h.volume24hUsd });
  assert.equal(r.usd, 24); // 2% of $1200, below the $812 market value
  assert.match(r.note, /2%/);
});
test("unlisted token with thin volume, stale trades or tiny value is excluded", () => {
  assert.match(exclusionReason({ coinId: null, valueUsd: 50, history: historyFromCandles(hourly([200, 100, 50]), T) }), /traded only \$350/);
  assert.match(exclusionReason({ coinId: null, valueUsd: 50, history: historyFromCandles(hourly([900, 900, 900], 8), T) }), /no trades in the 6 h/);
  assert.match(exclusionReason({ coinId: null, valueUsd: 0.5, history: historyFromCandles(hourly([700, 700, 700]), T) }), /under \$1/);
  assert.match(exclusionReason({ coinId: null, valueUsd: 50, history: null }), /no trading history/);
  assert.match(noPoolReason(null, 0), /no trading pool/);
  assert.equal(noPoolReason("bonk", 0), null);
});
test("one pumped hour of volume does not count, three active hours do", () => {
  const pumped = historyFromCandles(hourly([50000]), T);
  assert.equal(pumped.volume24hUsd, 0);
  assert.match(exclusionReason({ coinId: null, valueUsd: 500, history: pumped }), /only 1 of the 24 hours/);
  assert.equal(historyFromCandles(hourly([400, 400, 400]), T).volume24hUsd, 1200);
});
test("realisable: listed = market, unlisted capped at 2% of the day's pool volume", () => {
  const p = { status: "ok", route: "pool", usd: 10, reserveUsdNow: 0 };
  assert.equal(realisableUsd(100, p, { listed: true, volume24hUsd: null }).usd, 1000);
  assert.equal(realisableUsd(100, p, { listed: false, volume24hUsd: 10000 }).usd, 200);
  assert.equal(realisableUsd(1, p, { listed: false, volume24hUsd: 10000 }).usd, 10); // small payment: market value
  assert.equal(realisableUsd(100, p, { listed: false, volume24hUsd: null }).usd, null);
});
test("token accounts: stablecoins first, then larger balances, empty accounts last", () => {
  const order = orderTokenAccounts([
    { pubkey: "empty-usdc", mint: fx.usdc, uiAmount: 0 },
    { pubkey: "bonk-big", mint: fx.bonk, uiAmount: 5e6 },
    { pubkey: "empty-x", mint: "X", uiAmount: 0 },
    { pubkey: "usdt", mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", uiAmount: 3 },
    { pubkey: "usdc", mint: fx.usdc, uiAmount: 120 },
    { pubkey: "bonk-small", mint: fx.bonk, uiAmount: 10 },
  ]).map((a) => a.pubkey);
  assert.deepEqual(order, ["usdc", "usdt", "bonk-big", "bonk-small", "empty-usdc", "empty-x"]);
});
test("SOL is priced from CoinGecko solana, never from a pool", () => {
  assert.equal(SERIES_COINS[SOL], "solana");
  assert.equal(SOL, SOL_MINT);
});
test("low trust score warns but does not exclude", () => {
  assert.match(rowWarnings(12)[0], /Low trust score/);
  assert.deepEqual(rowWarnings(55), []);
  assert.deepEqual(rowWarnings(null), []);
});
test("only candles closed before the payment and within 24 h count as volume", () => {
  assert.equal(historyFromCandles([[T - 30 * 3600, 1, 1, 1, 1, 5000]], T).volume24hUsd, 0);
  // the hour that contains the payment is not closed yet: it does not count
  const open = historyFromCandles([...hourly([400, 400, 400]), [T - 600, 1, 1, 1, 1, 90000]], T);
  assert.equal(open.volume24hUsd, 1200);
});

test("request budget: child calls count against the parent, abort stops work", () => {
  const parent = new Budget(5, 60000);
  const child = parent.child(10, 60000);
  for (let i = 0; i < 5; i++) child.spend();
  assert.throws(() => child.spend(), BudgetError);
  assert.equal(parent.calls, 5);
  const ac = new AbortController();
  const b = new Budget(100, 60000, ac.signal);
  ac.abort();
  assert.throws(() => b.spend(), (e) => e instanceof BudgetError && e.kind === "aborted");
  assert.throws(() => new Budget(100, -1).spend(), (e) => e.kind === "deadline");
});

// Full statement against a mocked network.
// A temporary failure answers "computing" (retry), a permanent 4xx gives "not priced", a real 404 excludes,
// and a repeat from cache gives exactly the same statement.
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  process.env.PAYSLIP_FAST_HTTP = "1";
  process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-check-"));
  delete process.env.COINGECKO_API_KEY;
  const { buildPayslip, SOURCE_UNAVAILABLE } = await import("../lib/payslip.ts");
  const realFetch = globalThis.fetch;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const baseTx = fx.txs.incoming_usdc_to_ata_via_relayer;
  // Same transfer for a separate wallet, signature and (optionally) mint, so scenarios do not share cache.
  const variant = (tag, mint = fx.usdc) => {
    const wallet = ("Wallet" + tag).padEnd(43, "W");
    const tx = JSON.parse(JSON.stringify(baseTx).replaceAll(fx.usdc, mint).replaceAll(W, wallet).replaceAll("sigAta", "sig" + tag));
    return { tx, wallet };
  };

  // gt: status for onchain calls, or "ok" for a healthy network.
  const mock = (tx, gt) => async (url, init) => {
    const u = String(url);
    if (init?.body) {
      const { method } = JSON.parse(init.body);
      if (method === "getTokenAccountsByOwner") return json({ result: { value: [] } });
      if (method === "getSignaturesForAddress") {
        const { params } = JSON.parse(init.body);
        // one short page, then an empty page: the end of what this source has
        return json({ result: params[1]?.before ? [] : [{ signature: tx.transaction.signatures[0], blockTime: T, err: null }] });
      }
      if (method === "getTransaction") return json({ result: { ...tx, blockTime: T } });
    }
    if (u.includes("geckoterminal") || u.includes("/onchain/")) {
      if (gt !== "ok") return json({ errors: [{ title: "x" }] }, gt);
      if (u.includes("/info")) return json({ data: { attributes: { symbol: "USDC", name: "USD Coin", coingecko_coin_id: "usd-coin", gt_score: 90 } } });
      if (u.includes("/pools")) return json({ data: [] });
    }
    if (u.includes("/market_chart/range")) return json({ prices: [[(T - 1800) * 1000, 0.9998], [(T + 1800) * 1000, 1.0001]] });
    if (u.includes("/coins/usd-coin/history")) return json({ market_data: { current_price: { usd: 0.9998, uah: 41.2 } } });
    if (u.includes("bank.gov.ua")) return json([{ rate: 41.1 }]);
    return json({}, 500);
  };
  const run = async (fetchImpl, wallet) => {
    globalThis.fetch = fetchImpl;
    try {
      return await buildPayslip(wallet, "2025-11-19", "2025-11-21", "UAH");
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  for (const status of [429, 503]) {
    const v = variant(String(status), "Mint" + status);
    const r = await run(mock(v.tx, status), v.wallet);
    test(`price source answering ${status} gives "still computing, retry", no total`, () => {
      assert.equal(r.status, "computing");
      assert.equal(r.totals, undefined);
      // the answer says how far it got
      assert.equal(r.progress.transactionsTotal, 1);
      assert.equal(r.progress.transactionsRead, 1);
    });
  }
  const v400 = variant("400", "Mint400");
  const r400 = await run(mock(v400.tx, 400), v400.wallet);
  test('price source answering 400 gives a final "not priced" row, not excluded', () => {
    assert.equal(r400.status, "ready");
    assert.equal(r400.rows[0].status, "not_priced");
    assert.equal(r400.rows[0].reason, SOURCE_UNAVAILABLE);
    assert.equal(r400.totals.marketIncomplete, true);
  });

  const vok = variant("ok");
  const first = await run(mock(vok.tx, "ok"), vok.wallet);
  const again = await run(async () => { throw new Error("network must not be used"); }, vok.wallet);
  test("a repeat from cache gives the same statement to the kopek", () => {
    assert.equal(first.status, "ready");
    assert.equal(first.totals.counts.ok, 1);
    assert.equal(first.totals.market, Math.round(40 * 0.9998 * (41.2 / 0.9998) * 100) / 100); // depeg counted once
    const strip = (p) => ({ ...p, generatedAt: null });
    assert.deepEqual(strip(again), strip(first));
  });

  // Same short history from a source that is not archival: the statement must say history is missing.
  process.env.SOLANA_RPC_HISTORY = "https://pruned-rpc.example.invalid";
  const vh = variant("hist");
  const pruned = await run(mock(vh.tx, "ok"), vh.wallet);
  delete process.env.SOLANA_RPC_HISTORY;
  test("short history from a pruned source is flagged, not taken as complete", () => {
    assert.equal(first.scan.truncated, false); // archival source, empty page after the last: complete
    assert.equal(pruned.status, "ready");
    assert.equal(pruned.scan.truncated, true);
    assert.equal(pruned.totals.marketIncomplete, true);
    assert.ok(pruned.scan.reasons.some((r) => /History before 20\.11 is not available from this data source/.test(r)), pruned.scan.reasons.join("; "));
    assert.equal(pruned.scan.coverage.count, 1);
  });

  const v404 = variant("404", "Mint404");
  const nf = await run(mock(v404.tx, 404), v404.wallet);
  test("token truly unknown (404 everywhere) is excluded as having no pool", () => {
    assert.equal(nf.rows[0].status, "excluded");
    assert.match(nf.rows[0].reason, /no trading pool/);
  });

  // Signed statement: canonical form, hash, signature, link, recheck.
  const st = await import("../lib/statement.ts");
  const { recheck } = await import("../lib/recheck.ts");
  const { ed25519 } = await import("@noble/curves/ed25519.js");
  const bs58 = (await import("bs58")).default;
  const secret = ed25519.utils.randomSecretKey();
  const signer = bs58.encode(ed25519.getPublicKey(secret));
  // A wallet whose address is the test key, receiving the same 40 USDC.
  const vs = (() => {
    const tx = JSON.parse(JSON.stringify(baseTx).replaceAll(W, signer).replaceAll("sigAta", "sigSigned"));
    return { tx, wallet: signer };
  })();
  const signedNet = mock(vs.tx, "ok");
  const sp = await run(signedNet, vs.wallet);
  const c = st.canonical(sp);
  const shuffled = JSON.parse(JSON.stringify(c), (k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v));
  const hash = await st.statementHash(c);
  test("canonical form is stable: same statement and key order give the same JSON and hash", () => {
    assert.equal(sp.status, "ready");
    assert.equal(c.rows.length, 1);
    assert.equal(st.canonicalJson(st.canonical(sp)), st.canonicalJson(c));
    assert.equal(st.canonicalJson(shuffled), st.canonicalJson(c));
    assert.equal(c.rows[0].amount, "40.000000000");
  });
  const edits = [
    (x) => (x.rows[0].amount = "40.000000001"),
    (x) => (x.rows[0].fiatRate = (Number(x.rows[0].fiatRate) + 0.000001).toFixed(6)),
    (x) => (x.totals.market = "0.01"),
    (x) => (x.currency = "EUR"),
    (x) => (x.to = "2025-11-22"),
    (x) => (x.incomplete.scan = !x.incomplete.scan),
  ];
  const editedHashes = [];
  for (const e of edits) {
    const x = JSON.parse(JSON.stringify(c));
    e(x);
    editedHashes.push(await st.statementHash(x));
  }
  test("the hash changes with any edit", () => {
    assert.match(hash, /^sha256:[0-9a-f]{64}$/);
    for (const h of editedHashes) assert.notEqual(h, hash);
  });
  const message = st.signMessage(c, hash);
  const sig = bs58.encode(ed25519.sign(new TextEncoder().encode(message), secret));
  const tampered = JSON.parse(JSON.stringify(c));
  tampered.rows[0].amount = "140.000000000";
  const tamperedOk = st.verifySignature(st.signMessage(tampered, await st.statementHash(tampered)), sig, signer);
  test("a test key signature is checked, and an edit breaks the check", () => {
    assert.match(message, /^Payslip v1\nWallet: .+\nPeriod: 2025-11-19 to 2025-11-21\nCurrency: UAH\nRows: 1\nMarket total: \d+\.\d\d\nNBU total: \d+\.\d\d\nStatement hash: sha256:/);
    assert.equal(st.verifySignature(message, sig, signer), true);
    assert.equal(tamperedOk, false);
    assert.equal(st.verifySignature(message, sig, "11111111111111111111111111111111"), false);
  });
  const enc = await st.encodeLink({ c, sig });
  const dec = await st.decodeLink("#" + enc.fragment);
  const big = JSON.parse(JSON.stringify(c));
  big.rows = Array.from({ length: 2000 }, (_, i) => ({ ...c.rows[0], signature: `${i}`.repeat(10) + Math.random(), amount: Math.random().toFixed(9) }));
  const bigEnc = await st.encodeLink({ c: big, sig });
  test("link encoding round-trips, and a statement over 16 KB is refused", () => {
    assert.ok(enc.fragment && /^[A-Za-z0-9_-]+$/.test(enc.fragment));
    assert.deepEqual(dec, { c, sig });
    assert.equal(bigEnc.fragment, null);
    assert.ok(bigEnc.bytes > st.MAX_LINK_BYTES);
  });
  globalThis.fetch = signedNet;
  let fresh;
  try {
    fresh = await recheck({ address: c.wallet, from: c.from, to: c.to, currency: c.currency, rows: c.rows.map((r) => ({ signature: r.signature, mint: r.mint, ts: Number(r.ts) })) });
  } finally {
    globalThis.fetch = realFetch;
  }
  const same = c.rows.map((r, i) => st.compareRow(r, fresh.rows?.[i]));
  const changed = st.compareRow(tampered.rows[0], fresh.rows?.[0]);
  test("recheck on the mocked network matches; a changed amount makes the row a mismatch", () => {
    assert.equal(fresh.status, "ready");
    assert.ok(same.every((k) => k.ok), JSON.stringify(same));
    assert.equal(st.compareTotals(c, same).ok, true);
    assert.equal(changed.ok, false);
    assert.ok(changed.reasons.includes("amount on chain is 40, link says 140"), changed.reasons.join("; "));
    assert.equal(st.compareTotals(c, [changed]).ok, true); // totals come from rechecked values, which still match
  });

  // Security review: shared period check, repeated rows, rows outside the signed period.
  const { periodError } = await import("../lib/guard.ts");
  test("period check is shared: bad dates, a future end and periods over 366 days are refused", () => {
    assert.equal(periodError("2025-11-19", "2025-11-21", "2026-12-04"), null);
    assert.match(periodError("2025-13-01", "2025-11-21", "2026-12-04"), /Dates must look like/);
    assert.match(periodError("2025-11-19", "abcd-ef-gh", "2026-12-04"), /Dates must look like/);
    assert.match(periodError("2026-12-01", "2026-12-05", "2026-12-04"), /future/);
    assert.match(periodError("2024-01-01", "2025-11-21", "2026-12-04"), /one year/);
    assert.match(periodError("2025-11-22", "2025-11-21", "2026-12-04"), /after the end/);
  });
  const { POST } = await import("../app/api/recheck/route.ts");
  const post = (body) => POST(new Request("http://x/api/recheck", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const goodSig = "5".repeat(88);
  const rowA = { signature: goodSig, mint: fx.usdc, ts: T };
  const base = { address: c.wallet, currency: "UAH", rows: [rowA] };
  const rFuture = await post({ ...base, from: "2025-11-19", to: "2999-01-01" });
  const rLong = await post({ ...base, from: "2023-01-01", to: "2025-11-21" });
  const rNaN = await post({ ...base, from: "2025-13-01", to: "2025-11-21" });
  const rDup = await post({ ...base, from: "2025-11-19", to: "2025-11-21", rows: [rowA, { ...rowA }] });
  test("recheck API refuses bad periods and repeated rows with 400", () => {
    for (const r of [rFuture, rLong, rNaN, rDup]) assert.equal(r.status, 400);
  });
  const dupC = JSON.parse(JSON.stringify(c));
  dupC.rows = [c.rows[0], { ...c.rows[0] }];
  dupC.totals.market = (Number(c.totals.market) * 2).toFixed(2);
  const dupChecks = st.checkRows(dupC, [fresh.rows[0], fresh.rows[0]]);
  const outside = JSON.parse(JSON.stringify(c));
  outside.to = "2025-11-19"; // the payment at T (20.11) is now after the signed period
  const outChecks = st.checkRows(outside, fresh.rows);
  test("a repeated row fails as 'row repeats'; a transaction outside the signed period fails", () => {
    assert.equal(dupChecks[0].ok, true);
    assert.equal(dupChecks[1].ok, false);
    assert.equal(dupChecks[1].reasons[0], "row repeats");
    assert.equal(outChecks[0].ok, false);
    assert.equal(outChecks[0].reasons[0], "outside the signed period");
    assert.ok(st.checkRows(c, fresh.rows).every((k) => k.ok));
  });
}

// Review findings: background jobs, worker cancellation, shared in-flight calls.
{
  const jobs = await import("../lib/jobs.ts");
  const never = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled"))));
  const t0 = 1_000_000;
  const a1 = jobs.startOrJoin("ipA", "s1", "k1", never, t0);
  const a1again = jobs.startOrJoin("ipA", "s1", "k1", never, t0 + 1000);
  const a2 = jobs.startOrJoin("ipA", "s2", "k1", never, t0 + 2000); // a neighbour behind the same NAT
  let clientBusy = null;
  try {
    jobs.startOrJoin("ipA", "s3", "k1", never, t0); // a third statement from the same IP
  } catch (e) {
    clientBusy = e;
  }
  const b1 = jobs.startOrJoin("ipB", "s1", "k1", never, t0);
  let busy = null;
  try {
    jobs.startOrJoin("ipC", "s1", "k1", never, t0);
  } catch (e) {
    busy = e;
  }
  const a1aborted = a1.ctrl.signal.aborted;
  const a1new = jobs.startOrJoin("ipA", "s1", "k2", never, t0 + 3000); // same statement, newer frozen list
  jobs.reapStale(t0 + 3000 + jobs.STALE_MS + 1); // nobody polled for 90 s
  await Promise.allSettled([a1.done, a1new.done, a2.done, b1.done]);
  await new Promise((r) => setTimeout(r, 0));
  test("jobs: one per statement, two statements per IP side by side, a third gets 'busy', none cancels another; unpolled jobs are cancelled after 90 s", () => {
    assert.equal(a1, a1again);
    assert.equal(a1aborted, false); // the neighbour's statement did not cancel it
    assert.ok(clientBusy instanceof jobs.ClientBusy);
    assert.ok(busy instanceof jobs.JobsBusy);
    assert.equal(a1.ctrl.signal.aborted, true); // replaced by the same statement's newer list
    assert.equal(a2.ctrl.signal.aborted, true); // reaped
    assert.equal(b1.ctrl.signal.aborted, true);
    assert.equal(a1new.ctrl.signal.aborted, true);
    assert.equal(jobs.jobCount(), 0);
  });

  // Worker 1 fails at once; the others must stop, and the promise settles only when all have stopped.
  const started = [];
  let stillRunning = 0;
  let settledWhileRunning = null;
  const p = jobs
    .runWorkers([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3, new AbortController().signal, async (item, signal) => {
      started.push(item);
      if (item === 1) throw new Error("fatal");
      stillRunning++;
      await new Promise((r) => setTimeout(r, 30));
      stillRunning--;
      if (signal.aborted) return;
    })
    .catch((e) => {
      settledWhileRunning = stillRunning;
      return e;
    });
  const err = await p;
  test("workers: the first fatal error stops all workers, the job settles only after every worker stopped", () => {
    assert.equal(err.message, "fatal");
    assert.equal(settledWhileRunning, 0);
    assert.ok(started.length <= 3, `started ${started.join(",")}`); // no new items after the failure
  });

  // Shared in-flight call: the first caller cancels, the second still gets the answer; one fetch, each pays one call.
  const { cachedJson } = await import("../lib/http.ts");
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    await new Promise((r) => setTimeout(r, 50));
    return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
  };
  const c1 = new AbortController();
  const b1x = new Budget(10, 10_000, c1.signal);
  const b2x = new Budget(10, 10_000);
  const url = "https://example.invalid/shared-" + Date.now();
  const r1 = cachedJson(url, { ttlMs: 1000, budget: b1x }).catch((e) => e);
  const r2 = cachedJson(url, { ttlMs: 1000, budget: b2x });
  await new Promise((r) => setTimeout(r, 10)); // both callers are waiting on the shared fetch
  c1.abort();
  const [e1, v2] = await Promise.all([r1, r2]);
  globalThis.fetch = realFetch;
  test("in-flight sharing: the first caller giving up does not fail the second, one fetch, each caller pays one call", () => {
    assert.ok(e1 instanceof BudgetError && e1.kind === "aborted");
    assert.deepEqual(v2, { ok: 1 });
    assert.equal(fetches, 1);
    assert.equal(b1x.calls, 1);
    assert.equal(b2x.calls, 1);
  });
}

// Page cap is handed out in address order: a mocked RPC with different delays gives the same coverage twice.
{
  const { coveredSignatures } = await import("../lib/incoming.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const realFetch = globalThis.fetch;
  const T0 = Date.UTC(2025, 10, 20) / 1000;
  const coverage = async (run, slowFirst) => {
    process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-pages-"));
    const wallet = ("Pages" + run).padEnd(43, "P");
    const accts = Array.from({ length: 20 }, (_, i) => ({ pubkey: `acct${String(i).padStart(2, "0")}-${run}`, account: { data: { parsed: { info: { mint: "M", tokenAmount: { uiAmountString: String(100 - i) } } } } } }));
    globalThis.fetch = async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      const json = (result) => new Response(JSON.stringify({ result }), { status: 200 });
      if (method === "getTokenAccountsByOwner") return json(params[1].programId.startsWith("Tokenkeg") ? { value: accts } : { value: [] });
      const addr = params[0];
      const idx = addr === wallet ? 20 : Number(addr.slice(4, 6));
      // Different speed per address and per run: run 1 favours early accounts, run 2 late ones.
      // Later pages and later accounts are made newest, so which pages count decides the newest 300.
      await new Promise((r) => setTimeout(r, slowFirst ? (20 - idx) * 3 : idx * 3));
      const page = params[1].before ? Number(params[1].before.split(":")[1]) + 1 : 0;
      const name = addr === wallet ? "wallet" : addr.slice(0, 6);
      return json(Array.from({ length: 100 }, (_, k) => ({ signature: `${name}:${page}:${k}`, blockTime: T0 + 1000 + page * 10000 + idx * 100 - k, err: null })));
    };
    try {
      const snap = await coveredSignatures(wallet, T0, T0 + 86400, new Budget(500, 60_000));
      return { sigs: snap.sigs.map((x) => x.signature).sort(), truncated: snap.truncated, reasons: snap.reasons };
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const c1 = await coverage(1, true);
  const c2 = await coverage(2, false);
  test("page cap is shared in address order: different RPC delays give the same coverage", () => {
    assert.equal(c1.sigs.length, 300);
    assert.deepEqual(c1.sigs, c2.sigs);
    assert.deepEqual(c1.reasons, c2.reasons);
    assert.equal(c1.truncated, true);
    // In address order: wallet and acct00..acct11 get 3 pages each, acct12 one, the rest none.
    assert.ok(c1.sigs.includes("acct11:2:0") && !c1.sigs.some((x) => /^acct1[2-9]/.test(x)), c1.sigs.slice(0, 3).join(","));
    assert.ok(c1.reasons.includes("Too many token accounts to read in one statement"));
  });
}

console.log(`\n${passed} checks passed`);
