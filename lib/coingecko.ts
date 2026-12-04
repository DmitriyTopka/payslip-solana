// CoinGecko base URLs: pro API with a server-side key, public endpoints without one.
import type { Budget } from "./budget";
import { cachedJson } from "./http";

function key() {
  return process.env.COINGECKO_API_KEY || "";
}
export const hasKey = () => Boolean(key());

function headers(): Record<string, string> | undefined {
  return key() ? { "x-cg-pro-api-key": key() } : undefined;
}

// Aggregator API. `path` starts with "/", e.g. "/coins/bonk/history?...".
export function cg<T>(path: string, ttlMs: number, budget?: Budget) {
  const base = key() ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  return cachedJson<T>(base + path, { ttlMs, headers: headers(), budget });
}

// Onchain (GeckoTerminal) API. `path` starts with "/networks/...".
export function onchain<T>(path: string, ttlMs: number, budget?: Budget) {
  const base = key() ? "https://pro-api.coingecko.com/api/v3/onchain" : "https://api.geckoterminal.com/api/v2";
  return cachedJson<T>(base + path, { ttlMs, headers: headers(), cacheNull: true, budget });
}

// Path as shown to users, matching the pro API layout.
export const cgPath = (p: string) => p.split("?")[0];
export const onchainPath = (p: string) => "/onchain" + p.split("?")[0];
