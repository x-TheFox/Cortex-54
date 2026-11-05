/**
 * Time gate (audit PROMPT §6.4): the single point every market input passes through on its way to the Brain in the
 * replays. Nothing stamped after the simulated now() gets through, and the gate fails closed: an item whose timestamp
 * is missing or unreadable is dropped, never passed.
 *
 *   quotes: `at` after now is dropped (older or equal passes); bars (daily and hourly): `t` after now is dropped;
 *   news: `createdAt` after now is dropped. A bar or item with no usable timestamp is dropped.
 *
 * For correct data the gate changes nothing: the replays only ever hold bars/news dated at or before the decision time.
 */
import type { MarketDataApi, NewsItem, Quote } from "../../src/broker/types.ts";
import type { Bar } from "../../src/strategy/indicators.ts";

/** A timestamp in epoch ms, or null if it is missing or unreadable (numbers and ISO strings are accepted). */
export function stampMs(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export interface GateCounts {
  bars: number;
  news: number;
  quotes: number;
  /** of the drops above, those with no usable timestamp */
  unreadable: number;
}

export type GatedMarketData = MarketDataApi & { dropped: GateCounts };

export function gateMarketData(inner: MarketDataApi, now: () => number): GatedMarketData {
  const dropped: GateCounts = { bars: 0, news: 0, quotes: 0, unreadable: 0 };
  const okBars = (bars: Bar[]): Bar[] =>
    bars.filter((b) => {
      const t = stampMs((b as { t?: unknown } | null)?.t);
      if (t === null) {
        dropped.bars++;
        dropped.unreadable++;
        return false;
      }
      if (t > now()) {
        dropped.bars++;
        return false;
      }
      return true;
    });
  const gateBarMap = (m: Record<string, Bar[]>): Record<string, Bar[]> =>
    Object.fromEntries(Object.entries(m).map(([k, v]) => [k, okBars(v)]));
  const gateQuotes = (m: Record<string, Quote>): Record<string, Quote> =>
    Object.fromEntries(
      Object.entries(m).filter(([, q]) => {
        const t = stampMs((q as { at?: unknown } | null)?.at);
        if (t === null) {
          dropped.quotes++;
          dropped.unreadable++;
          return false;
        }
        if (t > now()) {
          dropped.quotes++;
          return false;
        }
        return true;
      }),
    );
  const gated: GatedMarketData = {
    dropped,
    async news(symbols, sinceIso): Promise<NewsItem[]> {
      return (await inner.news(symbols, sinceIso)).filter((n) => {
        const t = stampMs((n as { createdAt?: unknown } | null)?.createdAt);
        if (t === null) {
          dropped.news++;
          dropped.unreadable++;
          return false;
        }
        if (t > now()) {
          dropped.news++;
          return false;
        }
        return true;
      });
    },
    async cryptoQuotes(symbols) {
      return gateQuotes(await inner.cryptoQuotes(symbols));
    },
    async stockQuotes(symbols) {
      return gateQuotes(await inner.stockQuotes(symbols));
    },
    async cryptoDailyBars(symbols, days, at) {
      return gateBarMap(await inner.cryptoDailyBars(symbols, days, at));
    },
    async stockDailyBars(symbols, days, at) {
      return gateBarMap(await inner.stockDailyBars(symbols, days, at));
    },
  };
  const hb = inner.hourlyBars;
  if (hb) gated.hourlyBars = async (symbol, sinceMs) => okBars(await hb.call(inner, symbol, sinceMs));
  return gated;
}
