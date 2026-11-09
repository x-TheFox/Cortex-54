import { describe, expect, it } from "vitest";
import {
  bounceParams,
  bounceSignal,
  inverseParams,
  inverseSignal,
} from "../../src/strategy/BearAndBounce.ts";
import { atr, type Bar } from "../../src/strategy/indicators.ts";
import { kronosParams, kronosSignal } from "../../src/strategy/KronosForecast.ts";
import { shippedDoctrine } from "../helpers.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const line = (n: number, from: number, to: number): Bar[] =>
  Array.from({ length: n }, (_, i) => {
    const c = from + ((to - from) * i) / (n - 1);
    return { t: i * DAY, o: c, h: c + 1, l: c - 1, c, v: 1 };
  });
const ID = "01928f4e-7b2a-7c3d-8e4f-5a6b7c8d9e0f";

describe("EQUITY_INVERSE_BREAKOUT_V1 (RULE-270)", () => {
  const p = inverseParams(shippedDoctrine);
  if (!p) throw new Error("inverse params missing");
  const bars = line(30, 36, 40);
  const base = {
    symbol: "SH",
    bars,
    ask: 41.62,
    now: 30 * DAY + HOUR,
    contractId: ID,
    tick: 0.01,
    gate: "x",
  };

  it("RULE-270: params are a 10-day high above EMA20, stop 2 ATR, target 3 ATR, max hold 72 h", () => {
    expect(p).toMatchObject({
      lookback_days: 10,
      ema_period: 20,
      atr_stop_multiple: 2,
      atr_target_multiple: 3,
      max_hold_hours: 72,
    });
  });

  it("RULE-270: the contract carries a 2 ATR stop, 3 ATR target and 72 h hold; a bid at the 10-day high is no breakout", () => {
    const { contract } = inverseSignal({ ...base, bid: 41.6, bearish: true }, p);
    if (!contract) throw new Error("no contract");
    const a = atr(bars, 14) as number;
    expect(Number(contract.invalidation_criteria.stop_price)).toBeCloseTo(41.6 - 2 * a, 1);
    expect(Number(contract.entry_plan.targets[0])).toBeCloseTo(41.6 + 3 * a, 1);
    expect(contract.invalidation_criteria.max_hold_hours).toBe(72);
    const hi = Math.max(...bars.slice(-10).map((b) => b.h));
    expect(inverseSignal({ ...base, bid: hi, bearish: true }, p).reason).toMatch(/no breakout/);
  });
});

describe("CRYPTO_OVERSOLD_BOUNCE_V1 (RULE-271)", () => {
  const p = bounceParams(shippedDoctrine);
  if (!p) throw new Error("bounce params missing");
  const bars = line(25, 130, 100);
  const base = { symbol: "ETH/USD", bars, ask: 102.02, now: 25 * DAY + HOUR, contractId: ID, tick: 0.01 };

  it("RULE-271: RSI <= 32 or 2 ATR stretch, stops and targets clamped to 1.5-3 ATR, 48 h, skipped below composite 15", () => {
    expect(p).toMatchObject({
      rsi_max: 32,
      stretch_atr: 2,
      min_stop_atr: 1.5,
      max_stop_atr: 3,
      min_target_atr: 1.5,
      max_target_atr: 3,
      max_hold_hours: 48,
      crash_floor: 15,
    });
  });

  it("RULE-271: composite 15 trades, 14.9 is capitulation; the contract holds 48 h with stop/target inside 1.5-3 ATR", () => {
    expect(bounceSignal({ ...base, bid: 102, regimeScore: 14.9 }, p).reason).toMatch(/capitulation/);
    const { contract } = bounceSignal({ ...base, bid: 102, regimeScore: 15 }, p);
    if (!contract) throw new Error("no contract");
    expect(contract.invalidation_criteria.max_hold_hours).toBe(48);
    const a = contract.atr;
    const stopDist = 102 - Number(contract.invalidation_criteria.stop_price);
    const tgtDist = Number(contract.entry_plan.targets[0]) - 102;
    expect(stopDist).toBeGreaterThanOrEqual(1.5 * a - 0.02);
    expect(stopDist).toBeLessThanOrEqual(3 * a + 0.02);
    expect(tgtDist).toBeGreaterThanOrEqual(1.5 * a - 0.02);
    expect(tgtDist).toBeLessThanOrEqual(3 * a + 0.02);
  });
});

describe("CRYPTO_KRONOS_FORECAST_V1 (RULE-276, RULE-277, RULE-309)", () => {
  const p = kronosParams(shippedDoctrine);
  if (!p) throw new Error("kronos params missing");
  const now = 30 * DAY;
  const f = {
    symbol: "BTC/USD",
    last: 100,
    atr: 2,
    paths: 24,
    p_up: 0.7,
    p_win: 0.67,
    p_target_first: 0.2,
    p_stop_first: 0.08,
    exp_ret: 0.01,
    produced_at: now - HOUR,
    model: "NeoQuasar/Kronos-base",
  };
  const bars = Array.from({ length: 30 }, (_, i) => ({ t: i * DAY, o: 100, h: 101, l: 99, c: 100, v: 1 }));
  const base = {
    symbol: "BTC/USD",
    bars,
    bid: 100.1,
    ask: 100.12,
    now,
    contractId: ID,
    tick: 0.01,
    forecast: f,
    calibratedWin: 0.55,
    regimeScore: 40,
  };

  it("RULE-277: thresholds are p_win 0.6, drift 0.75%, composite 15, stop 1.5 ATR, target 2.25 ATR, 48 h", () => {
    expect(p).toMatchObject({
      min_p_win: 0.6,
      max_price_drift: 0.0075,
      crash_floor: 15,
      atr_stop_multiple: 1.5,
      atr_target_multiple: 2.25,
      max_hold_hours: 48,
    });
  });

  it("RULE-277: p_win 0.6 passes and 0.59 fails; mean return must be > 0; composite 14 is refused", () => {
    expect(kronosSignal({ ...base, forecast: { ...f, p_win: 0.6 } }, p).contract).not.toBeNull();
    expect(kronosSignal({ ...base, forecast: { ...f, p_win: 0.59 } }, p).reason).toMatch(/p_win/);
    expect(kronosSignal({ ...base, forecast: { ...f, exp_ret: 0 } }, p).reason).toMatch(/expected return/);
    expect(kronosSignal({ ...base, regimeScore: 14 }, p).reason).toMatch(/capitulation/);
    expect(kronosSignal({ ...base, regimeScore: 15 }, p).contract).not.toBeNull();
  });

  it("RULE-277: a bid within 0.75% of the forecast's last price trades; 0.76% away is refused", () => {
    expect(kronosSignal({ ...base, bid: 100.74 }, p).contract).not.toBeNull();
    expect(kronosSignal({ ...base, bid: 100.76 }, p).reason).toMatch(/moved away/);
    expect(kronosSignal({ ...base, bid: 99.25 }, p).contract).not.toBeNull();
    expect(kronosSignal({ ...base, bid: 99.24 }, p).reason).toMatch(/moved away/);
  });

  it("RULE-277: the contract stops 1.5 ATR under and targets 2.25 ATR over the bid, held 48 h", () => {
    const { contract } = kronosSignal(base, p);
    if (!contract) throw new Error("no contract");
    expect(Number(contract.invalidation_criteria.stop_price)).toBeCloseTo(100.1 - 1.5 * 2, 1);
    expect(Number(contract.entry_plan.targets[0])).toBeCloseTo(100.1 + 2.25 * 2, 1);
    expect(contract.invalidation_criteria.max_hold_hours).toBe(48);
  });

  it("RULE-276 / RULE-309: a forecast 4 h 59 min old is used, 5 h 01 min is refused", () => {
    expect(p.max_forecast_age_hours).toBe(5);
    const at = (age: number) => kronosSignal({ ...base, forecast: { ...f, produced_at: now - age } }, p);
    expect(at(4 * HOUR + 59 * 60_000).contract).not.toBeNull();
    expect(at(5 * HOUR + 60_000).reason).toMatch(/stale/);
  });
});
