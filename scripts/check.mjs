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
test("closing three token accounts into the wallet is a refund, not income", () => {
  const t = structuredClone(fx.txs.rent_refund_on_close);
  const ix = t.transaction.message.instructions[0];
  t.transaction.message.accountKeys.push({ pubkey: "WOldAta2" }, { pubkey: "WOldAta3" });
  t.transaction.message.instructions.push(
    { ...ix, parsed: { ...ix.parsed, info: { ...ix.parsed.info, account: "WOldAta2" } } },
    { ...ix, parsed: { ...ix.parsed, info: { ...ix.parsed.info, account: "WOldAta3" } } },
  );
  t.meta.preBalances = [1000000000, 2039280, 2039280, 2039280];
  t.meta.postBalances = [1000000000 + 3 * 2039280 - 5000, 0, 0, 0];
  t.meta.preTokenBalances.push({ ...t.meta.preTokenBalances[0], accountIndex: 2 }, { ...t.meta.preTokenBalances[0], accountIndex: 3 });
  assert.deepEqual(incomingFromTx(t, W), []);
});
test("SOL withdrawn from the wallet's own stake account is not income", () => {
  const t = structuredClone(fx.txs.rent_refund_on_close);
  t.transaction.message.accountKeys[1] = { pubkey: "StakeAcc" };
  t.transaction.message.instructions = [{ program: "stake", programId: "Stake11111111111111111111111111111111111111", parsed: { type: "withdraw", info: { stakeAccount: "StakeAcc", destination: W, withdrawAuthority: W, lamports: 10e9 } } }];
  t.meta.preBalances = [1000000000, 10e9];
  t.meta.postBalances = [1000000000 + 10e9 - 5000, 0];
  t.meta.preTokenBalances = [];
  assert.deepEqual(incomingFromTx(t, W), []);
});
test("50 SOL paid in the same transaction as a stake withdrawal is still income", () => {
  const t = structuredClone(fx.txs.rent_refund_on_close);
  t.transaction.message.accountKeys[1] = { pubkey: "StakeAcc" };
  t.transaction.message.instructions = [{ program: "stake", programId: "Stake11111111111111111111111111111111111111", parsed: { type: "withdraw", info: { stakeAccount: "StakeAcc", destination: W, withdrawAuthority: W, lamports: 10e9 } } }];
  t.meta.preBalances = [1000000000, 10e9];
  t.meta.postBalances = [1000000000 + 60e9 - 5000, 0];
  t.meta.preTokenBalances = [];
  const r = incomingFromTx(t, W);
  assert.equal(r.length, 1);
  assert.ok(Math.abs(r[0].amount - 49.999995) < 1e-9);
});
test("someone else's stake withdrawn to the wallet is income", () => {
  const t = structuredClone(fx.txs.rent_refund_on_close);
  t.transaction.message.accountKeys[1] = { pubkey: "StakeAcc" };
  t.transaction.message.instructions = [{ program: "stake", programId: "Stake11111111111111111111111111111111111111", parsed: { type: "withdraw", info: { stakeAccount: "StakeAcc", destination: W, withdrawAuthority: "OtherAuth", lamports: 10e9 } } }];
  t.meta.preBalances = [1000000000, 10e9];
  t.meta.postBalances = [1000000000 + 10e9, 0];
  t.meta.preTokenBalances = [];
  assert.equal(incomingFromTx(t, W).length, 1);
});
test("someone else's wrapped SOL account closed into the wallet: the 5 SOL and its rent are a payment", () => {
  const t = structuredClone(fx.txs.rent_refund_on_close);
  t.meta.preBalances = [1000000000, 5e9 + 2039280];
  t.meta.postBalances = [1000000000 + 5e9 + 2039280, 0];
  t.meta.preTokenBalances = [{ accountIndex: 1, owner: "SomeoneElse", mint: "So11111111111111111111111111111111111111112", uiTokenAmount: { amount: String(5e9), decimals: 9, uiAmountString: "5" } }];
  t.transaction.message.accountKeys[0].signer = false;
  t.transaction.message.accountKeys.unshift({ pubkey: "FeePayerX", signer: true });
  t.meta.preBalances.unshift(1e9); t.meta.postBalances.unshift(1e9 - 5000);
  t.meta.preTokenBalances[0].accountIndex = 2;
  const r = incomingFromTx(t, W);
  assert.equal(r.length, 1);
  assert.equal(r[0].amount, 5.00203928);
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
  assert.match(reason, /Tiny amount/);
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
  // An exchange wallet: the token account list is far too large. The body is cut off while it
  // streams in, and the statement is partial and honest (the wallet's own payments), not a 502.
  const vBig = variant("Big");
  let bigChunks = 0;
  const hugeBody = () => new Response(new ReadableStream({
    pull(c) {
      bigChunks++;
      if (bigChunks > 200) return c.close(); // 200 MB if nobody stops reading
      c.enqueue(new Uint8Array(1024 * 1024).fill(32));
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
  const bigBaseNet = mock(vBig.tx, "ok");
  const hugeSp = await run(async (url, init) => (init?.body && JSON.parse(init.body).method === "getTokenAccountsByOwner" ? hugeBody() : bigBaseNet(url, init)), vBig.wallet);
  test("token accounts too large to download: a partial statement with the real cause, never a 502", () => {
    assert.equal(hugeSp.status, "ready");
    assert.equal(hugeSp.rows.length, 1);
    assert.equal(hugeSp.scan.truncated, true);
    assert.ok(hugeSp.scan.reasons.includes("Too many token accounts to list: only payments straight to the wallet are included"), hugeSp.scan.reasons.join("; "));
    assert.ok(!hugeSp.scan.reasons.includes("Too many token accounts to read in one statement"), hugeSp.scan.reasons.join("; ")); // none were read
    assert.ok(bigChunks < 2 * 40, `read ${bigChunks} MB, the cap is 32 MB per answer`); // cut off at the cap, two programs
  });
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

  // Signed statement: canonical form, hash, signature, link, recheck, verdict.
  const st = await import("../lib/statement.ts");
  const { recheck } = await import("../lib/recheck.ts");
  const { ed25519 } = await import("@noble/curves/ed25519.js");
  const bs58 = (await import("bs58")).default;
  const secret = ed25519.utils.randomSecretKey();
  const signer = bs58.encode(ed25519.getPublicKey(secret));
  const signIt = async (x) => bs58.encode(ed25519.sign(new TextEncoder().encode(st.signMessage(x, await st.statementHash(x))), secret));
  const realSig = "5".repeat(87) + "S";
  // A wallet whose address is the test key, receiving the same 40 USDC, with a real-length signature.
  const vs = { tx: JSON.parse(JSON.stringify(baseTx).replaceAll(W, signer).replaceAll("sigAta", realSig)), wallet: signer };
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
    assert.equal(st.validateCanon(JSON.parse(JSON.stringify(c))).wallet, signer);
  });
  const edits = [
    (x) => (x.rows[0].amount = "40.000000001"),
    (x) => (x.rows[0].fiatRate = (Number(x.rows[0].fiatRate) + 0.000001).toFixed(6)),
    (x) => (x.totals.market = "0.01"),
    (x) => (x.currency = "EUR"),
    (x) => (x.to = "2025-11-22"),
    (x) => (x.incomplete.scan = !x.incomplete.scan),
    (x) => x.excluded.push({ signature: realSig, mint: fx.usdc }),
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
  const sig = await signIt(c);
  const message = st.signMessage(c, hash);
  const tampered = JSON.parse(JSON.stringify(c));
  tampered.rows[0].amount = "140.000000000";
  const tamperedOk = await st.verifyStatement(tampered, sig);
  test("a test key signature is checked, and an edit breaks the check", () => {
    assert.match(message, /^Payslip v1\nWallet: .+\nPeriod: 2025-11-19 to 2025-11-21\nCurrency: UAH\nRows: 1\nMarket total: \d+\.\d\d\nNBU total: \d+\.\d\d\nStatement hash: sha256:/);
    assert.equal(st.verifySignature(message, sig, signer), true);
    assert.equal(tamperedOk, false);
    assert.equal(st.verifySignature(message, sig, "11111111111111111111111111111111"), false);
    // Forged signature R = identity point, s = 0: passes ZIP-215 on small-order keys, must fail here.
    const forged = bs58.encode(Uint8Array.from([1, ...new Array(63).fill(0)]));
    assert.equal(st.verifySignature(message, forged, "11111111111111111111111111111111"), false);
    assert.equal(st.verifySignature(message, forged, "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM"), false);
  });

  // Link: round trip, size limits, damaged input.
  const enc = await st.encodeLink({ c, sig });
  const dec = await st.decodeLink("#" + enc.fragment);
  const big = JSON.parse(JSON.stringify(c));
  big.rows = Array.from({ length: 150 }, () => ({ ...c.rows[0], signature: bs58.encode(ed25519.utils.randomSecretKey()) + bs58.encode(ed25519.utils.randomSecretKey()), amount: Math.random().toFixed(9) }));
  big.excluded = Array.from({ length: 300 }, () => ({ signature: bs58.encode(ed25519.utils.randomSecretKey()).repeat(2), mint: fx.usdc }));
  const bigEnc = await st.encodeLink({ c: big, sig });
  const deflateB64 = async (text) => {
    const z = new Uint8Array(await new Response(new Blob([new TextEncoder().encode(text)]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
    return Buffer.from(z).toString("base64url");
  };
  const damaged = async (f) => {
    try {
      await st.decodeLink(f);
      return "decoded";
    } catch (e) {
      return e instanceof st.DamagedLink ? e.message : `raw ${e?.name}`;
    }
  };
  const bomb = await deflateB64(" ".repeat(2 * 1024 * 1024)); // 2 MB of spaces, a few KB compressed
  const badTs = JSON.parse(JSON.stringify(c));
  badTs.rows[0].ts = "abc";
  const badTs2 = JSON.parse(JSON.stringify(c));
  badTs2.rows[0].ts = "99999999999";
  const results = {
    tooLong: await damaged("A".repeat(st.MAX_FRAGMENT_CHARS + 1)),
    garbage: await damaged("%%%not-base64%%%"),
    truncated: await damaged(enc.fragment.slice(0, Math.floor(enc.fragment.length / 2))),
    bomb: await damaged(bomb),
    schema: await damaged(await deflateB64(st.canonicalJson({ c: badTs, sig }))),
    future: await damaged(await deflateB64(st.canonicalJson({ c: badTs2, sig }))),
  };
  test("link: round trip; over 16 KB refused; long, broken, truncated, bomb and bad-schema links give the plain 'damaged' text", () => {
    assert.ok(enc.fragment && /^[A-Za-z0-9_-]+$/.test(enc.fragment));
    assert.deepEqual(dec, { c, sig });
    assert.equal(bigEnc.fragment, null);
    assert.ok(bigEnc.bytes > st.MAX_LINK_BYTES);
    assert.ok(bomb.length < st.MAX_FRAGMENT_CHARS); // small enough to pass the length check, stopped while inflating
    for (const [k, v] of Object.entries(results)) assert.equal(v, st.DAMAGED, k);
  });

  // Recheck on the mocked network, then the verdict.
  const recheckOn = async (net, x) => {
    globalThis.fetch = net;
    try {
      return await recheck(x);
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const fresh = await recheckOn(signedNet, c);
  const checks = st.checkRows(c, fresh.rows);
  const cov = st.checkCoverage(c, fresh.coverage);
  const exNone = st.checkExcluded(c, fresh.excluded);
  const v = st.verdict(c, true, checks, exNone, st.compareTotals(c), cov);
  test("recheck matches on the mocked network; the verdict is green only with signature, rows, totals and coverage", () => {
    assert.equal(fresh.status, "ready");
    assert.ok(checks.every((k) => k.ok), JSON.stringify(checks));
    assert.deepEqual(fresh.coverage.incoming, [{ signature: realSig, mint: fx.usdc, ts: Number(c.rows[0].ts) }]);
    assert.equal(cov.ok, true, cov.text);
    assert.equal(v.ok, true);
    assert.equal(v.tone, "green");
    assert.equal(v.headline, "1 of 1 row recomputed and matches");
    assert.deepEqual(v.lines.map((l) => l.state), ["ok", "ok", "ok", "ok", "ok"]);
    const forged = st.verdict(c, false, checks, exNone, st.compareTotals(c), st.checkCoverage(c, null, false));
    assert.equal(forged.headline, "Changed after signing, or not signed by this wallet");
    assert.equal(forged.lines[4].text, "Coverage: not checked, because the signature does not match");
  });
  const offByKopek = JSON.parse(JSON.stringify(c));
  offByKopek.totals.market = (Number(c.totals.market) + 0.01).toFixed(2);
  const nbuFlag = JSON.parse(JSON.stringify(c));
  nbuFlag.rows[0].nbuValue = null;
  nbuFlag.totals.nbu = "0.00";
  test("totals must equal the sum of the rows to the kopek, and incomplete flags are rebuilt from the rows", () => {
    assert.equal(st.compareTotals(c).ok, true);
    assert.equal(st.compareTotals(offByKopek).ok, false);
    assert.equal(st.verdict(offByKopek, true, checks, exNone, st.compareTotals(offByKopek), cov).headline, "Totals do not add up from the rows");
    assert.match(st.compareTotals(nbuFlag).reasons.join(";"), /nbu total is marked complete/);
  });
  const rateMoved = (k) => fresh.rows.map((r) => ({ ...r, fiatRate: r.fiatRate * k, realisableFiat: r.realisableFiat == null ? null : r.realisableFiat * k }));
  test("a market rate revised after signing (under 0.1%) is told apart from a changed row", () => {
    const small = st.checkRows(c, rateMoved(1.0005))[0];
    assert.equal(small.ok, false);
    assert.equal(small.rateOnly, true, JSON.stringify(small));
    assert.match(small.reasons[0], /^market rate rechecked/);
    assert.notEqual(st.checkRows(c, rateMoved(1.01))[0].rateOnly, true);
    assert.notEqual(st.checkRows(st.editAmount(c, 0, 100), rateMoved(1.0005))[0].rateOnly, true);
    const forgedValue = JSON.parse(JSON.stringify(c));
    forgedValue.rows[0].fiatValue = (Number(c.rows[0].fiatValue) + 1).toFixed(2);
    assert.notEqual(st.checkRows(forgedValue, rateMoved(1.0005))[0].rateOnly, true);
    assert.equal(checks[0].rateOnly, undefined);
  });
  const edited = st.editAmount(c, 0, 100);
  const eChecks = st.checkRows(edited, fresh.rows);
  const eSigned = await st.verifyStatement(edited, sig);
  const eV = st.verdict(edited, eSigned, eChecks, exNone, st.compareTotals(edited), st.checkCoverage(edited, fresh.coverage, eSigned));
  test("'Try editing': the row, the totals and the signature all fail; the row value is recomputed", () => {
    assert.equal(edited.rows[0].amount, "140.000000000");
    assert.equal(edited.rows[0].fiatValue, (140 * Number(c.rows[0].usdPrice) * Number(c.rows[0].fiatRate)).toFixed(2));
    assert.equal(edited.totals.market, c.totals.market);
    assert.equal(eChecks[0].ok, false);
    assert.ok(eChecks[0].reasons.includes("amount on chain is 40, link says 140"), eChecks[0].reasons.join("; "));
    assert.equal(eSigned, false);
    assert.equal(eV.ok, false);
    assert.equal(eV.headline, "Changed after signing, or not signed by this wallet");
    assert.deepEqual(eV.lines.map((l) => l.state), ["fail", "fail", "ok", "fail", "fail"]);
    assert.equal(eV.tone, "red");
  });

  // A real payment moved to "excluded", or marked "not priced": both must turn the verdict red.
  const hidden = JSON.parse(JSON.stringify(c));
  hidden.excluded = [{ signature: c.rows[0].signature, mint: c.rows[0].mint }];
  hidden.rows = [];
  hidden.totals = { market: "0.00", nbu: "0.00", realisable: "0.00" };
  const hiddenFresh = await recheckOn(signedNet, hidden);
  const hiddenEx = st.checkExcluded(hidden, hiddenFresh.excluded);
  const hiddenV = st.verdict(hidden, true, st.checkRows(hidden, hiddenFresh.rows), hiddenEx, st.compareTotals(hidden), st.checkCoverage(hidden, hiddenFresh.coverage));
  test("a regular payment moved to 'excluded' fails: 'this payment was excluded, but it is a regular payment of 40 USDC'", () => {
    assert.equal(hiddenEx[0].ok, false);
    assert.equal(hiddenEx[0].reasons[0], "this payment was excluded, but it is a regular payment of 40 USDC");
    assert.equal(hiddenV.tone, "red");
    assert.equal(hiddenV.headline, "1 excluded payment is a regular payment left out of the totals");
  });
  const unpriced = JSON.parse(JSON.stringify(c));
  Object.assign(unpriced.rows[0], { status: "not_priced", usdPrice: null, priceRoute: null, pointTs: null, fiatRate: null, nbuRate: null, fiatValue: null, nbuValue: null, realisableValue: null });
  unpriced.totals = { market: "0.00", nbu: "0.00", realisable: "0.00" };
  unpriced.incomplete = { market: true, nbu: true, realisable: true, scan: false };
  const unpricedFresh = await recheckOn(signedNet, unpriced);
  const unpricedChecks = st.checkRows(unpriced, unpricedFresh.rows);
  const unpricedV = st.verdict(unpriced, true, unpricedChecks, [], st.compareTotals(unpriced), st.checkCoverage(unpriced, unpricedFresh.coverage));
  test("a payment marked 'not priced' that has a price fails, and the verdict is red", () => {
    assert.equal(unpricedChecks[0].ok, false);
    assert.match(unpricedChecks[0].reasons.join("; "), /^a price is available for this payment: \$0\.9998/);
    assert.equal(unpricedV.tone, "red");
    assert.equal(unpricedV.headline, "1 of 1 row does not match");
  });
  // Honest gaps: everything checks out, but the statement says it is incomplete.
  const cut = JSON.parse(JSON.stringify(c));
  cut.incomplete = { market: true, nbu: true, realisable: true, scan: true };
  const cutFresh = await recheckOn(signedNet, cut); // a cut statement is listed on chain too
  const cutV = st.verdict(cut, true, checks, [], st.compareTotals(cut, cutFresh.rows), st.checkCoverage(cut, cutFresh.coverage));
  const honestNp = JSON.parse(JSON.stringify(unpriced));
  const npV = st.verdict(honestNp, true, [{ ok: true, reasons: [] }], [], st.compareTotals(honestNp), st.checkCoverage(honestNp, { onChain: 1, capped: false, incoming: [pair0()] }));
  function pair0() {
    return { signature: c.rows[0].signature, mint: c.rows[0].mint };
  }
  const ten = Array.from({ length: 10 }, (_, i) => ({ ok: i !== 3, reasons: [] }));
  const tenC = JSON.parse(JSON.stringify(c));
  tenC.rows = Array.from({ length: 10 }, () => c.rows[0]);
  test("an incomplete statement that matches is yellow, never green; plurals read right", () => {
    assert.equal(cutV.tone, "yellow");
    assert.equal(cutV.headline, "Matches, but the statement is incomplete: it covers only the newest 1 transaction of the period");
    assert.equal(cutV.lines[4].state, "warn");
    assert.equal(npV.tone, "yellow");
    assert.equal(npV.headline, "Matches, but the statement is incomplete: 1 payment without a price");
    assert.equal(st.verdict(tenC, true, ten, [], { ok: true, reasons: [] }, { ok: true, text: "x", missing: [] }).headline, "1 of 10 rows does not match");
    assert.equal(st.verdict(tenC, true, ten.map(() => ({ ok: false, reasons: [] })), [], { ok: true, reasons: [] }, { ok: true, text: "x", missing: [] }).headline, "10 of 10 rows do not match");
  });

  // Statement-level honesty: exclusion rules, coverage tied to rows.
  const bonk = "Bonk".padEnd(44, "z");
  // The chain really shows 40 of this token arriving; the statement's rules would drop it.
  const spamSig = "6".repeat(87) + "S"; // its own signature, so the cached USDC transaction is not reused
  const spamTx = JSON.parse(JSON.stringify(vs.tx).replaceAll(fx.usdc, bonk).replaceAll(realSig, spamSig));
  const spamChain = mock(spamTx, "ok");
  const spamNet = async (url, init) => {
    const u = String(url);
    if (u.includes(bonk) && u.includes("/info")) return json({ data: { attributes: { symbol: "BONKZ", name: "Spam", coingecko_coin_id: null, gt_score: 5 } } });
    if (u.includes(bonk) && u.includes("/pools")) return json({ data: [] });
    return spamChain(url, init);
  };
  const spam = JSON.parse(JSON.stringify(c));
  spam.rows[0].mint = bonk;
  spam.rows[0].signature = spamSig;
  const spamFresh = await recheckOn(spamNet, spam);
  const spamCheck = st.checkRows(spam, spamFresh.rows)[0];
  // A row whose transaction shows no incoming transfer of its mint: no CoinGecko call at all.
  const ghost = JSON.parse(JSON.stringify(c));
  ghost.rows[0].mint = "Ghost".padEnd(44, "z");
  const cgCalls = [];
  const watchNet = async (url, init) => {
    const u = String(url);
    if (/coingecko|geckoterminal/.test(u)) cgCalls.push(u);
    return signedNet(url, init);
  };
  const ghostFresh = await recheckOn(watchNet, ghost);
  const ghostCheck = st.checkRows(ghost, ghostFresh.rows)[0];
  const pair = { signature: realSig, mint: fx.usdc };
  const other = { signature: "4".repeat(88), mint: fx.usdc };
  test("no incoming transfer of the row's mint on chain: the row fails and CoinGecko is not asked", () => {
    assert.equal(ghostFresh.rows[0].amount, 0);
    assert.equal(ghostCheck.ok, false);
    assert.match(ghostCheck.reasons.join("; "), /amount on chain is 0, link says 40/);
    assert.equal(cgCalls.filter((u) => u.includes("Ghost")).length, 0);
    assert.equal(cgCalls.length, 0);
  });
  test("a row the statement's own rules would exclude fails as 'token would be excluded'", () => {
    assert.equal(spamCheck.ok, false);
    assert.ok(spamCheck.reasons.includes("token would be excluded: Unlisted token with no trading pool"), spamCheck.reasons.join("; "));
  });
  test("coverage is tied to the rows: a missing incoming payment or a different count fails, whatever the link claims", () => {
    assert.equal(st.checkCoverage(c, { onChain: 1, capped: false, incoming: [pair] }).ok, true);
    const miss = st.checkCoverage(c, { onChain: 2, capped: false, incoming: [pair, other] });
    assert.equal(miss.ok, false);
    assert.equal(miss.missing.length, 1);
    assert.match(miss.text, /^1 incoming payment in this period is not in the statement: 44444444\.\.\. \(USDC\)/);
    assert.equal(st.checkCoverage(c, { onChain: 0, capped: false, incoming: [pair] }).ok, false); // fewer on chain than claimed
    const withExcluded = JSON.parse(JSON.stringify(c));
    withExcluded.excluded = [other];
    withExcluded.coverage.count = "2";
    assert.equal(st.checkCoverage(withExcluded, { onChain: 2, capped: false, incoming: [pair, other] }).ok, true);
    assert.equal(st.checkCoverage(c, { onChain: 1, capped: true, incoming: [pair] }).ok, false);
  });

  // A statement that says it is cut: checked on chain from its cut point on.
  const at = Number(c.coverage.from);
  const late = { signature: "7".repeat(88), mint: fx.usdc, ts: at + 60 };
  const early = { ...other, ts: at - 3600 }; // before the cut: allowed to be left out
  const cutCov = (extra = {}) => ({ onChain: 2, capped: true, incoming: [{ ...pair, ts: at }, early], times: [at, at - 3600], listedFrom: at - 3600, unread: [], ...extra });
  const honestCut = st.checkCoverage(cut, cutCov());
  const lateCut = st.checkCoverage(cut, cutCov({ incoming: [late, { ...pair, ts: at }, early], times: [at + 60, at, at - 3600] }));
  const lateV = st.verdict(cut, true, checks, [], st.compareTotals(cut), lateCut);
  const stamp = new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  test("a cut statement is checked on chain: a payment after the cut point that is missing turns it red, yellow only after the check", () => {
    assert.equal(cutFresh.status, "ready");
    assert.ok(cutFresh.coverage && cutFresh.coverage.times.length === 1, JSON.stringify(cutFresh.coverage));
    assert.equal(st.checkCoverage(cut, cutFresh.coverage).partial, true);
    assert.equal(honestCut.ok, true);
    assert.equal(honestCut.partial, true);
    assert.equal(lateCut.ok, false);
    assert.equal(lateCut.text, `the statement says it covers the newest 1 transaction, but 1 incoming payment after ${stamp} is missing`);
    assert.equal(lateV.tone, "red");
    assert.equal(lateV.lines[4].state, "fail");
    // one more transaction since the cut, even without a payment in it: the count does not match
    const more = st.checkCoverage(cut, cutCov({ times: [at + 5, at, at - 3600] }));
    assert.equal(more.ok, false);
    assert.match(more.text, /^the statement says it covers the newest 1 transaction, but on chain there are 2 transactions since /);
    // a listing that stops before reaching the cut point says nothing, so it is not yellow
    assert.equal(st.checkCoverage(cut, cutCov({ times: [at + 60] , incoming: [late] })).ok, false);
    assert.equal(st.checkCoverage(cut, null).ok, false);
  });
  const notChecked = (extra) => st.checkCoverage(cut, cutCov({ reasons: ["1 token account could not be read"], ...extra }));
  test("a cut statement is 'not checked' when something after the cut point was not listed or not read; block time 0 says nothing", () => {
    const hole = notChecked({ listedFrom: null });
    assert.equal(hole.ok, false);
    assert.equal(hole.text, `not checked, because the transactions after ${stamp} could not all be listed on chain (1 token account could not be read)`);
    assert.equal(notChecked({ listedFrom: at + 30 }).ok, false); // listing stopped after the cut point
    assert.equal(notChecked({ listedFrom: 0 }).ok, false);
    const unread = notChecked({ unread: [at + 10] });
    assert.equal(unread.ok, false);
    assert.match(unread.text, /^not checked, because 1 transaction after .+ could not be read \(1 token account could not be read\)$/);
    assert.equal(notChecked({ unread: [0] }).ok, false); // an unread transaction without a time may be after the cut
    assert.equal(notChecked({ unread: [at - 100] }).ok, true); // before the cut: does not matter
    // a block time of 0 in the list does not show that the listing reached the cut point
    assert.equal(st.checkCoverage(cut, { onChain: 2, capped: true, incoming: [{ ...pair, ts: at }], times: [at, 0] }).ok, false);
    assert.match(st.verdict(cut, true, checks, [], st.compareTotals(cut), hole).lines[4].text, /^Coverage: not checked/);
  });

  // NBU total in a UAH statement: required when there is an NBU rate, and rebuilt from the fresh rows.
  const noNbu = JSON.parse(JSON.stringify(c));
  noNbu.totals.nbu = null;
  const noNbuT = st.compareTotals(noNbu, fresh.rows);
  const noNbuV = st.verdict(noNbu, true, checks, exNone, noNbuT, cov);
  const shifted = JSON.parse(JSON.stringify(c)); // rows and total agree in the link, not with the chain
  shifted.rows[0].nbuValue = (Number(c.rows[0].nbuValue) + 100).toFixed(2);
  shifted.totals.nbu = (Number(c.totals.nbu) + 100).toFixed(2);
  const usd = JSON.parse(JSON.stringify(c));
  usd.currency = "USD";
  usd.totals.nbu = null;
  usd.incomplete.nbu = false;
  for (const r of usd.rows) (r.nbuRate = null), (r.nbuValue = null);
  test("UAH statement with no NBU total while an NBU rate exists is red 'NBU total is missing'; recheck rebuilds the NBU total from the rows", () => {
    assert.ok(c.rows[0].nbuRate != null && c.totals.nbu != null);
    assert.deepEqual(noNbuT.reasons, ["NBU total is missing"]);
    assert.equal(noNbuV.tone, "red");
    assert.equal(noNbuV.headline, "NBU total is missing");
    assert.equal(st.compareTotals(c, fresh.rows).ok, true);
    assert.equal(st.compareTotals(shifted).ok, true); // the link alone adds up
    assert.match(st.compareTotals(shifted, fresh.rows).reasons.join("; "), /^payments found again add up to .+ at the NBU rate, the total says /);
    assert.equal(st.compareTotals(usd, fresh.rows.map((f) => ({ ...f, nbuRate: null }))).ok, true);
  });

  // Invoices (Solana Pay): reference, payment link, recognition in a transaction, recheck, underpayment.
  const inv = await import("../lib/invoice.ts");
  const { createHash } = await import("node:crypto");
  const { checkInvoice } = await import("../lib/incoming.ts");
  const recipientA = signer;
  const refA7 = inv.invoiceRef(recipientA, 7);
  test("invoice reference is deterministic: base58(sha256('payslip-invoice-v1:' + recipient + ':' + n)), 32 bytes", () => {
    assert.equal(refA7, inv.invoiceRef(recipientA, 7));
    assert.equal(refA7, bs58.encode(createHash("sha256").update(`payslip-invoice-v1:${recipientA}:7`).digest()));
    assert.equal(bs58.decode(refA7).length, 32);
    assert.notEqual(refA7, inv.invoiceRef(recipientA, 8));
    assert.notEqual(refA7, inv.invoiceRef(W, 7));
  });
  // A Solana Pay transfer request read back by the rules of the spec.
  const parsePay = (url) => {
    const m = /^solana:([1-9A-HJ-NP-Za-km-z]{32,44})\?(.*)$/.exec(url);
    assert.ok(m, url);
    const pairs = m[2].split("&").map((kv) => kv.split("="));
    for (const [, v] of pairs) assert.ok(!/[ :/?#\[\]@!$'()*+,;]/.test(v), `not encoded: ${v}`);
    return { recipient: m[1], keys: pairs.map(([k]) => k), get: (k) => decodeURIComponent(pairs.find(([x]) => x === k)?.[1] ?? "") , raw: m[2] };
  };
  const usdcA = inv.usdcFor(20000, 45.32);
  const payUrl = inv.invoiceUrl(recipientA, 7, usdcA);
  const pay = parsePay(payUrl);
  test("Solana Pay link: field order, plain decimal amount, USDC mint, reference, encoded label and message", () => {
    assert.equal(usdcA, "441.31"); // 20000 / 45.32 = 441.306..., rounded up to the cent
    assert.equal(inv.usdcFor(100, 50), "2.00");
    assert.equal(pay.recipient, recipientA);
    assert.deepEqual(pay.keys, ["amount", "spl-token", "reference", "label", "message", "memo"]);
    assert.equal(pay.get("memo"), `Invoice 7 ref ${refA7.slice(0, 8)}`);
    assert.equal(pay.get("amount"), "441.31");
    assert.match(pay.get("amount"), /^\d+(\.\d+)?$/); // no exponent, no trailing dot
    assert.equal(inv.payAmount("2.00"), "2");
    assert.equal(inv.payAmount(0.0000001), "0"); // never "1e-7"
    assert.equal(pay.get("spl-token"), "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    assert.equal(pay.get("reference"), refA7);
    assert.equal(pay.get("label"), "Payslip");
    assert.equal(pay.get("message"), "Invoice 7");
    assert.ok(pay.raw.endsWith(`&label=Payslip&message=Invoice%207&memo=Invoice%207%20ref%20${refA7.slice(0, 8)}`), pay.raw);
    assert.equal(inv.solanaPayUrl({ recipient: recipientA, amount: "1", reference: refA7, label: "A & B", message: "n°7/8" }).split("label=")[1], "A%20%26%20B&message=n%C2%B07%2F8&memo=n%C2%B07%2F8");
  });
  test("invoice amount: comma is the decimal separator, spaces split thousands, a ceiling on both sides, never an exponent", () => {
    assert.equal(inv.parseAmount("1500,50"), 1500.5);
    assert.equal(inv.parseAmount("1 500.50"), 1500.5);
    assert.equal(inv.parseAmount("1\u00a0500,5"), 1500.5);
    assert.equal(inv.parseAmount("20000"), 20000);
    for (const bad of ["1,500.50", "1.500,50", "1,5,0", "1e5", "-3", "0", "", "abc", "1500,505", "1234567890123456"]) assert.equal(inv.parseAmount(bad), null, bad);
    assert.equal(inv.validUsdc("441.31"), 441.31);
    assert.equal(inv.validUsdc(String(inv.MAX_USDC)), inv.MAX_USDC);
    for (const bad of ["10000000.01", "1e3", "0", "-1", "1.1234567", " 5", null]) assert.equal(inv.validUsdc(bad), null, String(bad));
    const top = inv.usdcFor(999_999_999_999_999, 0.0001);
    assert.match(inv.payAmount(top), /^\d+$/); // even far over the ceiling, no exponent
  });
  // The signed wallet's 40 USDC payment, with the reference of invoice 7 as one more read-only key.
  const invSig = "8".repeat(87) + "S";
  const invTx = JSON.parse(JSON.stringify(vs.tx).replaceAll(realSig, invSig));
  invTx.transaction.message.accountKeys.push({ pubkey: refA7, signer: false, writable: false });
  const invNet = mock(invTx, "ok");
  const invVariant = variant("Inv");
  const invVariantTx = JSON.parse(JSON.stringify(invVariant.tx));
  invVariantTx.transaction.message.accountKeys.push({ pubkey: inv.invoiceRef(invVariant.wallet, 7), signer: false, writable: false });
  const invSp = await run(mock(invVariantTx, "ok"), invVariant.wallet);
  const plainSp = await run(mock(variant("NoInv").tx, "ok"), variant("NoInv").wallet);
  test("the statement finds the invoice in the transaction by itself: 'For invoice 7' (never 'Paid', the amount asked is not on chain), and the link row carries it", () => {
    assert.deepEqual(inv.invoicesIn(invTx, recipientA), [7]);
    assert.equal(inv.invoiceOf(invTx, recipientA, fx.usdc), 7);
    assert.equal(inv.invoiceOf(invTx, recipientA, "So11111111111111111111111111111111111111112"), null); // invoices are in USDC
    assert.deepEqual(inv.invoicesIn(invTx, W), []); // another wallet's references do not match
    assert.equal(invSp.status, "ready");
    assert.equal(invSp.rows[0].invoice, "7");
    assert.equal(invSp.rows[0].senderLabel, "For invoice 7");
    assert.doesNotMatch(invSp.rows[0].senderLabel, /paid/i);
    assert.equal(st.canonical(invSp).rows[0].invoice, "7");
    assert.equal(plainSp.rows[0].invoice, null);
    assert.equal(plainSp.rows[0].senderLabel, ""); // no invented sender label
    assert.equal("invoice" in st.canonical(plainSp).rows[0], false); // older links keep their hash
  });
  // A wallet that drops the reference (Phantom, 08.12.2026) still pays the tagged amount.
  const tagTx = (amountUnits) => {
    const t = JSON.parse(JSON.stringify(invTx).replaceAll(invSig, `tag${amountUnits}`.padEnd(88, "T")));
    const keys = t.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
    t.transaction.message.accountKeys = t.transaction.message.accountKeys.filter((k) => (typeof k === "string" ? k : k.pubkey) !== inv.invoiceRef(recipientA, 7));
    const delta = BigInt(amountUnits) - 40_000_000n;
    for (const b of t.meta.postTokenBalances) if (b.owner === recipientA && b.mint === fx.usdc) {
      b.uiTokenAmount.amount = String(BigInt(b.uiTokenAmount.amount) + delta);
      b.uiTokenAmount.uiAmount = Number(b.uiTokenAmount.amount) / 1e6;
      b.uiTokenAmount.uiAmountString = String(b.uiTokenAmount.uiAmount);
    }
    return { t, keys };
  };
  const withMemo = (t, text) => {
    const c = JSON.parse(JSON.stringify(t));
    c.transaction.message.instructions = [...(c.transaction.message.instructions ?? []), { program: "spl-memo", programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", parsed: text }];
    return c;
  };
  test("invoice number in the amount and the memo: the statement trusts a reference or a memo, never digits alone", () => {
    assert.equal(inv.taggedAmount("1.34", 7), "1.340007");
    assert.equal(inv.taggedAmount("441.31", 500), "441.310500");
    assert.equal(inv.invoiceTag(1.340007), 7);
    assert.equal(inv.invoiceTag(441.3105), 500);
    assert.equal(inv.invoiceTag(1.34), null);
    assert.equal(inv.invoiceTag(1.340501), null); // above the last invoice number
    assert.equal(inv.amountHint(inv.USDC_MINT, 0.450001, null), 1);
    assert.equal(inv.amountHint(inv.USDC_MINT, "0.450001", null), 1);
    assert.equal(inv.amountHint(inv.USDC_MINT, 0.450001, "1"), null); // labelled rows get no hint
    assert.equal(inv.amountHint("So11111111111111111111111111111111111111112", 0.450001, null), null); // USDC only
    assert.equal(inv.amountHint(inv.USDC_MINT, 9, null), null);
    assert.equal(inv.invoiceTag(0.000001), null); // address-poisoning dust is not an invoice
    const tagged = tagTx(40_000_007).t;
    assert.deepEqual(inv.invoiceNumbers(tagged, recipientA), []); // digits alone label nothing
    assert.equal(inv.invoiceOf(tagged, recipientA, fx.usdc), null);
    assert.deepEqual(inv.invoiceNumbers(withMemo(tagged, inv.invoiceMemo(recipientA, 7)), recipientA), [7]);
    assert.deepEqual(inv.invoiceNumbers(withMemo(tagged, "Invoice 7"), recipientA), []); // another service's memo
    assert.deepEqual(inv.invoiceNumbers(withMemo(tagged, inv.invoiceMemo(W, 7)), recipientA), []); // another wallet's invoice 7
    assert.deepEqual(inv.invoiceNumbers(withMemo(tagged, "invoice 7 please"), recipientA), []);
    assert.deepEqual(inv.invoiceNumbers(withMemo(invTx, "Invoice 9"), recipientA), [7]); // the reference decides when present
    // The invoice check counts a payment of exactly the amount asked, with no reference or memo.
    assert.equal(inv.paidForInvoice(tagged, recipientA, 7), 0);
    assert.equal(inv.paidForInvoice(tagged, recipientA, 7, 40.000007), 40.000007);
    assert.equal(inv.paidForInvoice(tagged, recipientA, 7, 41.000007), 0); // another amount
    assert.equal(inv.paidForInvoice(tagged, recipientA, 8, 40.000007), 0); // the digits name invoice 7
    assert.equal(inv.invoiceStatus([tagged], recipientA, 7, 40.000007).status, "paid");
  });
  // Recheck: the reference of the claimed invoice number is derived again and looked for.
  const invC = JSON.parse(JSON.stringify(c));
  invC.rows[0].signature = invSig;
  invC.rows[0].invoice = "7";
  const forgedInv = JSON.parse(JSON.stringify(invC));
  forgedInv.rows[0].invoice = "8";
  const noRefInv = JSON.parse(JSON.stringify(c));
  noRefInv.rows[0].invoice = "7";
  const invFresh = await recheckOn(invNet, invC);
  const forgedFresh = await recheckOn(invNet, forgedInv);
  const noRefFresh = await recheckOn(signedNet, noRefInv);
  const forgedChecks = st.checkRows(forgedInv, forgedFresh.rows);
  const forgedV = st.verdict(forgedInv, true, forgedChecks, [], st.compareTotals(forgedInv, forgedFresh.rows), st.checkCoverage(forgedInv, { onChain: 1, capped: false, incoming: [{ signature: invSig, mint: fx.usdc }] }));
  test("recheck derives the invoice reference again: a wrong invoice number, or one the transaction lacks, turns the row red", () => {
    assert.ok(st.checkRows(invC, invFresh.rows)[0].ok, JSON.stringify(st.checkRows(invC, invFresh.rows)));
    assert.equal(forgedChecks[0].ok, false);
    assert.ok(forgedChecks[0].reasons.includes("this transaction does not refer to invoice 8"), forgedChecks[0].reasons.join("; "));
    assert.equal(forgedV.tone, "red");
    assert.equal(st.checkRows(noRefInv, noRefFresh.rows)[0].reasons[0], "this transaction does not refer to invoice 7");
    assert.equal(st.validateCanon(JSON.parse(JSON.stringify(invC))).rows[0].invoice, "7");
    for (const bad of ["0", "501", "07", "x", 7]) {
      const x = JSON.parse(JSON.stringify(invC));
      x.rows[0].invoice = bad;
      assert.throws(() => st.validateCanon(x), st.DamagedLink, String(bad));
    }
  });
  // Payment status. The reference is flooded with junk; the payment is found through the
  // recipient's USDC account, and only transactions in both lists are read.
  const ataA = "UsdcAtaOfRecipientAAAAAAAAAAAAAAAAAAAAAAAAA";
  const junk = (i) => ({ signature: `junk${i}`.padEnd(88, "J"), blockTime: T + 100 - i, err: null });
  const statusNet = (refSigs, { reads, tx }) => async (url, init) => {
    const { method, params } = init?.body ? JSON.parse(init.body) : {};
    const sigJson = (list) => json({ result: list });
    if (method === "getTokenAccountsByOwner") return json({ result: { value: params[1]?.mint === fx.usdc ? [{ pubkey: ataA }] : [] } });
    if (method === "getSignaturesForAddress") {
      const list = params[0] === ataA ? [{ signature: tx ? tx.transaction.signatures[0] : invSig, blockTime: T, err: null }, { signature: "older".padEnd(88, "O"), blockTime: T - 5000, err: null }] : refSigs(params[0]);
      const from = params[1].before ? list.findIndex((s) => s.signature === params[1].before) + 1 : 0;
      return sigJson(list.slice(from, from + params[1].limit));
    }
    if (method === "getTransaction") {
      reads.push(params[0]);
      return json({ result: tx && params[0] === tx.transaction.signatures[0] ? { ...tx, blockTime: T } : params[0] === invSig ? { ...invTx, blockTime: T } : null });
    }
    return invNet(url, init);
  };
  const flood = Array.from({ length: 25 }, (_, i) => junk(i));
  const ref7 = (addr) => (addr === refA7 ? [...flood.slice(0, 12), { signature: invSig, blockTime: T, err: null }, ...flood.slice(12)] : []);
  const small = { page: 5, refPages: 10, accountPages: 3, reads: 10, junkReads: 60, wave: 4 };
  const statusOn = async (refSigs, n, expected, lim = small, budget = new Budget(200, 20_000), tx) => {
    const reads = [];
    globalThis.fetch = statusNet(refSigs, { reads, tx });
    try {
      return { r: await checkInvoice(recipientA, n, expected, budget, lim), reads };
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const sLess = await statusOn(ref7, 7, 441.31);
  const sPaid = await statusOn(ref7, 7, 40);
  const sNone = await statusOn(() => [], 9, 40);
  const sCut = await statusOn(ref7, 7, 40, { ...small, refPages: 2 }); // the reference list is longer than the limit
  const ref11 = inv.invoiceRef(recipientA, 11);
  const sBudget = await statusOn((addr) => (addr === ref11 ? flood : []), 11, 40, small, new Budget(3, 20_000)); // calls run out on a long list
  test("invoice status: paid, paid less, not paid yet; junk on the reference is listed, not read", () => {
    assert.equal(sLess.r.status, "less");
    assert.equal(sLess.r.amount, 40);
    assert.equal(sLess.r.expected, 441.31);
    assert.equal(sLess.r.signature, invSig);
    assert.equal(sLess.r.complete, true);
    assert.equal(sPaid.r.status, "paid");
    assert.deepEqual([...sLess.reads, ...sPaid.reads].filter((x) => x.startsWith("junk")), []); // 25 junk transactions never read
    assert.equal(sNone.r.status, "none");
    assert.equal(sNone.r.complete, true);
    assert.equal(inv.invoiceStatus([invTx], recipientA, 7, 40.000001).status, "less"); // compared in base units
    const invTx2 = JSON.parse(JSON.stringify(invTx).replaceAll(invSig, "9".repeat(87) + "S"));
    assert.equal(inv.invoiceStatus([invTx, invTx2], recipientA, 7, 80).status, "paid"); // two payments add up
    assert.equal(inv.invoiceStatus([invTx, invTx], recipientA, 7, 80).status, "less"); // the same one is counted once
    assert.equal(inv.invoiceStatus([], recipientA, 7, 1).status, "none");
  });
  // Its own page size: the RPC cache must not hand back the account list of an earlier check.
  const sByAmount = await statusOn(() => [], 7, 40.000007, { ...small, page: 6, reads: 11 }, undefined, tagTx(40_000_007).t);
  const sByAmountOther = await statusOn(() => [], 8, 40.000008, { ...small, page: 6, reads: 11 }, undefined, tagTx(40_000_007).t);
  const sByAmountShort = await statusOn(() => [], 9, 40.000009, { ...small, page: 7, reads: 1 }, undefined, tagTx(40_000_007).t);
  test("invoice status: with no transaction on the reference, the newest USDC payments are read and the tagged amount is found", () => {
    assert.equal(sByAmount.r.status, "paid");
    assert.equal(sByAmount.r.amount, 40.000007);
    assert.ok(sByAmount.r.notes[0].startsWith("Found by the exact amount asked"), sByAmount.r.notes.join("; "));
    assert.equal(sByAmountOther.r.status, "none"); // the digits name invoice 7, not 8
    assert.equal(sByAmountOther.r.complete, true);
    assert.equal(sByAmountShort.r.complete, false); // junk after the payment could hide it: never a plain "Not paid yet"
    assert.ok(sByAmountShort.r.notes.includes("only the newest 1 USDC payments were looked at for a payment without the reference key"), sByAmountShort.r.notes.join("; "));
  });
  test("invoice status: a search stopped by the page limit or the call budget says 'not checked fully'", () => {
    assert.equal(sCut.r.complete, false);
    assert.ok(sCut.r.notes.some((t) => t.startsWith("not checked fully")), sCut.r.notes.join("; "));
    assert.equal(sBudget.r.complete, false);
    assert.equal(sBudget.r.status, "none");
    assert.ok(sBudget.r.notes.some((t) => t.startsWith("not checked fully")));
  });
  // 51 junk transactions carry the reference and the recipient's USDC account (read-only), so they
  // sit in both lists and are newer than the real payment. They pay nothing, so they do not use up
  // the 50 useful reads, and the older payment is still found with the real limits.
  const junkTx = (i) => {
    const t = JSON.parse(JSON.stringify(invTx).replaceAll(invSig, junk(i).signature));
    t.meta.postTokenBalances = JSON.parse(JSON.stringify(t.meta.preTokenBalances ?? []));
    t.meta.postBalances = [...(t.meta.preBalances ?? [])];
    return { ...t, blockTime: junk(i).blockTime };
  };
  const refSpam = Array.from({ length: 51 }, (_, i) => junk(i));
  const spamList = [...refSpam, { signature: invSig, blockTime: T, err: null }];
  const spamReads = [];
  globalThis.fetch = async (url, init) => {
    const { method, params } = init?.body ? JSON.parse(init.body) : {};
    if (method === "getTokenAccountsByOwner") return json({ result: { value: params[1]?.mint === fx.usdc ? [{ pubkey: ataA }] : [] } });
    if (method === "getSignaturesForAddress") {
      const list = params[0] === ataA || params[0] === refA7 ? spamList : [];
      const from = params[1].before ? list.findIndex((x) => x.signature === params[1].before) + 1 : 0;
      return json({ result: list.slice(from, from + params[1].limit) });
    }
    if (method === "getTransaction") {
      spamReads.push(params[0]);
      const i = refSpam.findIndex((x) => x.signature === params[0]);
      return json({ result: params[0] === invSig ? { ...invTx, blockTime: T } : i >= 0 ? junkTx(i) : null });
    }
    return invNet(url, init);
  };
  let sSpam;
  try {
    sSpam = await checkInvoice(recipientA, 7, 40, new Budget(450, 20_000));
  } finally {
    globalThis.fetch = realFetch;
  }
  test("51 junk transactions on the recipient's USDC account do not hide an older real payment", () => {
    assert.equal(inv.paidForInvoice(junkTx(0), recipientA, 7), 0);
    assert.equal(sSpam.status, "paid");
    assert.equal(sSpam.signature, invSig);
    assert.equal(sSpam.complete, true);
    assert.equal(spamReads.filter((x) => x.startsWith("junk")).length, 51); // the payment itself may come from the cache
  });
  // One transaction that refers to invoices 3 and 7 of the same recipient counts for neither.
  const ambSig = "A".repeat(87) + "S";
  const ambTx = JSON.parse(JSON.stringify(invTx).replaceAll(invSig, ambSig));
  ambTx.transaction.message.accountKeys.push({ pubkey: inv.invoiceRef(recipientA, 3), signer: false, writable: false });
  const ambVariant = variant("Amb");
  const ambVariantTx = JSON.parse(JSON.stringify(ambVariant.tx));
  for (const k of [3, 7]) ambVariantTx.transaction.message.accountKeys.push({ pubkey: inv.invoiceRef(ambVariant.wallet, k), signer: false, writable: false });
  const ambSp = await run(mock(ambVariantTx, "ok"), ambVariant.wallet);
  const ambC = JSON.parse(JSON.stringify(c));
  ambC.rows[0].signature = ambSig;
  ambC.rows[0].invoice = "7";
  const ambFresh = await recheckOn(mock(ambTx, "ok"), ambC);
  const ambCheck = st.checkRows(ambC, ambFresh.rows)[0];
  test("a transaction that refers to two invoices of one recipient is ambiguous: no invoice in the statement, red on recheck, no payment", () => {
    assert.deepEqual(inv.invoicesIn(ambTx, recipientA), [3, 7]);
    assert.equal(inv.invoiceOf(ambTx, recipientA, fx.usdc), null);
    assert.equal(inv.paidForInvoice(ambTx, recipientA, 7), 0);
    assert.equal(inv.paidForInvoice(ambTx, recipientA, 3), 0);
    const s7 = inv.invoiceStatus([ambTx], recipientA, 7, 40);
    assert.equal(s7.status, "none");
    assert.ok(s7.notes.some((t) => t.endsWith("ambiguous: references invoices 3, 7")), s7.notes.join("; "));
    assert.equal(ambSp.rows[0].invoice, null);
    assert.equal(ambSp.rows[0].senderLabel, "ambiguous: references invoices 3, 7");
    assert.equal(ambCheck.ok, false);
    assert.ok(ambCheck.reasons.includes("invoice 7 is not counted: ambiguous: references invoices 3, 7"), ambCheck.reasons.join("; "));
  });

  // Recheck API: signature first, period checks, repeats, a row outside the period.
  const { periodError } = await import("../lib/guard.ts");
  test("period check is shared: bad dates, a future end and periods over 366 days are refused", () => {
    assert.equal(periodError("2025-11-19", "2025-11-21", "2026-12-04"), null);
    assert.match(periodError("2025-13-01", "2025-11-21", "2026-12-04"), /Dates must look like/);
    assert.match(periodError("2025-11-19", "abcd-ef-gh", "2026-12-04"), /Dates must look like/);
    assert.match(periodError("2026-12-01", "2026-12-05", "2026-12-04"), /future/);
    assert.match(periodError("2024-01-01", "2025-11-21", "2026-12-04"), /one year/);
    assert.match(periodError("2025-11-22", "2025-11-21", "2026-12-04"), /after the end/);
    assert.match(periodError("2026-02-30", "2026-03-01", "2026-12-04"), /Dates must look like/);
  });
  const { POST } = await import("../app/api/recheck/route.ts");
  let calls = 0;
  const counting = async (url, init) => {
    calls++;
    return signedNet(url, init);
  };
  const post = async (body) => {
    globalThis.fetch = counting;
    try {
      const r = await POST(new Request("http://x/api/recheck", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      return { status: r.status, body: await r.json() };
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const withPeriod = async (from, to) => {
    const x = JSON.parse(JSON.stringify(c));
    x.from = from;
    x.to = to;
    return { c: x, sig: await signIt(x) };
  };
  calls = 0;
  const rForged = await post({ c: tampered, sig });
  const callsAfterForged = calls;
  const rFuture = await post(await withPeriod("2025-11-19", "2999-01-01"));
  const rLong = await post(await withPeriod("2023-01-01", "2025-11-21"));
  const dupC = JSON.parse(JSON.stringify(c));
  dupC.rows = [c.rows[0], { ...c.rows[0] }];
  const rDup = await post({ c: dupC, sig: await signIt(dupC) });
  const outside = await withPeriod("2025-11-21", "2025-11-22"); // the payment (20.11) is before this period
  const rOut = await post(outside);
  const outChecks = rOut.status === 200 ? st.checkRows(outside.c, rOut.body.rows) : [];
  test("recheck API: a forged signature is refused before any external call; bad periods and repeats give 400", () => {
    assert.equal(rForged.status, 403);
    assert.equal(callsAfterForged, 0);
    for (const r of [rFuture, rLong, rDup]) assert.equal(r.status, 400);
    assert.match(rDup.body.error, /row repeats/i);
  });
  // Body limit: Content-Length first, then a streamed count, before any parsing.
  let pulled = 0;
  const endless = new ReadableStream({
    pull(ctrl) {
      pulled += 64 * 1024;
      ctrl.enqueue(new Uint8Array(64 * 1024).fill(32));
    },
  });
  const rDeclared = await POST(new Request("http://x/api/recheck", { method: "POST", headers: { "content-length": String(st.MAX_INFLATED_BYTES + 1) }, body: "{}" }));
  const rStream = await POST(new Request("http://x/api/recheck", { method: "POST", body: endless, duplex: "half" }));
  test("recheck body: a large Content-Length is refused at once, a long stream is cut right after 1 MB", () => {
    assert.equal(rDeclared.status, 413);
    assert.equal(rStream.status, 413);
    assert.ok(pulled <= st.MAX_INFLATED_BYTES + 3 * 64 * 1024, `read ${pulled} bytes`);
  });
  test("a row outside the signed period is one red row, not a refused recheck", () => {
    assert.equal(rOut.status, 200);
    assert.equal(outChecks[0].ok, false);
    assert.equal(outChecks[0].reasons[0], "outside the signed period");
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
  const { coveredSignatures, PAGE_SIZE: incoming_PAGE_SIZE } = await import("../lib/incoming.ts");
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
      return { sigs: snap.sigs.map((x) => x.signature).sort(), truncated: snap.truncated, reasons: snap.reasons, listedFrom: snap.listedFrom };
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
    assert.equal(c1.listedFrom, null); // accounts left unread: no time bounds what is missing
  });

  // Listing bounds for a cut statement: token accounts that fail, or a signature without a block time.
  const listing = async (tag, { accountsFail = false, undated = false } = {}) => {
    process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-bounds-"));
    const wallet = ("Bounds" + tag).padEnd(43, "B");
    globalThis.fetch = async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      const json = (body) => new Response(JSON.stringify(body), { status: 200 });
      if (method === "getTokenAccountsByOwner") return json(accountsFail ? { error: { code: -32010 } } : { result: { value: [] } });
      if (params[1].before) return json({ result: [] });
      const page = [{ signature: `${tag}:new`, blockTime: T0 + 5000, err: null }];
      if (undated) page.push({ signature: `${tag}:undated`, blockTime: 0, err: null });
      return json({ result: page });
    };
    try {
      return await coveredSignatures(wallet, T0, T0 + 86400, new Budget(500, 60_000));
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  // Over MAX_TX: the listing stops at the 300th transaction, whose second it shares with the 299th
  // (and maybe with unseen ones). Both are dropped and the bound is the next second.
  const tieWallet = "Tie".padEnd(43, "T");
  const tieTime = (page, k) => T0 + 50000 - (page * 100 + k) - (page === 2 && k === 99 ? -1 : 0);
  process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-tie-"));
  globalThis.fetch = async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    const json = (result) => new Response(JSON.stringify({ result }), { status: 200 });
    if (method === "getTokenAccountsByOwner") return json({ value: [] });
    const page = params[1].before ? Number(params[1].before.split(":")[1]) + 1 : 0;
    return json(Array.from({ length: 100 }, (_, k) => ({ signature: `tie:${page}:${k}`, blockTime: tieTime(page, k), err: null })));
  };
  let tie;
  try {
    tie = await coveredSignatures(tieWallet, T0, T0 + 86400, new Budget(500, 60_000));
  } finally {
    globalThis.fetch = realFetch;
  }
  const edge = tieTime(2, 99);
  test("two transactions in one block at the boundary: both left out, the listing promises 'from the next second'", () => {
    assert.equal(tieTime(2, 98), edge); // same second
    assert.equal(tie.truncated, true);
    assert.equal(tie.listedFrom, edge + 1);
    assert.equal(tie.sigs.length, 298);
    assert.ok(tie.sigs.every((s) => s.blockTime > edge));
    // A cut statement built on it starts at or after listedFrom, so the recheck can check it.
    const cutAt = Math.min(...tie.sigs.map((s) => s.blockTime));
    assert.ok(cutAt >= tie.listedFrom);
  });
  // A busy wallet: every page is mostly failed transactions, so the page limit stops the listing.
  // The cause shown is our limit, with advice to shorten the period, never "history is not available".
  process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-busy-"));
  globalThis.fetch = async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    const json = (result) => new Response(JSON.stringify({ result }), { status: 200 });
    if (method === "getTokenAccountsByOwner") return json({ value: [] });
    const page = params[1].before ? Number(params[1].before.split(":")[1]) + 1 : 0;
    return json(Array.from({ length: params[1].limit }, (_, k) => ({ signature: `busy:${page}:${k}`, blockTime: T0 + 80000 - page * 1000 - k / 10, err: k % 100 === 0 ? null : { InstructionError: [0, "Custom"] } })));
  };
  let busy;
  try {
    busy = await coveredSignatures("Busy".padEnd(43, "B"), T0, T0 + 86400, new Budget(500, 60_000));
  } finally {
    globalThis.fetch = realFetch;
  }
  test("cut by our own limits: the real cause is named, a shorter period is suggested, no claim that history is missing", () => {
    assert.equal(tie.narrow, true);
    assert.match(tie.reasons[0], /more than 300 transactions: the statement reads the newest 300/);
    assert.equal(busy.truncated, true);
    assert.equal(busy.narrow, true);
    assert.equal(busy.sigs.length, 3 * incoming_PAGE_SIZE / 100);
    assert.match(busy.reasons[0], /read up to its page limit/);
    for (const r of [...tie.reasons, ...busy.reasons]) assert.doesNotMatch(r, /History before|not available from this data source/);
  });
  const whole = await listing("whole");
  const noAccounts = await listing("noacc", { accountsFail: true });
  const noTime = await listing("notime", { undated: true });
  test("listing bounds: a complete listing reaches the period start; failed token accounts or a block time of 0 leave it unbounded", () => {
    assert.equal(whole.listedFrom, T0);
    assert.equal(noAccounts.listedFrom, null);
    assert.equal(noAccounts.truncated, true);
    assert.equal(noTime.listedFrom, null);
    assert.deepEqual(noTime.sigs.map((s) => s.signature), ["notime:new"]);
  });
}

// Helius: chosen when HELIUS_API_KEY is set, archival, rate limited, and its key never shows up.
{
  const { coveredSignatures } = await import("../lib/incoming.ts");
  const http = await import("../lib/http.ts");
  const { safeLog } = await import("../lib/guard.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const realFetch = globalThis.fetch;
  const fakeKey = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
  const T0 = Date.UTC(2025, 10, 20) / 1000;
  const heliusUrl = `https://mainnet.helius-rpc.com/?api-key=${fakeKey}`;
  test("api-key is masked in URLs and texts; labels and errors never carry it", () => {
    assert.equal(http.maskKey(heliusUrl), "https://mainnet.helius-rpc.com/?api-key=***");
    assert.equal(http.maskKey(`scan:v5:${heliusUrl}:Wallet1:1:2`), "scan:v5:https://mainnet.helius-rpc.com/?api-key=***:Wallet1:1:2"); // the rest stays
    assert.equal(http.sourceLabel(heliusUrl), "helius");
    const err = new http.HttpError(429, heliusUrl);
    assert.ok(!err.message.includes(fakeKey) && !String(err.stack).includes(fakeKey));
    const lines = [];
    const realError = console.error;
    console.error = (...a) => lines.push(a.join(" "));
    try {
      safeLog(err);
      safeLog(new Error(`boom ${heliusUrl}`));
    } finally {
      console.error = realError;
    }
    assert.equal(lines.length, 2);
    assert.ok(lines.every((l) => !l.includes(fakeKey)), lines.join(" | "));
  });

  // With a key: signatures and transactions go to Helius, an empty page there is the real start of history.
  process.env.HELIUS_API_KEY = fakeKey;
  process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-helius-"));
  const hosts = new Set();
  globalThis.fetch = async (url, init) => {
    hosts.add(new URL(url).host);
    const { method, params } = JSON.parse(init.body);
    const json = (result) => new Response(JSON.stringify({ result }), { status: 200 });
    if (method === "getTokenAccountsByOwner") return json({ value: [] });
    return json(params[1].before ? [] : [{ signature: "heliusSig".padEnd(88, "H"), blockTime: T0 + 500, err: null }]);
  };
  let snap;
  try {
    snap = await coveredSignatures("Helius".padEnd(43, "H"), T0, T0 + 86400, new Budget(50, 20_000));
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.HELIUS_API_KEY;
  }
  test("HELIUS_API_KEY set: Helius serves history and is archival (an empty page ends history)", () => {
    assert.deepEqual([...hosts], ["mainnet.helius-rpc.com"]);
    assert.equal(snap.truncated, false);
    assert.equal(snap.listedFrom, T0);
    assert.deepEqual(snap.reasons, []);
  });

  // 8 requests per second for the whole server: 26 tokens take about 3 s (2 at once, then 8 per second).
  await new Promise((r) => setTimeout(r, 300)); // let the bucket fill up to its burst of 2
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 26 }, () => http.takeToken()));
  const took = Date.now() - t0;
  test("Helius token bucket: 8 requests per second shared by every caller, bursts of 2", () => {
    assert.ok(took >= 2800 && took < 4500, `took ${took} ms`);
  });
}

// f3-1: local client, adaptive Helius rate, batched reads, a past period behind newer transactions.
{
  const { clientIp } = await import("../lib/guard.ts");
  const http = await import("../lib/http.ts");
  const incoming = await import("../lib/incoming.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const realFetch = globalThis.fetch;
  const KEYS = ["VERCEL", "NODE_ENV", "PAYSLIP_LOCAL", "TRUST_PROXY"];
  const ipOf = (headers, vars) => {
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, { NODE_ENV: "production", ...vars });
    try {
      return clientIp(new Request("http://localhost:3000/api/payslip", { headers }));
    } finally {
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  };
  test("client: production fails closed; 'local' only with PAYSLIP_LOCAL=1 or outside production; proxy headers only where trusted", () => {
    assert.equal(ipOf({}, {}), null); // npm start on a public server without a trusted header
    assert.equal(ipOf({}, { PAYSLIP_LOCAL: "1" }), "local"); // as .env.example sets it
    assert.equal(ipOf({}, { NODE_ENV: "development" }), "local");
    assert.equal(ipOf({ "x-real-ip": "10.0.0.7" }, {}), null); // not trusted without TRUST_PROXY or Vercel
    assert.equal(ipOf({ "x-real-ip": "10.0.0.7" }, { PAYSLIP_LOCAL: "1" }), "local");
    assert.equal(ipOf({ "x-real-ip": "10.0.0.7" }, { TRUST_PROXY: "1" }), "10.0.0.7");
    assert.equal(ipOf({ "x-vercel-forwarded-for": "10.0.0.8" }, {}), null); // only on Vercel
    assert.equal(ipOf({ "x-vercel-forwarded-for": "10.0.0.8, 1.1.1.1" }, { VERCEL: "1" }), "10.0.0.8");
    assert.equal(ipOf({ "x-real-ip": "10.0.0.9" }, { VERCEL: "1" }), "10.0.0.9");
    assert.equal(ipOf({ "x-forwarded-for": "6.6.6.6" }, { VERCEL: "1" }), null); // client-controlled, never read
  });

  const { admit } = await import("../lib/guard.ts");
  test("a second tab with the same statement joins it; a different one still waits for a slot", () => {
    const ip = "tab-test-client";
    const first = admit(ip, "stmt-A", "rate");
    const second = admit(ip, "stmt-A", "rate");
    assert.equal(typeof first, "function");
    assert.equal(typeof second, "function", "the same statement is joined, not refused");
    const third = admit(ip, "stmt-A", "rate");
    assert.equal(typeof third, "function");
    first();
    first(); // releasing twice frees one slot only
    second();
    third();
    // All released: one IP can take MAX_PER_CLIENT different statements again.
    const again = admit(ip, "stmt-B", "rate");
    assert.equal(typeof again, "function");
    again();
  });

  test("Helius rate adapts: 8 per second, halves on a 429, back up after runs of successes", () => {
    assert.equal(http.heliusRate(), 8);
    http.noteHelius("limited");
    assert.equal(http.heliusRate(), 4);
    http.noteHelius("limited");
    http.noteHelius("limited");
    http.noteHelius("limited");
    assert.equal(http.heliusRate(), 1); // floor
    for (let i = 0; i < 10; i++) http.noteHelius("ok");
    assert.equal(http.heliusRate(), 2);
    for (let i = 0; i < 100; i++) http.noteHelius("ok");
    assert.equal(http.heliusRate(), 8); // ceiling
  });

  // Batched reads on Helius: 23 transactions in 3 requests, each cached as if read alone.
  const fakeKey = "11111111-2222-3333-4444-555555555555";
  process.env.HELIUS_API_KEY = fakeKey;
  process.env.HELIUS_BATCH = "1";
  process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-batch-"));
  const T0 = Date.UTC(2025, 10, 20) / 1000;
  const bodies = [];
  const tx = (sig) => ({ blockTime: T0 + 100, transaction: { signatures: [sig], message: { accountKeys: [] } }, meta: { err: null, preBalances: [], postBalances: [] } });
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const json = (x) => new Response(JSON.stringify(x), { status: 200 });
    if (Array.isArray(body)) return json(body.map((b) => (b.params[0] === "batch:5" ? { jsonrpc: "2.0", id: b.id, error: { code: -32009 } } : { jsonrpc: "2.0", id: b.id, result: tx(b.params[0]) })));
    if (body.method === "getTokenAccountsByOwner") return json({ result: { value: [] } });
    if (body.method === "getSignaturesForAddress") return json({ result: body.params[1].before ? [] : Array.from({ length: 23 }, (_, i) => ({ signature: `batch:${i}`, blockTime: T0 + 100 - i, err: null })) });
    if (body.method === "getTransaction") return json({ result: tx(body.params[0]) });
    return json({});
  };
  let scan, again;
  try {
    scan = await incoming.fetchIncoming("Batch".padEnd(43, "B"), T0, T0 + 86400, new Budget(200, 20_000));
    const before = bodies.length;
    again = await incoming.readTransaction("batch:3", new Budget(5, 5_000));
    again = { tx: again, calls: bodies.length - before };
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.HELIUS_API_KEY;
    delete process.env.HELIUS_BATCH;
  }
  test("Helius (HELIUS_BATCH=1): getTransaction goes in batches of 10, one bad item is one unreadable transaction, and the single-read cache is shared", () => {
    const batches = bodies.filter(Array.isArray);
    assert.deepEqual(batches.map((b) => b.length).sort((a, b) => b - a), [10, 10, 3]);
    assert.equal(bodies.filter((b) => !Array.isArray(b) && b.method === "getTransaction").length, 0);
    assert.equal(scan.signaturesScanned, 23);
    assert.deepEqual(scan.unreadTimes, [T0 + 95]);
    assert.equal(again.calls, 0);
    assert.equal(again.tx.transaction.signatures[0], "batch:3");
  });

  // A past period behind newer transactions: they are skipped 1000 at a time and do not count.
  const newer = 2500;
  const toTs = T0 + 86400;
  const sigAt = (i, nNewer) => (i < nNewer ? { signature: `new:${i}`, blockTime: toTs + 100000 - i, err: null } : i < nNewer + 5 ? { signature: `in:${i - nNewer}`, blockTime: toTs - 10 - (i - nNewer), err: null } : i === nNewer + 5 ? { signature: "old", blockTime: T0 - 10, err: null } : null);
  const pastNet = (nNewer, calls) => async (_url, init) => {
    const body = JSON.parse(init.body);
    const json = (x) => new Response(JSON.stringify({ result: x }), { status: 200 });
    if (body.method === "getTokenAccountsByOwner") return json({ value: [] });
    calls.push(body.params[1].limit);
    const start = body.params[1].before ? Number(body.params[1].before.split(":")[1]) + (body.params[1].before.startsWith("in:") ? nNewer : 0) + 1 : 0;
    const out = [];
    for (let i = start; i < start + body.params[1].limit; i++) {
      const s = sigAt(i, nNewer);
      if (!s) break;
      out.push(s);
    }
    return json(out);
  };
  const listPast = async (tag, nNewer) => {
    process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-past-"));
    const calls = [];
    globalThis.fetch = pastNet(nNewer, calls);
    try {
      return { snap: await incoming.coveredSignatures(("Past" + tag).padEnd(43, "P"), T0, toTs, new Budget(500, 60_000)), calls };
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const past = await listPast("a", newer);
  const far = await listPast("b", incoming.REWIND_TOTAL * incoming.REWIND_PAGE + 10);
  test("a past period behind 2500 newer transactions is found; newer ones do not count towards the cap", () => {
    assert.deepEqual(past.snap.sigs.map((x) => x.signature), ["in:0", "in:1", "in:2", "in:3", "in:4"]);
    assert.equal(past.snap.truncated, false);
    assert.equal(past.snap.listedFrom, T0);
    assert.deepEqual(past.calls.slice(0, 3), [1000, 1000, 1000]); // skipped 1000 at a time
  });
  test("more than 50 000 newer transactions: honest text, nothing claimed", () => {
    assert.equal(far.snap.sigs.length, 0);
    assert.equal(far.snap.truncated, true);
    assert.equal(far.snap.listedFrom, null);
    assert.equal(far.snap.unreached, true);
    assert.deepEqual(far.snap.reasons.filter((r) => /token accounts/.test(r)), []); // only the real cause // the header says the period was not reached, not "no transactions"
    assert.ok(far.snap.reasons.some((r) => /More than 50,000 newer transactions on one address: this period could not be reached/.test(r)), far.snap.reasons.join("; "));
    assert.equal(far.calls.length, incoming.REWIND_TOTAL);
  });

  // The skip budget is shared by the whole statement, in address order, and only the wallet and
  // its first 5 token accounts are skipped. Wallet: 30 pages newer; first account: 30 pages too.
  const accts = Array.from({ length: 7 }, (_, i) => ({ pubkey: `acc${i}`, account: { data: { parsed: { info: { mint: "M", tokenAmount: { uiAmountString: String(100 - i) } } } } } }));
  let allFar = false;
  const newerOf = (addr) => (allFar && addr !== "far6" ? 100_000 : addr === "acc0" || addr.startsWith("Shared") ? 30_000 : addr === "acc6" ? 500 : 0);
  const sharedCalls = [];
  process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-shared-"));
  const sharedFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const json = (x) => new Response(JSON.stringify({ result: x }), { status: 200 });
    const owned = allFar ? accts.map((x, i) => ({ ...x, pubkey: `far${i}` })) : accts;
    if (body.method === "getTokenAccountsByOwner") return json({ value: body.params[1].programId.startsWith("Tokenkeg") ? owned : [] });
    const [addr, opt] = body.params;
    sharedCalls.push([addr, opt.limit]);
    const n = newerOf(addr);
    const tag = addr.slice(0, 6);
    const at = (i) => (i < n ? { signature: `${tag}:${i}`, blockTime: toTs + 100000 - i, err: null } : i < n + 2 ? { signature: `${tag}:${i}`, blockTime: toTs - 10 - i + n, err: null } : i === n + 2 ? { signature: `${tag}:${i}`, blockTime: T0 - 10, err: null } : null);
    const start = opt.before ? Number(opt.before.split(":")[1]) + 1 : 0;
    const out = [];
    for (let i = start; i < start + opt.limit; i++) {
      const x = at(i);
      if (!x) break;
      out.push(x);
    }
    return json(out);
  };
  globalThis.fetch = sharedFetch;
  let shared;
  try {
    shared = await incoming.coveredSignatures("Shared".padEnd(43, "S"), T0, toTs, new Budget(2000, 60_000));
  } finally {
    globalThis.fetch = realFetch;
  }
  test("skipping newer transactions has one budget per statement: the wallet takes 30 pages, the next account cannot get through, and is marked", () => {
    const rewinds = (a) => sharedCalls.filter(([x, l]) => x === a && l === 1000).length;
    assert.equal(rewinds("Shared".padEnd(43, "S")), 31); // 30 pages of newer ones, then the page that reaches the period
    assert.equal(shared.truncated, true);
    assert.equal(shared.listedFrom, null);
    assert.ok(shared.reasons.some((r) => /this period could not be reached/.test(r)), shared.reasons.join("; "));
    assert.ok(shared.sigs.some((x) => x.signature.startsWith("Shared")), "the wallet's own part of the period is listed");
    assert.ok(!shared.sigs.some((x) => x.signature.startsWith("acc0")), "the blocked account is not listed");
    // The 7th address is past the first 5 accounts: listed from the newest in one page, no skipping.
    assert.equal(sharedCalls.filter(([x]) => x === "acc6").length, 1);
    assert.ok(sharedCalls.some(([x, l]) => x === "acc6" && l === incoming.PAGE_SIZE));
  });

  // Every one of the 6 addresses is far behind: the budget is taken before each fetch, so no more
  // than REWIND_TOTAL pages are fetched in all, not 6 x 50 in parallel.
  sharedCalls.length = 0;
  allFar = true;
  process.env.PAYSLIP_CACHE_DIR = mkdtempSync(path.join(tmpdir(), "payslip-allfar-"));
  const fetchFar = globalThis.fetch;
  let allFarSnap;
  try {
    globalThis.fetch = sharedFetch;
    allFarSnap = await incoming.coveredSignatures("SharedFar".padEnd(43, "F"), T0, toTs, new Budget(2000, 60_000));
  } finally {
    globalThis.fetch = fetchFar;
  }
  test("six addresses far behind: the skip budget is spent before fetching, 50 pages in all", () => {
    // far5 and far6 are past the first 5 accounts: listed from the newest, not skipped.
    assert.equal(sharedCalls.filter(([x]) => x !== "far5" && x !== "far6").length, incoming.REWIND_TOTAL);
    assert.equal(sharedCalls.filter(([x]) => x.startsWith("SharedFar")).length, incoming.REWIND_TOTAL - 5); // one page went to each account first
    assert.equal(allFarSnap.truncated, true);
    assert.ok(allFarSnap.reasons.some((r) => /newer transactions on 6 addresses/.test(r)), allFarSnap.reasons.join("; "));
    // Skip pages have their own budget: they do not use up the 40 listing pages, so the causes agree.
    assert.ok(!allFarSnap.reasons.includes("Too many token accounts to read in one statement"), allFarSnap.reasons.join("; "));
  });
}

// Many visitors at once (lib/shared): one run per key, a finished answer shared, "computing" not kept.
{
  const { Shared } = await import("../lib/shared.ts");
  const sh = new Shared(60_000);
  let runs = 0;
  let open;
  const gate = new Promise((r) => (open = r));
  const run = async () => {
    runs++;
    await gate;
    return { status: "ready", n: runs };
  };
  const many = Array.from({ length: 30 }, () => sh.live("k") ?? sh.start("k", run));
  open();
  const got = await Promise.all(many);
  const late = sh.result("k");
  const expired = sh.result("k", Date.now() + 61_000);
  sh.start("c", async () => ({ status: "computing" }));
  await sh.live("c");
  test("30 visitors at once start one run and share its answer; computing is not kept; it expires", () => {
    assert.equal(runs, 1);
    assert.ok(got.every((g) => g.n === 1));
    assert.equal(late.n, 1);
    assert.equal(expired, null);
    assert.equal(sh.result("c"), null);
    assert.equal(sh.live("c"), null);
  });
}

// Dead tokens (CoinGecko onchain last_trade_timestamp): the pool that traded at the payment goes first,
// and a row says when the token last traded.
{
  const { poolsAt, lastTrade } = await import("../lib/price.ts");
  const { lastTradeNote } = await import("../lib/spam.ts");
  const pool = (name, reserve, last) => ({ id: name, attributes: { address: name, name, reserve_in_usd: String(reserve), last_trade_timestamp: last }, relationships: { base_token: { data: { id: "x" } }, quote_token: { data: { id: "y" } } } });
  // ZMB on 8 Dec 2026: the biggest pools stopped in 2024, the small USDT pool traded until Nov 2025.
  const pools = [pool("big", 224739403, "1718961528"), pool("mid", 39115365, "1718961528"), pool("small", 4014, "1764309333")];
  test("a payment in Nov 2025 tries the pool that still traded then before today's biggest", () => {
    assert.deepEqual(poolsAt(pools, 1764309333 + 120).map((p) => p.id), ["small", "big", "mid"]);
    assert.deepEqual(poolsAt(pools, 1718961528).map((p) => p.id), ["big", "mid", "small"]);
    assert.equal(lastTrade(pools), 1764309333);
    assert.equal(lastTrade([pool("iso", 1, "2025-05-31T19:24:29Z")]), 1748719469);
    assert.equal(lastTrade([pool("none", 1, null)]), null);
  });
  test("a dead token's row names its last trade; a token that trades gets no note", () => {
    assert.match(lastTradeNote(1748719469, 1748719469 + 30 * 86400, "payment"), /last trade in any of its listed pools was on 2025-05-31, 30 days before the payment/);
    assert.equal(lastTradeNote(1748719469, 1748719469 + 3 * 86400, "payment"), null);
    assert.match(lastTradeNote(1748719469, 1765000000, "today"), /No trades since 2025-05-31/);
    assert.equal(lastTradeNote(null, 1765000000, "today"), null);
  });
}

console.log(`\n${passed} checks passed`);
