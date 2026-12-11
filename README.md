# Payslip

[![check](https://github.com/DmitriyTopka/payslip-solana/actions/workflows/check.yml/badge.svg)](https://github.com/DmitriyTopka/payslip-solana/actions/workflows/check.yml)

**Live: https://payslip-solana.vercel.app**

**Demo video (2:37): https://youtu.be/2UjqZZnRD-A**

Paid in crypto? Get a statement of the payments you received on Solana, in your own currency, with a source for every rate. Sign it with the same wallet and send your accountant a link that rechecks every row. Not tax advice.

Payslip is for freelancers and contributors who get paid in USDC, SOL and smaller tokens but report income in hryvnia, euro, naira, rupee or peso. Their accountant usually has no wallet. Payslip gives both of them one readable page: what came in, when, what it was worth at the time of the payment, and a link to check every number.

It does three things:

1. **Statement.** Paste a wallet address, pick a period and a currency. No wallet connection and no login for this part.
2. **Signed link for the accountant.** Connect the wallet that received the payments and sign the statement. The accountant opens the link at `/verify`, without a wallet, and sees each row rechecked against Solana and CoinGecko.
3. **Invoice.** `/invoice` makes a Solana Pay link and QR code for a USDC payment with an invoice number. When the client pays, the statement marks that row "For invoice n".

**What is different.** Tax tools like Koinly or CoinTracker count a whole portfolio and ask you to trust their numbers. Payslip does one thing: income, one row per payment, and the person who checks it is a stranger with no wallet. They open a link and every row is read again from Solana and priced again from CoinGecko, including tokens that only trade in one pool, or stopped trading a year ago.

## Where each judging criterion is covered

| Criterion | Where to look | What you can check |
|---|---|---|
| Usefulness | [How an accountant checks it](#how-an-accountant-checks-it) | A freelancer paid in USDC or SOL sends one link; the accountant opens it with no wallet and sees every row rechecked. The walk-through is our own test, not a review by a practising accountant. |
| Coingecko data at work | [How Coingecko API is used](#how-coingecko-api-is-used) | 8 endpoints. Tokens without a coin price are priced from their pool's minute candles, including pools that stopped trading; dead tokens show the date of their last trade. |
| Execution | [Run it yourself](#run-it-yourself), the check badge above | 84 offline checks run in CI on every push to main. A fresh clone run step by step from this README on 11 Dec gave the same totals as the signed example. |
| Solana integration | [How Solana is used](#how-solana-is-used) | Income is read from chain balances, the statement is signed with the wallet (`signMessage`, no fee), invoices are Solana Pay links with a reference key. |
| Design and demo | [Demo video](https://youtu.be/2UjqZZnRD-A), [/example](https://payslip-solana.vercel.app/example) | One click to the accountant's page; "Try editing a number" turns a row red. |
| Consumer track: usable without help? | [For judges](#for-judges-60-seconds) | The statement needs only a pasted address. The accountant needs no wallet and no account. |

## How it works

```mermaid
flowchart LR
  A["Wallet address, period, currency"] --> S["Statement"]
  SOL[("Solana RPC: transactions")] --> S
  CG[("CoinGecko: hourly prices, pool minute candles, rates")] --> S
  S --> SIG["Wallet signs the statement, no fee"]
  SIG --> L["Link /verify#statement"]
  L --> V["Accountant opens it, no wallet"]
  V --> R["Server checks the signature, then reads every row again"]
  SOL --> R
  CG --> R
  R --> OK["Each row: Matches, or what differs"]
  I["Invoice: Solana Pay QR with a reference key"] --> P["Client pays in USDC"] --> SOL
```

## For judges (60 seconds)

1. **The accountant's view, no wallet needed:** https://payslip-solana.vercel.app/example opens a statement signed by our demo wallet. The page checks the signature in your browser and sends the signed statement to our server, which reads each row again from Solana and prices it again from CoinGecko. Press "Try editing a number" to see a changed row turn red.
2. **The statement itself:** https://payslip-solana.vercel.app, press "Try a demo wallet". The demo wallet holds payments we sent ourselves on mainnet: USDC, SOL, a token with no CoinGecko listing priced from its pool, a tiny amount and a spam-sized token that are left out with the reason. You can also paste any Solana address that receives payments.
3. **Invoices:** https://payslip-solana.vercel.app/invoice makes the Solana Pay QR code.

![Statement for the demo wallet](docs/1-statement.png)

What the statement shows for each incoming payment:

- the amount and who sent it (with a link to the transaction on Solscan)
- the USD price near the payment time and where it came from: a CoinGecko coin price, or the last trade in the token's main pool, with the time gap in minutes
- the value at the market rate in your currency, and for UAH also at the official National Bank of Ukraine rate
- "If sold": roughly what the payment could have been sold for. Listed tokens count at market value; unlisted tokens at no more than 2% of what their pool traded in the 24 h before the payment
- "Worth today": the same amount at today's CoinGecko price, next to the value at payment time. Shown only, not signed, because it changes every minute
- for a token whose pools stopped trading, the date of its last trade (CoinGecko onchain data)
- spam airdrops and tiny amounts are folded into a "Left out" block with the reason

Why not a portfolio or trade tracker: those count trades and gains. Payslip counts income, one row per payment, next to the official NBU rate, and the person who checks it needs no wallet. Each row says how close its price is to the payment. USDC, USDT and SOL use CoinGecko's hourly history (up to about 30 minutes away). Other tokens, listed or not, use their pool's minute candles first (usually a few minutes away), then the hourly coin price if no pool traded within 60 minutes.

No database and no accounts. The server keeps only a cache of public chain and price data.

Privacy of logs: the app's own code never writes the wallet address to logs. In development `next dev` prints each request URL, address included. `next start` does not print requests (checked locally), but a hosting platform may keep its own request logs with the full URL.

## Signing and the accountant's link

- The wallet signs a short text with the wallet, the period, the currency, the totals and a hash of every row (`solana:signMessage` through the Wallet Standard: Phantom, Solflare, Backpack). Nothing is sent on chain and there is no fee.
- Only the wallet that received the payments can sign. If another account connects, the page says so and does not ask it to sign.
- The statement and the signature travel in the link fragment (`/verify#...`), so our server does not save them; a recheck result is kept in memory for up to 10 minutes, so many people opening one link share it. A link holds up to 16 KB; a longer statement asks for a shorter period.
- `/verify` checks the signature in the browser, then calls `POST /api/recheck`. The server checks the signature again before any outside call, reads every row's transaction from the chain again and prices it again by the same rules. Each row says "Matches" or what differs.
- "Try editing a number" on the check page changes one amount in that page only, so the accountant can see what an edited link would look like.
- A signature shows who issued the statement and that it was not changed. It does not show where the money came from.
- Sign a period once it is over. For a period that ends today, the page warns before signing: payments that arrive later are missing from what you sign, and CoinGecko can still revise the newest hourly prices and today's exchange rate, so the accountant's recheck could show a row or the coverage in red.

### How an accountant checks it

![The accountant's page: 5 of 5 rows recomputed and match](docs/3-example-green.png)

1. Open the link. No wallet, no account. The headline turns green only when the signature, every row, the totals and the coverage of the period all pass.
2. Read the period and the two totals: at the market rate and at the official NBU rate. In UAH each row shows its NBU rate and its NBU value too, since a Ukrainian income report uses the NBU rate of the day the money came in.
3. Open any row's time: it links to the transaction on Solscan. Compare the amount and the minute.
4. Press "Download CSV" to move the rows into a spreadsheet, with the price route, the price point, both rates, the recheck result and the transaction link.
5. If rows are red, read why. When only the market rate of a day differs, by under 0.1%, the page says so in an amber note: CoinGecko revised the rate of a day that was not over when the statement was signed. Ask for a statement of a closed period.

We walked through `/example` this way ourselves on 8 Dec 2026. Steps 2, 4 and the note in step 5 came out of that walk-through. It is our own test, not a review by a practising accountant.

## Invoices with Solana Pay

- The invoice page asks for the receiving address, an invoice number (1 to 500) and an amount in your currency. It is converted to USDC at the current CoinGecko rate (`GET /api/invoice?currency=UAH`), and the page shows the rate and its time.
- The link is a Solana Pay transfer request: `solana:<recipient>?amount=&spl-token=<USDC>&reference=&label=&message=&memo=`. Any Solana Pay wallet opens it from the QR code.
- The reference key is derived from the recipient and the invoice number, so no database is needed: the statement recognises the invoice in a transaction by itself. The memo `Invoice n ref <first 8 characters of the key>` is a second way to find it.
- The amount asked ends in the invoice number (invoice 1 for 0.45 USDC asks 0.450001), a third way.
- `GET /api/invoice?recipient=&number=&amount=` tells whether the invoice is paid in full, paid less than asked, or not paid yet, and how the payment was found. Spam transactions that reuse a reference do not hide a real payment.

**What we found with Phantom (mainnet, 8 Dec).** Paying the QR code from Phantom on a phone, the transaction reached the chain without the reference key and without the memo, only the amount survived. So the invoice page still shows the invoice as paid, found by the exact amount. The signed statement does not guess: it writes "For invoice n" only when the key or the memo is on chain. A payment whose last digits match an invoice gets a grey note outside the signed part ("this may be invoice 1"), because about one ordinary amount in twenty matches by chance.

We also tried a Solana Pay transaction request (`/api/pay`): our server builds the USDC transfer with the key and the memo, and the wallet only signs. It passes a mainnet simulation, and Phantom fetched it, but did not show it for signing in two tries. The invoice page does not use it; the endpoint stays for wallets that support transaction requests.

![A pool-priced token, the grey invoice note and the excluded payments](docs/2-pool-and-excluded.png)

## Run it yourself

To try signing, build a statement for a wallet you control in Phantom, Solflare or Backpack, sign it, then open the link it gives you in a private window: that is what the accountant sees. A busy wallet can take half a minute the first time; the page keeps asking and shows how far it got.

To run it locally:

```bash
cp .env.example .env.local   # all values are optional
npm install
npm run dev                  # open http://localhost:3000
```

Or the production build: `npm run build && npm start`, same address. The copied `.env.local` sets `PAYSLIP_LOCAL=1`, so on your own machine every request counts as one local client (only for running on your own machine; a public server without it refuses requests that carry no trusted client header). The API also answers plain curl:

```bash
curl "http://localhost:3000/api/invoice?currency=UAH"
```

Paste any Solana address that receives payments, pick a period and a currency, press "Build statement". If `DEMO_WALLET` is set, a "Try a demo wallet" link fills in our demo address.

Offline checks of the income rule and the spam filter: `npm run check`.

**A cold run of these steps, 11 Dec 2026.** We cloned the public repo into an empty folder on a Mac (Node 24) and followed this section with the `.env.local` copied from `.env.example`, so with no API keys at all. `npm install` took 7 seconds and `npm run check` passed. With `npm run dev`, the statement for our demo wallet `8YxtT7Af1LHedf1R5VB4TTksu8kKL1R9TWuc7TbqE2Yc`, 1 to 8 Dec, UAH, took 125 seconds on the public endpoints (the live site uses a Helius key, which is why it answers faster there) and gave UAH 638.17 at the market rate and 639.43 at the NBU rate: the same totals as the signed statement behind `/example`. `npm run build && npm start` then answered the same request from `.cache/` at once. Locally, `/example` and the "Try a demo wallet" link stay off until you set `DEMO_VERIFY_LINK` and `DEMO_WALLET`; paste the address above instead.

## Setup

Variables in `.env.example`, all optional:

| Variable | What it does |
|---|---|
| `COINGECKO_API_KEY` | CoinGecko key. With it the app calls `pro-api.coingecko.com` with the `x-cg-pro-api-key` header; without it, the public CoinGecko and GeckoTerminal endpoints with their tight limits. Read on the server only. |
| `HELIUS_API_KEY` | Optional, makes statements much faster. With it, Solana reads (signatures, transactions) go to Helius, which keeps full history; the app stays under 8 requests per second for each server instance, the free plan allows 10. Without it, the public mainnet-beta and publicnode endpoints below are used. The key goes into the request URL built on the server and is masked (`api-key=***`) in anything that could be logged. |
| `SOLANA_RPC` | Solana RPC endpoint. Default: Helius if `HELIUS_API_KEY` is set, otherwise `https://solana-rpc.publicnode.com`. |
| `SOLANA_RPC_ACCOUNTS` | RPC for `getTokenAccountsByOwner`, which publicnode blocks. Default `https://api.mainnet-beta.solana.com`. |
| `SOLANA_RPC_HISTORY` | RPC for `getSignaturesForAddress`. publicnode keeps only about two days of signatures, so the default is Helius with a key, otherwise `https://api.mainnet-beta.solana.com`. Both keep full history. |
| `SOLANA_RPC_HISTORY_ARCHIVAL` | `1` if the history RPC keeps full history. Only then an empty page counts as the real start of a wallet's history. Default: on for mainnet-beta and Helius, off for anything else. |
| `SOLANA_RPC_TX` | RPC for transactions older than what `SOLANA_RPC` keeps. Default: Helius with a key, otherwise `https://api.mainnet-beta.solana.com`. |
| `DEMO_VERIFY_LINK` | The `/verify#...` link of a statement the demo wallet signed. `/example` redirects to it; when it is empty, `/example` returns 404. |
| `DEMO_WALLET` | Address behind the "Try a demo wallet" link. Hidden when empty. |
| `PAYSLIP_LOCAL` | `1` only for running on your own machine: without a trusted client header every request counts as one local client. Without it, `npm start` refuses such requests. |
| `TRUST_PROXY` | `1` behind your own proxy that sets `x-real-ip`. On Vercel the platform header is used and this is not needed. |

API responses are cached in memory and in `.cache/`. A repeated statement reuses them: past prices and transactions never change, so they are not fetched again. Prices from the last hour, today's rates and the list of transactions for a period that ends today are refreshed after 5 to 10 minutes.

A statement covers a fixed set: the newest 300 transactions of the period. It is shown only when every one of them is read and has a price or a stated reason why not, so the same request gives the same total. If that takes longer than 25 seconds, or a price source is briefly down, the API answers 202 "still computing" and the page asks again; the work done so far is kept.

## How Coingecko API is used

| Endpoint | Why |
|---|---|
| `/onchain/networks/solana/tokens/{mint}/info` | Token name, symbol, `coingecko_coin_id` (decides the price route) |
| `/onchain/networks/solana/tokens/{mint}/pools?include_inactive_source=true` | The token's pools, including pools nobody trades any more, each with the time of its last swap. Pools that still traded at the payment time are tried first, then by liquidity: today's biggest pool may have died before the payment |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute` | Price near the payment minute for tokens without a coin price: the last trade in one of those pools within 60 minutes |
| `/coins/{id}/market_chart/range?interval=hourly` | Price of USDC, USDT and SOL (one series per statement), and the fallback for listed tokens when no pool traded near the payment. `interval=hourly` always: without it CoinGecko returns 5-minute points for the last day and hourly ones later, so a row signed on the payment day would be rechecked against another point the next day |
| `/onchain/simple/networks/solana/token_price/{addresses}?include_inactive_source=true` | "Worth today" for every priced token in one call; a dead token gets its last trade price |
| `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | 24 h trading volume before the payment: tells a real token from a spam airdrop and caps "If sold" for unlisted tokens |
| `/coins/usd-coin/history` | Market USD rate in UAH, EUR, NGN, INR, PHP on the payment day |
| `/simple/price` | Same rate for today, and the USDC price for invoices |

Every statement lists the endpoints it used under the table, and each row links to the coin or pool page so anyone can recheck the price.

An example of the long tail, checked on 8 Dec 2026: ZMB (`DS4QiZfkp39PsHXYCRV3NkyDUKV9SpTczp2qnAUg6Nt6`) has no CoinGecko coin price. Its two biggest pools by today's reserve stopped trading in June 2024; its small ZMB/USDT pool traded until 28 Nov 2025. We priced a payment at 05:57 UTC that day (a test call, not a real transfer): it comes from the USDT pool's minute candle 3 minutes before it. For a payment a month later the row says the token's last trade was on 28 Nov 2025. Before this change the same payment came out "Not priced", because only today's three biggest pools were tried.

## How Solana is used

- `getTokenAccountsByOwner` (spl-token and Token-2022) finds the wallet's token accounts, because a token transfer names the token account, not the wallet.
- `getSignaturesForAddress` on the wallet and each token account lists transactions in the period.
- `getTransaction` (jsonParsed, version 1) gives balances before and after. A payment counts as income when the wallet's balance of one token goes up and nothing else goes down, except its own fee and one account rent. Swaps, purchases and rent refunds are not income. The sender is the owner of the source account in the transfer instruction.
- Wallet Standard `solana:signMessage` signs the statement (ed25519, checked with `@noble/curves` in the browser and on the server).
- Solana Pay transfer requests with a `reference` key and a memo make invoices. `getSignaturesForAddress` on the reference, crossed with the recipient's USDC accounts, finds the payment; when a wallet drops the key, the recipient's newest USDC payments are read for the memo or the exact amount.
- `/api/pay` builds a Solana Pay transaction request by hand (legacy message, TransferChecked plus a memo, no Solana SDK).

## Known limits

- Not tax advice. Values are estimates for your own records.
- It does not show where the money came from. A sender address is not a person.
- Only UAH has an official central bank rate (NBU). Other currencies use the CoinGecko market rate, and the screen says so.
- One statement covers the newest 300 transactions of the period, reading at most 40 pages of signatures (wallet first, then token accounts, stablecoins and larger balances first). USDC, USDT and SOL are priced in one batch for the whole period; other tokens are limited to 60 payments per statement. The screen always shows which dates the statement actually covers.
- With `HELIUS_API_KEY`, measured on 04.12 with an empty cache: a wallet with about 160 transactions for 20.11 to 04.12 took 31 to 34 seconds, about 170 Helius credits (one per `getSignaturesForAddress` page and per `getTransaction`). Three runs gave the same rows; only the count of newer transactions and today's market rate moved.
- Without a key, history comes from the public mainnet-beta RPC (about 40 calls per 10 seconds). Measured on 04.12 with an empty cache: a wallet with 197 transactions in two weeks took about 7 minutes (about a minute to list them, the rest to read them one by one, slowed by rate limits). The page shows how far it got and keeps asking; repeats come from cache in under a second. A private RPC (`SOLANA_RPC_HISTORY`, `SOLANA_RPC_TX`) removes most of that wait. If the history source is not archival, or it stops early, the statement says from which date history is missing.
- Pool volume and price of a token that is not listed on CoinGecko can be pumped by its owner. Such a token is kept only if its pool traded in at least 3 separate hours of the day before the payment. The market total includes it at market price and says so; the realisable total caps it at 2% of that day's pool volume. A low GeckoTerminal trust score shows a warning on the row.
- A price more than 60 minutes away from the payment is not used: the row says "Not priced" instead of guessing.
- "If sold" is a rule of thumb (2% of the day's pool volume), not a quote.
- "Worth today" is not part of the signed statement and the accountant's page does not recheck it.
- When many people open the same signed link at once, the server rechecks it once and shares the answer for up to 10 minutes (60 seconds for a period that ends today). The same holds for a statement: one build per wallet, period and currency, shared for 5 minutes. Measured on a local production build on 8 Dec: 30 visitors from 30 addresses opening the example at once all got their answer in about 3 seconds, none was asked to wait.
- Token accounts that were already closed are not found, so old transfers to them can be missed.
- If the live recheck does not finish (Solana, CoinGecko or our server down), `/example` falls back to a recheck saved from production on 10 Dec (`public/example-recheck.json`) and says so in a yellow note with the time it was saved. The fallback is used only for that one example statement, matched by its hash and signature. A link you sign yourself is always rechecked live.

## Screenshots

The statement and the pool-priced row are shown above.
