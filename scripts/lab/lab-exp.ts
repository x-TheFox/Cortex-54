/**
 * Engine lab experiments (audit Phase 7). Baselines + candidate strategies on the lab simulator (scripts/lab/lab.ts).
 * Every variant run here is counted (.lab/runs/lab-variants.json) for the deflated Sharpe.
 *
 *   pnpm exec tsx scripts/lab/lab-exp.ts baselines [--set tuning]
 *   pnpm exec tsx scripts/lab/lab-exp.ts grid trend [--set tuning]
 *   pnpm exec tsx scripts/lab/lab-exp.ts one <variant-json> --set heldout     (opening held-out is logged)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Doctrine } from "../../src/contracts/doctrine.ts";
import {
  loadDoctrine,
  loadUniverse,
  metrics,
  run,
  SETS,
  type Series,
  type Strategy,
  shippedBreakout,
  shippedRsi2,
} from "./lab.ts";
import { CRYPTO_ALL, T1, type TrendCfg, trend } from "./lab-trend.ts";

const DAY = 86_400_000;
const COUNTER = ".lab/runs/lab-variants.json";
const RUNS = ".lab/runs/lab-results.jsonl";

// ------------------------------------------------------------------ reference baselines (no engine caps)
function buyHold(uni: Series[], syms: string[], from: string, to: string) {
  const t0 = Date.parse(`${from}T00:00:00Z`);
  const t1 = Date.parse(`${to}T00:00:00Z`);
  const s = uni.filter((x) => syms.includes(x.sym));
  const curve: { t: number; eq: number }[] = [];
  const startPx = new Map<string, number>();
  for (let t = t0; t <= t1; t += DAY) {
    let v = 0;
    let n = 0;
    for (const x of s) {
      const i = nearest(x, t);
      if (i < 0) continue;
      const c = (x.bars[i] as { c: number }).c;
      if (!startPx.has(x.sym)) startPx.set(x.sym, c);
      v += c / (startPx.get(x.sym) as number);
      n++;
    }
    if (n) curve.push({ t, eq: (1000 * v) / n });
  }
  return {
    equityCurve: curve,
    trades: [],
    breakerDays: {},
    reds: 0,
    rebaselines: 0,
    feesPaid: 0,
    exposureDays: curve.length,
    stopViolations: 0,
  };
}
function nearest(x: Series, t: number) {
  for (let k = 0; k < 5; k++) {
    const i = x.idx.get(t - k * DAY);
    if (i !== undefined) return i;
  }
  return -1;
}

// ------------------------------------------------------------------ runner
const ETFS = ["SPY", "QQQ", "IWM", "DIA", "GLD", "TLT"];

function bump(n: number) {
  const c = existsSync(COUNTER)
    ? (JSON.parse(readFileSync(COUNTER, "utf8")) as { variants: number })
    : { variants: 0 };
  c.variants += n;
  writeFileSync(COUNTER, JSON.stringify(c));
  return c.variants;
}
function years(set: string) {
  const [f, t] = SETS[set] as [string, string];
  return (Date.parse(t) - Date.parse(f)) / (365.25 * DAY);
}
function record(set: string, name: string, cfg: unknown, m: ReturnType<typeof metrics>) {
  const line = JSON.stringify({ at: new Date().toISOString(), set, name, cfg, m });
  writeFileSync(RUNS, `${line}\n`, { flag: "a" });
}
const fmt = (m: ReturnType<typeof metrics>) =>
  `cagr ${(m.cagr * 100).toFixed(1).padStart(6)}% mdd ${(m.maxDrawdown * 100).toFixed(1).padStart(5)}% calmar ${m.calmar.toFixed(2).padStart(5)} sharpe ${m.sharpe.toFixed(2).padStart(5)} worst ${(m.worstDay * 100).toFixed(1)}% cvar ${(m.cvar95 * 100).toFixed(2)}% trades ${String(m.trades).padStart(4)} win ${(m.winRate * 100).toFixed(0)}% pf ${m.profitFactor.toFixed(2)} exp ${(m.exposure * 100).toFixed(0)}% reds ${m.reds} rb ${m.rebaselines} uw ${m.timeUnderWaterDays}d`;

const argv = process.argv.slice(2);
const opt = (k: string, dflt: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? (argv[i + 1] as string) : dflt;
};
const set = opt("set", "tuning");
const equity = Number(opt("equity", "1000"));
if (set === "heldout" || set === "post") {
  writeFileSync(".lab/runs/holdout-openings.log", `${new Date().toISOString()} ${set} ${argv.join(" ")}\n`, {
    flag: "a",
  });
}
const [from, to] = SETS[set] as [string, string];
const d: Doctrine = loadDoctrine();
const uni = loadUniverse();

if (argv[0] === "baselines") {
  const rows: [string, ReturnType<typeof metrics>][] = [];
  rows.push([
    "cash",
    metrics(
      {
        equityCurve: [
          { t: 0, eq: 1000 },
          { t: 1, eq: 1000 },
        ],
        trades: [],
        breakerDays: {},
        reds: 0,
        rebaselines: 0,
        feesPaid: 0,
        exposureDays: 0,
        stopViolations: 0,
      },
      years(set),
    ),
  ]);
  rows.push(["BTC buy&hold", metrics(buyHold(uni, ["BTC/USD"], from, to), years(set))]);
  rows.push(["crypto EW buy&hold", metrics(buyHold(uni, CRYPTO_ALL, from, to), years(set))]);
  rows.push(["SPY buy&hold", metrics(buyHold(uni, ["SPY"], from, to), years(set))]);
  const shipped = run({ d, equity, from, to, strategies: [shippedBreakout(d), shippedRsi2(d)] }, uni);
  rows.push(["SHIPPED engine (breakout+rsi2)", metrics(shipped, years(set))]);
  const simpleTrend = run(
    {
      d,
      equity,
      from,
      to,
      strategies: [
        trend({
          id: "SIMPLE_TREND_V0",
          syms: ["BTC/USD"],
          smaLen: 200,
          momLen: 1,
          atrLen: 14,
          stopAtr: 4,
          riskFrac: 0.02,
          btcRegime: false,
          exitOnSma: true,
        }),
      ],
    },
    uni,
  );
  rows.push(["simple trend BTC>SMA200 (engine caps)", metrics(simpleTrend, years(set))]);
  for (const [n, m] of rows) {
    console.log(`${n.padEnd(40)} ${fmt(m)}`);
    record(set, n, null, m);
  }
  bump(rows.length);
}

if (argv[0] === "grid" && argv[1] === "trend") {
  const grid: TrendCfg[] = [];
  for (const universe of ["crypto", "crypto+etf"])
    for (const smaLen of [50, 100, 200])
      for (const momLen of [20, 60])
        for (const stopAtr of [3, 4, 5])
          for (const riskFrac of [0.01, 0.02])
            for (const btcRegime of [false, true])
              grid.push({
                syms: universe === "crypto" ? CRYPTO_ALL : [...CRYPTO_ALL, ...ETFS],
                smaLen,
                momLen,
                atrLen: 20,
                stopAtr,
                riskFrac,
                btcRegime,
                exitOnSma: true,
              });
  const res: { cfg: TrendCfg; m: ReturnType<typeof metrics> }[] = [];
  for (const cfg of grid) {
    const r = run({ d, equity, from, to, strategies: [trend(cfg)] }, uni);
    const m = metrics(r, years(set));
    res.push({ cfg, m });
    record(set, "trend-grid", { ...cfg, syms: cfg.syms.length }, m);
  }
  const n = bump(grid.length);
  res.sort((a, b) => b.m.cagr - a.m.cagr);
  console.log(`variants so far: ${n}`);
  for (const { cfg, m } of res.slice(0, 15))
    console.log(
      `${`n${cfg.syms.length} sma${cfg.smaLen} mom${cfg.momLen} k${cfg.stopAtr} r${cfg.riskFrac} reg${cfg.btcRegime ? 1 : 0}`.padEnd(34)} ${fmt(m)}`,
    );
  const ok = res.filter((x) => x.m.maxDrawdown <= 0.12 && x.m.worstDay >= -0.06);
  console.log(`\n${ok.length}/${res.length} pass the drawdown/worst-day floor on ${set}; best passing:`);
  for (const { cfg, m } of ok.slice(0, 8))
    console.log(
      `${`n${cfg.syms.length} sma${cfg.smaLen} mom${cfg.momLen} k${cfg.stopAtr} r${cfg.riskFrac} reg${cfg.btcRegime ? 1 : 0}`.padEnd(34)} ${fmt(m)}`,
    );
}

if (argv[0] === "robust") {
  const cases: [string, Parameters<typeof run>[0]][] = [];
  for (const eq of [54, 250, 1000, 10_000, 100_000])
    cases.push([`T1 $${eq}`, { d, equity: eq, from, to, strategies: [trend(T1)] }]);
  cases.push([
    "T1 + shipped (breakout+rsi2)",
    { d, equity, from, to, strategies: [trend(T1), shippedBreakout(d), shippedRsi2(d)] },
  ]);
  cases.push([
    "T1 no breakers (reference only)",
    { d, equity, from, to, strategies: [trend(T1)], breakers: false },
  ]);
  cases.push([
    "T1 stopouts-trip 5 (doctrine 3)",
    { d, equity, from, to, strategies: [trend(T1)], breakerOverride: { red_consecutive_stopouts_24h: 5 } },
  ]);
  cases.push([
    "T1 ORANGE ×0.25 (doctrine 0)",
    { d, equity, from, to, strategies: [trend(T1)], orangeMultiplier: 0.25 },
  ]);
  cases.push([
    "T1 without ADR-105 rebaseline (≈ old engine)",
    { d, equity, from, to, strategies: [trend(T1)], breakerOverride: { paper_auto_unlock_hours: 1e9 } },
  ]);
  for (const [n, o] of cases) {
    const m = metrics(run(o, uni), years(set));
    console.log(`${n.padEnd(46)} ${fmt(m)}`);
    record(set, n, null, m);
  }
  bump(cases.length);
}
if (argv[0] === "confirm") {
  for (const [n, o] of [
    ["SHIPPED", { d, equity, from, to, strategies: [shippedBreakout(d), shippedRsi2(d)] }],
    ["T1", { d, equity, from, to, strategies: [trend(T1)] }],
  ] as [string, Parameters<typeof run>[0]][]) {
    const m = metrics(run(o, uni), years(set));
    console.log(`${set.padEnd(8)} ${n.padEnd(8)} ${fmt(m)}`);
    record(set, `confirm-${n}`, null, m);
  }
  const bh = metrics(buyHold(uni, ["BTC/USD"], from, to), years(set));
  console.log(`${set.padEnd(8)} BTC B&H  ${fmt(bh)}`);
}
if (argv[0] === "maxhold") {
  const base = trend(T1);
  for (const days of [30, 60, null]) {
    const s: Strategy = {
      ...base,
      signals: (c) => base.signals(c).map((p) => ({ ...p, maxHoldDays: days })),
    };
    const m = metrics(run({ d, equity, from, to, strategies: [s] }, uni), years(set));
    console.log(`T1 maxHold ${String(days).padEnd(5)} ${fmt(m)}`);
    record(set, `T1-maxhold-${days}`, null, m);
  }
  bump(2);
}
if (argv[0] === "grid2") {
  const rows: { cfg: TrendCfg; m1: ReturnType<typeof metrics>; m10: ReturnType<typeof metrics> }[] = [];
  for (const smaLen of [100, 150])
    for (const momLen of [20, 60])
      for (const stopAtr of [5, 6])
        for (const riskFrac of [0.01, 0.0125, 0.015, 0.02]) {
          const cfg: TrendCfg = { ...T1, smaLen, momLen, stopAtr, riskFrac };
          const m1 = metrics(run({ d, equity: 1000, from, to, strategies: [trend(cfg)] }, uni), years(set));
          const m10 = metrics(
            run({ d, equity: 10_000, from, to, strategies: [trend(cfg)] }, uni),
            years(set),
          );
          rows.push({ cfg, m1, m10 });
          record(set, "grid2", { ...cfg, syms: cfg.syms.length }, { m1, m10 } as never);
        }
  console.log(`variants so far: ${bump(rows.length * 2)}`);
  const pass = (m: ReturnType<typeof metrics>) =>
    m.maxDrawdown <= 0.12 && m.worstDay >= -0.06 && m.cvar95 >= -0.025;
  rows.sort((a, b) => Math.min(b.m1.cagr, b.m10.cagr) - Math.min(a.m1.cagr, a.m10.cagr));
  for (const { cfg, m1, m10 } of rows.slice(0, 32))
    console.log(
      `${pass(m1) && pass(m10) ? "PASS" : "    "} sma${cfg.smaLen} mom${cfg.momLen} k${cfg.stopAtr} r${cfg.riskFrac}`.padEnd(
        32,
      ),
      `$1k ${(m1.cagr * 100).toFixed(1)}%/${(m1.maxDrawdown * 100).toFixed(1)}%`,
      `$10k ${(m10.cagr * 100).toFixed(1)}%/${(m10.maxDrawdown * 100).toFixed(1)}%`,
      `sharpe ${m1.sharpe.toFixed(2)}/${m10.sharpe.toFixed(2)} trades ${m1.trades}`,
    );
}
if (argv[0] === "shipform") {
  // T4 exactly as the engine would size it: no riskFrac, conviction 6, pWin = edge-gate full (0.75) through sizePosition
  const base = trend(T1);
  const s: Strategy = {
    ...base,
    signals: (c) =>
      base.signals(c).map((p) => {
        const { riskFrac: _r, ...rest } = p;
        return { ...rest, conviction: 6, pWin: 0.75, maxHoldDays: 30 };
      }),
  };
  for (const eq of [250, 1000, 10_000, 100_000]) {
    const m = metrics(run({ d, equity: eq, from, to, strategies: [s] }, uni), years(set));
    console.log(`${set} T4-shipform $${eq}`.padEnd(30), fmt(m));
    record(set, `T4-shipform-${eq}`, null, m);
  }
  bump(4);
}
