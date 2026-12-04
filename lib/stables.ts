// The one list of stablecoins: priced in one batch per statement and scanned first.
export const STABLES: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "usd-coin", // USDC
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "tether", // USDT
};
export const isStable = (mint: string) => mint in STABLES;
