/**
 * ADR-125 engine research: candidate strategies on the daily lab simulator (scripts/lab/lab.ts). Screening only; every
 * candidate that survives is re-measured in the real-Brain replay. Each variant run here is counted.
 *
 *   pnpm exec tsx scripts/lab/lab-engine.ts <batch> [--set tuning] [--equity 1000]
 *
 * Decisions use completed daily bars; entries fill at the next open; stock rule/time exits sell at the next open;
 * stops fill at the bar's low (the replay's pessimism), so nothing here is kinder than the instrument of record.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Doctrine } from "../../src/contracts/doctrine.ts";
import { atr, rsi, sma } from "../../src/strategy/indicators.ts";
import {
  type Ctx,
  loadDoctrine,
  loadUniverse,
  metrics,
  type Opts,
  type Plan,
  type Position,
  type Result,
  run,
  SETS,
  type Strategy,
  shippedBreakout,
  shippedRsi2,
} from "./lab.ts";
import { CRYPTO_ALL, T1, type TrendCfg, trend } from "./lab-trend.ts";

const DAY = 86_400_000;
const COUNTER = ".lab/runs/lab-variants.json";
export const STOCKS16 = [
  "SPY", "QQQ", "IWM", "DIA", "AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL", "AVGO", "JPM", "XOM", "AMD", "NFLX",
  "TSLA",
]; // biome-ignore format: list
export const STOCKS2018 = ["SPY", "QQQ", "IWM", "DIA", "AAPL", "MSFT", "AMZN", "GOOGL", "META", "JPM", "XOM"];
export const ETF_ROT = ["SPY", "QQQ", "IWM", "DIA", "GLD", "TLT"];

// ------------------------------------------------------------------ candidates
export interface PullCfg {
  id?: string;
  syms: string[];
  smaTrend: number;
  rsiMax: number;
  exitSma: number;
  stopAtr: number;
  maxHold: number;
  riskFrac: number;
  /** buy at the signal's close (true) or the next open (false) */
  atClose?: boolean;
  /** only while SPY closes above its 200-day average */
  spyGate?: boolean;
}
/** Dip-buy inside an up-trend, decided on the completed close, bought at the next open, sold when it bounces. */
export function pullback(cfg: PullCfg): Strategy {
  const id = cfg.id ?? "EQ_PULLBACK";
  return {
    id,
    signals(c: Ctx) {
      if (cfg.spyGate && !c.regime.spyAboveSma200) return [];
      const out: Plan[] = [];
      for (const sym of cfg.syms) {
        if (c.held.has(sym)) continue;
        const bars = c.hist(sym, cfg.smaTrend + 20);
        const last = bars.at(-1);
        if (!last || last.t !== c.t) continue;
        const closes = bars.map((b) => b.c);
        const m = sma(closes, cfg.smaTrend);
        const a = atr(bars, 14);
        const r = rsi(closes, 2);
        if (m === null || a === null || r === null || !(a > 0)) continue;
        if (!(last.c > m) || !(r < cfg.rsiMax)) continue;
        out.push({
          sym,
          strategy: id,
          stop: last.c - cfg.stopAtr * a,
          target: null,
          maxHoldDays: cfg.maxHold,
          conviction: 10,
          pWin: 0.75,
          atr: a,
          riskFrac: cfg.riskFrac,
          trailAtr: 99, // no trailing: the stop stays where it was set
          rank: -r,
          fillAtClose: cfg.atClose,
        });
      }
      return out;
    },
    exit(c: Ctx, p: Position) {
      const closes = c.hist(p.sym, cfg.exitSma + 1).map((b) => b.c);
      const e = sma(closes, cfg.exitSma);
      return e !== null && (closes.at(-1) ?? 0) > e;
    },
  };
}

export interface RotCfg {
  id?: string;
  syms: string[];
  lookbacks: number[]; // momentum = mean of these returns
  topK: number;
  keepK: number; // a holding is sold once it ranks below this
  smaLen: number; // own trend filter
  stopAtr: number;
  riskFrac: number;
  gate?: "spy" | "btc" | "spyBear" | null;
  atrLen?: number;
}
/** Relative + absolute momentum rotation: hold the strongest names while they stay strong and above their average. */
export function rotation(cfg: RotCfg): Strategy {
  const id = cfg.id ?? "ROTATION";
  const need = Math.max(cfg.smaLen, ...cfg.lookbacks) + 25;
  const score = (c: Ctx, sym: string): { s: number; a: number; last: number; ok: boolean } | null => {
    const bars = c.hist(sym, need);
    const last = bars.at(-1);
    if (!last || bars.length < Math.max(cfg.smaLen, ...cfg.lookbacks) + 1) return null;
    const closes = bars.map((b) => b.c);
    const a = atr(bars, cfg.atrLen ?? 20);
    const m = sma(closes, cfg.smaLen);
    if (a === null || m === null || !(a > 0)) return null;
    let s = 0;
    for (const n of cfg.lookbacks) s += last.c / (closes[closes.length - 1 - n] as number) - 1;
    s /= cfg.lookbacks.length;
    return { s, a, last: last.c, ok: last.c > m && s > 0 && last.t === c.t };
  };
  const ranked = (c: Ctx) =>
    cfg.syms
      .map((sym) => ({ sym, x: score(c, sym) }))
      .filter((r): r is { sym: string; x: NonNullable<ReturnType<typeof score>> } => r.x !== null)
      .sort((p, q) => q.x.s - p.x.s);
  const gateOk = (c: Ctx) =>
    cfg.gate === "spy"
      ? c.regime.spyAboveSma200
      : cfg.gate === "btc"
        ? c.regime.btcAboveSma200
        : cfg.gate === "spyBear"
          ? !c.regime.spyAboveSma200
          : true;
  return {
    id,
    signals(c: Ctx) {
      if (!gateOk(c)) return [];
      const out: Plan[] = [];
      ranked(c)
        .slice(0, cfg.topK)
        .forEach((r, i) => {
          if (!r.x.ok || c.held.has(r.sym)) return;
          out.push({
            sym: r.sym,
            strategy: id,
            stop: r.x.last - cfg.stopAtr * r.x.a,
            target: null,
            maxHoldDays: null,
            conviction: 10,
            pWin: 0.75,
            atr: r.x.a,
            riskFrac: cfg.riskFrac,
            trailAtr: cfg.stopAtr,
            rank: 1000 - i,
          });
        });
      return out;
    },
    exit(c: Ctx, p: Position) {
      const rk = ranked(c);
      const i = rk.findIndex((r) => r.sym === p.sym);
      if (i < 0) return false;
      return i >= cfg.keepK || !(rk[i] as (typeof rk)[number]).x.ok || !gateOk(c);
    },
  };
}

export const pullbackDefaults: PullCfg = {
  syms: STOCKS16,
  smaTrend: 200,
  rsiMax: 10,
  exitSma: 5,
  stopAtr: 3,
  maxHold: 7,
  riskFrac: 0.01,
};

/**
 * Short trend (research): sell short a name that is below its average with a negative momentum return while its
 * market's regime is down; stop and chandelier above. Cash-collateralised in the lab (no leverage), carry charged daily.
 */
export function shortTrend(cfg: {
  id: string;
  syms: string[];
  smaLen: number;
  momLen: number;
  stopAtr: number;
  riskFrac: number;
  gate: "btcBear" | "spyBear";
}): Strategy {
  // biome-ignore format: compact
  const bear = (c: Ctx) => (cfg.gate === "btcBear" ? !c.regime.btcAboveSma200 : !c.regime.spyAboveSma200);
  return {
    id: cfg.id,
    signals(c: Ctx) {
      if (!bear(c)) return [];
      const out: Plan[] = [];
      for (const sym of cfg.syms) {
        if (c.held.has(sym)) continue;
        const bars = c.hist(sym, Math.max(cfg.smaLen, cfg.momLen) + 25);
        const last = bars.at(-1);
        if (!last || last.t !== c.t || bars.length < Math.max(cfg.smaLen, cfg.momLen) + 1) continue;
        const closes = bars.map((b) => b.c);
        const m = sma(closes, cfg.smaLen);
        const a = atr(bars, 20);
        const past = closes[closes.length - 1 - cfg.momLen];
        if (m === null || a === null || past === undefined || !(a > 0)) continue;
        const mom = last.c / past - 1;
        if (!(last.c < m && mom < 0)) continue;
        out.push({
          sym, strategy: cfg.id, stop: last.c + cfg.stopAtr * a, target: null, maxHoldDays: null, conviction: 10,
          pWin: 0.75, atr: a, riskFrac: cfg.riskFrac, trailAtr: cfg.stopAtr, rank: -mom / (a / last.c), short: true,
        }); // biome-ignore format: compact
      }
      return out;
    },
    exit(c: Ctx, p: Position) {
      const closes = c.hist(p.sym, cfg.smaLen).map((b) => b.c);
      const m = sma(closes, cfg.smaLen);
      return !bear(c) || (m !== null && (closes.at(-1) ?? 0) > m);
    },
  };
}

/** Share of `syms` (with enough history) whose close is above its `n`-day average: market breadth. */
export function breadth(c: Ctx, syms: string[], n: number): number {
  let up = 0;
  let all = 0;
  for (const sym of syms) {
    const closes = c.hist(sym, n).map((b) => b.c);
    const m = sma(closes, n);
    if (m === null) continue;
    all++;
    if ((closes.at(-1) ?? 0) > m) up++;
  }
  return all ? up / all : 0;
}
/** A strategy that only proposes new entries while breadth is at least `min` (exits are untouched). */
export function gated(inner: Strategy, syms: string[], n: number, min: number): Strategy {
  return { ...inner, signals: (c) => (breadth(c, syms, n) >= min ? inner.signals(c) : []) };
}
/**
 * Lookback ensemble: the trend rule at several averages. A coin is bought when at least `need` of them agree, with
 * risk in proportion to the votes, and sold when fewer than `need` still agree.
 */
export function ensemble(base: TrendCfg, lens: number[], need: number): Strategy {
  const id = base.id ?? "TREND_CORE_V1";
  const votes = (c: Ctx, sym: string): number => {
    const closes = c.hist(sym, Math.max(...lens)).map((b) => b.c);
    const last = closes.at(-1) ?? 0;
    return lens.filter((n) => {
      const m = sma(closes, n);
      return m !== null && last > m;
    }).length;
  };
  const inner = trend({ ...base, smaLen: Math.min(...lens), exitOnSma: false });
  return {
    id,
    signals: (c) =>
      inner
        .signals(c)
        .map((p) => ({ p, v: votes(c, p.sym) }))
        .filter((x) => x.v >= need)
        .map((x) => ({ ...x.p, riskFrac: (base.riskFrac * x.v) / lens.length })),
    exit: (c, p) => votes(c, p.sym) < need,
  };
}

// ------------------------------------------------------------------ reporting
export function report(name: string, res: Result, from: string, to: string) {
  const years = (Date.parse(to) - Date.parse(from)) / (365.25 * DAY);
  const m = metrics(res, years);
  const byYear: Record<string, number> = {};
  let prev = res.equityCurve[0]?.eq ?? 1;
  let cur = "";
  for (const x of res.equityCurve) {
    const y = new Date(x.t).toISOString().slice(2, 4);
    if (y !== cur) {
      if (cur) prev = byYear[`_${cur}`] as number;
      cur = y;
    }
    byYear[`_${y}`] = x.eq;
    byYear[y] = x.eq / prev - 1;
  }
  // steadier than one worst drop: the Ulcer index (root mean square drawdown) and the mean of the five deepest episodes
  let pk = 0;
  let sq = 0;
  const eps: number[] = [];
  let epi = 0;
  for (const x of res.equityCurve) {
    if (x.eq >= pk) {
      if (epi > 0) eps.push(epi);
      epi = 0;
      pk = x.eq;
    } else epi = Math.max(epi, (pk - x.eq) / pk);
    sq += pk > 0 ? ((pk - x.eq) / pk) ** 2 : 0;
  }
  if (epi > 0) eps.push(epi);
  const ulcer = Math.sqrt(sq / Math.max(1, res.equityCurve.length));
  const top5 = eps.sort((a, b) => b - a).slice(0, 5);
  const dd5 = top5.reduce((a, b) => a + b, 0) / Math.max(1, top5.length);
  const ys = Object.entries(byYear)
    .filter(([k]) => !k.startsWith("_"))
    .map(([k, v]) => `${k}:${(v * 100).toFixed(0)}`)
    .join(" ");
  const per: Record<string, { n: number; pnl: number; stop: number }> = {};
  for (const t of res.trades) {
    const r = (per[t.strategy] ??= { n: 0, pnl: 0, stop: 0 });
    r.n++;
    r.pnl += t.pnl;
    if (t.reason === "STOP") r.stop += t.pnl;
  }
  const ps = Object.entries(per)
    .map(([k, v]) => `${k.slice(0, 12)} ${v.pnl.toFixed(0)}/${v.n} (stops ${v.stop.toFixed(0)})`)
    .join("; ");
  console.log(
    `${name.padEnd(44)} cagr ${(m.cagr * 100).toFixed(1).padStart(6)} dd ${(m.maxDrawdown * 100).toFixed(1).padStart(5)} cal ${m.calmar.toFixed(2).padStart(5)} ulcer ${(ulcer * 100).toFixed(2)} dd5 ${(dd5 * 100).toFixed(1)} c/u ${(m.cagr / Math.max(ulcer, 1e-9)).toFixed(1)} sh ${m.sharpe.toFixed(2).padStart(5)} wd ${(m.worstDay * 100).toFixed(1)} tr ${String(m.trades).padStart(4)} win ${(m.winRate * 100).toFixed(0)} pf ${m.profitFactor.toFixed(2)} red ${m.reds} rb ${m.rebaselines} | ${ys} | ${ps}`,
  );
  writeFileSync(
    ".lab/runs/lab-engine.jsonl",
    `${JSON.stringify({ at: new Date().toISOString(), name, from, to, m })}\n`,
    { flag: "a" },
  );
  return m;
}
export function bump(n: number, note: string) {
  const c = existsSync(COUNTER)
    ? (JSON.parse(readFileSync(COUNTER, "utf8")) as Record<string, unknown>)
    : { variants: 0 };
  c.variants = (c.variants as number) + n;
  c.adr125_log = [...((c.adr125_log as string[] | undefined) ?? []), `+${n} ${note}`];
  writeFileSync(COUNTER, JSON.stringify(c));
  return c.variants as number;
}

// ------------------------------------------------------------------ CLI
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const opt = (k: string, dflt: string) => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 ? (argv[i + 1] as string) : dflt;
  };
  const set = opt("set", "tuning");
  if (set !== "tuning") throw new Error("lab-engine screens on the tuning window only");
  const [from, to] = SETS[set] as [string, string];
  const equity = Number(opt("equity", "1000"));
  const d: Doctrine = loadDoctrine();
  const uni = loadUniverse();
  const base: Omit<Opts, "strategies"> = { d, equity, from, to, exitNextOpen: true, stopFill: "low" };
  const go = (name: string, strategies: Strategy[], extra: Partial<Opts> = {}) =>
    report(name, run({ ...base, ...extra, strategies }, uni), from, to);
  const batch = argv[0] ?? "";
  const batches: Record<string, () => number> = {
    // what each existing piece does alone under this simulator's (pessimistic-stop) rules
    base() {
      go("shipped breakout+rsi2", [shippedBreakout(d), shippedRsi2(d)]);
      go("shipped breakout only", [shippedBreakout(d)]);
      go("shipped rsi2 only", [shippedRsi2(d)]);
      go("trend core T1", [trend(T1)]);
      go("no breakers: breakout+rsi2", [shippedBreakout(d), shippedRsi2(d)], { breakers: false });
      go("no breakers: trend core T1", [trend(T1)], { breakers: false });
      return 6;
    },
    // H1: the pullback loses because tight intraday stops are hit and filled low. Wider stop (smaller size), exit on
    // the bounce, decided on completed bars.
    pull() {
      const P = pullbackDefaults;
      let n = 0;
      for (const stopAtr of [2, 3, 5])
        for (const exitSma of [3, 5]) {
          go(`pull k${stopAtr} exit${exitSma} r1%`, [pullback({ ...P, stopAtr, exitSma })]);
          n++;
        }
      go("pull k3 exit5 rsi5", [pullback({ ...P, rsiMax: 5 })]);
      go("pull k3 exit5 rsi15", [pullback({ ...P, rsiMax: 15 })]);
      go("pull k3 exit5 spyGate", [pullback({ ...P, spyGate: true })]);
      go("pull k3 exit5 list2018", [pullback({ ...P, syms: STOCKS2018 })]);
      go("pull k3 exit5 etfs only", [pullback({ ...P, syms: ["SPY", "QQQ", "IWM", "DIA"] })]);
      go("pull k3 exit5 8 slots", [pullback(P)], { maxPositions: 8 });
      return n + 6;
    },
    // H1b: the dip edge lives in buying the weak close, not the next open
    pullc() {
      const P = { ...pullbackDefaults, atClose: true };
      const X = { exitNextOpen: false }; // sells at the close it was decided on, like the buy
      let n = 0;
      for (const stopAtr of [2, 3, 5])
        for (const exitSma of [3, 5]) {
          go(`pullC k${stopAtr} exit${exitSma} r1%`, [pullback({ ...P, stopAtr, exitSma })], X);
          n++;
        }
      go("pullC k5 exit5 list2018", [pullback({ ...P, stopAtr: 5, syms: STOCKS2018 })], X);
      go("pullC k5 exit5 etfs", [pullback({ ...P, stopAtr: 5, syms: ["SPY", "QQQ", "IWM", "DIA"] })], X);
      go("pullC k5 exit5 sell next open", [pullback({ ...P, stopAtr: 5 })]);
      go("pullC k5 exit5 r2% 8 slots", [pullback({ ...P, stopAtr: 5, riskFrac: 0.02 })], {
        ...X,
        maxPositions: 8,
      });
      return n + 4;
    },
    // H2: momentum rotation (relative + absolute) earns the trend premium with few trades and wide stops.
    rot() {
      const R = { lookbacks: [63, 126], topK: 2, keepK: 3, smaLen: 150, stopAtr: 5, riskFrac: 0.015 };
      go("rot ETF6 top2", [rotation({ ...R, syms: ETF_ROT, id: "ETF_ROT" })]);
      go("rot ETF6 top3 keep4", [rotation({ ...R, syms: ETF_ROT, id: "ETF_ROT", topK: 3, keepK: 4 })]);
      go("rot stocks16 top3 keep6", [rotation({ ...R, syms: STOCKS16, id: "STK_MOM", topK: 3, keepK: 6 })]);
      go("rot stocks16 top3 keep6 spy", [
        rotation({ ...R, syms: STOCKS16, id: "STK_MOM", topK: 3, keepK: 6, gate: "spy" }),
      ]);
      go("rot stocks2018 top3 keep5 spy", [
        rotation({ ...R, syms: STOCKS2018, id: "STK_MOM", topK: 3, keepK: 5, gate: "spy" }),
      ]);
      const C = { lookbacks: [20, 60], topK: 3, keepK: 5, smaLen: 100, stopAtr: 6, riskFrac: 0.0125 };
      go("rot crypto top3 keep5 btc", [rotation({ ...C, syms: CRYPTO_ALL, id: "CR_ROT", gate: "btc" })]);
      go("rot crypto top2 keep4 btc", [
        rotation({ ...C, syms: CRYPTO_ALL, id: "CR_ROT", gate: "btc", topK: 2, keepK: 4 }),
      ]);
      go("rot crypto top3 keep5 btc k4", [
        rotation({ ...C, syms: CRYPTO_ALL, id: "CR_ROT", gate: "btc", stopAtr: 4 }),
      ]);
      return 8;
    },
    // H3: crypto trend and stock momentum are different bets; together they should smooth the curve. Inverse ETFs
    // (already allowed, cash account) may earn in stock bear markets.
    combo() {
      const SM = rotation({
        syms: STOCKS16, id: "STK_MOM", lookbacks: [63, 126], topK: 3, keepK: 6, smaLen: 150, stopAtr: 5,
        riskFrac: 0.015, gate: "spy",
      }); // biome-ignore format: compact
      const SM18 = rotation({
        syms: STOCKS2018, id: "STK_MOM", lookbacks: [63, 126], topK: 3, keepK: 5, smaLen: 150, stopAtr: 5,
        riskFrac: 0.015, gate: "spy",
      }); // biome-ignore format: compact
      const INV = rotation({
        syms: ["SH", "PSQ", "RWM"], id: "INV_TREND", lookbacks: [20, 60], topK: 1, keepK: 2, smaLen: 50, stopAtr: 4,
        riskFrac: 0.015, gate: "spyBear",
      }); // biome-ignore format: compact
      go("inverse ETF trend alone", [INV]);
      go("T1 + stock mom, 4 slots", [trend(T1), SM]);
      go("T1 + stock mom, 8 slots (4+4)", [trend(T1), SM], {
        maxPositions: 8,
        slotCap: { TREND_CORE_V1: 4, STK_MOM: 4 },
      });
      go("T1 + stock mom 2018 list, 8 slots", [trend(T1), SM18], {
        maxPositions: 8,
        slotCap: { TREND_CORE_V1: 4, STK_MOM: 4 },
      });
      go("T1 + stock mom + inverse, 8 slots", [trend(T1), SM, INV], {
        maxPositions: 8,
        slotCap: { TREND_CORE_V1: 4, STK_MOM: 4, INV_TREND: 1 },
      });
      go("T1 2% risk + stock mom, 8 slots", [trend({ ...T1, riskFrac: 0.02 }), SM], {
        maxPositions: 8,
        slotCap: { TREND_CORE_V1: 4, STK_MOM: 4 },
      });
      return 6;
    },
    // H4: the stop-out streak trip flattens winners along with the losers and re-baselines the high-water mark, which
    // hides cumulative drawdown. Does it protect capital for trend strategies, or only cut recoveries?
    brk() {
      const SM = rotation({
        syms: STOCKS16, id: "STK_MOM", lookbacks: [63, 126], topK: 3, keepK: 6, smaLen: 150, stopAtr: 5,
        riskFrac: 0.015, gate: "spy",
      }); // biome-ignore format: compact
      const eight = { maxPositions: 8, slotCap: { TREND_CORE_V1: 4, STK_MOM: 4 } };
      const noStreak = { breakerOverride: { red_consecutive_stopouts_24h: 99 } };
      go("T1, no streak trip", [trend(T1)], noStreak);
      go("T1 8 slots", [trend(T1)], { maxPositions: 8 });
      go("T1 8 slots, no streak trip", [trend(T1)], { ...noStreak, maxPositions: 8 });
      go("T1+SM 8 slots, no streak trip", [trend(T1), SM], { ...eight, ...noStreak });
      go("T1+SM 8 slots, no streak, ORANGE x0.5", [trend(T1), SM], {
        ...eight,
        ...noStreak,
        orangeMultiplier: 0.5,
      });
      go("SM alone 4 slots, no streak", [SM], noStreak);
      go("SM alone r1%, no streak", [rotation({
        syms: STOCKS16, id: "STK_MOM", lookbacks: [63, 126], topK: 3, keepK: 6, smaLen: 150, stopAtr: 5,
        riskFrac: 0.01, gate: "spy",
      })], noStreak); // biome-ignore format: compact
      return 7;
    },
    // H5: with the streak trip off and ORANGE at half size (config B), which trend variant carries the most return per
    // unit of drawdown? Each line changes one thing with a reason, no grid.
    trend2() {
      const B = { breakerOverride: { red_consecutive_stopouts_24h: 99 }, orangeMultiplier: 0.5 };
      go("B: T1", [trend(T1)], B);
      go("B: T1 exit below SMA50 (leave sooner)", [trend({ ...T1, smaLen: 50 })], B);
      go("B: T1 trail 4 ATR (give back less)", [trend({ ...T1, stopAtr: 4 })], B);
      go("B: T1 momentum 60d (slower entries)", [trend({ ...T1, momLen: 60 })], B);
      go("B: T1 risk 2%", [trend({ ...T1, riskFrac: 0.02 })], B);
      go("B: T1 6 slots", [trend(T1)], { ...B, maxPositions: 6 });
      go("B: T1 8 slots", [trend(T1)], { ...B, maxPositions: 8 });
      go("B: T1 8 slots risk 2%", [trend({ ...T1, riskFrac: 0.02 })], { ...B, maxPositions: 8 });
      go("B: T1 majors only (BTC ETH SOL LTC BCH LINK)", [
        trend({ ...T1, syms: ["BTC/USD", "ETH/USD", "SOL/USD", "LTC/USD", "BCH/USD", "LINK/USD"] }),
      ], B); // biome-ignore format: compact
      go("B: crypto rotation top3 keep5", [
        rotation({ syms: CRYPTO_ALL, id: "CR_ROT", gate: "btc", lookbacks: [20, 60], topK: 3, keepK: 5, smaLen: 100, stopAtr: 6, riskFrac: 0.0125 }),
      ], B); // biome-ignore format: compact
      const ST = {
        ...T1,
        id: "STK_TREND",
        syms: STOCKS16,
        smaLen: 200,
        momLen: 126,
        stopAtr: 5,
        btcRegime: false,
      };
      go("B: stock trend 16 (above SMA200, 126d up)", [trend(ST)], B);
      go("B: stock trend 2018 list", [trend({ ...ST, syms: STOCKS2018 })], B);
      go("B: stock trend ETFs+GLD+TLT", [trend({ ...ST, syms: ETF_ROT })], B);
      go("B: T1 + stock trend, 8 slots (4+4)", [trend(T1), trend(ST)], {
        ...B,
        maxPositions: 8,
        slotCap: { TREND_CORE_V1: 4, STK_TREND: 4 },
      });
      go("B: T1 + stock trend r1%, 8 slots (5+3)", [trend(T1), trend({ ...ST, riskFrac: 0.01 })], {
        ...B,
        maxPositions: 8,
        slotCap: { TREND_CORE_V1: 5, STK_TREND: 3 },
      });
      return 15;
    },
    // H6: a trend system lives a few percent under its high-water mark; halving size there (YELLOW) slows every
    // recovery. Does the ladder's shape cost more than it protects?
    ladder() {
      const m = (Y: number, O: number) => ({
        breakerOverride: { red_consecutive_stopouts_24h: 99, multipliers: { GREEN: 1, YELLOW: Y, ORANGE: O, RED: 0 as const } },
        orangeMultiplier: O || undefined,
      }); // biome-ignore format: compact
      for (const slots of [4, 8]) {
        go(`T1 ${slots} slots Y0.5 O0 (shipped ladder)`, [trend(T1)], { ...m(0.5, 0), maxPositions: slots });
        go(`T1 ${slots} slots Y0.5 O0.5`, [trend(T1)], { ...m(0.5, 0.5), maxPositions: slots });
        go(`T1 ${slots} slots Y1 O0.5`, [trend(T1)], { ...m(1, 0.5), maxPositions: slots });
        go(`T1 ${slots} slots Y1 O1`, [trend(T1)], { ...m(1, 1), maxPositions: slots });
        go(`T1 ${slots} slots Y0.75 O0.5`, [trend(T1)], { ...m(0.75, 0.5), maxPositions: slots });
      }
      return 10;
    },
    // H7 (research; not executable on Alpaca at $1,000): does a short sleeve earn in the bear years (2018, 2022)
    // after carry costs? Crypto carry 15%/yr (funding + borrow), stocks 3%/yr (borrow + margin interest on a short).
    short() {
      const B = { breakerOverride: { red_consecutive_stopouts_24h: 99 } };
      const majors = ["BTC/USD", "ETH/USD", "LTC/USD", "BCH/USD", "XRP/USD", "ADA/USD", "LINK/USD"];
      const goS = (name: string, strategies: Strategy[], extra: Partial<Opts> = {}) =>
        report(
          name,
          run({ ...base, ...B, shortCarry: { CRYPTO: 0.15, EQUITIES: 0.03 }, ...extra, strategies }, uni),
          from,
          to,
        );
      const CS = {
        id: "CR_SHORT",
        syms: majors,
        smaLen: 100,
        momLen: 20,
        stopAtr: 6,
        riskFrac: 0.0125,
        gate: "btcBear" as const,
      };
      const ES = {
        id: "EQ_SHORT",
        syms: ["SPY", "QQQ", "IWM"],
        smaLen: 100,
        momLen: 20,
        stopAtr: 5,
        riskFrac: 0.0125,
        gate: "spyBear" as const,
      };
      goS("crypto short trend alone (carry 15%)", [shortTrend(CS)]);
      goS("crypto short trend, trail 4 ATR", [shortTrend({ ...CS, stopAtr: 4 })]);
      goS("index short trend alone (carry 3%)", [shortTrend(ES)]);
      goS("T1 + crypto short, 8 slots (4+4)", [trend(T1), shortTrend(CS)], {
        maxPositions: 8,
        slotCap: { TREND_CORE_V1: 4, CR_SHORT: 4 },
      });
      goS("T1 + crypto short + index short, 8 slots", [trend(T1), shortTrend(CS), shortTrend(ES)], {
        maxPositions: 8,
        slotCap: { TREND_CORE_V1: 4, CR_SHORT: 3, EQ_SHORT: 1 },
      });
      goS("T1 8 slots + crypto short 4 (12 slots: beyond the cap)", [trend(T1), shortTrend(CS)], {
        maxPositions: 12,
        slotCap: { TREND_CORE_V1: 8, CR_SHORT: 4 },
      });
      return 6;
    },
    // H8: a winner's distance to its trailing stop grows with its price, so the money at risk in one position can
    // reach several times the per-trade cap just before a crash. Cap the open risk per position (stop ratchets up).
    openrisk() {
      const B = { breakerOverride: { red_consecutive_stopouts_24h: 99 } };
      for (const slots of [4, 8])
        for (const cap of [0, 0.02, 0.03, 0.05])
          go(`T1 ${slots} slots open-risk cap ${cap || "none"}`, [trend(T1)], {
            ...B,
            maxPositions: slots,
            ...(cap ? { openRiskCap: cap } : {}),
          });
      return 8;
    },
    // Operator notes (2026-11-10). Expectations written in the notebook before running. Config: 8 slots, no streak trip.
    ideas() {
      const B = { breakerOverride: { red_consecutive_stopouts_24h: 99 }, maxPositions: 8 };
      go("ref: T1 8 slots", [trend(T1)], B);
      // H9 market-level gate: new entries only while at least half / two thirds of the coins are above their average
      go("H9 breadth >= 50% above SMA100", [gated(trend(T1), CRYPTO_ALL, 100, 0.5)], B);
      go("H9 breadth >= 67% above SMA100", [gated(trend(T1), CRYPTO_ALL, 100, 0.67)], B);
      go("H9 breadth >= 50% above SMA50", [gated(trend(T1), CRYPTO_ALL, 50, 0.5)], B);
      // H10 lookback ensemble
      go("H10 ensemble 50/100/200, 2 of 3", [ensemble(T1, [50, 100, 200], 2)], B);
      go("H10 ensemble 50/100/200, 1 of 3 (risk by votes)", [ensemble(T1, [50, 100, 200], 1)], B);
      // H9 + H10 together only if each helps alone (run regardless so the count is honest)
      go(
        "H9+H10 breadth 50% + ensemble 2 of 3",
        [gated(ensemble(T1, [50, 100, 200], 2), CRYPTO_ALL, 100, 0.5)],
        B,
      );
      return 7;
    },
    // Reviewer notes (2026-11-10, after the final look was launched: screens only, nothing here can be adopted and
    // re-checked out of sample this round). Expectations in the notebook first.
    ideas2() {
      const B = { breakerOverride: { red_consecutive_stopouts_24h: 99 }, maxPositions: 8 };
      const withPlan = (st: Strategy, f: (p: Plan, c: Ctx) => Plan): Strategy => ({
        ...st,
        signals: (c) => st.signals(c).map((p) => f(p, c)),
      });
      go("ref: T1 8 slots r1.25%", [trend(T1)], B);
      // H11 asymmetric trail: 6 ATR until +3R, then 4 or 3 ATR
      go(
        "H11 trail 6 ATR, 4 ATR after +3R",
        [withPlan(trend(T1), (p) => ({ ...p, ratchet: { r: 3, atr: 4 } }))],
        B,
      );
      go(
        "H11 trail 6 ATR, 3 ATR after +3R",
        [withPlan(trend(T1), (p) => ({ ...p, ratchet: { r: 3, atr: 3 } }))],
        B,
      );
      // H12 risk steps down as the book fills: first 4 positions at 2%, the next 4 at 1.2% (vs flat 2% and flat 1.6%)
      go("ref: T1 8 slots flat 2%", [trend({ ...T1, riskFrac: 0.02 })], B);
      go("ref: T1 8 slots flat 1.6%", [trend({ ...T1, riskFrac: 0.016 })], B);
      go("H12 2% for slots 1-4, 1.2% for 5-8", [
        withPlan(trend({ ...T1, riskFrac: 0.02 }), (p, c) => ({ ...p, riskFrac: c.held.size < 4 ? 0.02 : 0.012 })),
      ], B); // biome-ignore format: compact
      return 6;
    },
  };
  const f = batches[batch];
  if (!f) throw new Error(`batch? one of ${Object.keys(batches).join(", ")}`);
  const n = f();
  console.log(`variants: ${bump(n, `lab-engine ${batch} (${new Date().toISOString().slice(0, 10)})`)}`);
}
