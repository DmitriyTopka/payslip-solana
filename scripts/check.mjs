// Offline checks of the income rule, spam/dust filter and pool math on synthetic fixtures.
// Run: npm run check  (Node 22.6+ strips TypeScript types natively)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { incomingFromTx, SOL_MINT } from "../lib/incomeRule.ts";
import { exclusionReason, historyFromCandles, noPoolReason, rowWarnings } from "../lib/spam.ts";
import { constantProductOutUsd, countedUsd, realisableUsd } from "../lib/realisable.ts";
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
  // empty pool now: price stays, realisable is unknown, not zero
  const r = realisableUsd(100, { status: "ok", route: "pool", usd: 8.12, reserveUsdNow: 52.9 });
  assert.equal(r.usd, null);
  assert.match(r.note, /empty/);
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
test("unlisted token counts in totals at no more than its pool could pay", () => {
  const p = { status: "ok", route: "pool", usd: 10, reserveUsdNow: 1000 };
  const c = countedUsd(100, p, false); // market $1000 into a $1000 pool
  assert.ok(c.capped && c.usd < 500, String(c.usd));
  assert.deepEqual(countedUsd(100, p, true), { usd: 1000, capped: false });
  assert.equal(countedUsd(100, { ...p, reserveUsdNow: 0 }, false).usd, 0);
});
test("low trust score warns but does not exclude", () => {
  assert.match(rowWarnings(12)[0], /Low trust score/);
  assert.deepEqual(rowWarnings(55), []);
  assert.deepEqual(rowWarnings(null), []);
});
test("candles older than 24 h do not count as volume", () => {
  assert.equal(historyFromCandles([[T - 30 * 3600, 1, 1, 1, 1, 5000]], T).volume24hUsd, 0);
});
test("constant product: small sale ~ market minus fee, large sale much less", () => {
  const small = constantProductOutUsd(1, 1, 1_000_000);
  assert.ok(small > 0.997 && small < 0.9976, String(small));
  const big = constantProductOutUsd(1000, 1, 2000); // dump the whole USD side worth
  assert.ok(big < 500, String(big));
  assert.equal(constantProductOutUsd(0, 1, 1000), 0);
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

console.log(`\n${passed} checks passed`);
