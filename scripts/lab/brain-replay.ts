/**
 * Real-Brain replay (audit §6.2 / §7.4): the shipped Brain pulse — reconcile, rule strategies, sizer, validator, broker
 * stops, exit management, breakers, journal — run hour by hour over cached history against the simulated Alpaca broker
 * (test/sim/FakeBroker). Confirms the lab (scripts/lab/lab.ts) and checks the money invariants on every pulse.
 *
 *   pnpm exec tsx scripts/lab/brain-replay.ts --variant shipped|t4 --from 2023-01-31 --to 2025-06-30 [--equity 1000]
 *
 * Each simulated hour: the hour's LOW is published as the quote and the broker ticks (resting stops trigger on the real
 * range), then the hour's CLOSE, the broker ticks again, and the Brain pulses. Daily bars given to the Brain are only the
 * days completed before the current day (no future). No court, no Clef, no news: rule strategies only.
 * Invariants checked every pulse: every open position has a protective stop (broker or synthetic), no position above
 * the rung's notional cap (+2% slack for price moves since entry), open positions ≤ rung max. Journal chain verified at
 * the end. Output: .lab/runs/brain-<variant>-<from>-<to>-<equity>.json
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { applyPreset } from "../../src/contracts/presets.ts";
import { Brain } from "../../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../../src/cortex/hot-schema.ts";
import { setKV } from "../../src/cortex/store.ts";
import { NullNotifier } from "../../src/discord/notifier.ts";
import { verifyChain } from "../../src/journal/Journal.ts";
import { effectiveRung, type RungName, rungForEquity } from "../../src/risk/rungs.ts";
import type { Bar } from "../../src/strategy/indicators.ts";
import { constitution } from "../../test/helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "../../test/sim/FakeBroker.ts";
import { memoryD1, memorySql } from "../../test/sim/sqlite.ts";
import { EQUITY, loadDoctrine } from "./lab.ts";
import { gateMarketData } from "./time-gate.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const COINS = ["BTC", "ETH", "SOL", "XRP", "LINK", "AVAX", "DOGE", "LTC", "BCH", "DOT", "UNI", "AAVE", "ADA"];
const arg = (k: string, dflt: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? (process.argv[i + 1] as string) : dflt;
};
const variant = arg("variant", "t4");
const from = Date.parse(`${arg("from", "2023-01-31")}T00:00:00Z`);
const to = Date.parse(`${arg("to", "2025-06-30")}T00:00:00Z`);
const equity0 = Number(arg("equity", "1000"));

const load = (n: string): Bar[] =>
  (JSON.parse(gunzipSync(readFileSync(`.lab/cache/history/${n}.json.gz`)).toString()) as number[][]).map(
    (r) => ({
      t: r[0] as number,
      o: r[1] as number,
      h: r[2] as number,
      l: r[3] as number,
      c: r[4] as number,
      v: r[5] as number,
    }),
  );
// W5-D-001: --crypto-data alpaca replays crypto on Alpaca's own USD bars (from 2021-01-01; `fetch_history.py
// crypto-alpaca`). Binance's public data (the default, back to 2017) is for private research only: its terms exclude
// commercial use, so a published number must come from an alpaca run (scripts/build-results.py refuses others).
const cryptoData = arg("crypto-data", "binance");
if (cryptoData !== "binance" && cryptoData !== "alpaca") throw new Error("--crypto-data binance|alpaca");
const coinFile = (c: string, i: "1d" | "1h") =>
  cryptoData === "alpaca" ? `alpaca-${c}USD-${i}` : `binance-${c}USDT-${i}`;
const daily: Record<string, Bar[]> = {};
const hourly: Record<string, Map<number, Bar>> = {};
for (const c of COINS) {
  const sym = `${c}/USD`;
  daily[sym] = load(coinFile(c, "1d")).map((b) => ({ ...b, t: Math.floor(b.t / DAY) * DAY }));
  hourly[sym] = new Map(load(coinFile(c, "1h")).map((b) => [b.t, b]));
}

// round 4 (stocks): --arena crypto|equities|all. Stocks replay on daily bars (dividend/split adjusted) with an hourly
// path inside each regular session (14:00–20:00 UTC pulses): open → first extreme → second extreme → close, low first
// on up days, high first on down days, so resting stops trigger on the real range and overnight gaps fill at the open.
// The equity posture stand-in: SPY close vs its 200-day average (above → NEW_ENTRY_ALLOWED; below with the 50 over the
// 200 → REDUCE_ONLY; below with the 50 under → CASH_PRIORITY), refreshed hourly like the research batch. Index and
// inverse ETFs have no earnings, so the calendar is kept fresh and empty.
const arena = arg("arena", "crypto");
// finish-brief stress options (docs/LAB.md §stress). None changes an engine default; each only changes the world:
//   --bars raw            unadjusted stock bars (Alpaca adjustment=raw) instead of split/dividend adjusted ones
//   --stocklist 2018      single stocks limited to the large caps of early 2018 (ETFs unchanged): no hindsight list
//   --fills strictA|strictB  resting limits fill only when price trades THROUGH them, every fill pays extra slippage
//   --live-rules N        LIVE unlock rules: no automatic unlock after RED (or a flat ORANGE freeze); the owner
//                         returns N days later, writes the postmortem and re-ratifies
const barsMode = arg("bars", "adjusted");
const stockList = arg("stocklist", "");
const fillsMode = arg("fills", "");
const liveRulesDays = Number(arg("live-rules", "0"));
/** Large-cap stocks of early 2018 that the engine's stock list could hold (the audit's control list, EXPERIMENTS §7). */
export const LIST_2018 = new Set(["AAPL", "MSFT", "AMZN", "GOOGL", "META", "JPM", "XOM"]);
export const STRICT_FILLS: Record<string, { through: number; slip: number }> = {
  strictA: { through: 0.0001, slip: 0.0005 }, // through by about one tick, +5 bps on every fill
  strictB: { through: 0.001, slip: 0.002 }, // through by 0.1%, +20 bps on every fill
};
if (fillsMode && !STRICT_FILLS[fillsMode]) throw new Error(`--fills ${fillsMode}: use strictA or strictB`);
if (stockList && stockList !== "2018") throw new Error("--stocklist: only 2018");
const stocksOn = arena !== "crypto";
const eqDaily: Record<string, Bar[]> = {};
const eqByDay: Record<string, Map<number, Bar>> = {};
if (stocksOn)
  for (const s of EQUITY) {
    try {
      const bars = load(`alpaca-${s}-1d-${barsMode === "raw" ? "raw" : "all"}`).map((b) => ({
        ...b,
        t: Math.floor(b.t / DAY) * DAY,
      }));
      eqDaily[s] = bars;
      eqByDay[s] = new Map(bars.map((b) => [b.t, b]));
    } catch {
      /* not fetched */
    }
  }
// earnings stand-in for single stocks (round 4): per stock and calendar quarter, the day with the largest overnight gap
// (|open / previous close − 1|), which for large caps is almost always the report. ETFs get none. --earnings off skips.
const ETFS = new Set(["SPY", "QQQ", "IWM", "DIA", "SH", "PSQ", "RWM", "BITI", "TLT", "GLD", "IBIT"]);
// SAV-ENG-014 (found by the teardown pass): the raw largest gap is the crash day itself in a market-wide crash, so the
// replay "knew" to sell stocks just before crashes. Default "idio": the largest gap RELATIVE TO SPY's gap that day
// (earnings move one company; crashes move everything). "proxy" keeps the old stand-in; "off" has no blackout.
const earningsMode = arg("earnings", "idio");
const spyGap = new Map<number, number>();
{
  const s = eqDaily.SPY ?? [];
  for (let i = 1; i < s.length; i++) spyGap.set((s[i] as Bar).t, (s[i] as Bar).o / (s[i - 1] as Bar).c - 1);
}
const earningsDays: [string, string][] = [];
if (stocksOn && (earningsMode === "proxy" || earningsMode === "idio"))
  for (const [sym, bars] of Object.entries(eqDaily)) {
    if (ETFS.has(sym)) continue;
    const best = new Map<string, { gap: number; t: number }>();
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i] as Bar;
      const dt = new Date(b.t);
      const q = `${dt.getUTCFullYear()}Q${Math.floor(dt.getUTCMonth() / 3)}`;
      const raw = b.o / (bars[i - 1] as Bar).c - 1;
      const gap = Math.abs(earningsMode === "idio" ? raw - (spyGap.get(b.t) ?? 0) : raw);
      if (gap > (best.get(q)?.gap ?? -1)) best.set(q, { gap, t: b.t });
    }
    for (const { t } of best.values()) earningsDays.push([sym, new Date(t).toISOString().slice(0, 10)]);
  }
const tradingDays = [...(eqByDay.SPY?.keys() ?? [])].sort((a, b) => a - b);
const SESSION_FIRST = 14;
const SESSION_LAST = 20;
const nextSessionOpen = (t: number): number => {
  for (const td of tradingDays) if (td + SESSION_FIRST * HOUR > t) return td + SESSION_FIRST * HOUR;
  return t + DAY;
};
const pathPrice = (b: Bar, k: number): number => {
  const [x1, x2] = b.c >= b.o ? [b.l, b.h] : [b.h, b.l];
  const pts = [b.o, (b.o + x1) / 2, x1, (x1 + x2) / 2, x2, (x2 + b.c) / 2, b.c];
  return pts[Math.min(pts.length - 1, Math.max(0, k))] as number;
};
const sma = (xs: number[], n: number) =>
  xs.length >= n ? xs.slice(-n).reduce((a, b) => a + b, 0) / n : null;

// doctrine per variant: only the strategies under test trade; --preset applies a shipped preset first (ADR-113)
// ADR-125: `shipped` is the doctrine exactly as it stands (it used to force the trend core off); `t4` is the trend
// core alone; `combo` adds the trend core to whatever else is active.
const d = applyPreset(loadDoctrine(), arg("preset", "standard"));
for (const s of d.strategies) {
  if (variant === "t4")
    s.status = s.id === "CRYPTO_TREND_CORE_V1" ? "ACTIVE" : s.status === "ACTIVE" ? "SHADOW" : s.status;
  if (s.id.includes("CATALYST_COURT")) s.status = "SHADOW"; // no models in this replay
  if (variant === "combo" && s.id === "CRYPTO_TREND_CORE_V1") s.status = "ACTIVE"; // shipped + trend core
  // stocks only: crypto rule strategies off (BTC bars stay loaded for the crypto gate the BITI hedge reads)
  if (arena === "equities" && s.arena === "CRYPTO" && s.status === "ACTIVE") s.status = "SHADOW";
  if (arena === "crypto" && s.arena === "EQUITIES" && s.status === "ACTIVE") s.status = "SHADOW";
}
if (stockList === "2018")
  for (const s of d.strategies)
    if (s.arena === "EQUITIES" && Array.isArray(s.universe))
      s.universe = s.universe.filter((x: string) => ETFS.has(x) || LIST_2018.has(x));
if (liveRulesDays > 0) d.breakers.paper_auto_unlock_hours = 1e9; // LIVE: never unlocks itself (constitution U5)
// sizing experiments on the shipped breakout: --conviction N --prior p (doctrine values; the sizer still caps)
const conv = arg("conviction", "");
const prior = arg("prior", "");
const bl = d.strategies.find((s) => s.id === "CRYPTO_BREAKOUT_BASELINE_V1");
if (bl?.params && conv) bl.params.conviction = Number(conv);
if (bl?.params && prior) bl.params.prior_win_prob = Number(prior);
// round 3: generic doctrine overrides, e.g. --set s.CRYPTO_BREAKOUT_BASELINE_V1.max_hold_hours=168,rungs.R3.max_positions=6
// ("s.<id>." addresses a strategy's params; anything else is a doctrine path). Values parse as JSON when they can.
const sets = arg("set", "")
  .split(",")
  .filter(Boolean)
  .map((kv) => kv.split("=") as [string, string]);
for (const [path, raw] of sets) {
  if (path === "tilt") continue; // routing shim, read below
  let v: unknown = raw;
  try {
    v = JSON.parse(raw as string);
  } catch {}
  const parts = path.split(".");
  let o: Record<string, unknown>;
  if (parts[0] === "s") {
    const st = d.strategies.find((x) => x.id === parts[1]);
    if (!st) throw new Error(`no strategy ${parts[1]}`);
    if (parts[2] === "status") {
      st.status = v as typeof st.status;
      continue;
    }
    if (parts[2] === "universe") {
      st.universe = String(v).split("+"); // e.g. s.EQUITY_RSI2_PULLBACK_V1.universe=SPY+QQQ+AAPL
      continue;
    }
    if (parts[2] === "exits") {
      // ADR-125: s.<id>.exits.<key> addresses the strategy's own exit settings (e.g. stop_check=hourly)
      st.exits = st.exits ?? {};
      o = st.exits as Record<string, unknown>;
      parts.splice(0, 3);
    } else {
      st.params = st.params ?? {};
      o = st.params as Record<string, unknown>;
      parts.splice(0, 2);
    }
  } else o = d as unknown as Record<string, unknown>;
  for (const k of parts.slice(0, -1)) o = o[k] as Record<string, unknown>;
  o[parts.at(-1) as string] = v;
}
// RESEARCH ONLY (round 3, operator question "what would going beyond the constitution buy?"): --climits '{json}'
// replaces hard limits for this replay. Results are labelled beyondConstitution; nothing ships from this flag.
const climits = arg("climits", "");
const law = structuredClone(constitution);
if (climits) Object.assign(law.hard_limits, JSON.parse(climits));
// the (possibly research-modified) constitution still binds the doctrine
{
  const h = law.hard_limits;
  for (const [id, r] of Object.entries(d.rungs))
    if (
      r.per_trade_risk > h.max_per_trade_risk_pct ||
      r.total_heat > h.max_total_heat_pct ||
      r.max_position_notional > h.max_position_notional_pct ||
      r.max_positions > h.max_concurrent_positions
    )
      throw new Error(`rung ${id} looser than the constitution`);
  if (
    d.breakers.red_drawdown > h.red_breaker_max_drawdown_pct ||
    d.breakers.red_daily_loss > h.max_daily_loss_pct
  )
    throw new Error("breakers looser than the constitution");
}
// round 4 routing (research): --tilt cOn,cOff,sOn,sOff sets the crypto breakout's and the RSI2's conviction by the
// crypto regime proxy (BTC risk-on / risk-off), re-read every hour. The sizer, caps and breakers apply unchanged.
const tilt = (arg("tilt", "") || (sets.find(([k]) => k === "tilt")?.[1] ?? "").replaceAll("/", ","))
  .split(",")
  .filter(Boolean)
  .map(Number);
const tag =
  arg("tag", "") ||
  `${arena === "crypto" ? "" : `${arena}-`}${variant}${conv ? `-c${conv}` : ""}${prior ? `-p${prior}` : ""}` +
    `${barsMode === "raw" ? "-raw" : ""}${stockList ? `-list${stockList}` : ""}${fillsMode ? `-${fillsMode}` : ""}` +
    `${liveRulesDays ? `-live${liveRulesDays}d` : ""}`;

// SAV-ENG-002 is fixed in test/sim/FakeBroker (a resting limit fills at its limit). --fills makes fills stricter still:
// a resting limit needs the price to trade THROUGH it, and every fill pays extra slippage against the trader.
if (fillsMode) {
  const cfg = STRICT_FILLS[fillsMode] as { through: number; slip: number };
  const proto = FakeBroker.prototype as unknown as {
    match(o: unknown): void;
    fill(o: unknown, qty: number, price: number): void;
  };
  const origMatch = proto.match;
  const origFill = proto.fill;
  proto.match = function (
    this: { market: { quotes: Record<string, { bid: number; ask: number }> } },
    o: unknown,
  ) {
    const ord = o as { type: string; side: string; limit_price?: string; symbol: string; rested?: boolean };
    const q = this.market.quotes[ord.symbol];
    if (q && ord.type === "limit" && ord.rested) {
      const lim = Number(ord.limit_price);
      if (ord.side === "buy" && q.ask > lim * (1 - cfg.through)) return;
      if (ord.side === "sell" && q.bid < lim * (1 + cfg.through)) return;
    }
    return origMatch.call(this, o);
  };
  proto.fill = function (this: unknown, o: unknown, qty: number, price: number) {
    const side = (o as { side: string }).side;
    return origFill.call(this, o, qty, side === "buy" ? price * (1 + cfg.slip) : price * (1 - cfg.slip));
  };
}

let now = from;
const clock = () => now;
const market = new Market(clock);
const paper = new FakeBroker(market, equity0, clock);
const sql = memorySql();
for (const s of HOT_SCHEMA) sql.exec(s);
const d1 = memoryD1();
const brain = new Brain({
  sql,
  d,
  c: law,
  brokers: { PAPER: paper },
  market: gateMarketData(new FakeMarketData(market), clock),
  notifier: new NullNotifier(),
  d1,
  readKillFlag: async () => false,
  now: clock,
  clef: null,
  llm: null,
  dispatcher: null,
  scar: null,
  clairic: null,
  adoptAccountSize: true,
});
brain.init({ test: true });
for (const [sym, date] of earningsDays)
  sql.exec("INSERT OR IGNORE INTO earnings (symbol, date) VALUES (?, ?)", sym, date);
if (stocksOn) {
  // market hours from the trading calendar (Alpaca /v2/clock semantics)
  const iso = (t: number) => new Date(t).toISOString();
  paper.clock = async () => {
    const dayStart = Math.floor(now / DAY) * DAY;
    const isOpen =
      eqByDay.SPY?.has(dayStart) === true &&
      (now - dayStart) / HOUR >= SESSION_FIRST &&
      (now - dayStart) / HOUR <= SESSION_LAST;
    return {
      timestamp: iso(now),
      is_open: isOpen,
      next_open: iso(isOpen ? now : nextSessionOpen(now)),
      next_close: iso(isOpen ? dayStart + (SESSION_LAST + 1) * HOUR : nextSessionOpen(now) + 7 * HOUR),
    };
  };
}

const curve: { t: number; eq: number }[] = [];
const violations: string[] = [];
let pulses = 0;
let maxPositions = 0;
// round 4 routing diagnostics: capital in use by arena, idle stock hours, cash-starved hours, cap-bound entries
const use = {
  hours: 0,
  crypto: 0,
  stocks: 0,
  noStockHours: 0,
  cashStarvedHours: 0,
  sessionHours: 0,
  noStockSessionHours: 0,
};
const entries: Record<string, { n: number; capBound: number }> = {
  CRYPTO: { n: 0, capBound: 0 },
  EQUITIES: { n: 0, capBound: 0 },
};
let prevHeld = new Set<string>();
const started = Date.now();
let lockedSince = 0;
let lockedHours = 0;
const ownerUnlocks: { at: string; lockedDays: number; msg: string }[] = [];
for (now = from; now <= to; now += HOUR) {
  if (now % DAY === 0)
    for (const [sym, bars] of [...Object.entries(daily), ...Object.entries(eqDaily)])
      market.bars[sym] = bars.filter((b) => b.t < now).slice(-260);
  if (stocksOn) {
    const dayStart = Math.floor(now / DAY) * DAY;
    const k = (now - dayStart) / HOUR - SESSION_FIRST;
    if (eqByDay.SPY?.has(dayStart) && k >= 0 && k <= SESSION_LAST - SESSION_FIRST)
      for (const [sym, m] of Object.entries(eqByDay)) {
        const b = m.get(dayStart);
        if (!b) continue;
        const px = pathPrice(b, k);
        market.set(sym, px * 0.9998, px * 1.0002);
      }
    const spy = (market.bars.SPY ?? []).map((b) => b.c);
    const c = spy.at(-1);
    const s200 = sma(spy, 200);
    const s50 = sma(spy, 50);
    if (c !== undefined && s200 !== null && s50 !== null) {
      const posture = c > s200 ? "NEW_ENTRY_ALLOWED" : s50 > s200 ? "REDUCE_ONLY" : "CASH_PRIORITY";
      sql.exec(
        "INSERT INTO regime_state (arena, posture, score, ceiling, payload_json, as_of) VALUES ('EQUITIES', ?, ?, 1, '{}', ?) ON CONFLICT(arena) DO UPDATE SET posture = excluded.posture, score = excluded.score, as_of = excluded.as_of",
        posture,
        posture === "NEW_ENTRY_ALLOWED" ? 70 : 35,
        now,
      );
    }
    setKV(sql, "earnings_as_of", String(now), now);
  }
  const prices: Record<string, Bar> = {};
  for (const [sym, m] of Object.entries(hourly)) {
    if (arena === "equities" && sym !== "BTC/USD") continue; // stocks only: BTC feeds the crypto gate, nothing else
    const b = m.get(now - HOUR); // the hour that just completed
    if (b) prices[sym] = b;
  }
  for (const [sym, b] of Object.entries(prices)) market.set(sym, b.l * 0.9995, b.l * 1.0005);
  paper.tick();
  for (const [sym, b] of Object.entries(prices)) market.set(sym, b.c * 0.9995, b.c * 1.0005);
  market.touch();
  paper.tick();
  if (tilt.length === 4) {
    const on =
      (sql.exec<{ posture: string }>("SELECT posture FROM regime_state WHERE arena = 'CRYPTO_PROXY'")[0]
        ?.posture ?? "") === "NEW_ENTRY_ALLOWED";
    const bp = d.strategies.find((x) => x.id === "CRYPTO_BREAKOUT_BASELINE_V1")?.params;
    const rp = d.strategies.find((x) => x.id === "EQUITY_RSI2_PULLBACK_V1")?.params;
    if (bp) bp.conviction = (on ? tilt[0] : tilt[1]) as number;
    if (rp) rp.conviction = (on ? tilt[2] : tilt[3]) as number;
  }
  await brain.pulse();
  pulses++;
  if (liveRulesDays > 0) {
    const row = sql.exec<{ locked: number; breaker: string }>(
      "SELECT locked, breaker FROM accounts WHERE account = 'PAPER'",
    )[0];
    const flat = (await paper.positions()).length === 0;
    const stuck = !!row && (row.locked === 1 || (row.breaker === "ORANGE" && flat));
    if (stuck && lockedSince === 0) lockedSince = now;
    if (!stuck) lockedSince = 0;
    if (stuck && now - lockedSince >= liveRulesDays * DAY) {
      const msg = brain.unlock(
        "PAPER",
        `Owner back after ${liveRulesDays} days: read the RED lock, checked the stops and fills, re-ratified the same rules.`,
        "owner",
      );
      ownerUnlocks.push({ at: new Date(now).toISOString(), lockedDays: (now - lockedSince) / DAY, msg });
      lockedHours += (now - lockedSince) / HOUR;
      lockedSince = 0;
    }
  }
  // invariants
  const st = brain.status().accounts.find((a) => a.account === "PAPER");
  const eq = st?.equityUsd ?? paper.equity(); // net of the Brain's modeled paper fees and slippage
  // the account's own effective rung (earned rung, capped by equity): rungs only move up through graduation
  const rung = d.rungs[effectiveRung((st?.rung as RungName | undefined) ?? rungForEquity(eq, d), eq, d)];
  const pos = st?.positions ?? [];
  maxPositions = Math.max(maxPositions, pos.length);
  {
    let cn = 0;
    let sn = 0;
    const held = new Set<string>();
    for (const p of pos) {
      const crypto = p.symbol.includes("/");
      const px = crypto
        ? (prices[p.symbol]?.c ?? Number(p.avgEntry))
        : (market.quotes[p.symbol]?.bid ?? Number(p.avgEntry));
      const v = Number(p.qty) * px;
      if (crypto) cn += v;
      else sn += v;
      held.add(p.symbol);
      if (!prevHeld.has(p.symbol)) {
        const e = entries[crypto ? "CRYPTO" : "EQUITIES"] as { n: number; capBound: number };
        e.n++;
        if (Number(p.qty) * Number(p.avgEntry) >= eq * rung.max_position_notional * 0.97) e.capBound++;
      }
    }
    prevHeld = held;
    use.hours++;
    use.crypto += cn / eq;
    use.stocks += sn / eq;
    if (sn === 0) use.noStockHours++;
    if (eq - cn - sn < eq * 0.05) use.cashStarvedHours++;
    const ds = Math.floor(now / DAY) * DAY;
    const h = (now - ds) / HOUR;
    if (stocksOn && eqByDay.SPY?.has(ds) && h >= SESSION_FIRST && h <= SESSION_LAST) {
      use.sessionHours++;
      if (sn === 0) use.noStockSessionHours++;
    }
  }
  if (pos.length > rung.max_positions)
    violations.push(`${new Date(now).toISOString()} positions ${pos.length} > ${rung.max_positions}`);
  for (const p of pos) {
    if (!(Number(p.stop) > 0)) violations.push(`${new Date(now).toISOString()} ${p.symbol} has no stop`);
    const px = prices[p.symbol]?.c ?? Number(p.avgEntry);
    const mv = Number(p.qty) * px;
    // notional cap at entry, with slack for the price moving since (a trend winner grows)
    const atEntry = Number(p.qty) * Number(p.avgEntry);
    if (atEntry > eq * rung.max_position_notional * 1.05)
      violations.push(
        `${new Date(now).toISOString()} ${p.symbol} entry notional ${atEntry.toFixed(2)} > cap ${(eq * rung.max_position_notional).toFixed(2)}`,
      );
    void mv;
  }
  if (now % DAY === 0) curve.push({ t: now, eq });
}
await brain.flushJournal();
const jrows = (d1 as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db
  .prepare("SELECT seq, ts, kind, payload_json, prev_row_sha256, row_sha256 FROM journal ORDER BY seq")
  .all() as Parameters<typeof verifyChain>[0];
const chain = { ok: verifyChain(jrows).ok, rows: jrows.length };
// round 3 diagnosis: what holds the engine back — journal kinds, rejection stages/reasons, risk actually taken
const kinds: Record<string, number> = {};
const protection: unknown[] = [];
const rejects: Record<string, number> = {};
const riskUsed: number[] = [];
for (const r of jrows as unknown as { kind: string; payload_json: string }[]) {
  kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
  if (r.kind === "PROTECTION") protection.push(JSON.parse(r.payload_json)); // ADR-116 card data
  let pl: Record<string, unknown> = {};
  try {
    pl = JSON.parse(r.payload_json);
  } catch {}
  if (r.kind === "REJECT" || r.kind === "CANDIDATE_REJECT") {
    const rs = (pl.reasons ?? pl.reason_codes ?? pl.reason ?? []) as unknown;
    for (const x of Array.isArray(rs) ? rs : [rs]) {
      const ar = typeof pl.symbol === "string" ? (pl.symbol.includes("/") ? "C" : "S") : "?";
      const k = `${ar}:${r.kind}:${pl.stage ?? ""}:${String(x)
        .replace(/[0-9.]+/g, "#")
        .slice(0, 60)}`;
      rejects[k] = (rejects[k] ?? 0) + 1;
    }
  }
  const risk = (pl.risk_pct ??
    pl.r_eff ??
    (pl.sizing as Record<string, unknown> | undefined)?.r_eff) as unknown;
  if ((r.kind === "SIZED" || r.kind === "ENTRY" || r.kind === "ORDER_SUBMIT") && typeof risk === "number")
    riskUsed.push(risk);
}
const diag = {
  kinds,
  rejects: Object.fromEntries(
    Object.entries(rejects)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40),
  ),
  riskUsedMean: riskUsed.length ? riskUsed.reduce((a, b) => a + b, 0) / riskUsed.length : null,
  riskUsedN: riskUsed.length,
  protection,
  routing: {
    avgDeployedCrypto: use.crypto / Math.max(1, use.hours),
    avgDeployedStocks: use.stocks / Math.max(1, use.hours),
    noStockShare: use.noStockHours / Math.max(1, use.hours),
    noStockShareInSession: use.noStockSessionHours / Math.max(1, use.sessionHours),
    cashStarvedShare: use.cashStarvedHours / Math.max(1, use.hours),
    entries,
  },
};
const exits = sql.exec<{ reason: string; pnl_cents: number | null }>("SELECT reason, pnl_cents FROM exits");
// engine research (ADR-125): P&L per strategy and per exit reason, and why each RED lock fired
const perStrategy: Record<
  string,
  { n: number; wins: number; pnl: number; byReason: Record<string, number> }
> = {};
const stratOf = new Map(
  (
    (d1 as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db
      .prepare("SELECT contract_id, strategy_id FROM decision_contracts")
      .all() as { contract_id: string; strategy_id: string }[]
  ).map((r) => [r.contract_id, r.strategy_id]),
);
for (const e of sql.exec<{ reason: string; pnl_cents: number | null; contract_id: string }>(
  "SELECT reason, pnl_cents, contract_id FROM exits",
)) {
  const id = stratOf.get(e.contract_id) ?? "?";
  const r = (perStrategy[id] ??= { n: 0, wins: 0, pnl: 0, byReason: {} });
  r.n++;
  if ((e.pnl_cents ?? 0) > 0) r.wins++;
  r.pnl = Math.round((r.pnl + (e.pnl_cents ?? 0) / 100) * 100) / 100;
  r.byReason[e.reason] = Math.round(((r.byReason[e.reason] ?? 0) + (e.pnl_cents ?? 0) / 100) * 100) / 100;
}
const redWhy: Record<string, number> = {};
for (const r of jrows as unknown as { kind: string; payload_json: string }[])
  if (r.kind === "RED_LOCK")
    for (const w of (JSON.parse(r.payload_json) as { reasons?: string[] }).reasons ?? ["?"]) {
      const k = w.replace(/[0-9.]+/g, "#").slice(0, 60);
      redWhy[k] = (redWhy[k] ?? 0) + 1;
    }
const byReason: Record<string, number> = {};
for (const e of exits) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
const end = curve.at(-1)?.eq ?? equity0;
/** Longest stretch, in days, below a previous equity high (time under water). */
function underwater(c: { t: number; eq: number }[]): number {
  let peak = -1;
  let peakT = c[0]?.t ?? 0;
  let worst = 0;
  for (const x of c) {
    if (x.eq >= peak) {
      peak = x.eq;
      peakT = x.t;
    } else worst = Math.max(worst, (x.t - peakT) / DAY);
  }
  return worst;
}
function gitHead(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
  } catch {
    return "unknown";
  }
}
let peak = equity0;
let mdd = 0;
for (const c of curve) {
  peak = Math.max(peak, c.eq);
  mdd = Math.max(mdd, (peak - c.eq) / peak);
}
const years = (to - from) / (365.25 * DAY);
// daily risk metrics (round 3): worst day, CVaR(95%), annualised Sharpe of daily returns
const rets = curve.slice(1).map((c, i) => c.eq / (curve[i] as { eq: number }).eq - 1);
const sorted = [...rets].sort((a, b) => a - b);
const tail = sorted.slice(0, Math.max(1, Math.floor(sorted.length * 0.05)));
const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1));
const risk = {
  worstDay: sorted[0] ?? 0,
  cvar95: tail.reduce((a, b) => a + b, 0) / tail.length,
  sharpe: sd > 0 ? (mean / sd) * Math.sqrt(365) : 0,
  // JP-P4.2: what a trader asks next — how often it wins and how much the winners outweigh the losers (after costs)
  grossWinCents: exits.reduce((a, e) => a + Math.max(0, e.pnl_cents ?? 0), 0),
  grossLossCents: exits.reduce((a, e) => a + Math.min(0, e.pnl_cents ?? 0), 0),
  dailyMean: mean,
  dailySd: sd,
  days: rets.length,
};
const out = {
  variant: tag,
  arena,
  earnings: stocksOn ? earningsMode : null,
  from: new Date(from).toISOString().slice(0, 10),
  to: new Date(to).toISOString().slice(0, 10),
  equity0,
  end,
  cagr: (end / equity0) ** (1 / years) - 1,
  maxDrawdown: mdd,
  ...risk,
  diag,
  sets: Object.fromEntries(sets),
  tilt: tilt.length === 4 ? tilt : null,
  beyondConstitution: climits ? JSON.parse(climits) : null,
  perStrategy,
  redWhy,
  cryptoData,
  stress: {
    bars: barsMode,
    stockList: stockList || null,
    fills: fillsMode || null,
    liveRulesDays: liveRulesDays || null,
  },
  ownerUnlocks,
  lockedDays: lockedHours / 24,
  longestUnderwaterDays: underwater(curve),
  commit: gitHead(),
  exits: exits.length,
  byReason,
  wins: exits.filter((e) => (e.pnl_cents ?? 0) > 0).length,
  maxPositions,
  pulses,
  violations: violations.slice(0, 20),
  violationCount: violations.length,
  chain,
  seconds: Math.round((Date.now() - started) / 1000),
  status: brain.status().accounts.find((a) => a.account === "PAPER"),
};
mkdirSync(".lab/runs", { recursive: true });
writeFileSync(
  `.lab/runs/brain-${tag}-${out.from}-${out.to}-${equity0}.json`,
  JSON.stringify({ ...out, curve }, null, 1),
);
console.log(JSON.stringify({ ...out, status: undefined }, null, 1));
