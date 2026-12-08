// Shared types for the payslip API and UI.

export type Currency = "UAH" | "EUR" | "NGN" | "INR" | "PHP";
export const CURRENCIES: Currency[] = ["UAH", "EUR", "NGN", "INR", "PHP"];

export type IncomingTransfer = {
  signature: string;
  time: number; // unix seconds
  mint: string;
  amount: number; // ui units
  sender: string | null; // fee payer, if not the wallet itself
  invoice?: number | null; // invoice number this USDC payment refers to (lib/invoice)
  invoiceRefs?: number[]; // set when it refers to several invoices: ambiguous, counts for none
};

export type PriceSource = {
  status: "ok" | "not_priced";
  route?: "coin" | "pool";
  usd?: number; // price of 1 token in USD
  endpoint?: string; // API path used, without host
  coinId?: string;
  pool?: string;
  poolName?: string;
  pointTs?: number; // timestamp of the price point used
  gapMin?: number; // minutes between payment and price point (positive = point before payment)
  link?: string; // public page for a human to recheck
  reserveUsdNow?: number; // current pool reserve, pool route only
  reason?: string;
};

export type TokenMeta = {
  mint: string;
  symbol: string;
  name: string;
  coinId: string | null;
  gtScore: number | null;
  maxReserveUsd: number; // best pool liquidity right now
  lastTradeTs: number | null; // newest swap in any of its pools (CoinGecko onchain), seconds
};

export type RowStatus = "ok" | "not_priced" | "excluded";

export type PayslipRow = {
  signature: string;
  time: number;
  mint: string;
  symbol: string;
  amount: number;
  sender: string | null;
  senderLabel: string; // invoice label, or empty
  invoice: string | null; // invoice number the payment refers to, see lib/invoice
  price: PriceSource;
  valueUsd: number | null;
  valueFiatMarket: number | null;
  valueFiatNbu: number | null; // UAH only
  realisableFiat: number | null;
  realisableNote: string | null;
  nowFiat: number | null; // what the same amount is worth today (market rate), not signed
  note: string | null; // e.g. "Pool is empty today, price from its history"
  listed: boolean; // has a CoinGecko coin id
  fxMarket: FxRate | null;
  fxNbu: FxRate | null;
  status: RowStatus;
  reason: string | null;
};

export type FxRate = {
  rate: number; // 1 USD in fiat
  date: string; // YYYY-MM-DD
  source: "coingecko" | "nbu";
  endpoint: string;
  link: string;
};

export type Payslip = {
  status: "ready";
  address: string;
  from: string;
  to: string;
  currency: Currency;
  generatedAt: string;
  rows: PayslipRow[];
  totals: {
    market: number;
    marketIncomplete: boolean; // some payments are not priced, or the scan is cut
    unlistedCount: number; // unlisted tokens included at market price
    nbu: number | null;
    nbuIncomplete: boolean; // some rows had no NBU rate, total is not the full sum
    realisable: number;
    realisableIncomplete: boolean; // some rows have no realisable estimate
    now: { value: number; at: string; complete: boolean } | null; // worth today, not signed
    counts: { ok: number; not_priced: number; excluded: number };
  };
  scan: {
    signaturesScanned: number;
    truncated: boolean;
    narrow: boolean; // cut by the transaction or page limit: a shorter period covers more
    unreached: boolean; // too many newer transactions: the period itself was not reached
    rowLimitHit: boolean;
    reasons: string[];
    coverage: { from: number; to: number; count: number } | null; // unix seconds of oldest and newest covered tx
    asOf: number | null; // for a period that ends today: when the transaction list was taken
  };
  attribution: { text: string; url: string; endpoints: string[] };
  notice: string;
};

// Not every covered transaction is read and priced yet. Nothing is shown until it is.
export type Computing = {
  status: "computing";
  message: string;
  progress: { transactionsRead: number | null; transactionsTotal: number | null; rowsPriced: number | null; rowsTotal: number | null };
};
