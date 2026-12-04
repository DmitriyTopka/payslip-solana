# Payslip

Paid in crypto? Get a statement of the payments you received on Solana, in your own currency, with a source for every rate. Not tax advice.

Payslip is for freelancers and contributors who get paid in USDC, SOL and smaller tokens but report income in hryvnia, euro, naira, rupee or peso. Their accountant usually has no wallet. Payslip gives both of them one readable page: what came in, when, what it was worth at that minute, and a link to check every number.

What the statement shows for each incoming payment:

- the amount and who sent it (with a link to the transaction on Solscan)
- the USD price near the payment time and where it came from: a CoinGecko coin price, or the last trade in the token's main pool, with the time gap in minutes
- the value at the market rate in your currency, and for UAH also at the official National Bank of Ukraine rate
- "Realisable": roughly what the payment could have been sold for. Listed tokens count at market value; unlisted tokens at no more than 2% of what their pool traded in the 24 h before the payment
- spam airdrops and dust are folded into an "Excluded" block with the reason

Read-only: no wallet connection, no login, no database.

Privacy of logs: the app's own code never writes the wallet address to logs. In development `next dev` prints each request URL, address included. `next start` does not print requests (checked locally), but a hosting platform may keep its own request logs with the full URL.

## For judges (60 seconds)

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

## Setup

Variables in `.env.example`, all optional:

| Variable | What it does |
|---|---|
| `COINGECKO_API_KEY` | CoinGecko key. With it the app calls `pro-api.coingecko.com` with the `x-cg-pro-api-key` header; without it, the public CoinGecko and GeckoTerminal endpoints with their tight limits. Read on the server only. |
| `HELIUS_API_KEY` | Optional, makes statements much faster. With it, Solana reads (signatures, transactions) go to Helius, which keeps full history; the app stays under 8 requests per second for the whole server, the free plan allows 10. Without it, the public mainnet-beta and publicnode endpoints below are used. The key goes into the request URL built on the server and is masked (`api-key=***`) in anything that could be logged. |
| `SOLANA_RPC` | Solana RPC endpoint. Default: Helius if `HELIUS_API_KEY` is set, otherwise `https://solana-rpc.publicnode.com`. |
| `SOLANA_RPC_ACCOUNTS` | RPC for `getTokenAccountsByOwner`, which publicnode blocks. Default `https://api.mainnet-beta.solana.com`. |
| `SOLANA_RPC_HISTORY` | RPC for `getSignaturesForAddress`. publicnode keeps only about two days of signatures, so the default is Helius with a key, otherwise `https://api.mainnet-beta.solana.com`. Both keep full history. |
| `SOLANA_RPC_HISTORY_ARCHIVAL` | `1` if the history RPC keeps full history. Only then an empty page counts as the real start of a wallet's history. Default: on for mainnet-beta and Helius, off for anything else. |
| `SOLANA_RPC_TX` | RPC for transactions older than what `SOLANA_RPC` keeps. Default: Helius with a key, otherwise `https://api.mainnet-beta.solana.com`. |
| `DEMO_WALLET` | Address behind the "Try a demo wallet" link. Hidden when empty. |
| `PAYSLIP_LOCAL` | `1` only for running on your own machine: without a trusted client header every request counts as one local client. Without it, `npm start` refuses such requests. |
| `TRUST_PROXY` | `1` behind your own proxy that sets `x-real-ip`. On Vercel the platform header is used and this is not needed. |

API responses are cached in memory and in `.cache/`. A repeated statement reuses them: past prices and transactions never change, so they are not fetched again. Prices from the last hour, today's rates and the list of transactions for a period that ends today are refreshed after 5 to 10 minutes.

A statement covers a fixed set: the newest 300 transactions of the period. It is shown only when every one of them is read and priced, so the same request gives the same total. If that takes longer than 25 seconds, or a price source is briefly down, the API answers 202 "still computing" and the page asks again; the work done so far is kept.

## How Coingecko API is used

| Endpoint | Why |
|---|---|
| `/onchain/networks/solana/tokens/{mint}/info` | Token name, symbol, `coingecko_coin_id` (decides the price route) |
| `/onchain/networks/solana/tokens/{mint}/pools` | The token's pools, the most liquid one is used for small tokens and for "Realisable" |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute` | Price at the payment minute: the last trade in one of the token's top 3 pools within 60 minutes, even if the pool is empty today |
| `/coins/{id}/market_chart/range` | Price of USDC, USDT and SOL (one series per statement), and the fallback for listed tokens when no pool traded near the payment (hourly points for older dates) |
| `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | 24 h trading volume before the payment: tells a real token from a spam airdrop and caps "Realisable" for unlisted tokens |
| `/coins/usd-coin/history` | Market USD rate in UAH, EUR, NGN, INR, PHP on the payment day |
| `/simple/price` | Same rate for today |

Every statement lists the endpoints it used under the table, and each row links to the coin or pool page so anyone can recheck the price.

## How Solana is used

- `getTokenAccountsByOwner` (spl-token and Token-2022) finds the wallet's token accounts, because a token transfer names the token account, not the wallet.
- `getSignaturesForAddress` on the wallet and each token account lists transactions in the period.
- `getTransaction` (jsonParsed, version 1) gives balances before and after. A payment counts as income when the wallet's balance of one token goes up and nothing else goes down, except its own fee and one account rent. Swaps, purchases and rent refunds are not income. The sender is the owner of the source account in the transfer instruction.

## Known limits

- Not tax advice. Values are estimates for your own records.
- It does not show where the money came from. A sender address is not a person.
- Only UAH has an official central bank rate (NBU). Other currencies use the CoinGecko market rate, and the screen says so.
- One statement covers the newest 300 transactions of the period, reading at most 40 pages of signatures (wallet first, then token accounts, stablecoins and larger balances first). USDC, USDT and SOL are priced in one batch for the whole period; other tokens are limited to 60 payments per statement. The screen always shows which dates the statement actually covers.
- With `HELIUS_API_KEY`, measured on 04.12 with an empty cache: a wallet with about 160 transactions for 20.11 to 04.12 took 31 to 34 seconds, about 170 Helius credits (one per `getSignaturesForAddress` page and per `getTransaction`). Three runs gave the same rows; only the count of newer transactions and today's market rate moved.
- Without a key, history comes from the public mainnet-beta RPC (about 40 calls per 10 seconds). Measured on 04.12 with an empty cache: a wallet with 197 transactions in two weeks took about 7 minutes (about a minute to list them, the rest to read them one by one, slowed by rate limits). The page shows how far it got and keeps asking; repeats come from cache in under a second. A private RPC (`SOLANA_RPC_HISTORY`, `SOLANA_RPC_TX`) removes most of that wait. If the history source is not archival, or it stops early, the statement says from which date history is missing.
- Pool volume and price of a token that is not listed on CoinGecko can be pumped by its owner. Such a token is kept only if its pool traded in at least 3 separate hours of the day before the payment. The market total includes it at market price and says so; the realisable total caps it at 2% of that day's pool volume. A low GeckoTerminal trust score shows a warning on the row.
- A price more than 60 minutes away from the payment is not used: the row says "Not priced" instead of guessing.
- "Realisable" is a rule of thumb (2% of the day's pool volume), not a quote.
- Token accounts that were already closed are not found, so old transfers to them can be missed.

## Screenshots

<!-- 2-4 screenshots: statement table, a dead-pool row with its source, excluded block, accountant view -->
