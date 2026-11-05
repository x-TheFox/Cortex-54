/** Trend-core candidate for the engine lab (no side effects; imported by lab-exp.ts and metalabel.ts). */
import { atr, sma } from "../../src/strategy/indicators.ts";
import type { Ctx, Plan, Position, Strategy } from "./lab.ts";

export const CRYPTO_ALL = [
  "BTC",
  "ETH",
  "SOL",
  "XRP",
  "LINK",
  "AVAX",
  "DOGE",
  "LTC",
  "BCH",
  "DOT",
  "UNI",
  "AAVE",
  "ADA",
].map((s) => `${s}/USD`);

export interface TrendCfg {
  id?: string;
  syms: string[];
  smaLen: number; // trend filter
  momLen: number; // momentum lookback (return > 0)
  atrLen: number;
  stopAtr: number; // initial stop and chandelier
  riskFrac: number; // per-trade risk (capped by rung)
  btcRegime: boolean; // crypto entries only while BTC > SMA200
  exitOnSma: boolean; // exit when close < SMA
}
export function trend(cfg: TrendCfg): Strategy {
  const id = cfg.id ?? "TREND_CORE_V1";
  return {
    id,
    signals(c: Ctx) {
      const out: Plan[] = [];
      for (const sym of cfg.syms) {
        if (c.held.has(sym)) continue;
        const s = c.series.get(sym);
        if (!s) continue;
        if (cfg.btcRegime && s.arena === "CRYPTO" && !c.regime.btcAboveSma200) continue;
        const bars = c.hist(sym, Math.max(cfg.smaLen, cfg.momLen) + cfg.atrLen + 2);
        const last = bars.at(-1);
        if (!last || last.t !== c.t || bars.length < Math.max(cfg.smaLen, cfg.momLen) + 1) continue;
        const closes = bars.map((b) => b.c);
        const m = sma(closes, cfg.smaLen);
        const a = atr(bars, cfg.atrLen);
        const past = closes[closes.length - 1 - cfg.momLen];
        if (m === null || a === null || past === undefined || !(a > 0)) continue;
        const mom = last.c / past - 1;
        if (!(last.c > m && mom > 0)) continue;
        out.push({
          sym,
          strategy: id,
          stop: last.c - cfg.stopAtr * a,
          target: null,
          maxHoldDays: null,
          conviction: 10,
          pWin: 0.75,
          atr: a,
          riskFrac: cfg.riskFrac,
          trailAtr: cfg.stopAtr,
          rank: mom / (a / last.c),
        });
      }
      return out;
    },
    exit(c: Ctx, p: Position) {
      if (!cfg.exitOnSma) return false;
      const closes = c.hist(p.sym, cfg.smaLen).map((b) => b.c);
      const m = sma(closes, cfg.smaLen);
      return m !== null && (closes.at(-1) ?? 0) < m;
    },
  };
}

/** T4: the candidate that passed the lab floor (EXPERIMENTS.md E7–E9). */
export const T1: TrendCfg = {
  id: "TREND_CORE_V1",
  syms: CRYPTO_ALL,
  smaLen: 100,
  momLen: 20,
  atrLen: 20,
  stopAtr: 6,
  riskFrac: 0.0125,
  btcRegime: true,
  exitOnSma: true,
};
