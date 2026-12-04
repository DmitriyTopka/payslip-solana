// USD -> fiat: market rate from CoinGecko, official NBU rate for UAH.
import type { Budget } from "./budget";
import { cg, cgPath } from "./coingecko";
import { cachedJson, FOREVER } from "./http";
import type { Currency, FxRate } from "./types";

const todayUtc = () => new Date().toISOString().slice(0, 10);
export const dateOf = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
// NBU publishes rates per calendar day in Kyiv.
export const kyivDateOf = (ts: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts * 1000));

type History = { market_data?: { current_price?: Record<string, number> } };
type Simple = Record<string, Record<string, number>>;

// Market rate via USDC priced in both USD and the fiat on that date.
export async function marketRate(currency: Currency, date: string, budget?: Budget): Promise<FxRate | null> {
  const c = currency.toLowerCase();
  if (date >= todayUtc()) {
    const q = `/simple/price?ids=usd-coin&vs_currencies=usd,${c}`;
    const j = await cg<Simple>(q, 10 * 60_000, budget);
    const p = j["usd-coin"];
    if (!p?.usd || !p[c]) return null;
    return { rate: p[c] / p.usd, date, source: "coingecko", endpoint: cgPath(q), link: "https://www.coingecko.com/en/coins/usd-coin" };
  }
  const [y, m, d] = date.split("-");
  const q = `/coins/usd-coin/history?date=${d}-${m}-${y}&localization=false`;
  const j = await cg<History>(q, FOREVER, budget);
  const p = j.market_data?.current_price;
  if (!p?.usd || !p[c]) return null;
  return { rate: p[c] / p.usd, date, source: "coingecko", endpoint: cgPath(q), link: "https://www.coingecko.com/en/coins/usd-coin/historical_data" };
}

// Price of 1 USDC in the fiat now, with the time CoinGecko last updated it (unix seconds).
export async function usdcQuote(currency: Currency, budget?: Budget): Promise<{ price: number; at: number } | null> {
  const c = currency.toLowerCase();
  const j = await cg<Record<string, Record<string, number>>>(`/simple/price?ids=usd-coin&vs_currencies=${c}&include_last_updated_at=true`, 60_000, budget);
  const p = j["usd-coin"];
  if (!p?.[c]) return null;
  return { price: p[c], at: p.last_updated_at ?? Math.floor(Date.now() / 1000) };
}

// Official National Bank of Ukraine rate for a date.
export async function nbuRate(date: string, budget?: Budget): Promise<FxRate | null> {
  const ymd = date.replace(/-/g, "");
  const url = `https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=USD&date=${ymd}&json`;
  const j = await cachedJson<{ rate?: number }[]>(url, { ttlMs: date >= todayUtc() ? 3600_000 : FOREVER, budget });
  const rate = j?.[0]?.rate;
  if (!rate) return null;
  return { rate, date, source: "nbu", endpoint: "/NBUStatService/v1/statdirectory/exchange", link: "https://bank.gov.ua/en/markets/exchangerates" };
}
