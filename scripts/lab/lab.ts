/**
 * Engine lab (audit Phase 7, docs/LAB.md). A daily-bar portfolio simulator that keeps the engine's money
 * path in the loop — the REAL sizer (`sizePosition`), fee model (`roundTripFeeRate`), rung table (`rungForEquity`) and
 * breaker ladder (`evaluateBreaker` + ADR-105 re-baseline) — and drives strategies through their REAL signal functions
 * where they exist (baseline breakout, RSI2), so the baseline is the shipped engine, not a sketch of it.
 *
 *   pnpm exec tsx scripts/lab/lab.ts --set tuning|heldout|post|gap|all [--equity 1000] [--variants a,b] [--out f]
 *
 * Time: one step per UTC day. Signals use COMPLETED daily bars only (the bar for day D is available at its close);
 * entries fill at the next bar's open (+ slippage); stops/targets are checked against the next bars' ranges (gap
 * through a stop fills at the open; stop and target in one bar → stop first, conservatively). Equities trade only on
 * their own bar days; crypto every day. Fees: crypto maker in / taker out, equities $0 + regulatory minimum; slippage
 * from doctrine. Every position carries a stop at all times (asserted).
 * Simplifications (HARNESS.md): daily granularity (no intraday breakout fill), no correlation guard, no court, no
 * news; USDT pairs stand in for Alpaca USD pairs; equity bars are split+dividend adjusted (total return).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parse } from "yaml";
import { type Doctrine, DoctrineSchema } from "../../src/contracts/doctrine.ts";
import { evaluateBreaker } from "../../src/risk/CircuitBreakerLadder.ts";
import { roundTripFeeRate } from "../../src/risk/fees.ts";
import { sizePosition } from "../../src/risk/PositionSizer.ts";
import { rungForEquity } from "../../src/risk/rungs.ts";
import { rsi2Params, rsi2Signal } from "../../src/strategy/Classics.ts";
import {
  baselineParams,
  baselineSignal,
  regimeProxyRiskOn,
} from "../../src/strategy/CryptoBreakoutBaseline.ts";
import { atr, type Bar, ema, sma } from "../../src/strategy/indicators.ts";

const DAY = 86_400_000;
const H = ".lab/cache/history";
export const CRYPTO = [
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
];
export const EQUITY = [
  "SPY",
  "QQQ",
  "IWM",
  "DIA",
  "AAPL",
  "MSFT",
  "NVDA",
  "AMZN",
  "META",
  "GOOGL",
  "TSLA",
  "AMD",
  "AVGO",
  "NFLX",
  "JPM",
  "XOM",
  "COIN",
  "MSTR",
  "SH",
  "PSQ",
  "RWM",
  "BITI",
  "TLT",
  "GLD",
  "IBIT",
];

export const SETS: Record<string, [string, string]> = {
  tuning: ["2018-01-01", "2022-12-31"],
  heldout: ["2023-01-31", "2025-06-30"],
  gap: ["2025-07-01", "2026-06-30"],
  post: ["2026-07-01", "2026-11-02"],
  all: ["2018-01-01", "2026-11-02"],
};

// ------------------------------------------------------------------ data
type Row = number[];
const load = (name: string): Bar[] =>
  (JSON.parse(gunzipSync(readFileSync(`${H}/${name}.json.gz`)).toString()) as Row[]).map((r) => ({
    t: r[0] as number,
    o: r[1] as number,
    h: r[2] as number,
    l: r[3] as number,
    c: r[4] as number,
    v: r[5] as number,
  }));
export type Arena = "CRYPTO" | "EQUITIES";
export interface Series {
  sym: string; // "BTC/USD" or "SPY"
  arena: Arena;
  bars: Bar[];
  idx: Map<number, number>; // day start ms → index
  /** crypto only: day start → that day's hourly bars (stops and RED checked hour by hour) */
  hourly?: Map<number, Bar[]>;
}
export function loadUniverse(): Series[] {
  const out: Series[] = [];
  const day = (t: number) => Math.floor(t / DAY) * DAY;
  for (const s of CRYPTO) {
    try {
      const bars = load(`binance-${s}USDT-1d`).map((b) => ({ ...b, t: day(b.t) }));
      const hourly = new Map<number, Bar[]>();
      if (!process.env.LAB_DAILY_ONLY)
        for (const h of load(`binance-${s}USDT-1h`)) {
          const k = day(h.t);
          const list = hourly.get(k) ?? [];
          list.push(h);
          hourly.set(k, list);
        }
      out.push({
        sym: `${s}/USD`,
        arena: "CRYPTO",
        bars,
        idx: new Map(bars.map((b, i) => [b.t, i])),
        hourly,
      });
    } catch {
      /* not fetched */
    }
  }
  for (const s of EQUITY) {
    try {
      const bars = load(`alpaca-${s}-1d-all`).map((b) => ({ ...b, t: day(b.t) }));
      out.push({ sym: s, arena: "EQUITIES", bars, idx: new Map(bars.map((b, i) => [b.t, i])) });
    } catch {
      /* not fetched */
    }
  }
  // EXPERIMENTS.md "VOID E1–E3": never run on a partial universe
  const missing = [...CRYPTO.map((c) => `${c}/USD`), ...EQUITY].filter((s) => !out.some((x) => x.sym === s));
  if (missing.length && !process.env.LAB_ALLOW_PARTIAL)
    throw new Error(
      `lab: universe incomplete (${missing.join(", ")}); fetch first or set LAB_ALLOW_PARTIAL=1`,
    );
  return out;
}

// ------------------------------------------------------------------ strategy interface
export interface Plan {
  sym: string;
  strategy: string;
  stop: number; // initial stop (must be below entry reference)
  target: number | null;
  maxHoldDays: number | null;
  conviction: number;
  pWin: number;
  atr: number;
  /** optional sizing override: fraction of equity at risk (bypasses conviction/edge haircuts but never the caps) */
  riskFrac?: number;
  /** trailing: chandelier k×ATR from the highest close (null = doctrine exits) */
  trailAtr?: number | null;
  /** exit when this returns true at a close (e.g. trend broken) */
  exitRule?: string;
  rank?: number; // higher first when slots are scarce
  /** ADR-125 research: a SHORT (sell first, stop above). Cash-collateralised: the full notional is set aside. */
  short?: boolean | undefined;
  /** ADR-125 research: once the best close is `r` × the initial risk above the entry, trail `atr` × ATR instead */
  ratchet?: { r: number; atr: number } | undefined;
  /** buy at the close the signal was computed on instead of the next open */
  fillAtClose?: boolean | undefined;
}
export interface Ctx {
  t: number; // decision time = close of day t (bars with b.t <= t are complete)
  series: Map<string, Series>;
  hist(sym: string, n: number): Bar[]; // last n completed bars up to and including day t
  d: Doctrine;
  held: Set<string>;
  regime: { btcAboveEma20: boolean; btcAboveSma200: boolean; spyAboveSma200: boolean };
}
export type Strategy = { id: string; signals(c: Ctx): Plan[]; exit?(c: Ctx, p: Position): boolean };

export interface Position {
  sym: string;
  arena: Arena;
  strategy: string;
  qty: number;
  entry: number;
  entryT: number;
  stop: number;
  initialStop: number;
  target: number | null;
  maxHoldDays: number | null;
  atr: number;
  best: number;
  trailAtr: number | null | undefined;
  feesPaid: number;
  short?: boolean | undefined;
  ratchet?: { r: number; atr: number } | undefined;
}

// ------------------------------------------------------------------ engine
export interface Opts {
  d: Doctrine;
  equity: number;
  from: string;
  to: string;
  strategies: Strategy[];
  breakers?: boolean; // default true
  orangeMultiplier?: number | undefined; // doctrine ORANGE multiplier override (experiment)
  breakerOverride?: Partial<Doctrine["breakers"]>;
  doctrineExits?: boolean; // breakeven + chandelier from doctrine.exits (default true)
  maxPositions?: number; // override rung max positions
  seed?: number;
  /** ADR-125 research: at most this many open positions per strategy id (slots are shared otherwise) */
  slotCap?: Record<string, number>;
  /** ADR-125 research: TIME and RULE exits of stocks sell at the NEXT session's open (the close is already gone) */
  exitNextOpen?: boolean;
  /** ADR-125 research: yearly carry charged on a short's notional (borrow fee, funding, margin interest), by arena */
  shortCarry?: Partial<Record<Arena, number>>;
  /** ADR-125 research: ratchet a long's stop up so (close − stop) × qty ≤ this fraction of equity */
  openRiskCap?: number | undefined;
  /** ADR-125 research: a stop fills at the bar's low when "low" (the real-Brain replay's pessimism), not at the stop */
  stopFill?: "stop" | "low";
}
export interface Trade {
  sym: string;
  strategy: string;
  entryT: number;
  exitT: number;
  entry: number;
  exit: number;
  qty: number;
  pnl: number;
  fees: number;
  reason: string;
  r: number;
}
export interface Result {
  equityCurve: { t: number; eq: number }[];
  trades: Trade[];
  breakerDays: Record<string, number>;
  reds: number;
  rebaselines: number;
  feesPaid: number;
  exposureDays: number;
  stopViolations: number;
}

export function run(o: Opts, uni: Series[]): Result {
  const d = o.d;
  const series = new Map(uni.map((s) => [s.sym, s]));
  const t0 = Date.parse(`${o.from}T00:00:00Z`);
  const t1 = Date.parse(`${o.to}T00:00:00Z`);
  const slip = (a: Arena) => (d.fees.paper_slippage_bps[a] ?? 10) / 10_000;
  let cash = o.equity;
  const pos = new Map<string, Position>();
  const pending: { plan: Plan; arena: Arena }[] = [];
  const trades: Trade[] = [];
  const curve: { t: number; eq: number }[] = [];
  let hwm = o.equity;
  let dayStart = o.equity;
  let locked = false;
  let lockedAt = 0;
  let band = "GREEN";
  let paused = false; // ADR-125: stop-out streak with stopout_streak_action: pause
  let orangeFlatSince = 0;
  const stopouts: number[] = [];
  const breakerDays: Record<string, number> = { GREEN: 0, YELLOW: 0, ORANGE: 0, RED: 0 };
  let reds = 0;
  let rebaselines = 0;
  let feesPaid = 0;
  let exposureDays = 0;
  let stopViolations = 0;
  const bd: Doctrine = o.breakerOverride ? { ...d, breakers: { ...d.breakers, ...o.breakerOverride } } : d;

  const barOn = (sym: string, t: number): Bar | null => {
    const s = series.get(sym);
    const i = s?.idx.get(t);
    return s && i !== undefined ? (s.bars[i] as Bar) : null;
  };
  const lastClose = (sym: string, t: number): number | null => {
    const s = series.get(sym);
    if (!s) return null;
    for (let k = 0; k < 7; k++) {
      const i = s.idx.get(t - k * DAY);
      if (i !== undefined) return (s.bars[i] as Bar).c;
    }
    return null;
  };
  const hist =
    (t: number) =>
    (sym: string, n: number): Bar[] => {
      const s = series.get(sym);
      if (!s) return [];
      let i = -1;
      for (let k = 0; k < 7 && i < 0; k++) i = s.idx.get(t - k * DAY) ?? -1;
      if (i < 0) return [];
      return s.bars.slice(Math.max(0, i - n + 1), i + 1);
    };
  const close = (p: Position, price: number, t: number, reason: string) => {
    const a = p.arena;
    if (p.short) {
      // buy to cover: pay slippage and taker fee, plus carry for the days held; collateral (entry notional) returns
      const pxS = price * (1 + slip(a));
      const days = Math.max(1, (t - p.entryT) / DAY);
      const carry = p.entry * p.qty * ((o.shortCarry?.[a] ?? 0) / 365) * days;
      const feeS = (a === "CRYPTO" ? pxS * p.qty * d.fees.crypto_taker : 0) + carry;
      const pnlS = (p.entry - pxS) * p.qty - feeS - p.feesPaid;
      cash += p.entry * p.qty + (p.entry - pxS) * p.qty - feeS;
      feesPaid += feeS;
      const riskS = (p.initialStop - p.entry) * p.qty;
      trades.push({
        sym: p.sym, strategy: p.strategy, entryT: p.entryT, exitT: t, entry: p.entry, exit: pxS, qty: p.qty,
        pnl: pnlS, fees: feeS + p.feesPaid, reason, r: riskS > 0 ? pnlS / riskS : 0,
      }); // biome-ignore format: compact
      if (reason === "STOP") stopouts.push(t);
      pos.delete(p.sym);
      return;
    }
    const px = price * (1 - slip(a));
    const notional = px * p.qty;
    const fee =
      a === "CRYPTO" ? notional * d.fees.crypto_taker : Math.max(d.fees.equity_sell_regulatory_min_usd, 0);
    cash += notional - fee;
    feesPaid += fee;
    const pnl = (px - p.entry) * p.qty - fee - p.feesPaid;
    const risk = (p.entry - p.initialStop) * p.qty;
    trades.push({
      sym: p.sym,
      strategy: p.strategy,
      entryT: p.entryT,
      exitT: t,
      entry: p.entry,
      exit: px,
      qty: p.qty,
      pnl,
      fees: fee + p.feesPaid,
      reason,
      r: risk > 0 ? pnl / risk : 0,
    });
    if (reason === "STOP") stopouts.push(t);
    pos.delete(p.sym);
  };
  const exitQueue = new Map<string, string>(); // symbol → reason, sold at the next bar's open (exitNextOpen)
  const stopPx = (stop: number, low: number) => (o.stopFill === "low" ? Math.min(stop, low) : stop);
  const equityAt = (t: number) => {
    let eq = cash;
    for (const p of pos.values()) {
      const m = lastClose(p.sym, t) ?? p.entry;
      eq += p.short ? (2 * p.entry - m) * p.qty : m * p.qty;
    }
    return eq;
  };

  /** Open a position for `plan` at price `px` (before slippage); `ref` = the day whose closes mark the book. */
  const fill = (plan: Plan, arena: Arena, t: number, px: number, ref: number) => {
    if (pos.has(plan.sym)) return;
    const cap = o.slotCap?.[plan.strategy];
    if (cap !== undefined && [...pos.values()].filter((x) => x.strategy === plan.strategy).length >= cap)
      return;
    if (locked || band === "RED" || (band === "ORANGE" && !o.orangeMultiplier)) return;
    const eq = equityAt(ref);
    const rungName = rungForEquity(eq, d);
    const rung = d.rungs[rungName];
    const maxPos = o.maxPositions ?? rung.max_positions;
    if (pos.size >= maxPos) return;
    const entry = plan.short ? px * (1 - slip(arena)) : px * (1 + slip(arena));
    if (plan.short ? !(plan.stop > entry) : !(plan.stop < entry)) return;
    // a short is sized like a long with the same stop distance (mirror the stop below the entry)
    const sizeStop = plan.short ? entry - (plan.stop - entry) : plan.stop;
    let heatUsed = 0;
    for (const p of pos.values())
      heatUsed += Math.max(0, ((lastClose(p.sym, ref) ?? p.entry) - p.stop) * p.qty * (p.short ? -1 : 1));
    const mult =
      band === "ORANGE" ? (o.orangeMultiplier ?? 0) : (bd.breakers.multipliers[band as "GREEN"] ?? 1);
    const feeRt = roundTripFeeRate(arena, Math.min(eq * rung.max_position_notional, cash), d);
    const sized =
      plan.riskFrac !== undefined
        ? sizeByRisk(
            { ...plan, stop: sizeStop },
            entry,
            eq,
            rung,
            cash,
            rung.total_heat * eq - heatUsed,
            feeRt,
            mult,
            d,
            arena,
          )
        : sizePosition(
            {
              equityUsd: eq,
              rung,
              conviction: plan.conviction,
              pWin: plan.pWin,
              bearLethality: 0,
              reputationWeight: 1,
              breakerMultiplier: mult,
              entry,
              stop: sizeStop,
              atr: plan.atr,
              feeRt,
              spreadFrac: 0.0005,
              availableCashUsd: cash,
              heatRoomUsd: rung.total_heat * eq - heatUsed,
              minNotionalUsd: d.execution.min_order_notional_usd[arena] ?? 1,
              minQty: 0,
              qtyIncrement: 1e-8,
            },
            d,
          );
    if (!sized.ok) return;
    const qty = Number(sized.qty);
    const notional = qty * entry;
    if (!(qty > 0) || notional > cash) return;
    const fee = arena === "CRYPTO" ? notional * d.fees.crypto_maker : 0;
    cash -= notional + fee;
    feesPaid += fee;
    pos.set(plan.sym, {
      sym: plan.sym,
      arena,
      strategy: plan.strategy,
      qty,
      entry,
      entryT: t,
      stop: plan.stop,
      initialStop: plan.stop,
      target: plan.target,
      maxHoldDays: plan.maxHoldDays,
      atr: plan.atr,
      best: entry,
      trailAtr: plan.trailAtr,
      feesPaid: fee,
      short: plan.short,
      ratchet: plan.ratchet,
    });
  };

  for (let t = t0; t <= t1; t += DAY) {
    // 1. fills of yesterday's decisions at today's open
    for (const [sym, reason] of [...exitQueue]) {
      const p = pos.get(sym);
      const b = barOn(sym, t);
      if (!p) exitQueue.delete(sym);
      else if (b) {
        close(p, b.o, t, reason);
        exitQueue.delete(sym);
      }
    }
    for (const { plan, arena } of pending.splice(0)) {
      const b = barOn(plan.sym, t);
      if (b) fill(plan, arena, t, b.o, t - DAY);
    }

    // 2a. crypto hour by hour: stops / targets on each hour's range, equity marked hourly, RED intraday
    const hourMark = new Map<string, number>();
    for (let h = 0; h < 24 && o.breakers !== false; h++) {
      let any = false;
      for (const p of [...pos.values()]) {
        const hb = series.get(p.sym)?.hourly?.get(t)?.[h];
        if (!hb) continue;
        any = true;
        if (!(p.stop > 0)) stopViolations++;
        if (p.short) {
          if (hb.o >= p.stop) close(p, hb.o, t, "STOP");
          else if (hb.h >= p.stop)
            close(p, o.stopFill === "low" ? Math.max(p.stop, hb.h) : p.stop, t, "STOP");
          else hourMark.set(p.sym, hb.c);
        } else if (hb.o <= p.stop) close(p, hb.o, t, "STOP");
        else if (hb.l <= p.stop) close(p, stopPx(p.stop, hb.l), t, "STOP");
        else if (p.target !== null && hb.h >= p.target) close(p, p.target, t, "TARGET");
        else hourMark.set(p.sym, hb.c);
      }
      if (!any || locked) continue;
      let eqH = cash;
      for (const p of pos.values())
        eqH +=
          (p.short
            ? 2 * p.entry - (hourMark.get(p.sym) ?? lastClose(p.sym, t - DAY) ?? p.entry)
            : (hourMark.get(p.sym) ?? lastClose(p.sym, t - DAY) ?? p.entry)) * p.qty;
      hwm = Math.max(hwm, eqH);
      const dd = hwm > 0 ? (hwm - eqH) / hwm : 0;
      const dl = dayStart > 0 ? (dayStart - eqH) / dayStart : 0;
      if (dd >= bd.breakers.red_drawdown || dl >= bd.breakers.red_daily_loss) {
        reds++;
        for (const p of [...pos.values()]) {
          const hb = series.get(p.sym)?.hourly?.get(t)?.[h];
          close(p, hb?.c ?? lastClose(p.sym, t - DAY) ?? p.entry, t, "RED");
        }
        locked = true;
        lockedAt = t;
        band = "RED";
      }
    }
    // 2b. the rest on today's daily bar (equities; crypto without hourly data)
    for (const p of [...pos.values()]) {
      if (series.get(p.sym)?.hourly?.get(t)?.length) continue;
      const b = barOn(p.sym, t);
      if (!b) continue;
      if (!(p.stop > 0)) stopViolations++;
      if (p.short) {
        if (b.o >= p.stop) close(p, b.o, t, "STOP");
        else if (b.h >= p.stop) close(p, o.stopFill === "low" ? Math.max(p.stop, b.h) : p.stop, t, "STOP");
      } else if (b.o <= p.stop) close(p, b.o, t, "STOP");
      else if (b.l <= p.stop) close(p, stopPx(p.stop, b.l), t, "STOP");
      else if (p.target !== null && b.h >= p.target) close(p, p.target, t, "TARGET");
    }
    // 3. at the close: trailing, time stops, rule exits
    const regime = regimeAt(t, hist(t));
    const ctx: Ctx = { t, series, hist: hist(t), d, held: new Set(pos.keys()), regime };
    for (const p of [...pos.values()]) {
      const b = barOn(p.sym, t);
      if (!b) continue;
      p.best = p.short ? Math.min(p.best, b.c) : Math.max(p.best, b.c);
      const R = p.entry - p.initialStop;
      if (p.short) {
        if (p.trailAtr) p.stop = Math.min(p.stop, p.best + p.trailAtr * p.atr);
      } else if (p.trailAtr) {
        const k = p.ratchet && p.best >= p.entry + p.ratchet.r * R ? p.ratchet.atr : p.trailAtr;
        p.stop = Math.max(p.stop, p.best - k * p.atr);
      } else if (o.doctrineExits !== false && d.exits.enabled) {
        if (p.best >= p.entry + d.exits.breakeven_at_r * R) p.stop = Math.max(p.stop, p.entry * 1.004);
        if (p.best >= p.entry + d.exits.trail_after_r * R) {
          const k = regime.btcAboveEma20 ? d.exits.trail_atr.calm : d.exits.trail_atr.stressed;
          p.stop = Math.max(p.stop, p.best - k * p.atr);
        }
      }
      // ADR-125 research: open risk cap — the distance to the stop, in dollars, never exceeds this share of equity
      if (o.openRiskCap && !p.short) {
        const room = (o.openRiskCap * equityAt(t)) / p.qty;
        if (b.c - p.stop > room) p.stop = b.c - room;
      }
      const strat = o.strategies.find((s) => s.id === p.strategy);
      const why =
        p.maxHoldDays !== null && t - p.entryT >= p.maxHoldDays * DAY
          ? "TIME"
          : strat?.exit?.(ctx, p)
            ? "RULE"
            : null;
      if (!why) continue;
      if (o.exitNextOpen && p.arena === "EQUITIES") exitQueue.set(p.sym, why);
      else close(p, b.c, t, why);
    }

    // 4. mark to market + breaker
    const eq = equityAt(t);
    curve.push({ t, eq });
    if (pos.size > 0) exposureDays++;
    if (o.breakers !== false) {
      hwm = Math.max(hwm, eq);
      while (stopouts.length && (stopouts[0] as number) < t - DAY) stopouts.shift();
      const st = evaluateBreaker(
        {
          equityCents: Math.round(eq * 100),
          hwmCents: Math.round(hwm * 100),
          dayStartEquityCents: Math.round(dayStart * 100),
          stopouts24h: stopouts.length,
          locked,
        },
        bd,
      );
      band = st.band;
      paused = st.paused;
      if (band === "RED" && !locked) {
        reds++;
        for (const p of [...pos.values()]) close(p, lastClose(p.sym, t) ?? p.entry, t, "RED");
        locked = true;
        lockedAt = t;
      }
      if (locked && t - lockedAt >= d.breakers.paper_auto_unlock_hours * 3_600_000 && pos.size === 0) {
        locked = false;
        hwm = equityAt(t);
        band = "GREEN";
      }
      // ADR-105: flat in ORANGE for the paper cooldown → re-baseline
      if (band === "ORANGE" && pos.size === 0) {
        if (!orangeFlatSince) orangeFlatSince = t;
        else if (t - orangeFlatSince >= d.breakers.paper_auto_unlock_hours * 3_600_000) {
          hwm = equityAt(t);
          band = "GREEN";
          orangeFlatSince = 0;
          rebaselines++;
        }
      } else orangeFlatSince = 0;
      breakerDays[band] = (breakerDays[band] ?? 0) + 1;
    }
    dayStart = equityAt(t);

    // 5. signals at the close → fills at tomorrow's open
    if (locked || paused || band === "RED" || (band === "ORANGE" && !o.orangeMultiplier)) continue;
    const plans: Plan[] = [];
    for (const s of o.strategies) for (const p of s.signals(ctx)) if (!pos.has(p.sym)) plans.push(p);
    plans.sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0));
    const seen = new Set<string>();
    for (const p of plans) {
      if (seen.has(p.sym)) continue;
      seen.add(p.sym);
      const s = series.get(p.sym);
      if (!s) continue;
      // ADR-125 research: a plan may buy at the close it was decided on (marketable order in the last session hour)
      const bc = p.fillAtClose ? barOn(p.sym, t) : null;
      if (bc) fill(p, s.arena, t, bc.c, t);
      else pending.push({ plan: p, arena: s.arena });
    }
  }
  // close anything still open at the last close (mark only; counted in equity)
  return {
    equityCurve: curve,
    trades,
    breakerDays,
    reds,
    rebaselines,
    feesPaid,
    exposureDays,
    stopViolations,
  };
}

/** Risk-fraction sizing (for experiments): same caps as the sizer — rung risk cap, concentration, cash, heat, venue min. */
function sizeByRisk(
  plan: Plan,
  entry: number,
  eq: number,
  rung: Doctrine["rungs"]["R1"],
  cash: number,
  heatRoom: number,
  feeRt: number,
  mult: number,
  d: Doctrine,
  arena: Arena,
): { ok: true; qty: string } | { ok: false } {
  const r = Math.min(rung.per_trade_risk, (plan.riskFrac ?? 0) * mult);
  if (!(r > 0)) return { ok: false };
  if (entry - plan.stop < d.sizing.min_stop_atr_multiple * plan.atr) return { ok: false };
  const dStop = (entry - plan.stop) / entry + feeRt + 0.00025;
  const notional = Math.min(
    (eq * r) / dStop,
    eq * rung.max_position_notional,
    cash,
    Math.max(0, heatRoom) / dStop,
  );
  if (notional < (d.execution.min_order_notional_usd[arena] ?? 1)) return { ok: false };
  return { ok: true, qty: String(Math.floor((notional / entry) * 1e8) / 1e8) };
}

function regimeAt(_t: number, hist: (s: string, n: number) => Bar[]) {
  const btc = hist("BTC/USD", 210).map((b) => b.c);
  const spy = hist("SPY", 210).map((b) => b.c);
  const e20 = ema(btc, 20);
  const s200 = sma(btc, 200);
  const spy200 = sma(spy, 200);
  return {
    btcAboveEma20: e20 !== null && (btc.at(-1) ?? 0) > e20,
    btcAboveSma200: s200 !== null && (btc.at(-1) ?? 0) > s200,
    spyAboveSma200: spy200 !== null && (spy.at(-1) ?? 0) > spy200,
  };
}

// ------------------------------------------------------------------ metrics
export function metrics(r: Result, years: number) {
  const eq = r.equityCurve.map((x) => x.eq);
  const start = eq[0] ?? 1;
  const end = eq.at(-1) ?? start;
  const rets: number[] = [];
  for (let i = 1; i < eq.length; i++) rets.push((eq[i] as number) / (eq[i - 1] as number) - 1);
  let peak = start;
  let mdd = 0;
  let uw = 0;
  let maxUw = 0;
  for (const v of eq) {
    if (v >= peak) {
      peak = v;
      uw = 0;
    } else uw++;
    maxUw = Math.max(maxUw, uw);
    mdd = Math.max(mdd, (peak - v) / peak);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  const dn = Math.sqrt(rets.filter((x) => x < 0).reduce((a, b) => a + b * b, 0) / Math.max(1, rets.length));
  const sorted = [...rets].sort((a, b) => a - b);
  const k = Math.max(1, Math.floor(sorted.length * 0.05));
  const cvar = sorted.slice(0, k).reduce((a, b) => a + b, 0) / k;
  const wins = r.trades.filter((x) => x.pnl > 0);
  const losses = r.trades.filter((x) => x.pnl <= 0);
  const gw = wins.reduce((a, b) => a + b.pnl, 0);
  const gl = -losses.reduce((a, b) => a + b.pnl, 0);
  const cagr = (end / start) ** (1 / Math.max(years, 1e-9)) - 1;
  return {
    totalReturn: end / start - 1,
    cagr,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(365) : 0,
    sortino: dn > 0 ? (mean / dn) * Math.sqrt(365) : 0,
    maxDrawdown: mdd,
    calmar: mdd > 0 ? cagr / mdd : 0,
    worstDay: sorted[0] ?? 0,
    cvar95: cvar,
    trades: r.trades.length,
    winRate: r.trades.length ? wins.length / r.trades.length : 0,
    profitFactor: gl > 0 ? gw / gl : gw > 0 ? Infinity : 0,
    avgWin: wins.length ? gw / wins.length : 0,
    avgLoss: losses.length ? -gl / losses.length : 0,
    exposure: r.equityCurve.length ? r.exposureDays / r.equityCurve.length : 0,
    feesPaid: r.feesPaid,
    timeUnderWaterDays: maxUw,
    reds: r.reds,
    rebaselines: r.rebaselines,
    breakerDays: r.breakerDays,
    stopViolations: r.stopViolations,
  };
}

// ------------------------------------------------------------------ strategies
const CRYPTO_SYMS = CRYPTO.map((s) => `${s}/USD`);

/** E0a: the shipped crypto breakout (real baselineSignal), evaluated at the daily close. */
export function shippedBreakout(d: Doctrine): Strategy {
  const p = baselineParams(d);
  if (!p) throw new Error("baseline params");
  return {
    id: "CRYPTO_BREAKOUT_BASELINE_V1",
    signals(c) {
      const btc = c.hist("BTC/USD", 60);
      const reg = regimeProxyRiskOn(btc, p);
      if (!reg?.riskOn) return [];
      const out: Plan[] = [];
      for (const sym of CRYPTO_SYMS) {
        if (c.held.has(sym)) continue;
        const bars = c.hist(sym, p.lookback_days + p.atr_period + 5);
        const last = bars.at(-1);
        if (!last || last.t !== c.t) continue;
        // decide just after the close: "now" = next day start, so the bar for day t counts as complete
        const now = c.t + DAY;
        const sig = baselineSignal(
          {
            symbol: sym,
            bars,
            bid: last.c,
            ask: last.c,
            regimeRiskOn: true,
            now,
            contractId: "00000000-0000-7000-8000-000000000000",
            tick: 1e-8,
          },
          p,
        );
        if (!sig.contract) continue;
        out.push(fromContract(sym, sig.contract));
      }
      return out;
    },
  };
}

/** E0b: the shipped equity RSI(2) pullback (real rsi2Signal), on the strategy's own universe. */
export function shippedRsi2(d: Doctrine): Strategy {
  const p = rsi2Params(d);
  if (!p) throw new Error("rsi2 params");
  const s = d.strategies.find((x) => x.id === "EQUITY_RSI2_PULLBACK_V1");
  const universe = s?.universe ?? ["SPY", "QQQ", "IWM", "DIA"];
  return {
    id: "EQUITY_RSI2_PULLBACK_V1",
    signals(c) {
      const out: Plan[] = [];
      for (const sym of universe) {
        if (c.held.has(sym)) continue;
        const bars = c.hist(sym, p.sma_trend + 20);
        const last = bars.at(-1);
        if (!last || last.t !== c.t) continue;
        const sig = rsi2Signal(
          {
            symbol: sym,
            bars,
            bid: last.c,
            ask: last.c,
            now: c.t + DAY,
            contractId: "00000000-0000-7000-8000-000000000000",
            tick: 0.01,
          },
          p,
        );
        if (sig.contract) out.push(fromContract(sym, sig.contract));
      }
      return out;
    },
    exit(c, pos) {
      const closes = c.hist(pos.sym, p.sma_exit + 1).map((b) => b.c);
      const e = sma(closes, p.sma_exit);
      return e !== null && (closes.at(-1) ?? 0) > e;
    },
  };
}

function fromContract(
  sym: string,
  k: import("../../src/contracts/decision-contract.ts").DecisionContract,
): Plan {
  return {
    sym,
    strategy: k.strategy_id,
    stop: Number(k.invalidation_criteria.stop_price),
    target: k.entry_plan.targets[0] ? Number(k.entry_plan.targets[0]) : null,
    maxHoldDays: k.invalidation_criteria.max_hold_hours ? k.invalidation_criteria.max_hold_hours / 24 : null,
    conviction: k.proposed_conviction,
    pWin: k.win_prob_used,
    atr: k.atr,
  };
}

// ------------------------------------------------------------------ CLI
export function loadDoctrine(file = process.env.SAVANT_LAB_DOCTRINE || "config/doctrine.yaml"): Doctrine {
  // SAVANT_LAB_DOCTRINE: replay an older doctrine (e.g. the pre-ADR-105 engine) on today's code, for comparisons
  return DoctrineSchema.parse(parse(readFileSync(file, "utf8")));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k: string, dflt?: string) => {
    const i = process.argv.indexOf(`--${k}`);
    return i > 0 ? process.argv[i + 1] : dflt;
  };
  const set = arg("set", "tuning") as string;
  const [from, to] = (SETS[set] ?? SETS.tuning) as [string, string];
  const d = loadDoctrine();
  const uni = loadUniverse();
  const equity = Number(arg("equity", "1000"));
  const years = (Date.parse(to as string) - Date.parse(from as string)) / (365.25 * DAY);
  const res = run(
    { d, equity, from: from as string, to: to as string, strategies: [shippedBreakout(d), shippedRsi2(d)] },
    uni,
  );
  const m = metrics(res, years);
  console.log(JSON.stringify({ set, from, to, equity, symbols: uni.length, ...m }, null, 1));
  const out = arg("out");
  if (out) writeFileSync(out, JSON.stringify({ set, metrics: m, trades: res.trades }, null, 1));
}

export { atr, ema, sma };
