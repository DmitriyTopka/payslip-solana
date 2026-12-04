// Offline checks of the income rule, spam/dust filter and pool math on synthetic fixtures.
// Run: npm run check  (Node 22.6+ strips TypeScript types natively)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { incomingFromTx, SOL_MINT } from "../lib/incomeRule.ts";
import { exclusionReason } from "../lib/spam.ts";
import { constantProductOutUsd } from "../lib/realisable.ts";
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
  const reason = exclusionReason({ coinId: "solana", gtScore: 90, maxReserveUsd: 1e7 }, usd);
  assert.match(reason, /Dust/);
});
test("USDC worth $25 is kept", () => {
  assert.equal(exclusionReason({ coinId: "usd-coin", gtScore: 95, maxReserveUsd: 1e7 }, 25), null);
});
test("unlisted token with low trust score is excluded", () => {
  assert.match(exclusionReason({ coinId: null, gtScore: 5, maxReserveUsd: 10000 }, 100), /trust score 5/);
  assert.match(exclusionReason({ coinId: null, gtScore: null, maxReserveUsd: 10000 }, null), /unknown/);
});
test("unlisted token with only thin pools is excluded", () => {
  assert.match(exclusionReason({ coinId: null, gtScore: 40, maxReserveUsd: 120 }, 50), /under \$500/);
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
