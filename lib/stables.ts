// The one list of stablecoins: priced in one batch per statement and scanned first.
export const STABLES: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "usd-coin", // USDC
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "tether", // USDT
};
export const isStable = (mint: string) => mint in STABLES;

// Native SOL and wrapped SOL share this mint. Priced from CoinGecko "solana", never from a pool
// (its pools include thin pairs like MONERO/SOL).
export const SOL_MINT = "So11111111111111111111111111111111111111112";

// Coins priced from one CoinGecko series per statement, no pools, no row limit.
export const SERIES_COINS: Record<string, string> = { ...STABLES, [SOL_MINT]: "solana" };
export const isSeriesPriced = (mint: string) => mint in SERIES_COINS;
