import { beforeEach, describe, expect, it } from "vitest";
import type { ClefAnswer, ClefApi, ClefQuestion, ClefResult } from "../src/clef/ClefClient.ts";
import type { ClairicApi } from "../src/clef/clairic.ts";
import type { DecisionContract } from "../src/contracts/decision-contract.ts";
import type { Doctrine } from "../src/contracts/doctrine.ts";
import {
  Brain,
  courtSessionCard,
  equityChartUrl,
  type KillFlag,
  parseKillFlag,
  terminalLine,
} from "../src/cortex/Brain.ts";
import type { WorkflowDispatcher } from "../src/cortex/dispatch.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";
import { labDoctrine } from "../src/cortex/lab.ts";
import { buildEvidence } from "../src/court/evidence.ts";
import { type LlmProvider, LlmRouter } from "../src/court/llm.ts";
import { replaySteps } from "../src/court/replay.ts";
import { NullNotifier } from "../src/discord/notifier.ts";
import { Journal, verifyChain } from "../src/journal/Journal.ts";
import type { AccountId } from "../src/lib/ids.ts";
import { type ScarTissue, ScarTissueSchema } from "../src/risk/scar.ts";
import type { Bar } from "../src/strategy/indicators.ts";
import { constitution, doctrine, doctrineWith, shippedDoctrine } from "./helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "./sim/FakeBroker.ts";
import { memoryD1, memorySql } from "./sim/sqlite.ts";

const T0 = Date.UTC(2026, 9, 22, 12, 0, 0);
const HOUR = 3_600_000;

function rising(n: number, start: number): Bar[] {
  return Array.from({ length: n }, (_, i) => ({
    t: T0 - (n - i) * 86_400_000,
    o: start + i,
    h: start + i + 1,
    l: start + i - 1,
    c: start + i,
    v: 1,
  }));
}
function flat(n: number, price: number): Bar[] {
  return Array.from({ length: n }, (_, i) => ({
    t: T0 - (n - i) * 86_400_000,
    o: price,
    h: price + 1,
    l: price - 1,
    c: price,
    v: 1,
  }));
}

function setup(
  opts: {
    d?: Doctrine;
    live?: boolean;
    killed?: boolean;
    clef?: ClefApi;
    llm?: LlmRouter;
    dispatcher?: WorkflowDispatcher;
    scar?: ScarTissue;
    clairic?: ClairicApi;
    adoptAccountSize?: boolean;
    budgetScope?: "cloudflare" | "workers_ai" | "none";
    background?: boolean;
    /** starting broker equity (default $54) */
    equity?: number;
  } = {},
) {
  let now = T0;
  const clock = () => now;
  const market = new Market(clock);
  market.bars["BTC/USD"] = rising(30, 100); // close above EMA20 → regime proxy risk-on
  market.bars["SOL/USD"] = flat(30, 100); // ATR ≈ 2, prior high 101
  market.set("SOL/USD", 100, 100.02);
  const paper = new FakeBroker(market, opts.equity ?? 54, clock);
  const live = new FakeBroker(market, opts.equity ?? 54, clock);
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  const d1 = memoryD1();
  const notifier = new NullNotifier();
  const kill: { on: KillFlag } = { on: opts.killed ?? false };
  const brokers: Partial<Record<AccountId, FakeBroker>> = { PAPER: paper };
  if (opts.live) brokers.LIVE = live;
  const brain = new Brain({
    sql,
    d: opts.d ?? doctrine,
    c: constitution,
    brokers,
    market: new FakeMarketData(market),
    notifier,
    d1,
    readKillFlag: async () => kill.on,
    now: clock,
    clef: opts.clef ?? null,
    llm: opts.llm ?? null,
    dispatcher: opts.dispatcher ?? null,
    scar: opts.scar ?? null,
    clairic: opts.clairic ?? null,
    ...(opts.adoptAccountSize ? { adoptAccountSize: true } : {}),
    ...(opts.budgetScope ? { budgetScope: opts.budgetScope } : {}),
    ...(opts.background ? { background: true } : {}),
  });
  brain.init({ test: true });
  return {
    brain,
    sql,
    d1,
    notifier,
    market,
    paper,
    live,
    kill,
    advance(ms: number) {
      now += ms;
      market.touch();
    },
    now: () => now,
    /** move the clock without refreshing quotes (SAV-ENG-005: a closed market's quotes go stale) */
    setNow(ms: number) {
      now = ms;
    },
  };
}

const breakout = (t: ReturnType<typeof setup>) => t.market.set("SOL/USD", 102, 102.02);

describe("Brain pulse (simulated Alpaca)", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it("reconciles a flat account and does nothing without a breakout", async () => {
    t.paper.isOpen = false; // flat and the stock session closed: the slow cadence (ADR-002)
    const r = await t.brain.pulse();
    expect(r.accounts.PAPER?.ok).toBe(true);
    expect(r.contracts).toBe(0);
    expect(t.paper.orders.size).toBe(0);
    const s = t.brain.status();
    expect(s.accounts.find((a) => a.account === "PAPER")?.equityUsd).toBe(54);
    expect(r.nextPulseSeconds).toBe(doctrine.cadence.pulse_seconds_flat);
  });

  it("ADR-112: a crypto rule strategy waits until the account has $250; above it, it trades", async () => {
    // the shipped minimums, with the breakout (the plumbing strategy these pulses drive) switched on
    const withMinimums = structuredClone(shippedDoctrine);
    for (const s of withMinimums.strategies) if (s.id === "CRYPTO_BREAKOUT_BASELINE_V1") s.status = "ACTIVE";
    withMinimums.lab.strategies = withMinimums.lab.strategies.filter(
      (x) => x !== "CRYPTO_BREAKOUT_BASELINE_V1",
    );
    withMinimums.rungs.R3.max_positions = 4;
    expect(shippedDoctrine.strategies.find((s) => s.id === "CRYPTO_TREND_CORE_V1")?.min_equity_usd).toBe(250);
    const small = setup({ d: withMinimums, adoptAccountSize: true });
    breakout(small);
    const r = await small.brain.pulse();
    expect(r.entries).toBe(0);
    expect([...small.paper.orders.values()].filter((o) => o.side === "buy")).toHaveLength(0);
    await small.brain.flushJournal();
    const why = small.d1.db
      .prepare("SELECT reason_codes FROM rejections WHERE stage = 'VALIDATOR'")
      .all() as { reason_codes: string }[];
    expect(why.some((x) => x.reason_codes.includes("below the $250 minimum"))).toBe(true);
    expect(
      small.notifier.sent.some((m) => JSON.stringify(m.msg).includes("crypto trades start at $250")),
    ).toBe(true);
    const big = setup({ d: withMinimums, adoptAccountSize: true, equity: 300 });
    breakout(big);
    const r2 = await big.brain.pulse();
    expect(r2.entries).toBe(1);
  });

  it("ADR-125: a stop-out streak pauses new entries without selling anything; the flatten action still goes RED", async () => {
    const streak = (x: ReturnType<typeof setup>) => {
      for (let i = 0; i < 3; i++)
        x.sql.exec(
          "INSERT INTO exits (account, symbol, contract_id, reason, pnl_cents, at) VALUES ('PAPER', ?, ?, 'STOP_BROKER', -50, ?)",
          `X${i}/USD`,
          `c-${i}`,
          x.now() - (i + 1) * HOUR,
        );
    };
    const pause = setup({
      d: doctrineWith((d) => {
        d.breakers.stopout_streak_action = "pause";
      }),
    });
    streak(pause);
    breakout(pause);
    const r = await pause.brain.pulse();
    expect(r.contracts).toBe(1);
    expect(r.entries).toBe(0);
    expect(pause.paper.orders.size).toBe(0);
    const a = pause.brain.status().accounts.find((x) => x.account === "PAPER");
    expect(a?.breaker).toBe("GREEN");
    expect(a?.locked).toBe(false);
    await pause.brain.flushJournal();
    const why = pause.d1.db
      .prepare("SELECT reason_codes FROM rejections WHERE stage = 'VALIDATOR'")
      .all() as { reason_codes: string }[];
    expect(why.some((x) => x.reason_codes.includes("stop-outs in 24 h: new entries paused"))).toBe(true);
    expect(pause.notifier.sent.some((m) => JSON.stringify(m.msg).includes("hit their stops"))).toBe(true);
    // the streak ages out → the next breakout trades
    pause.advance(25 * HOUR);
    breakout(pause);
    const r2 = await pause.brain.pulse();
    expect(r2.entries).toBe(1);

    const flatten = setup({
      d: doctrineWith((d) => {
        d.breakers.stopout_streak_action = "flatten";
      }),
    });
    streak(flatten);
    breakout(flatten);
    await flatten.brain.pulse();
    const b = flatten.brain.status().accounts.find((x) => x.account === "PAPER");
    expect(b?.breaker).toBe("RED");
    expect(b?.locked).toBe(true);
  });

  it("breakout → RULE contract → sized passive entry → fill → broker stop", async () => {
    breakout(t);
    const r1 = await t.brain.pulse();
    expect(r1.contracts).toBe(1);
    expect(r1.entries).toBe(1);
    const entry = [...t.paper.orders.values()][0];
    expect(entry?.side).toBe("buy");
    expect(entry?.type).toBe("limit");
    expect(entry?.limit_price).toBe("102.000"); // passive at the bid
    expect(entry?.client_order_id).toMatch(/^c54-P-[0-9a-f]{8}-E-1$/);
    // Size: risk ≤ 2.5% of $54, notional ≤ 35%.
    const qty = Number(entry?.qty);
    expect(qty * 102).toBeLessThanOrEqual(54 * 0.35);
    expect(qty * (102 - 98)).toBeLessThanOrEqual(54 * 0.025);
    expect(entry?.status).toBe("new"); // ask 102.02 > limit 102: resting

    // Seller comes down to our bid → fill.
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    const r2 = await t.brain.pulse();
    expect(r2.accounts.PAPER?.positions).toBe(1);
    const stop = [...t.paper.orders.values()].find((o) => o.type === "stop_limit");
    expect(stop?.side).toBe("sell");
    expect(stop?.time_in_force).toBe("gtc");
    expect(Number(stop?.stop_price)).toBeCloseTo(98, 2);
    expect(stop?.client_order_id).toMatch(/-S-1$/);
    const view = t.brain.status().accounts.find((a) => a.account === "PAPER");
    expect(view?.positions[0]?.brokerStop).toBe(true);
    expect(view?.modeledCostUsd).toBeGreaterThan(0); // paper is charged our fee + slippage model
    expect(r2.nextPulseSeconds).toBe(doctrine.cadence.pulse_seconds_exposed);
  });

  it("broker stop fires → position closed as STOP_BROKER with a loss", async () => {
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 97.9, 97.95);
    t.paper.tick();
    const r = await t.brain.pulse();
    expect(r.accounts.PAPER?.positions).toBe(0);
    const exit = t.sql.exec<{ reason: string; pnl_cents: number }>("SELECT reason, pnl_cents FROM exits")[0];
    expect(exit?.reason).toBe("STOP_BROKER");
    expect(exit?.pnl_cents).toBeLessThan(0);
    expect(Math.abs(exit?.pnl_cents ?? 0)).toBeLessThanOrEqual(135); // ≤ $1.35 per-trade risk
  });

  it("ADR-125: an hourly-checked stop ignores a wick inside the hour, sells at the next hour's check, and keeps a disaster stop at the broker", async () => {
    const hourly = setup({
      d: doctrineWith((d) => {
        const b = d.strategies.find((x) => x.id === "CRYPTO_BREAKOUT_BASELINE_V1");
        if (!b) throw new Error("baseline missing");
        b.exits = { ...b.exits, stop_check: "hourly", broker_stop_extra_atr: 1 };
      }),
    });
    const reasons = () =>
      hourly.sql.exec<{ reason: string }>("SELECT reason FROM exits").map((x) => x.reason);
    breakout(hourly);
    await hourly.brain.pulse();
    hourly.advance(60_000);
    hourly.market.set("SOL/USD", 101.99, 102);
    hourly.paper.tick();
    await hourly.brain.pulse(); // filled; this hour's stop check is used up (bid well above the stop at 98)
    const resting = [...hourly.paper.orders.values()].find((o) => o.type === "stop_limit");
    expect(Number(resting?.stop_price)).toBeLessThan(97); // working stop 98, ATR ≈ 2 → disaster stop ≈ 96
    expect(Number(resting?.stop_price)).toBeGreaterThan(95);
    // a wick under the working stop, inside the same hour: neither the broker stop nor the hourly check sells
    hourly.advance(60_000);
    hourly.market.set("SOL/USD", 97.5, 97.55);
    hourly.paper.tick();
    const wick = await hourly.brain.pulse();
    expect(wick.accounts.PAPER?.positions).toBe(1);
    // still under the stop at the first pulse of the next hour → sold
    hourly.advance(HOUR);
    hourly.market.set("SOL/USD", 97.5, 97.55);
    hourly.paper.tick();
    await hourly.brain.pulse();
    hourly.advance(60_000);
    hourly.paper.tick();
    const r = await hourly.brain.pulse();
    expect(r.accounts.PAPER?.positions).toBe(0);
    expect(reasons()).toEqual(["STOP_SYNTHETIC"]);

    // the disaster stop: a fall to it sells at once, in the same hour as a passed check
    const crash = setup({
      d: doctrineWith((d) => {
        const b = d.strategies.find((x) => x.id === "CRYPTO_BREAKOUT_BASELINE_V1");
        if (!b) throw new Error("baseline missing");
        b.exits = { ...b.exits, stop_check: "hourly", broker_stop_extra_atr: 1 };
      }),
    });
    breakout(crash);
    await crash.brain.pulse();
    crash.advance(60_000);
    crash.market.set("SOL/USD", 101.99, 102);
    crash.paper.tick();
    await crash.brain.pulse();
    crash.advance(60_000);
    crash.market.set("SOL/USD", 95.6, 95.65);
    crash.paper.tick();
    await crash.brain.pulse();
    crash.advance(60_000);
    crash.paper.tick();
    const c = await crash.brain.pulse();
    expect(c.accounts.PAPER?.positions).toBe(0);
    const why = crash.sql.exec<{ reason: string }>("SELECT reason FROM exits")[0]?.reason;
    expect(["STOP_BROKER", "STOP_SYNTHETIC"]).toContain(why);
  });

  it("ADR-125: after a RED unlock restarts the high-water mark, the drawdown from the all-time peak still halves new entries", async () => {
    const d = doctrineWith((x) => {
      x.breakers.peak_memory = { enabled: true, steps: [{ drawdown: 0.1, multiplier: 0.5 }] };
    });
    const hurt = setup({ d });
    await hurt.brain.pulse(); // first sight of $54: peak and high-water mark
    expect(hurt.brain.accountView("PAPER", hurt.now())?.breakerMultiplier).toBe(1);
    hurt.paper.cash = 54 * 0.88;
    await hurt.brain.pulse(); // RED on drawdown → lock
    expect(hurt.brain.status().accounts.find((a) => a.account === "PAPER")?.locked).toBe(true);
    hurt.brain.unlock(
      "PAPER",
      "Postmortem: lost twelve percent in the test, read the lock and the journal, restarting.",
      "owner",
    );
    await hurt.brain.pulse();
    const a = hurt.brain.status().accounts.find((x) => x.account === "PAPER");
    expect(a?.breaker).toBe("GREEN"); // the band has forgotten (high-water mark restarted at $47.52) …
    expect(a?.hwmUsd).toBeCloseTo(47.52, 2);
    // … the memory has not: entries are sized at half until equity is back within 10% of the $54 peak
    expect(hurt.brain.accountView("PAPER", hurt.now())?.breakerMultiplier).toBe(0.5);
    hurt.paper.cash = 49;
    await hurt.brain.pulse();
    expect(hurt.brain.accountView("PAPER", hurt.now())?.breakerMultiplier).toBe(1);
    await hurt.brain.flushJournal();
    const j = hurt.d1.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'PEAK_MEMORY'").get() as {
      n: number;
    };
    expect(j.n).toBe(2); // on, then off
  });

  it("target hit → cancels the broker stop, exits with an IOC limit inside the collar", async () => {
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 108.5, 108.52);
    const r = await t.brain.pulse();
    expect(r.exits).toBe(1);
    const stop = [...t.paper.orders.values()].find((o) => o.type === "stop_limit");
    expect(stop?.status).toBe("canceled");
    const exit = [...t.paper.orders.values()].find((o) => o.client_order_id.includes("-X-"));
    expect(exit?.time_in_force).toBe("ioc");
    expect(exit?.status).toBe("filled");
    t.advance(60_000);
    await t.brain.pulse();
    const row = t.sql.exec<{ reason: string; pnl_cents: number }>("SELECT reason, pnl_cents FROM exits")[0];
    expect(row?.reason).toBe("TARGET");
    expect(row?.pnl_cents).toBeGreaterThan(0);
  });

  it("synthetic stop catches a gap the broker stop missed", async () => {
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    // Gap below the stop-limit's limit price: the broker stop triggers but can't fill.
    t.advance(60_000);
    t.market.set("SOL/USD", 97.0, 97.05);
    t.paper.tick();
    await t.brain.pulse();
    t.advance(60_000);
    await t.brain.pulse();
    const row = t.sql.exec<{ reason: string }>("SELECT reason FROM exits")[0];
    expect(row?.reason).toBe("STOP_SYNTHETIC");
    expect(t.paper.positionsBySymbol.size).toBe(0);
  });

  it("kill flag: no entries and resting entries are cancelled", async () => {
    breakout(t);
    await t.brain.pulse(); // resting entry
    t.kill.on = true;
    t.advance(HOUR);
    const r = await t.brain.pulse();
    expect(r.kill).toBe("KILLED");
    expect([...t.paper.orders.values()].every((o) => o.status === "canceled")).toBe(true);
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'KILL_SEEN'").get()).toEqual({
      n: 1,
    });
    t.kill.on = false;
    t.advance(60_000);
    await t.brain.pulse();
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'KILL_CLEARED'").get()).toEqual({
      n: 1,
    });
  });

  // F-057: a licence that lapses while a position is open holds new entries only. The position keeps its broker
  // stop, a stop-out still exits, and the record names the licence, not the sentinel.
  it("a lapsed licence with an open position keeps the stop, still exits, and says why", async () => {
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    expect(t.paper.positionsBySymbol.size).toBe(1);
    t.kill.on = { accounts: ["ALL"], reason: "no valid licence" };
    for (let i = 0; i < 3; i++) {
      t.advance(HOUR);
      await t.brain.pulse();
    }
    const stop = [...t.paper.orders.values()].find((o) => o.type === "stop_limit");
    expect(stop?.status).toBe("new");
    const seen = t.d1.db.prepare("SELECT payload_json FROM journal WHERE kind = 'KILL_SEEN'").get() as {
      payload_json: string;
    };
    expect(seen.payload_json).toContain("no valid licence");
    t.advance(60_000);
    t.market.set("SOL/USD", 97.9, 97.95);
    t.paper.tick();
    await t.brain.pulse();
    expect(t.paper.positionsBySymbol.size).toBe(0);
    expect(t.sql.exec<{ reason: string }>("SELECT reason FROM exits")[0]?.reason).toBe("STOP_BROKER");
    expect([...t.paper.orders.values()].filter((o) => o.side === "buy" && o.status === "new")).toHaveLength(
      0,
    );
  });

  it("audit W1-09: a kill that names only LIVE leaves PAPER trading; one naming PAPER stops it", async () => {
    breakout(t);
    t.kill.on = { accounts: ["LIVE"], reason: "LIVE daily loss" };
    const r = await t.brain.pulse();
    expect(r.kill).toBe("CLEAR");
    expect([...t.paper.orders.values()].some((o) => o.side === "buy" && o.status !== "canceled")).toBe(true);
    t.kill.on = { accounts: ["PAPER"] };
    t.advance(HOUR);
    expect((await t.brain.pulse()).kill).toBe("KILLED");
    expect(
      [...t.paper.orders.values()].filter((o) => o.side === "buy").every((o) => o.status === "canceled"),
    ).toBe(true);
  });

  it("audit W1-09: kill payloads parse fail-closed", () => {
    expect(parseKillFlag(null)).toBe(false);
    expect(parseKillFlag("1")).toBe(true);
    expect(parseKillFlag("{not json")).toBe(true);
    expect(parseKillFlag(JSON.stringify({ accounts: [] }))).toBe(true);
    expect(parseKillFlag(JSON.stringify({ at: 5, by: "s", reason: "r", accounts: ["LIVE"] }))).toEqual({
      accounts: ["LIVE"],
      id: "5",
      reason: "r",
    });
  });

  it("audit W3-24: LIVE autonomy needs two RATIFYs 10 min – 24 h apart", async () => {
    const u = setup({ live: true });
    expect(u.brain.setDial("LIVE", 3, "op", true)).toMatch(/RATIFY recorded/);
    expect(u.brain.status().accounts.find((a) => a.account === "LIVE")?.autonomyStop).toBe(0);
    u.advance(5 * 60_000);
    expect(u.brain.setDial("LIVE", 3, "op", true)).toMatch(/Cooling off/);
    u.advance(6 * 60_000);
    expect(u.brain.setDial("LIVE", 3, "op", true)).toMatch(/Stop 3/);
    expect(u.brain.status().accounts.find((a) => a.account === "LIVE")?.autonomyStop).toBe(3);
    expect(u.brain.policyViolations()).toEqual({});
  });

  it("audit W1-39: the invariant monitor flags a position without a stop and an orphan order", async () => {
    expect(t.brain.policyViolations()).toEqual({});
    t.sql.exec(
      `INSERT INTO positions (account, symbol, arena, contract_id, qty, avg_entry, stop_price, target_price, fee_rt,
         opened_at, max_hold_until) VALUES ('PAPER','SOL/USD','CRYPTO','c1','1','100','0','110',0.004,0,0)`,
    );
    t.sql.exec(
      `INSERT INTO orders (client_order_id, account, contract_id, role, attempt, state, side, symbol, arena,
         order_type, tif, qty, created_at, updated_at) VALUES ('x','PAPER','ghost','ENTRY',1,'new','buy','SOL/USD',
         'CRYPTO','limit','gtc','1',0,0)`,
    );
    expect(t.brain.policyViolations()).toEqual({ order_without_contract: 1, position_without_stop: 1 });
    expect(t.brain.slo().outbox_depth).toBeGreaterThanOrEqual(0);
  });

  it("audit W2-30: crowded perp funding halves crypto size; stale or unknown funding changes nothing", () => {
    expect(t.brain.fundingMultiplier("SOL/USD", T0)).toBe(1);
    t.sql.exec(
      "INSERT INTO settings (key, value, updated_at) VALUES ('funding', ?, ?)",
      JSON.stringify({ at: T0, annualized: { BTC: 0.1, SOL: 0.5 } }),
      T0,
    );
    expect(t.brain.fundingMultiplier("SOL/USD", T0)).toBe(0.5);
    expect(t.brain.fundingMultiplier("BTC/USD", T0)).toBe(1);
    expect(t.brain.fundingMultiplier("COIN", T0)).toBe(1);
    expect(t.brain.fundingMultiplier("SOL/USD", T0 + 13 * HOUR)).toBe(1);
  });

  it("unknown kill state (KV error) blocks entries", async () => {
    const t2 = setup();
    (t2.brain as unknown as { deps: { readKillFlag: () => Promise<boolean> } }).deps.readKillFlag =
      async () => {
        throw new Error("kv down");
      };
    breakout(t2);
    const r = await t2.brain.pulse();
    expect(r.kill).toBe("UNKNOWN");
    expect(r.entries).toBe(0);
  });

  it("journal is hash-chained and flushed to the real D1 schema", async () => {
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    const rows = t.d1.db.prepare("SELECT * FROM journal ORDER BY seq").all() as never[];
    expect(rows.length).toBeGreaterThan(3);
    expect(verifyChain(rows).ok).toBe(true);
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM decision_contracts").get()).toEqual({ n: 1 });
    expect(
      (t.d1.db.prepare("SELECT origin FROM decision_contracts").get() as { origin: string }).origin,
    ).toBe("RULE");
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM fills").get()).toEqual({ n: 1 });
    expect(() => t.d1.db.exec("UPDATE journal SET kind = 'X'")).toThrow(/append-only/);
  });

  it("keeps rows in the outbox when D1 is down and catches up later", async () => {
    t.d1.fail = true;
    breakout(t);
    await t.brain.pulse();
    expect(t.brain.journal.pending()).toBeGreaterThan(0);
    t.d1.fail = false;
    t.advance(60_000);
    await t.brain.pulse();
    await t.brain.flushJournal();
    await t.brain.flushJournal();
    expect(t.brain.journal.pending()).toBe(0);
    const rows = t.d1.db.prepare("SELECT * FROM journal ORDER BY seq").all() as never[];
    expect(verifyChain(rows).ok).toBe(true);
  });

  it("orphan position at the broker → REDUCE_ONLY and no entries", async () => {
    t.paper.positionsBySymbol.set("ETH/USD", { qty: 0.001, avg: 3000 });
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.entries).toBe(0);
    const a = t.brain.status().accounts.find((x) => x.account === "PAPER");
    expect(a?.mode).toBe("REDUCE_ONLY");
    expect(a?.modeReason).toMatch(/orphan position ETH\/USD/);
  });

  it("an account far larger than doctrine's starting equity stays reduce-only", async () => {
    t.paper.cash = 100_000;
    t.paper.lastEquity = 100_000;
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.entries).toBe(0);
    expect(t.brain.status().accounts.find((a) => a.account === "PAPER")?.modeReason).toMatch(
      /doctrine start \$54/,
    );
  });

  it("first sync skips pre-existing account history instead of alerting on it", async () => {
    t.paper.acts.push({
      id: "old-1",
      activity_type: "FILL",
      transaction_time: new Date(T0 - 3_600_000).toISOString(),
      price: "100",
      qty: "1",
      side: "buy",
      symbol: "AMD",
      order_id: "someone-else",
      net_amount: null,
    });
    await t.brain.pulse();
    expect(t.notifier.sent.filter((m) => m.channel === "alarms")).toHaveLength(0);
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'UNKNOWN_FILL'").get()).toEqual({
      n: 0,
    });
    expect(
      t.d1.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'ACTIVITY_BASELINE'").get(),
    ).toEqual({
      n: 1,
    });
  });

  it("budget at the hard stop blocks entries (fail closed)", async () => {
    t.brain.budget.add("do_rows_written", 95_000, T0);
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.budgetMode).toBe("REDUCE_ONLY");
    expect(r.entries).toBe(0);
  });

  it("an adopted account sizes on the rung for its equity, not R1's looser caps (SAV-ENG-003)", async () => {
    const big = setup({ adoptAccountSize: true });
    big.paper.cash = 10_000; // a $10k paper account: doctrine rung R4 (1.5% per trade, 25% per position)
    await big.brain.pulse();
    expect(big.brain.status().accounts.find((a) => a.account === "PAPER")?.rung).toBe("R4");
  });

  it("a flat account in ORANGE is not frozen forever (SAV-ENG-001)", async () => {
    await t.brain.pulse(); // first sync sets the high-water mark at $54
    // a slow 7% slide (3.5% a day, under the 5% daily-loss trip): ORANGE (6–10%), flat, nothing to recover with
    for (const step of [0.035, 0.035]) {
      t.paper.cash -= 54 * step;
      t.advance(86_400_000);
      await t.brain.pulse();
    }
    expect(t.brain.status().accounts.find((x) => x.account === "PAPER")?.breaker).toBe("ORANGE");
    for (let day = 0; day < 10; day++) {
      t.advance(86_400_000);
      await t.brain.pulse();
    }
    const a = t.brain.status().accounts.find((x) => x.account === "PAPER");
    expect(a?.breaker).toBe("GREEN"); // re-baselined after the paper cooldown, journaled as REBASELINE
    // ten days later a valid breakout must still be able to trade (at reduced size), or the account must have a
    // documented way back that doesn't need a further loss
    breakout(t);
    t.advance(3_600_000); // the baseline strategy runs hourly
    const r = await t.brain.pulse();
    expect(r.contracts + r.entries).toBeGreaterThan(0);
  });

  it("a flatten reply speaks to a customer: no Discord command, no 'operator' (SAV-UX-001)", async () => {
    breakout(t);
    await t.brain.pulse();
    const msg = await t.brain.flatten("PAPER", "you (app)");
    expect(msg).toMatch(/RESUME/);
    expect(msg).not.toMatch(/Discord|operator/i);
  });

  it("RED breaker flattens, locks, and needs a real postmortem to unlock", async () => {
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    // Equity collapses through the RED band (cash drained to simulate a large loss elsewhere).
    t.paper.cash -= 8;
    t.advance(60_000);
    await t.brain.pulse();
    const a = t.brain.status().accounts.find((x) => x.account === "PAPER");
    expect(a?.breaker).toBe("RED");
    expect(a?.locked).toBe(true);
    expect([...t.paper.orders.values()].some((o) => o.client_order_id.includes("-X-"))).toBe(true);
    expect(t.brain.resume("PAPER", "test")).toMatch(/RED-locked/);
    expect(t.brain.unlock("PAPER", "too short", "test")).toMatch(/at least 50/);
    expect(
      t.brain.unlock(
        "PAPER",
        "Sized the baseline too large for a thin weekend market; lowered conviction.",
        "test",
      ),
    ).toMatch(/unlocked/);
  });
});

describe("risk reservations under interleaving (ADR-004)", () => {
  it("concurrent entries never exceed the slot limit", async () => {
    const d = doctrineWith((x) => {
      x.rungs.R1.max_positions = 2;
    });
    const t = setup({ d });
    t.paper.submitDelayMs = 5; // force awaits to interleave
    await t.brain.pulse(); // reconcile
    const base = (symbol: string, id: string): DecisionContract => ({
      contract_id: id,
      created_at: T0,
      schema_version: 1 as const,
      origin: "RULE" as const,
      symbol,
      arena: "CRYPTO" as const,
      strategy_id: "CRYPTO_BREAKOUT_BASELINE_V1",
      thesis_summary: `${symbol} test contract for interleaving reservations.`,
      bull_case_receipts: [{ evidence_id: "x", source_skill: "t", metric: "m", metric_value: 1, as_of: T0 }],
      bear_case_brief: "Test: concurrency guard must hold under interleaving.",
      kill_criteria: ["stop hit"],
      invalidation_criteria: { stop_price: "96", max_hold_hours: 72 },
      entry_plan: { zone_low: "99", zone_high: "101", urgency: "NORMAL" as const, targets: ["112"] },
      clef_probabilities: null,
      win_prob_used: 0.6,
      bear_lethality: 0,
      atr: 2,
      cost_and_fee_drag: {
        entry_fee_bps: 15,
        exit_fee_bps: 25,
        expected_slippage_bps: 10,
        cognitive_cost_usd: 0,
      },
      proposed_conviction: 5,
      models_used: [
        {
          role: "RULE" as const,
          provider: "cortex",
          model: "x",
          family: "deterministic",
          prompt_version: "n/a",
        },
      ],
    });
    const symbols = ["SOL/USD", "ETH/USD", "LINK/USD", "AVAX/USD"];
    const contracts = symbols.map((s, i) => base(s, `0192${i}f4e-7b2a-7c3d-8e4f-5a6b7c8d9e0${i}`));
    for (const s of symbols) t.market.set(s, 100, 100.02);
    for (const k of contracts) t.brain.recordContract(k, T0);
    const results = await Promise.all(
      contracts.map((k) => t.brain.executeEntry("PAPER", k, { bid: 100, ask: 100.02, at: T0 })),
    );
    expect(results.filter(Boolean).length).toBe(2);
    expect([...t.paper.orders.values()].filter((o) => o.side === "buy").length).toBe(2);
  });
});

describe("autonomy policy (ADR-024/025)", () => {
  const enableLive = (d: Doctrine) => {
    const k = d.strategies.find((x) => x.id === "CRYPTO_BREAKOUT_BASELINE_V1");
    if (k) k.accounts = ["PAPER", "LIVE"];
  };

  it("PAPER trades on its own; #court gets an information card with no buttons", async () => {
    const t = setup();
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.entries).toBe(1);
    const court = t.notifier.sent.find((m) => m.channel === "court");
    expect(court?.msg.embeds?.[0]?.title).toContain("SOL/USD");
    expect(court?.msg.components).toBeUndefined();
  });

  it("there is no approve-each-trade stop; Stop 0 is shadow only", async () => {
    const t = setup();
    expect(t.brain.setDial("PAPER", 1, "test", false)).toMatch(/no approve-each-trade mode/);
    expect(t.brain.setDial("PAPER", 0, "test", false)).toMatch(/Stop 0/);
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.contracts).toBe(1);
    expect(r.entries).toBe(0);
    expect(t.paper.orders.size).toBe(0);
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'SHADOW'").get()).toEqual({
      n: 1,
    });
  });

  it("LIVE is dormant by default and trades only after RATIFY at Stop 3", async () => {
    const t = setup({ live: true, d: doctrineWith(enableLive) });
    breakout(t);
    const r1 = await t.brain.pulse();
    expect(r1.entries).toBe(1); // PAPER only
    expect(t.live.orders.size).toBe(0);
    expect(t.brain.setDial("LIVE", 1, "test", true)).toMatch(/no approve-each-trade mode/);
    expect(t.brain.setDial("LIVE", 3, "test", false)).toMatch(/RATIFY/);
    expect(t.brain.setDial("LIVE", 3, "test", true)).toMatch(/Stop 3/);
  });

  it("F-054: LIVE at Stop 0 journals a SHADOW row for the contract and sends nothing to the broker", async () => {
    const t = setup({ live: true, d: doctrineWith(enableLive) });
    breakout(t);
    await t.brain.pulse();
    await t.brain.flushJournal();
    expect(t.live.orders.size).toBe(0);
    expect(
      t.d1.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'SHADOW' AND account = 'LIVE'").get(),
    ).toEqual({ n: 1 });
  });

  it("F-056: PAPER accepts only Stops 0, 2, 4 and LIVE only 0, 3, 4", () => {
    const t = setup({ live: true, d: doctrineWith(enableLive) });
    for (const stop of [1, 3])
      expect(t.brain.setDial("PAPER", stop, "t", true)).toMatch(/must be one of 0, 2, 4/);
    for (const stop of [1, 2])
      expect(t.brain.setDial("LIVE", stop, "t", true)).toMatch(/must be one of 0, 3, 4/);
    expect(t.brain.setDial("PAPER", 4, "t", true)).not.toMatch(/must be one of/);
  });

  // ADR-117: a LIVE account ratified before a risk-changing update holds new entries until the owner ratifies the
  // rules this version ships; a ratification made now covers them and LIVE trades.
  it("ADR-117: LIVE ratified under older risk rules holds entries until it is ratified again", async () => {
    const t = setup({ live: true, d: doctrineWith(enableLive) });
    t.sql.exec("UPDATE accounts SET autonomy_stop = 3 WHERE account = 'LIVE'");
    t.sql.exec(
      "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('live_ratified', ?, 0)",
      JSON.stringify({ stop: 3, by: "op", at: 0 }), // 0.1.9: no rules version
    );
    expect(t.brain.liveRulesAcknowledged()).toBe(false);
    breakout(t);
    await t.brain.pulse();
    expect(t.live.orders.size).toBe(0);
    const held = t.d1.db
      .prepare("SELECT payload_json FROM journal WHERE kind = 'SHADOW' AND account = 'LIVE'")
      .get() as { payload_json: string };
    expect(held.payload_json).toContain("risk rules changed");
    expect(t.paper.orders.size).toBeGreaterThan(0); // PAPER is not affected
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/RATIFY recorded/);
    t.advance(11 * 60_000);
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/Stop 3/);
    expect(t.brain.liveRulesAcknowledged()).toBe(true);
  });

  it("ADR-117: a ratification made on this version lets LIVE trade", async () => {
    const t = setup({ live: true, d: doctrineWith(enableLive) });
    t.brain.setDial("LIVE", 3, "op", true);
    t.advance(11 * 60_000);
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/Stop 3/);
    breakout(t);
    await t.brain.pulse();
    expect([...t.live.orders.values()].some((o) => o.side === "buy")).toBe(true);
  });

  // ADR-119 / RULE-026: a small account that has grown is offered the next size tier after its gate passes, and
  // moves only when the owner ratifies it.
  it("ADR-119: a grown account moves up one size tier only after the gate passes and the owner ratifies", async () => {
    const t = setup({ equity: 300 });
    await t.brain.pulse();
    expect(t.brain.status().accounts.find((a) => a.account === "PAPER")?.rung).toBe("R1");
    let p = t.brain.rungPromotion("PAPER");
    expect(p?.to).toBe("R2");
    expect(p?.eligible).toBe(false);
    expect(t.brain.promoteRung("PAPER", "op", true)).toMatch(/can't move up yet/);
    for (let i = 0; i < 10; i++)
      t.sql.exec(
        "INSERT INTO exits (account, symbol, contract_id, reason, pnl_cents, at) VALUES ('PAPER','SOL/USD',?, 'TARGET', 40, ?)",
        `c${i}`,
        t.now(),
      );
    t.advance(15 * 86_400_000);
    await t.brain.pulse();
    p = t.brain.rungPromotion("PAPER");
    expect(p?.eligible).toBe(true);
    expect(t.brain.promoteRung("PAPER", "op", false)).toMatch(/needs confirm:RATIFY/);
    expect(t.brain.promoteRung("PAPER", "op", true)).toMatch(/moved up to size tier R2/);
    expect(t.brain.status().accounts.find((a) => a.account === "PAPER")?.rung).toBe("R2");
    // the next step (R3) starts its own 14 days
    await t.brain.pulse();
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'RUNG_PROMOTED'").get()).toEqual({
      n: 1,
    });
    expect(t.brain.rungPromotion("PAPER")?.eligible).toBe(false);
  });

  it("boot migrates a retired Stop 1 dial: LIVE → 0, PAPER → 2", () => {
    const t = setup({ live: true });
    t.sql.exec("UPDATE accounts SET autonomy_stop = 1");
    t.brain.init({ test: "again" });
    const stops = Object.fromEntries(
      t.sql
        .exec<{ account: string; autonomy_stop: number }>("SELECT account, autonomy_stop FROM accounts")
        .map((r) => [r.account, r.autonomy_stop]),
    );
    expect(stops).toEqual({ PAPER: 2, LIVE: 0 });
  });

  it("PAPER recovers from RED by itself after the cooldown once flat; LIVE does not", async () => {
    const t = setup({ live: true });
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    t.paper.cash -= 8; // big loss → RED → flatten
    t.live.cash -= 8;
    t.advance(60_000);
    await t.brain.pulse();
    t.advance(60_000);
    await t.brain.pulse(); // exit fills are reconciled; flat now
    const locked = (a: string) => t.brain.status().accounts.find((x) => x.account === a)?.locked;
    expect(locked("PAPER")).toBe(true);
    expect(locked("LIVE")).toBe(true);

    t.advance(doctrine.breakers.paper_auto_unlock_hours * HOUR - 10 * 60_000);
    await t.brain.pulse();
    expect(locked("PAPER")).toBe(true); // F-012: not before the cooldown
    t.advance(10 * 60_000);
    await t.brain.pulse();
    expect(locked("PAPER")).toBe(false);
    expect(t.brain.status().accounts.find((x) => x.account === "PAPER")?.mode).toBe("NORMAL");
    expect(t.notifier.sent.some((m) => m.msg.content?.includes("Automatic PAPER recovery"))).toBe(true);
    expect(locked("LIVE")).toBe(true); // constitution U5: only the operator unlocks LIVE
  });

  it("an orphan block clears itself once the orphan is gone", async () => {
    const t = setup();
    t.paper.positionsBySymbol.set("ETH/USD", { qty: 0.001, avg: 3000 });
    await t.brain.pulse();
    expect(t.brain.status().accounts.find((a) => a.account === "PAPER")?.mode).toBe("REDUCE_ONLY");
    t.paper.positionsBySymbol.delete("ETH/USD"); // operator closed it in Alpaca: value returns as cash
    t.paper.cash += 3;
    t.advance(60_000);
    await t.brain.pulse();
    const a = t.brain.status().accounts.find((x) => x.account === "PAPER");
    expect(a?.mode).toBe("NORMAL");
  });
});

describe("research batch ingest (Phase 2)", () => {
  const batch = (
    over: {
      score?: number;
      posture?: "NEW_ENTRY_ALLOWED" | "REDUCE_ONLY" | "CASH_PRIORITY";
      producedAt?: number;
    } = {},
  ) => ({
    schema_version: 1,
    job: "crypto-regime",
    produced_at: over.producedAt ?? T0,
    run_url: "https://github.com/x-TheFox/Cortex-54/actions/runs/1",
    items: [
      {
        skill_id: "crypto-regime-analyzer",
        version: "cb0f3aadffed6d1089db4b224162c964368baa46",
        as_of: T0,
        inputs_sha256: "a".repeat(64),
        payload: { headline: "NEUTRAL 66.8", composite: { score: over.score ?? 66.8 } },
      },
    ],
    posture: {
      arena: "CRYPTO",
      posture: over.posture ?? "NEW_ENTRY_ALLOWED",
      score: over.score ?? 66.8,
      ceiling: null,
      confidence: null,
      summary: "Mixed conditions.",
    },
  });

  it("stores the batch in D1, updates regime state, and posts a posture card", async () => {
    const t = setup();
    const r = await t.brain.ingestBatch(batch());
    expect(r.ok).toBe(true);
    expect(t.d1.db.prepare("SELECT job, skill_id FROM batch_results").get()).toEqual({
      job: "crypto-regime",
      skill_id: "crypto-regime-analyzer",
    });
    expect(t.brain.status().regimes.find((x) => x.arena === "CRYPTO")?.score).toBeCloseTo(66.8);
    const card = t.notifier.sent.find(
      (m) => m.channel === "briefs" && m.msg.embeds?.[0]?.title?.includes("Crypto regime"),
    );
    expect(card).toBeDefined();
  });

  it("rejects payloads that fail the schema", async () => {
    const t = setup();
    expect((await t.brain.ingestBatch({ ...batch(), job: "rm -rf" })).ok).toBe(false);
    expect((await t.brain.ingestBatch({ ...batch(), items: [] })).ok).toBe(false);
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM batch_results").get()).toEqual({ n: 0 });
  });

  it("a fresh batch below the composite minimum blocks crypto longs even if the BTC proxy is risk-on", async () => {
    const t = setup();
    await t.brain.ingestBatch(batch({ score: 30, posture: "REDUCE_ONLY" }));
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.contracts).toBe(0);
  });

  it("a stale batch falls back to the proxy and raises one staleness alarm", async () => {
    const t = setup();
    await t.brain.ingestBatch(batch({ score: 30, posture: "REDUCE_ONLY", producedAt: T0 - 7 * HOUR }));
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.contracts).toBe(1); // proxy says risk-on; stale batch is ignored
    expect(t.notifier.sent.filter((m) => m.msg.content?.includes("regime batch is"))).toHaveLength(1);
  });

  it("ADR-056: REDUCE_ONLY halves COURT stock entries and caps stock exposure at the coach's ceiling", () => {
    const t = setup();
    t.sql.exec(
      "INSERT INTO regime_state (arena, posture, score, ceiling, payload_json, as_of) VALUES ('EQUITIES', 'REDUCE_ONLY', 44, 0.41, '{}', ?)",
      T0,
    );
    const k = (origin: "COURT" | "RULE", arena = "EQUITIES") =>
      ({ origin, arena }) as unknown as DecisionContract;
    const court = t.brain.equityPostureLimits("PAPER", k("COURT"), 54, T0);
    expect(court.multiplier).toBe(0.5);
    expect(court.roomUsd).toBeCloseTo(0.41 * 54);
    expect(t.brain.equityPostureLimits("PAPER", k("RULE"), 54, T0)).toEqual({
      multiplier: 1,
      roomUsd: Infinity,
    });
    expect(t.brain.equityPostureLimits("PAPER", k("COURT", "CRYPTO"), 54, T0).multiplier).toBe(1);
    t.sql.exec(
      `INSERT INTO positions (account, symbol, arena, contract_id, qty, avg_entry, stop_price, target_price, fee_rt, opened_at, max_hold_until)
       VALUES ('PAPER', 'AAPL', 'EQUITIES', 'c1', '0.07', '320', '300', '360', 0.001, ?, ?)`,
      T0,
      T0 + 72 * HOUR,
    );
    expect(t.brain.equityPostureLimits("PAPER", k("COURT"), 54, T0).reason).toContain("41% ceiling");
  });

  it("does not call a weekday-only equity batch stale over the weekend", async () => {
    const t = setup();
    const fridayClose = Date.UTC(2026, 9, 23, 21, 20); // last equity run before the weekend
    t.sql.exec(
      "INSERT INTO regime_state (arena, posture, score, ceiling, payload_json, as_of) VALUES ('EQUITIES', 'NORMAL', 60, NULL, '{}', ?)",
      fridayClose,
    );
    const equityAlarms = () =>
      t.notifier.sent.filter((m) => m.msg.content?.includes("EQUITIES regime batch")).length;
    t.advance(Date.UTC(2026, 9, 25, 9, 30) - T0); // Sunday morning: 36 wall-clock hours, ~2.7 weekday hours
    await t.brain.pulse();
    expect(equityAlarms()).toBe(0);
    t.advance(Date.UTC(2026, 9, 27, 12, 0) - Date.UTC(2026, 9, 25, 9, 30)); // Tuesday noon with no new batch: ~38.7 weekday hours
    await t.brain.pulse();
    expect(equityAlarms()).toBe(1);
  });
});

describe("news intake (Phase 2)", () => {
  const item = (id: string, minutesAgo: number, symbols = ["BTCUSD"]) => ({
    id,
    createdAt: T0 - minutesAgo * 60_000,
    headline: `Headline ${id}`,
    summary: "s",
    symbols,
    source: "benzinga",
    url: null,
  });

  it("a headline stamped in the future is held back and never blinds the cursor (SAV-ENG-004)", async () => {
    const t = setup();
    await t.brain.pulse();
    // a bad or skewed timestamp ten days ahead…
    t.market.news.push({ ...item("future", 0), createdAt: T0 + 10 * 86_400_000 });
    t.advance(60_000);
    expect((await t.brain.pulse()).newsQueued).toBe(0); // not triaged before its time
    // …must not hide the real headline that arrives a minute later
    t.market.news.push({ ...item("real", 0), createdAt: T0 + 90_000 });
    t.advance(60_000);
    expect((await t.brain.pulse()).newsQueued).toBe(1);
  });

  it("queues new headlines for watched symbols once, and moves the cursor", async () => {
    const t = setup();
    t.market.news.push(item("1", 30), item("2", 10), item("3", 5, ["PLTR"]));
    const r1 = await t.brain.pulse();
    expect(r1.newsQueued).toBe(2); // PLTR isn't watched or held
    t.advance(60_000);
    const r2 = await t.brain.pulse();
    expect(r2.newsQueued).toBe(0);
    t.market.news.push({ ...item("4", 0), createdAt: T0 + 30_000 });
    t.advance(60_000);
    expect((await t.brain.pulse()).newsQueued).toBe(1);
    expect(
      t.sql.exec("SELECT candidate_id FROM triage_queue ORDER BY candidate_id").map((r) => r.candidate_id),
    ).toEqual(["news:1", "news:2", "news:4"]);
  });

  it("a news failure never blocks trading", async () => {
    const t = setup();
    (t.brain as unknown as { deps: { market: { news: () => Promise<never> } } }).deps.market.news =
      async () => {
        throw new Error("news down");
      };
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.entries).toBe(1);
  });
});

/** Fake Clef answering in the real response format; `material` decides per item headline. */
class FakeClef implements ClefApi {
  calls: { model: string; questions: Record<string, ClefQuestion> }[] = [];
  fail: Error | null = null;
  constructor(
    private readonly material: (headline: string) => number,
    private readonly escalate: (headline: string) => number = () => 2.6,
  ) {}
  async run(
    model: "clef-flash" | "clef",
    state: unknown,
    questions: Record<string, ClefQuestion>,
  ): Promise<ClefResult> {
    this.calls.push({ model, questions });
    if (this.fail) throw this.fail;
    const items = (state as { items: { headline: string }[] }).items;
    const answers: ClefResult["answers"] = {};
    for (const id of Object.keys(questions)) {
      const h = items[Number(id.slice(1, id.indexOf(".")))]?.headline ?? "";
      if (id.endsWith(".material")) answers[id] = { type: "noul", noul: this.material(h) };
      if (id.endsWith(".direction"))
        answers[id] = { type: "choice", choice: "up", probabilities: { up: 0.8, down: 0.1, unclear: 0.1 } };
      if (id.endsWith(".escalate")) answers[id] = { type: "score", score: this.escalate(h) };
    }
    return { model, answers, usage: { input_tokens: 1000, output_tokens: 0 } };
  }
}

describe("Tier 1 triage (Phase 3)", () => {
  const news = (id: string) => ({
    id,
    createdAt: T0 - 5 * 60_000,
    headline: `Headline ${id}`,
    summary: "s",
    symbols: ["BTCUSD"],
    source: "benzinga",
    url: null,
  });

  it("promotes material, high-priority items to tier 2, drops the rest, logs and meters", async () => {
    const clef = new FakeClef((h) => (h === "Headline 1" ? 0.9 : 0.3));
    const t = setup({ clef });
    t.market.news.push(news("1"), news("2"), news("3"));
    const r = await t.brain.pulse();
    expect(r.triaged).toBe(3);
    expect(r.promoted).toBe(1);
    expect(clef.calls).toHaveLength(3); // one item per call (ADR-027)
    expect(clef.calls[0]?.model).toBe("clef-flash");
    expect(Object.keys(clef.calls[0]?.questions ?? {})).toHaveLength(3);
    // The promoted item went straight on to Tier 2 in the same pulse, where the Tier 0 crypto gate (no fresh
    // regime batch, proxy not consulted for candidates) rejected it before any Clef 27B call.
    expect(t.sql.exec("SELECT candidate_id FROM triage_queue")).toHaveLength(0);
    expect(
      t.d1.db.prepare("SELECT stage, reason_codes FROM rejections WHERE candidate_id = 'news:1'").get(),
    ).toEqual({ stage: "TIER0", reason_codes: '["crypto regime gate closed (stale)"]' });
    expect(clef.calls.every((c) => c.model === "clef-flash")).toBe(true);
    expect(t.notifier.sent.filter((m) => m.channel === "world_intel")).toHaveLength(1);
    expect(t.d1.db.prepare("SELECT tier, model FROM triage_log").get()).toEqual({
      tier: 1,
      model: "clef-flash",
    });
    expect(t.brain.budget.used("neurons_tier1", T0)).toBeCloseTo((3 * 1000 * 3455) / 1e6, 6);
  });

  it("drops items whose answers are missing (fail closed)", async () => {
    const clef = new FakeClef(() => 0.95);
    clef.run = async (model, _s, questions) => ({
      model,
      answers: { [Object.keys(questions)[0] as string]: { type: "noul", noul: 0.99 } },
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    const t = setup({ clef });
    t.market.news.push(news("1"));
    const r = await t.brain.pulse();
    expect(r.promoted).toBe(0);
    expect(t.sql.exec("SELECT candidate_id FROM triage_queue")).toHaveLength(0);
  });

  it("skips the call when the tier-1 neuron allocation is spent", async () => {
    const clef = new FakeClef(() => 0.9);
    const t = setup({ clef });
    t.brain.budget.add("neurons_tier1", 3000, T0);
    t.market.news.push(news("1"));
    const r = await t.brain.pulse();
    expect(clef.calls).toHaveLength(0);
    expect(r.triaged).toBe(0);
    expect(t.sql.exec("SELECT candidate_id FROM triage_queue")).toHaveLength(1); // waits for tomorrow
  });

  it("a Workers AI quota error stops tier 1 for the day but never blocks trading", async () => {
    const clef = new FakeClef(() => 0.9);
    clef.fail = new Error("4006: you have used up your daily free allocation of 10,000 neurons");
    const t = setup({ clef });
    t.market.news.push(news("1"));
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.entries).toBe(1);
    expect(t.brain.budget.canSpendNeurons("neurons_tier1", 1, T0)).toBe(false);
  });
});

describe("world-intel ingest (GDELT / EDGAR)", () => {
  const worldBatch = (candidates: unknown[]) => ({
    schema_version: 1,
    job: "world-intel",
    produced_at: T0,
    run_url: null,
    items: [
      {
        skill_id: "gdelt-world-pulse",
        version: "gdelt-v1",
        as_of: T0,
        inputs_sha256: "b".repeat(64),
        payload: { candidates },
      },
    ],
    posture: null,
  });
  const cand = (id: string, kind = "gdelt") => ({
    id,
    kind,
    title: `Fed signals ${id}`,
    url: "https://example.com/a",
    symbols: ["SPY"],
    source: "example.com",
    published_at: T0 - 60_000,
    topic: "federal reserve",
  });

  it("queues valid candidates once and ignores malformed ones", async () => {
    const t = setup();
    const r1 = await t.brain.ingestBatch(
      worldBatch([cand("a"), cand("b", "edgar"), { id: "x", kind: "rumor" }]),
    );
    expect(r1).toEqual({ ok: true, message: "queued 2 world-intel candidate(s)" });
    const r2 = await t.brain.ingestBatch(worldBatch([cand("a")]));
    expect(r2.message).toBe("queued 0 world-intel candidate(s)");
    expect(
      t.sql.exec("SELECT candidate_id FROM triage_queue ORDER BY candidate_id").map((x) => x.candidate_id),
    ).toEqual(["edgar:b", "gdelt:a"]);
  });

  it("requires posture for regime jobs and forbids it for world-intel", async () => {
    const t = setup();
    expect((await t.brain.ingestBatch({ ...worldBatch([cand("a")]), job: "crypto-regime" })).ok).toBe(false);
  });
});

/** Clef that answers by question id (item prefixes like "i0." stripped), in the real response format. */
class ScriptedClef implements ClefApi {
  calls: string[] = [];
  constructor(private readonly a: Record<string, ClefAnswer>) {}
  async run(
    model: "clef-flash" | "clef",
    _state: unknown,
    questions: Record<string, ClefQuestion>,
  ): Promise<ClefResult> {
    this.calls.push(model);
    const answers: ClefResult["answers"] = {};
    for (const id of Object.keys(questions)) {
      const a = this.a[id.replace(/^i\d+\./, "")];
      if (a) answers[id] = a;
    }
    return { model, answers, usage: { input_tokens: 800, output_tokens: 0 } };
  }
}

describe("court end-to-end (Phase 3)", () => {
  const answers: Record<string, ClefAnswer> = {
    material: { type: "noul", noul: 0.9 },
    direction: { type: "choice", choice: "up", probabilities: { up: 0.9, down: 0.05, unclear: 0.05 } },
    escalate: { type: "score", score: 2.7 },
    long_favored: { type: "noul", noul: 0.82 },
    regime_alignment: { type: "noul", noul: 0.8 },
    bear_lethality: { type: "noul", noul: 0.3 },
    setup_class: {
      type: "choice",
      choice: "momentum_continuation",
      probabilities: { momentum_continuation: 0.8 },
    },
    structural_quality: { type: "score", score: 3.4 },
    win_prob: { type: "noul", noul: 0.7 },
    regime_fit: { type: "noul", noul: 0.7 },
    suitability: { type: "score", score: 3 },
  };
  const bullJson = JSON.stringify({
    no_trade: false,
    thesis: "Record ETF inflows extend BTC's uptrend; invalid below 126.",
    setup: "momentum_continuation",
    entry_low: 129.5,
    entry_high: 130.5,
    stop: 126,
    targets: [136],
    horizon_hours: 48,
    conviction: 7,
    receipts: ["close", "atr14", "catalyst"],
  });
  const bearJson = JSON.stringify({
    fatal_flaws: ["Price is stretched above EMA20"],
    kill_criteria: ["Daily close below 126"],
    lethality: 0.3,
    brief: "Momentum is extended versus ATR and inflow headlines often mark short-term tops.",
  });
  const rebuttalJson = JSON.stringify({
    rebuttal:
      "Stretch is 1.4 ATR [atr14], normal for record-inflow days; the stop sits under the breakout [close].",
    concessions: ["Extended versus EMA20"],
    still_long: true,
    revised_conviction: 6,
  });
  const panelJson = JSON.stringify({
    stance: "support",
    confidence: 0.6,
    headline: "Reward-to-risk clears the fee hurdle comfortably.",
    points: ["Target is 1.5 ATR away [atr14]"],
  });
  /** Answers by role, read from the system prompt (bull, bear, rebuttal or panel seat). */
  const provider = (text: string, calls: string[]): LlmProvider => ({
    async complete(model, req) {
      calls.push(model);
      const sys = req.system;
      if (sys.includes("5-year-old")) {
        const ids = [...req.user.matchAll(/"id":(\d+)/g)].map((m) => Number(m[1]));
        return {
          text: JSON.stringify({
            summary: "Two robots argued about buying bitcoin and a judge decided.",
            steps: ids.map((id) => ({ id, plain: `step ${id} in plain words` })),
          }),
          inputTokens: 100,
          outputTokens: 50,
        };
      }
      if (sys.includes("OPEN COURT PROTOCOL"))
        return {
          text: req.user.includes("[Quant Analyst")
            ? JSON.stringify({ action: "no_objection" })
            : sys.includes("Quant Analyst")
              ? JSON.stringify({
                  action: "speak",
                  statement: "Checked: reward to risk is 1.5 on the calculator.",
                  stance: "support",
                  confidence: 0.7,
                })
              : JSON.stringify({ action: "no_objection" }),
          inputTokens: 100,
          outputTokens: 20,
        };
      const out = sys.includes("Bull Advocate again")
        ? rebuttalJson
        : sys.includes("expert panel")
          ? panelJson
          : sys.includes("Bear Prosecutor")
            ? bearJson
            : sys.includes("Bull Advocate")
              ? text.includes('"no_trade"')
                ? text // a test's own bull brief
                : bullJson
              : text;
      return { text: out, inputTokens: 100, outputTokens: 50 };
    },
  });
  const cryptoBatch = {
    schema_version: 1,
    job: "crypto-regime",
    produced_at: T0,
    run_url: null,
    items: [
      {
        skill_id: "crypto-regime-analyzer",
        version: "x",
        as_of: T0,
        inputs_sha256: "c".repeat(64),
        payload: {},
      },
    ],
    posture: {
      arena: "CRYPTO",
      posture: "NEW_ENTRY_ALLOWED",
      score: 66,
      ceiling: null,
      confidence: null,
      summary: "ok",
    },
  };
  const btcNews = {
    id: "77",
    createdAt: T0 - 5 * 60_000,
    headline: "Bitcoin ETF inflows hit a record",
    summary: "s",
    symbols: ["BTCUSD"],
    source: "benzinga",
    url: null,
  };

  it("open court (ADR-096): the opening runs in the pulse, the debate in the background, the jury at the next pulse", async () => {
    const calls: string[] = [];
    let now = T0;
    const llm = new LlmRouter(
      { gemini: provider(bullJson, calls), groq: provider(bearJson, calls) },
      doctrine,
      () => now,
    );
    const clef = new ScriptedClef(answers);
    const t = setup({ clef, llm, background: true });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    const r1 = await t.brain.pulse();
    expect(r1.courtContracts).toBe(0); // the floor is open; nothing is decided inside this pulse
    expect(t.brain.hearingList()).toHaveLength(0); // no ruling yet (the fake models may already have rested)
    for (let i = 0; i < 50 && t.brain.hearingsRunning() > 0; i++)
      await new Promise((res) => setTimeout(res, 0));
    expect(t.brain.hearingsRunning()).toBe(0);
    t.advance(60_000);
    now = T0 + 60_000;
    const r2 = await t.brain.pulse();
    expect(r2.courtContracts).toBe(1);
    const kinds = t.d1.db
      .prepare("SELECT kind FROM journal WHERE kind LIKE 'OPEN_COURT%' OR kind = 'SEATS' ORDER BY seq")
      .all() as { kind: string }[];
    expect(kinds.map((k) => k.kind)).toEqual(["SEATS", "OPEN_COURT_START", "OPEN_COURT"]);
    const list = t.brain.hearingList();
    expect(list).toHaveLength(1);
    const rec = t.brain.hearing(list[0]?.sprint_id as string);
    const oc = rec?.session.openCourt;
    expect(oc?.ended).toBe("unanimous");
    expect(oc?.turns.some((x) => x.kind === "statement" && x.title === "Quant Analyst")).toBe(true);
    expect(JSON.stringify(oc)).not.toContain("NO_OBJECTION");
    expect(rec?.session.seats?.map((s) => s.id).slice(0, 8)).toEqual([
      "bull",
      "bear",
      "quant",
      "risk",
      "macro",
      "devil",
      "execution",
      "clerk",
    ]);
    const card = t.notifier.sent.find(
      (m) => m.channel === "court" && m.msg.embeds?.[0]?.title?.startsWith("⚖️ Savant COURT"),
    );
    expect(JSON.stringify(card?.msg)).toContain("Open court");
    // ADR-098: the replay, and its plain-English layer (made once, then kept)
    const steps = replaySteps(rec?.session as never);
    expect(steps[0]?.kind).toBe("case");
    expect(steps.at(-1)?.kind).toBe("verdict");
    expect(steps.some((x) => x.kind === "rest")).toBe(true);
    const e1 = await t.brain.explainHearing(list[0]?.sprint_id as string);
    expect(e1.ok).toBe(true);
    expect(e1.eli5?.steps).toHaveLength(steps.length);
    const n = calls.length;
    expect((await t.brain.explainHearing(list[0]?.sprint_id as string)).eli5?.summary).toMatch(/bitcoin/);
    expect(calls.length).toBe(n); // cached
  });

  it("F-028: Tier 2 stops for the day at its cap (funnel.tier2.max_per_day); Tier 1 still triages", async () => {
    const clef = new ScriptedClef(answers);
    const t = setup({ clef });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    const day = new Date(T0).toISOString().slice(0, 10);
    t.sql.exec(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
      `count:tier2:${day}`,
      String(doctrine.funnel.tier2.max_per_day),
      T0,
    );
    const r = await t.brain.pulse();
    expect(r.promoted).toBe(1);
    expect(r.tier2).toBe(0);
    expect(clef.calls).toEqual(["clef-flash"]);
  });

  it("headline → Tier 1 → Tier 2 → bull/bear/synth → COURT contract → paper order", async () => {
    const calls: string[] = [];
    let now = T0;
    const llm = new LlmRouter(
      { gemini: provider(bullJson, calls), groq: provider(bearJson, calls) },
      doctrine,
      () => now,
    );
    const clef = new ScriptedClef(answers);
    const t = setup({ clef, llm });
    now = T0;
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    const r = await t.brain.pulse();
    expect(r.promoted).toBe(1);
    expect(r.tier2).toBe(1);
    expect(r.courtContracts).toBe(1);
    // bull google, bear openai-oss, rebuttal back to the bull's model, then three panel seats
    expect(calls.slice(0, 3)).toEqual(["gemini-3.5-flash", "openai/gpt-oss-120b", "gemini-3.5-flash"]);
    expect(calls).toHaveLength(6);
    expect(clef.calls).toEqual(["clef-flash", "clef", "clef"]); // tier1, tier2, synth
    const k = t.d1.db
      .prepare("SELECT origin, strategy_id, models_used FROM decision_contracts WHERE origin = 'COURT'")
      .get() as {
      origin: string;
      strategy_id: string;
      models_used: string;
    };
    expect(k.strategy_id).toBe("CRYPTO_CATALYST_COURT_V1");
    expect(JSON.parse(k.models_used).map((m: { family: string }) => m.family)).toEqual([
      "google",
      "openai-oss",
      "cloudflare-clef",
    ]);
    const buy = [...t.paper.orders.values()].find((o) => o.side === "buy" && o.symbol === "BTC/USD");
    expect(buy?.limit_price).toBe("130.000");
    expect(Number(buy?.qty) * (130 - 126)).toBeLessThanOrEqual(54 * 0.025);
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM llm_calls WHERE outcome = 'OK'").get()).toEqual({
      n: 6,
    });
    const card = t.notifier.sent.find(
      (m) => m.channel === "court" && m.msg.embeds?.[0]?.title?.startsWith("⚖️ Savant COURT"),
    );
    const embeds = card?.msg.embeds ?? [];
    const titles = embeds.map((e) => e.title ?? "");
    expect(titles.some((x) => x.startsWith("🐂 Opening statement"))).toBe(true);
    expect(titles.some((x) => x.startsWith("🐻 Cross-examination"))).toBe(true);
    expect(titles.some((x) => x.startsWith("🐂 Rebuttal — the bull stands firm"))).toBe(true);
    expect(titles.some((x) => x.startsWith("🎓 Expert panel — 3 for"))).toBe(true);
    expect(embeds.find((e) => e.title?.startsWith("🐂 Opening"))?.footer?.text).toContain(
      "gemini/gemini-3.5-flash",
    );
    expect(embeds.at(-1)?.title).toBe("🔨 RULING — trade approved");
    expect(embeds.at(-1)?.fields?.at(-1)?.value).toContain("PAPER: entry order placed");
    const chars = JSON.stringify(embeds).length;
    expect(chars).toBeLessThan(8000);
  });

  it("SAV-ENG-005: a stock catalyst that arrives overnight waits for the open instead of dying on a stale quote", async () => {
    const t = setup({ clef: new ScriptedClef(answers) });
    const brain = t.brain as unknown as { triageTier2(): Promise<number> };
    t.sql.exec(
      "INSERT OR REPLACE INTO regime_state (arena, posture, score, ceiling, payload_json, as_of) VALUES ('EQUITIES', 'NEW_ENTRY_ALLOWED', 60, NULL, '{}', ?)",
      t.now(),
    );
    t.market.bars.AAPL = rising(80, 200);
    t.market.set("AAPL", 230, 230.05);
    t.setNow(t.now() + 2 * 3_600_000); // the quote is now two hours old: the market closed
    t.paper.isOpen = false;
    const open = t.now() + 10 * 3_600_000;
    t.paper.nextOpenAt = open;
    t.sql.exec(
      "INSERT INTO triage_queue (candidate_id, tier, symbol, payload_json, enqueued_at) VALUES ('cand-aapl', 2, 'AAPL', ?, ?)",
      JSON.stringify({
        symbols: ["AAPL"],
        headline: "Apple raises guidance",
        tier1: { material: 0.9, direction: "up", escalate: 2.4 },
        createdAt: t.now(),
      }),
      t.now(),
    );
    await brain.triageTier2();
    const rejected = async () => {
      await t.brain.flushJournal();
      return t.d1.db
        .prepare("SELECT reason_codes FROM rejections WHERE candidate_id = 'cand-aapl'")
        .all() as { reason_codes: string }[];
    };
    expect(t.sql.exec("SELECT candidate_id FROM triage_queue WHERE candidate_id = 'cand-aapl'")).toHaveLength(
      1,
    );
    expect(
      t.sql.exec<{ until_at: number }>("SELECT until_at FROM court_waits WHERE candidate_id = 'cand-aapl'")[0]
        ?.until_at,
    ).toBe(open + 5 * 60_000);
    // still closed an hour later: the parked candidate isn't picked up
    t.setNow(t.now() + 3_600_000);
    await brain.triageTier2();
    expect(t.sql.exec("SELECT candidate_id FROM triage_queue WHERE candidate_id = 'cand-aapl'")).toHaveLength(
      1,
    );
    // the open: a fresh quote, and the candidate goes on to Tier 2
    t.setNow(open + 6 * 60_000);
    t.paper.isOpen = true;
    t.paper.nextOpenAt = null;
    t.market.set("AAPL", 231, 231.05);
    await brain.triageTier2();
    expect(
      t.sql.exec("SELECT candidate_id FROM triage_queue WHERE candidate_id = 'cand-aapl' AND tier = 2"),
    ).toHaveLength(0);
    expect((await rejected()).some((r) => r.reason_codes.includes("quote is stale"))).toBe(false);
  });

  it("/court runs a session on demand and posts the card even when declined", async () => {
    const calls: string[] = [];
    const llm = new LlmRouter({ gemini: provider(bullJson, calls) }, doctrine, () => T0); // no bear family
    const t = setup({ clef: new ScriptedClef(answers), llm });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    expect(await t.brain.requestCourt("BTC/USD", "test")).toMatch(/ended without a contract/);
    const card = t.notifier.sent.find((m) => m.channel === "court");
    expect(card?.msg.embeds?.at(-1)?.fields?.at(-1)?.value).toContain("No cross-family bear");
    // ADR-058: an unknown symbol is screened by the scout; with no market data for it, the screen refuses
    expect(await t.brain.requestCourt("PLTR", "test")).toMatch(/PLTR can't be traded: .*only 0 daily bars/);
  });

  it("/roast: the operator's own idea gets the full hearing and never becomes a contract or an order", async () => {
    const calls: string[] = [];
    const llm = new LlmRouter(
      { gemini: provider(bullJson, calls), groq: provider(bearJson, calls) },
      doctrine,
      () => T0,
    );
    const t = setup({ clef: new ScriptedClef(answers), llm });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    expect(await t.brain.requestRoast("BTC/USD", "short", "test")).toMatch(/Give the idea/);
    const msg = await t.brain.requestRoast("BTC/USD", "ETF inflows keep coming, buying the breakout", "test");
    expect(msg).toMatch(/Roast of BTC\/USD/);
    expect(calls.length).toBeGreaterThanOrEqual(3); // bull, bear, rebuttal (+ panel)
    expect([...t.paper.orders.values()]).toHaveLength(0);
    await t.brain.flushJournal();
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM decision_contracts").get()).toEqual({ n: 0 });
    const card = t.notifier.sent.filter((m) => m.channel === "court").at(-1);
    expect(card?.msg.embeds?.at(-1)?.fields?.at(-1)?.value).toMatch(/Roast only — no order/);
    // and /why shows the trail
    expect(t.brain.why("BTC/USD")).toMatch(/ROAST/);
  });

  it("web sessions are not revoked until logout revokes them (regression: every command said 'signed out')", () => {
    const t = setup();
    expect(t.brain.isRevoked("revoked:abc")).toBe(false);
    expect(t.brain.consumeOnce("revoked:abc")).toBe(true);
    expect(t.brain.isRevoked("revoked:abc")).toBe(true);
  });

  it("/why answers from the position, the contract and the journal trail", async () => {
    const t = setup();
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    const w = t.brain.why("SOLUSD");
    expect(w).toMatch(/\*\*SOL\/USD\*\*/);
    expect(w).toMatch(/PAPER holds it: entry/);
    expect(w).toMatch(/why bought: /);
    expect(w).toMatch(/CONTRACT/);
    expect(t.brain.why("ZZZZ")).toMatch(/Nothing on record/);
  });

  it("/book posts a book review with betas and a crash replay", async () => {
    const t = setup();
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    t.market.bars.SPY = rising(30, 400);
    const b = await t.brain.bookReview(true);
    expect(b?.lines[0]?.symbol).toBe("SOL/USD");
    expect(b?.lines[0]?.notionalUsd).toBeGreaterThan(0);
    expect(b?.stressLossUsd).not.toBeUndefined();
    expect(
      t.notifier.sent.some(
        (m) => m.channel === "governor" && m.msg.embeds?.[0]?.title === "📒 Book review — PAPER",
      ),
    ).toBe(true);
    expect(await t.brain.bookReview(false)).toBeNull(); // Thursday: the weekly slot isn't due
  });

  const dossierBatch = (symbol: string, asOf: number) => ({
    schema_version: 1,
    job: "dossier",
    produced_at: asOf,
    run_url: null,
    items: [
      {
        skill_id: "deep-research",
        version: "deep-research@1",
        as_of: asOf,
        inputs_sha256: "d".repeat(64),
        payload: {
          symbol,
          arena: "CRYPTO",
          question: "Tier 2 passed it",
          as_of: asOf,
          summary: "Spot ETF inflows set a record on 2026-10-23; the next FOMC is 2026-11-04.",
          bull_case: "Flows are accelerating.",
          bear_case: "Funding is crowded.",
          catalysts: [{ event: "FOMC decision", date: "2026-11-04", source_url: null }],
          risks: ["A hot CPI print"],
          open_questions: [],
          findings: [
            {
              claim: "Spot bitcoin ETFs took in $1.1B on 2026-10-23, a record",
              source_url: "https://example.com/etf",
              source_title: "ETF flows",
              published: "2026-10-23",
              stance: "BULL",
              verified: true,
            },
          ],
          sources: [
            { url: "https://example.com/etf", title: "ETF flows", published: "2026-10-23", read: true },
          ],
          agent: {
            prompt_version: "deep-research@1",
            models: ["nim/nemotron"],
            steps: 9,
            tool_calls: 14,
            pages_read: 5,
            wall_s: 210,
            tokens: 90000,
            stop_reason: "agent finished",
          },
        },
      },
    ],
    posture: null,
  });

  it("ADR-051: a Tier 2 pass dispatches the research desk; the court waits for the dossier and cites it", async () => {
    const calls: string[] = [];
    const users: string[] = [];
    const base = provider(bullJson, calls);
    const spy: LlmProvider = {
      async complete(model, req, timeoutMs) {
        users.push(req.user);
        return base.complete(model, req, timeoutMs);
      },
    };
    const llm = new LlmRouter({ gemini: spy, groq: spy }, doctrine, () => T0);
    const dispatched: Record<string, string>[] = [];
    const dispatcher: WorkflowDispatcher = {
      async dispatch(_w, inputs) {
        if (inputs.job === "dossier") dispatched.push(inputs);
      },
    };
    const t = setup({ clef: new ScriptedClef(answers), llm, dispatcher });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    const r1 = await t.brain.pulse();
    expect(r1.tier2).toBe(1);
    expect(r1.courtContracts).toBe(0); // held for research
    expect(dispatched).toEqual([expect.objectContaining({ job: "dossier", symbol: "BTC/USD" })]);
    t.advance(60_000);
    expect((await t.brain.pulse()).courtContracts).toBe(0); // still waiting

    const ing = await t.brain.ingestBatch(dossierBatch("BTC/USD", T0 + 120_000));
    expect(ing).toEqual({ ok: true, message: "stored dossier for BTC/USD (1 findings)" });
    expect(
      t.notifier.sent.some((m) => m.msg.embeds?.[0]?.title === "⚡ Research desk (fast) — BTC/USD"),
    ).toBe(true);
    t.advance(60_000);
    const r3 = await t.brain.pulse();
    expect(r3.courtContracts).toBe(1);
    expect(users[0]).toContain("res_1");
    expect(users[0]).toContain("Spot bitcoin ETFs took in $1.1B");
    const card = t.notifier.sent.find((m) => m.msg.embeds?.[0]?.title?.startsWith("⚖️ Savant COURT"));
    const brief = card?.msg.embeds?.[1];
    expect(brief?.title).toBe("📚 Research desk briefing — 1 findings · 🟢 1 · 🔴 0");
    expect(JSON.stringify(brief)).toContain("[example.com](https://example.com/etf)");
    expect(card?.msg.embeds?.[2]?.title).toMatch(/^🐂 Opening statement/);
    expect(card?.msg.embeds?.length).toBeLessThanOrEqual(10);
    expect(dispatched).toHaveLength(1); // the fresh dossier is reused, not re-researched
  });

  it("operator 2026-10-26: a partial fast dossier keeps the court waiting for the deep one, up to deep_wait_minutes", async () => {
    const calls: string[] = [];
    const llm = new LlmRouter(
      { gemini: provider(bullJson, calls), groq: provider(bearJson, calls) },
      doctrine,
      () => T0,
    );
    const t = setup({ clef: new ScriptedClef(answers), llm, dispatcher: { async dispatch() {} } });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    expect((await t.brain.pulse()).courtContracts).toBe(0); // dispatched, waiting
    const fast = dossierBatch("BTC/USD", T0 + 120_000);
    (fast.items[0] as { payload: Record<string, unknown> }).payload.complete = false;
    t.advance(2 * 60_000);
    expect((await t.brain.ingestBatch(fast)).ok).toBe(true);
    t.advance(60_000);
    expect((await t.brain.pulse()).courtContracts).toBe(0); // fast is in, but the deep run is still going
    t.advance((doctrine.funnel.research.deep_wait_minutes - 3) * 60_000 + 30_000);
    expect((await t.brain.pulse()).courtContracts).toBe(1); // deep too slow: convene on the fast one
    expect(doctrine.funnel.research.deep_wait_minutes).toBeLessThan(doctrine.funnel.research.wait_minutes);

    // a complete dossier releases at once
    const t2 = setup({ clef: new ScriptedClef(answers), llm, dispatcher: { async dispatch() {} } });
    await t2.brain.ingestBatch(cryptoBatch);
    t2.market.set("BTC/USD", 130, 130.02);
    t2.market.news.push(btcNews);
    expect((await t2.brain.pulse()).courtContracts).toBe(0);
    t2.advance(60_000);
    await t2.brain.ingestBatch(dossierBatch("BTC/USD", T0 + 60_000));
    t2.advance(60_000);
    expect((await t2.brain.pulse()).courtContracts).toBe(1);
  });

  it("ADR-051: the court convenes without a dossier once the wait expires", async () => {
    const calls: string[] = [];
    const llm = new LlmRouter(
      { gemini: provider(bullJson, calls), groq: provider(bearJson, calls) },
      doctrine,
      () => T0,
    );
    const dispatcher: WorkflowDispatcher = { async dispatch() {} };
    const t = setup({ clef: new ScriptedClef(answers), llm, dispatcher });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    expect((await t.brain.pulse()).courtContracts).toBe(0);
    t.advance((doctrine.funnel.research.wait_minutes + 1) * 60_000);
    expect((await t.brain.pulse()).courtContracts).toBe(1);
  });

  it("ADR-051: /court dispatches research first and a bad dossier is refused", async () => {
    const dispatched: Record<string, string>[] = [];
    const dispatcher: WorkflowDispatcher = {
      async dispatch(_w, inputs) {
        dispatched.push(inputs);
      },
    };
    const llm = new LlmRouter({ gemini: provider(bullJson, []) }, doctrine, () => T0);
    const t = setup({ clef: new ScriptedClef(answers), llm, dispatcher });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    expect(await t.brain.requestCourt("BTC/USD", "test")).toMatch(/Research desk dispatched for BTC\/USD/);
    expect(dispatched.at(-1)).toMatchObject({ job: "dossier", symbol: "BTC/USD" });
    const bad = dossierBatch("PLTR", T0);
    expect((await t.brain.ingestBatch(bad)).ok).toBe(false);
    const junk = dossierBatch("BTC/USD", T0);
    (junk.items[0] as { payload: Record<string, unknown> }).payload.findings = [{ claim: "" }];
    expect((await t.brain.ingestBatch(junk)).ok).toBe(false);
  });

  it("audit W2-06/W2-41/W1-38: provider caps skip a spent provider; bear persona and cost are journaled", async () => {
    const calls: string[] = [];
    const llm = new LlmRouter(
      { gemini: provider(bullJson, calls), groq: provider(bearJson, calls) },
      doctrine,
      () => T0,
    );
    const t = setup({ clef: new ScriptedClef(answers), llm });
    t.sql.exec(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, '900', ?)",
      `llm_calls:groq:${new Date(T0).toISOString().slice(0, 10)}`,
      T0,
    );
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    const r = await t.brain.pulse();
    expect(r.courtContracts).toBe(0); // the only cross-family bear (Groq) is out of calls today
    expect(calls.some((m) => m.includes("gpt-oss"))).toBe(false);

    const u = setup({
      clef: new ScriptedClef(answers),
      llm: new LlmRouter(
        { gemini: provider(bullJson, []), groq: provider(bearJson, []) },
        doctrine,
        () => T0,
      ),
    });
    await u.brain.ingestBatch(cryptoBatch);
    u.market.set("BTC/USD", 130, 130.02);
    u.market.news.push(btcNews);
    expect((await u.brain.pulse()).courtContracts).toBe(1);
    const row = u.d1.db.prepare("SELECT payload_json FROM journal WHERE kind = 'COURT'").get() as {
      payload_json: string;
    };
    const j = JSON.parse(row.payload_json);
    expect(["skeptic", "macro", "quant"]).toContain(j.bear_persona);
    expect(j.cost.llm_calls).toBe(6);
    expect(j.contested).toBe(false);
    expect(j.uncited.bull).toBe(0);
  });

  it("audit W2-05: a slow hearing drops the panel and journals HEARING_DEGRADED", async () => {
    let t!: ReturnType<typeof setup>;
    const slow = (text: string): LlmProvider => ({
      async complete(model, req, timeoutMs) {
        t.advance(60_000); // each call takes a minute
        return provider(text, []).complete(model, req, timeoutMs);
      },
    });
    const llm = new LlmRouter({ gemini: slow(bullJson), groq: slow(bearJson) }, doctrine, () => T0);
    t = setup({ clef: new ScriptedClef(answers), llm });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    await t.brain.pulse();
    const row = t.d1.db.prepare("SELECT payload_json FROM journal WHERE kind = 'HEARING_DEGRADED'").get() as
      | { payload_json: string }
      | undefined;
    expect(JSON.parse(row?.payload_json ?? "{}").dropped).toContain("panel");
  });

  it("no cross-family bear → the candidate is rejected, never traded single-family", async () => {
    const calls: string[] = [];
    const llm = new LlmRouter({ gemini: provider(bullJson, calls) }, doctrine, () => T0);
    const t = setup({ clef: new ScriptedClef(answers), llm });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    const r = await t.brain.pulse();
    expect(r.courtContracts).toBe(0);
    expect(
      t.d1.db.prepare("SELECT stage, reason_codes FROM rejections WHERE candidate_id = 'news:77'").get(),
    ).toEqual({
      stage: "BEAR",
      reason_codes: '["no cross-family bear available"]',
    });
  });

  it("the bull can withdraw after cross-examination, which ends the session without a trade", async () => {
    const calls: string[] = [];
    const quit = JSON.stringify({
      rebuttal: "The bear is right: the move is priced in.",
      concessions: ["Priced in"],
      still_long: false,
      revised_conviction: 2,
    });
    const quitter: LlmProvider = {
      async complete(model, req) {
        calls.push(model);
        if (req.system.includes("Bull Advocate again"))
          return { text: quit, inputTokens: 1, outputTokens: 1 };
        return provider(bullJson, []).complete(model, req, 1000);
      },
    };
    const llm = new LlmRouter({ gemini: quitter, groq: provider(bearJson, calls) }, doctrine, () => T0);
    const t = setup({ clef: new ScriptedClef(answers), llm });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    const r = await t.brain.pulse();
    expect(r.courtContracts).toBe(0);
    expect(calls).toHaveLength(3); // bull, bear, rebuttal — no panel, no judge
    const card = t.notifier.sent.find((m) => m.channel === "court");
    expect(card?.msg.embeds?.some((e) => e.title?.includes("the bull withdraws"))).toBe(true);
  });

  it("a very long debate still fits Discord's 6,000-character message limit", () => {
    const long = "x".repeat(3000);
    const msg = courtSessionCard({
      symbol: "BTC/USD",
      arena: "CRYPTO",
      catalyst: { headline: long, source: "s", url: null, kind: "news" },
      bid: 100,
      atr: 2,
      facts: { eps_surprise_pct: 4.8 },
      kronos: long,
      bull: {
        thesis: long,
        entry_low: 99,
        entry_high: 101,
        stop: 96,
        targets: [106],
        conviction: 7,
        horizon_hours: 48,
        by: "a/b",
      },
      bear: { fatal_flaws: [long, long, long], kill_criteria: [long], lethality: 0.4, by: "c/d" },
      rebuttal: { rebuttal: long, concessions: [long], still_long: true, revised_conviction: 6, by: "a/b" },
      panel: ["quant", "risk", "macro"].map((seat) => ({
        seat,
        title: seat,
        emoji: "•",
        by: "e/f",
        stance: "support" as const,
        confidence: 0.5,
        headline: long,
        points: [long, long, long],
      })),
      synth: { winProb: 0.6, calibrated: 0.55, bearLethality: 0.3, regimeFit: 0.7, suitability100: 60 },
      verdict: long,
      ok: false,
    });
    const e = msg.embeds ?? [];
    const total = e.reduce(
      (n, x) =>
        n +
        (x.title?.length ?? 0) +
        (x.description?.length ?? 0) +
        (x.footer?.text.length ?? 0) +
        (x.fields ?? []).reduce((m, f) => m + f.name.length + f.value.length, 0),
      0,
    );
    expect(total).toBeLessThanOrEqual(6000);
    expect(e.every((x) => (x.fields ?? []).every((f) => f.value.length <= 1024))).toBe(true);
    expect(e).toHaveLength(6);
  });

  it("a bull brief whose numbers don't fit the evidence is rejected by code", async () => {
    const calls: string[] = [];
    const badBull = bullJson.replace('"stop":126', '"stop":129.4'); // closer than 1.2×ATR
    const llm = new LlmRouter(
      { gemini: provider(badBull, calls), groq: provider(bearJson, calls) },
      doctrine,
      () => T0,
    );
    const t = setup({ clef: new ScriptedClef(answers), llm });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews);
    await t.brain.pulse();
    expect(calls).toEqual(["gemini-3.5-flash"]); // bear never called
    const rj = t.d1.db
      .prepare("SELECT stage, reason_codes FROM rejections WHERE candidate_id = 'news:77'")
      .get() as {
      stage: string;
      reason_codes: string;
    };
    expect(rj.stage).toBe("BULL");
    expect(rj.reason_codes).toContain("ATR");
  });
});

describe("intake dedupe + courtroom visibility (regressions)", () => {
  it("a dropped headline is not re-queued by the inclusive news cursor", async () => {
    const clef = new FakeClef(() => 0.1); // drop everything
    const t = setup({ clef });
    t.market.news.push({
      id: "9",
      createdAt: T0 - 60_000,
      headline: "Old news",
      summary: "",
      symbols: ["BTCUSD"],
      source: "b",
      url: null,
    });
    const r1 = await t.brain.pulse();
    expect(r1.newsQueued).toBe(1);
    for (let i = 0; i < 3; i++) {
      t.advance(60_000);
      expect((await t.brain.pulse()).newsQueued).toBe(0);
    }
    expect(clef.calls).toHaveLength(1);
  });
});

describe("governor ingest (Phase 4)", () => {
  const gov = (post: boolean) => ({
    schema_version: 1,
    job: "governor",
    produced_at: T0,
    run_url: null,
    items: [
      {
        skill_id: "rejection-ledger-grader",
        version: "gov-v1",
        as_of: T0,
        inputs_sha256: "b".repeat(64),
        payload: {
          grades: [
            { rejection_id: 1, horizon: "24h", graded_at: T0, outcome_r: 1.5, hit: "TARGET" },
            { rejection_id: 1, horizon: "bogus", graded_at: T0, outcome_r: 0, hit: "TARGET" },
            { rejection_id: 999, horizon: "24h", graded_at: T0, outcome_r: 0, hit: "NEITHER" },
          ],
          postmortems: [
            {
              contract_id: "k1",
              account: "PAPER",
              classification: "GOOD_PROCESS_BAD_LUCK",
              realized_r: -1,
              notes: "stop",
            },
          ],
          card: { title: "Governor report", sections: [{ name: "Trades", value: "none" }], post },
        },
      },
    ],
    posture: null,
  });

  it("stores valid grades and postmortems once, skips invalid rows, and posts the card only when asked", async () => {
    const t = setup();
    t.d1.db
      .prepare(
        "INSERT INTO rejections (id, ts, candidate_id, symbol, arena, stage, reason_codes, hypothetical) VALUES (1, 0, 'c', 'BTC/USD', 'CRYPTO', 'VALIDATOR', '[]', '{}')",
      )
      .run();
    const r = await t.brain.ingestBatch(gov(false));
    expect(r.ok).toBe(true);
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM rejection_grades").get()).toEqual({ n: 1 });
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM postmortems").get()).toEqual({ n: 1 });
    expect(t.notifier.sent.some((m) => m.channel === "governor")).toBe(false);
    await t.brain.ingestBatch(gov(true));
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM rejection_grades").get()).toEqual({ n: 1 });
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM postmortems").get()).toEqual({ n: 1 });
    expect(t.notifier.sent.filter((m) => m.channel === "governor")).toHaveLength(1);
  });
});

describe("heartbeat stats", () => {
  it("DAY_ROLL reports the previous day's pulses and worst gap", async () => {
    const t = setup();
    await t.brain.pulse();
    t.advance(300_000);
    await t.brain.pulse();
    t.advance(86_400_000);
    await t.brain.pulse();
    const rolls = (
      t.d1.db.prepare("SELECT payload_json FROM journal WHERE kind = 'DAY_ROLL' ORDER BY seq").all() as {
        payload_json: string;
      }[]
    ).map((r) => JSON.parse(r.payload_json));
    expect(rolls).toHaveLength(2);
    expect(rolls[0].pulses).toBeNull();
    expect(rolls[1].pulses).toBe(2);
    expect(rolls[1].max_gap_s).toBe(300);
    expect(rolls[1].equity_cents.PAPER).toBe(5400);
  });
});

describe("options shadow lab ingest (Phase 5)", () => {
  const leg = { symbol: "SPY261204P00700000", side: "short", kind: "put", strike: 700, expiry: "2026-12-04" };
  const ev = (over: Record<string, unknown> = {}) => ({
    trade_id: "OPTIONS_BULL_PUT_SPREAD_V1|SPY|x|2026-10-22",
    kind: "OPEN",
    ts: T0,
    strategy: "OPTIONS_BULL_PUT_SPREAD_V1",
    structure: "vertical_credit",
    underlying: "SPY",
    legs: [leg, { ...leg, symbol: "SPY261204P00692000", side: "long", strike: 692 }],
    cash: 1.5,
    max_loss_cents: 65020,
    max_profit_cents: 14980,
    fees_cents: 20,
    pnl_cents: null,
    r: null,
    reason: null,
    sizer_permits_live: false,
    detail: { dte: 43 },
    ...over,
  });
  const lab = (events: unknown[]) => ({
    schema_version: 1,
    job: "options-lab",
    produced_at: T0,
    run_url: null,
    items: [
      {
        skill_id: "spread-structurer",
        version: "lab-v1",
        as_of: T0,
        inputs_sha256: "c".repeat(64),
        payload: { events, card: { title: "🧪 Options shadow lab", sections: [], post: true } },
      },
    ],
    posture: null,
  });

  it("stores valid virtual events once and rejects disallowed structures or unknown strategies", async () => {
    const t = setup();
    const r = await t.brain.ingestBatch(
      lab([
        ev(),
        ev({ structure: "naked_put" }),
        ev({ strategy: "OPTIONS_MADE_UP_V1" }),
        ev({ strategy: "OPTIONS_PMCC_V1" }), // structure mismatch with the doctrine (diagonal)
      ]),
    );
    expect(r.message).toContain('"open":1');
    expect(r.message).toContain('"rejected":3');
    await t.brain.ingestBatch(lab([ev()]));
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM options_shadow").get()).toEqual({ n: 1 });
    expect(t.notifier.sent.filter((m) => m.channel === "governor")).toHaveLength(1);
    // a virtual trade never becomes a broker order
    expect(t.paper.orders.size).toBe(0);
  });
});

describe("batch dispatcher (ADR-032)", () => {
  it("dispatches a due job once per slot, journals it, and alerts once on failure without blocking the pulse", async () => {
    const calls: string[] = [];
    let fail = false;
    const dispatcher: WorkflowDispatcher = {
      async dispatch(workflow, inputs) {
        if (fail) throw new Error("HTTP 401");
        calls.push(`${workflow}:${JSON.stringify(inputs)}`);
      },
    };
    const t = setup({ dispatcher });
    t.advance(17 * 60_000 + 30_000); // T0 is 12:00 UTC → 12:17:30, just after the hourly world slot
    await t.brain.pulse();
    await t.brain.pulse();
    expect(calls.filter((c) => c.includes('"job":"world"'))).toHaveLength(1);
    const kinds = (
      t.d1.db.prepare("SELECT payload_json FROM journal WHERE kind = 'DISPATCH'").all() as {
        payload_json: string;
      }[]
    ).map((r) => JSON.parse(r.payload_json).job);
    expect(kinds).toContain("world");
    fail = true;
    t.advance(3_600_000);
    const r = await t.brain.pulse();
    expect(r.kill).toBeDefined();
    expect(
      t.notifier.sent.filter((m) => m.msg.content?.includes("batch dispatch failed")).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("audit W1-07: a dispatched job whose batch never arrives is reported once", async () => {
    const dispatcher: WorkflowDispatcher = { async dispatch() {} };
    const t = setup({ dispatcher });
    t.advance(37 * 60_000 + 30_000); // 12:37:30 → the Kronos slot
    await t.brain.pulse();
    t.advance(95 * 60_000);
    await t.brain.pulse();
    t.advance(5 * 60_000);
    await t.brain.pulse();
    const stale = t.notifier.sent.filter((m) => m.msg.content?.includes("research job `kronos`"));
    expect(stale).toHaveLength(1);
    // every warm-up job (audit AGT-01) is watched the same way; kronos is reported exactly once
    expect(
      t.d1.db
        .prepare(
          "SELECT COUNT(*) AS n FROM journal WHERE kind = 'DISPATCH_STALE' AND payload_json LIKE '%kronos%'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  it("audit W1-08: main's doctrine differing from the running one for > 2 h raises DEPLOY LAGGING", async () => {
    const t = setup();
    t.brain.init({ test: true, doctrine_sha256: "a".repeat(64) });
    const batch = (sha: string) => ({
      schema_version: 1,
      job: "world-intel",
      produced_at: T0,
      run_url: null,
      items: [{ skill_id: "x", version: "1", as_of: T0, inputs_sha256: "c".repeat(64), payload: {} }],
      posture: null,
      doctrine_sha256: sha,
    });
    await t.brain.ingestBatch(batch("b".repeat(64)));
    t.advance(3 * HOUR);
    await t.brain.ingestBatch({ ...batch("b".repeat(64)), produced_at: T0 + 3 * HOUR });
    expect(t.notifier.sent.some((m) => m.msg.content?.includes("DEPLOY LAGGING"))).toBe(true);
  });
});

describe("memory: scar tissue, reputation, beliefs (ADR-033)", () => {
  it("a merged hard-filter scar vetoes a matching entry before any order", async () => {
    const scar = ScarTissueSchema.parse({
      version: 1,
      rules: [
        {
          id: "SCAR-001",
          kind: "hard_filter",
          rule: "No SOL/USD baseline breakouts (three stops in a row).",
          expression: { all: [{ field: "symbol", op: "==", value: "SOL/USD" }], action: "reject" },
          evidence: ["k1", "k2", "k3"],
          added: "2026-10-22",
        },
      ],
    });
    const t = setup({ scar });
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.entries).toBe(0);
    expect(t.paper.orders.size).toBe(0);
    const rej = t.d1.db.prepare("SELECT stage, reason_codes FROM rejections").all() as {
      stage: string;
      reason_codes: string;
    }[];
    expect(rej.some((x) => x.stage === "SCAR" && x.reason_codes.includes("SCAR-001"))).toBe(true);
  });

  it("entries journal their facts; reputation and beliefs arrive from the Governor", async () => {
    const t = setup();
    breakout(t);
    await t.brain.pulse();
    const facts = t.d1.db.prepare("SELECT payload_json FROM journal WHERE kind = 'ENTRY_FACTS'").get() as {
      payload_json: string;
    };
    expect(JSON.parse(facts.payload_json)).toMatchObject({
      facts: { symbol: "SOL/USD", strategy_id: "CRYPTO_BREAKOUT_BASELINE_V1" },
      reputation_weight: 1,
    });
    const item = (payload: Record<string, unknown>) => ({
      schema_version: 1,
      job: "governor",
      produced_at: T0,
      run_url: null,
      items: [
        {
          skill_id: "source-reputation",
          version: "gov-v1",
          as_of: T0,
          inputs_sha256: "d".repeat(64),
          payload,
        },
      ],
      posture: null,
    });
    await t.brain.ingestBatch(
      item({
        reputation: [
          { source: "news:benzinga", signals: 25, brier_30d: null, expectancy_r_30d: 0.4, weight: 1.1 },
          { source: "filing", signals: 5, brier_30d: null, expectancy_r_30d: -1, weight: 0.6 },
        ],
        beliefs: [
          {
            belief_id: "sym:SOL/USD",
            subject: "SOL/USD",
            tags: ["CRYPTO"],
            statement: "SOL/USD: 4 closed trades, E[R] +0.60 over 30 days.",
            c0: 0.5,
            half_life_days: 60,
            validated_at: T0,
            validations: 1,
            status: "ACTIVE",
            evidence: ["k1"],
          },
        ],
      }),
    );
    expect(t.brain.reputationWeight("news:benzinga")).toBe(1.1);
    expect(t.brain.reputationWeight("filing")).toBe(1); // below min_signals_before_adjusting
    expect(t.brain.reputationWeight(null)).toBe(1);
    expect(t.sql.exec("SELECT belief_id FROM beliefs")).toHaveLength(1);
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM beliefs").get()).toEqual({ n: 1 });
  });
});

describe("cockpit (Phase 6)", () => {
  it("samples equity hourly and charts it on the HUD", async () => {
    const t = setup();
    await t.brain.pulse();
    t.advance(3_600_000);
    await t.brain.pulse();
    const s = t.brain.status();
    expect(s.equity.PAPER?.length).toBe(2);
    expect(equityChartUrl(s.equity.PAPER)).toMatch(/^https:\/\/quickchart\.io\/chart\?/);
    expect(equityChartUrl([[1, 2]])).toBeNull();
  });

  it("streams notable journal events to #agent-terminal once per pulse", async () => {
    const t = setup();
    breakout(t);
    await t.brain.pulse();
    const term = t.notifier.sent.filter((m) => m.channel === "terminal");
    expect(term).toHaveLength(1);
    expect(term[0]?.msg.content).toContain("ENTRY_FACTS");
    expect(
      terminalLine({ ts: 0, account: "SYSTEM", kind: "PULSE", refId: null, payloadJson: "{}" }),
    ).toBeNull();
  });

  it("login nonces are single use", () => {
    const t = setup();
    expect(t.brain.consumeOnce("login:n1")).toBe(true);
    expect(t.brain.consumeOnce("login:n1")).toBe(false);
  });
});

describe("entry guards (ADR-035)", () => {
  const eq = (symbol: string, id: string): DecisionContract => ({
    contract_id: id,
    created_at: T0,
    schema_version: 1 as const,
    origin: "RULE" as const,
    symbol,
    arena: "EQUITIES" as const,
    strategy_id: "EQUITY_CATALYST_COURT_V1",
    thesis_summary: `${symbol} test contract for the earnings blackout guard.`,
    bull_case_receipts: [{ evidence_id: "x", source_skill: "t", metric: "m", metric_value: 1, as_of: T0 }],
    bear_case_brief: "Test: earnings within 72 hours must block the entry.",
    kill_criteria: ["stop hit"],
    invalidation_criteria: { stop_price: "96", max_hold_hours: 72 },
    entry_plan: { zone_low: "99", zone_high: "101", urgency: "NORMAL" as const, targets: ["112"] },
    clef_probabilities: null,
    win_prob_used: 0.6,
    bear_lethality: 0,
    atr: 2,
    cost_and_fee_drag: { entry_fee_bps: 0, exit_fee_bps: 1, expected_slippage_bps: 5, cognitive_cost_usd: 0 },
    proposed_conviction: 5,
    models_used: [
      {
        role: "RULE" as const,
        provider: "cortex",
        model: "x",
        family: "deterministic",
        prompt_version: "n/a",
      },
    ],
  });
  const reasons = (t: ReturnType<typeof setup>) =>
    (t.d1.db.prepare("SELECT reason_codes FROM rejections").all() as { reason_codes: string }[])
      .map((r) => r.reason_codes)
      .join(" ");

  it("blocks equity entries when the calendar is stale, and inside the earnings window", async () => {
    const t = setup();
    await t.brain.pulse();
    t.market.set("AAPL", 100, 100.02);
    const k = eq("AAPL", "01930f4e-7b2a-7c3d-8e4f-5a6b7c8d9e01");
    t.brain.recordContract(k, T0);
    expect(await t.brain.executeEntry("PAPER", k, { bid: 100, ask: 100.02, at: T0 })).toBe(false);
    await t.brain.flushJournal();
    expect(reasons(t)).toContain("earnings calendar stale");
    const tomorrow = new Date(T0 + 86_400_000).toISOString().slice(0, 10);
    const r = await t.brain.ingestBatch({
      schema_version: 1,
      job: "equity-posture",
      produced_at: T0,
      run_url: null,
      items: [
        {
          skill_id: "earnings-calendar",
          version: "fmp",
          as_of: T0,
          inputs_sha256: "e".repeat(64),
          payload: { events: [{ symbol: "AAPL", date: tomorrow }] },
        },
      ],
      posture: {
        arena: "EQUITIES",
        posture: "NEW_ENTRY_ALLOWED",
        score: 60,
        ceiling: 0.6,
        confidence: null,
        summary: "ok",
      },
    });
    expect(r.ok).toBe(true);
    const k2 = eq("AAPL", "01930f4e-7b2a-7c3d-8e4f-5a6b7c8d9e02");
    t.brain.recordContract(k2, T0);
    expect(await t.brain.executeEntry("PAPER", k2, { bid: 100, ask: 100.02, at: T0 })).toBe(false);
    await t.brain.flushJournal();
    expect(reasons(t)).toContain(`earnings on ${tomorrow}`);
  });
});

describe("setup screeners (ADR-035)", () => {
  const batch = (producedAt: number, score = 74) => ({
    schema_version: 1,
    job: "screeners",
    produced_at: producedAt,
    run_url: null,
    items: [
      {
        skill_id: "setup-screeners",
        version: "x",
        as_of: producedAt,
        inputs_sha256: "f".repeat(64),
        payload: {
          candidates: [
            {
              id: "stockbee-momentum-burst-screener:SOL/USD:2026-10-21",
              screener: "stockbee-momentum-burst-screener",
              symbol: "SOL/USD",
              bar_date: "2026-10-21",
              score,
              state: "ACTIONABLE_DAY1",
              headline: "SOL/USD: momentum burst setup",
              entry_reference: 100,
              stop_reference: 95,
              as_of: producedAt,
            },
          ],
        },
      },
    ],
    posture: null,
  });

  it("queues hits straight to Tier 2 once, keyed for reputation by screener", async () => {
    const t = setup();
    expect((await t.brain.ingestBatch(batch(T0))).message).toContain("queued 1");
    expect((await t.brain.ingestBatch(batch(T0))).message).toContain("queued 0");
    const row = t.sql.exec<{ tier: number; payload_json: string }>(
      "SELECT tier, payload_json FROM triage_queue",
    )[0];
    expect(row?.tier).toBe(2);
    expect(JSON.parse(row?.payload_json ?? "{}").kind).toBe("screener:momentum-burst");
  });

  it("refuses stale batches", async () => {
    const t = setup();
    t.advance(31 * 3_600_000);
    expect((await t.brain.ingestBatch(batch(T0))).ok).toBe(false);
  });
});

describe("fresh start (ADR-038)", () => {
  it("refuses while the broker holds a position, then resets a flat account", async () => {
    const t = setup();
    await t.brain.pulse();
    t.paper.positionsBySymbol.set("ETH/USD", { qty: 0.001, avg: 3000 });
    const refused = await t.brain.resetAccount("PAPER", "test");
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("not flat");
    t.paper.positionsBySymbol.delete("ETH/USD");
    t.sql.exec("UPDATE accounts SET hwm_cents = 9999, breaker = 'YELLOW' WHERE account = 'PAPER'");
    const r = await t.brain.resetAccount("PAPER", "test");
    expect(r.ok).toBe(true);
    const row = t.sql.exec<{ hwm_cents: number | null; breaker: string }>(
      "SELECT hwm_cents, breaker FROM accounts WHERE account = 'PAPER'",
    )[0];
    expect(row?.hwm_cents).toBeNull();
    expect(row?.breaker).toBe("GREEN");
    expect(t.sql.exec("SELECT * FROM cursors WHERE name = 'activities:PAPER'")).toHaveLength(0);
    expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'RESET'").get()).toEqual({ n: 1 });
    expect(
      t.notifier.sent.some(
        (m) => m.channel === "alarms" && m.msg.content?.includes("reset to a fresh start"),
      ),
    ).toBe(true);
    // the next pulse re-baselines the activity cursor and works normally
    const p = await t.brain.pulse();
    expect(p.accounts.PAPER?.ok).toBe(true);
  });
});

describe("exception lane (ADR-039)", () => {
  const news = (id: string) => ({
    id,
    createdAt: T0 - 5 * 60_000,
    headline: `Headline ${id}`,
    summary: "s",
    symbols: ["BTCUSD"],
    source: "benzinga",
    url: null,
  });
  const cryptoBatch = (score: number) => ({
    schema_version: 1,
    job: "crypto-regime",
    produced_at: T0,
    run_url: null,
    items: [
      {
        skill_id: "crypto-regime-analyzer",
        version: "x",
        as_of: T0,
        inputs_sha256: "a".repeat(64),
        payload: { composite: { score } },
      },
    ],
    posture: {
      arena: "CRYPTO",
      posture: "REDUCE_ONLY",
      score,
      ceiling: null,
      confidence: null,
      summary: "weak",
    },
  });
  const stage = (t: ReturnType<typeof setup>, id: string) =>
    t.d1.db
      .prepare("SELECT stage, reason_codes, hypothetical FROM rejections WHERE candidate_id = ?")
      .get(id) as { stage: string; reason_codes: string; hypothetical: string } | undefined;

  it("lets an exceptional catalyst through a closed crypto gate to Tier 2; ordinary ones are refused but gradeable", async () => {
    const clef = new FakeClef(
      (h) => (h === "Headline 1" ? 0.92 : 0.6),
      (h) => (h === "Headline 1" ? 2.6 : 1.4),
    );
    const t = setup({ clef });
    t.market.set("BTC/USD", 100, 100.02);
    expect((await t.brain.ingestBatch(cryptoBatch(30))).ok).toBe(true);
    t.market.news.push(news("1"));
    await t.brain.pulse();
    await t.brain.flushJournal();
    // exceptional: not refused at Tier 0, went on to Clef 27B (this Tier 1 fake can't answer Tier 2 itself)
    expect(clef.calls.some((c) => c.model === "clef")).toBe(true);
    expect(stage(t, "news:1")?.stage).not.toBe("TIER0");
    // ordinary (promoted by Tier 1 but not exceptional): refused at Tier 0 with a gradeable bid/ATR hypothetical
    const u = setup({
      clef: new FakeClef(
        () => 0.6,
        () => 1.4,
      ),
    });
    u.market.set("BTC/USD", 100, 100.02);
    await u.brain.ingestBatch(cryptoBatch(30));
    u.market.news.push(news("2"));
    await u.brain.pulse();
    await u.brain.flushJournal();
    const r2 = stage(u, "news:2");
    expect(r2?.stage).toBe("TIER0");
    expect(r2?.reason_codes).toContain("crypto regime gate closed (score 30)");
    expect(JSON.parse(r2?.hypothetical ?? "{}")).toMatchObject({ bid: 100, gate: true });
  });

  it("never opens below the crypto floor or on stale data", async () => {
    const clef = new FakeClef(
      () => 0.95,
      () => 2.9,
    );
    const t = setup({ clef });
    t.market.set("BTC/USD", 100, 100.02);
    await t.brain.ingestBatch(cryptoBatch(20));
    t.market.news.push(news("1"));
    await t.brain.pulse();
    await t.brain.flushJournal();
    expect(stage(t, "news:1")?.reason_codes).toContain("score 20");
    const t2 = setup({
      clef: new FakeClef(
        () => 0.95,
        () => 2.9,
      ),
    });
    t2.market.set("BTC/USD", 100, 100.02);
    t2.market.news.push(news("9"));
    await t2.brain.pulse();
    await t2.brain.flushJournal();
    expect(stage(t2, "news:9")?.reason_codes).toContain("stale");
  });
});

describe("Falling-market strategies (ADR-040)", () => {
  const slide = (n: number, from: number, to: number): Bar[] =>
    Array.from({ length: n }, (_, i) => {
      const c = from + ((to - from) * i) / (n - 1);
      return { t: T0 - (n - i) * 86_400_000, o: c, h: c + 1, l: c - 1, c, v: 1 };
    });

  it("oversold bounce (LAB) → RULE contract → passive buy, even with the risk-on gate closed", async () => {
    const t = setup({ d: labDoctrine(doctrine) }); // ADR-046: LAB-only since the backtest
    t.market.bars["BTC/USD"] = slide(30, 130, 100); // BTC under its EMA: breakout baseline stays off
    t.market.bars["ETH/USD"] = slide(25, 130, 100);
    t.market.set("ETH/USD", 102, 102.02); // back above yesterday's high (101)
    const r = await t.brain.pulse();
    expect(r.contracts).toBe(1);
    expect(r.entries).toBe(1);
    const k = t.d1.db.prepare("SELECT strategy_id, symbol FROM decision_contracts").get();
    expect(k).toEqual({ strategy_id: "CRYPTO_OVERSOLD_BOUNCE_V1", symbol: "ETH/USD" });
    const entry = [...t.paper.orders.values()][0];
    expect(entry?.side).toBe("buy");
    expect(Number(entry?.qty) * 102).toBeLessThanOrEqual(54 * 0.35);
    // once per symbol per day, hourly cadence
    t.advance(2 * HOUR);
    expect((await t.brain.pulse()).contracts).toBe(0);
  });

  it("inverse ETF breakout (LAB) buys only in a bearish equity posture, during the session", async () => {
    const t = setup({ d: labDoctrine(doctrine) }); // ADR-046: LAB-only since the backtest
    t.market.bars.SH = slide(30, 36, 40);
    t.market.set("SH", 41.6, 41.61);
    t.sql.exec(
      "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('earnings_as_of', ?, ?)",
      String(T0),
      T0,
    );
    const posture = (p: string, at: number) =>
      t.sql.exec(
        "INSERT OR REPLACE INTO regime_state (arena, posture, score, ceiling, payload_json, as_of) VALUES ('EQUITIES', ?, NULL, NULL, '{}', ?)",
        p,
        at,
      );
    posture("NEW_ENTRY_ALLOWED", T0);
    expect((await t.brain.pulse()).contracts).toBe(0); // bullish market: no hedge
    t.advance(2 * HOUR);
    posture("REDUCE_ONLY", T0 + 2 * HOUR);
    t.paper.isOpen = false;
    expect((await t.brain.pulse()).contracts).toBe(0); // market closed: the hourly slot is not spent
    t.paper.isOpen = true;
    const r = await t.brain.pulse();
    expect(r.contracts).toBe(1);
    expect(r.entries).toBe(1);
    const k = t.d1.db.prepare("SELECT strategy_id, symbol FROM decision_contracts").get();
    expect(k).toEqual({ strategy_id: "EQUITY_INVERSE_BREAKOUT_V1", symbol: "SH" });
  });
});

describe("Kronos forecasts (ADR-041)", () => {
  const kronosBatch = (forecasts: Record<string, unknown>[], producedAt = T0) => ({
    schema_version: 1,
    job: "kronos",
    produced_at: producedAt,
    run_url: null,
    items: [
      {
        skill_id: "kronos-forecast",
        version: "67b630e67f6a18c9e9be918d9b4337c960db1e9a",
        as_of: producedAt,
        inputs_sha256: "b".repeat(64),
        payload: { model: "NeoQuasar/Kronos-base", horizon_hours: 48, paths: 24, forecasts },
      },
    ],
    posture: null,
  });
  const fc = (symbol: string, last: number, over: Record<string, number> = {}) => ({
    symbol,
    last,
    atr: 2,
    paths: 24,
    p_up: 0.7,
    p_win: 0.7,
    p_target_first: 0.25,
    p_stop_first: 0.05,
    exp_ret: 0.012,
    ...over,
  });

  it("never opens a trade from Kronos alone (operator: court context only)", async () => {
    const t = setup();
    t.market.bars["ETH/USD"] = flat(30, 100);
    t.market.set("ETH/USD", 100, 100.02);
    expect((await t.brain.ingestBatch(kronosBatch([fc("ETH/USD", 100, { p_win: 0.95 })]))).ok).toBe(true);
    const pulse = await t.brain.pulse();
    expect(pulse.contracts).toBe(0);
    expect(t.paper.orders.size).toBe(0);
  });

  it("hands the court a labelled LOW-confidence forecast", () => {
    const e = buildEvidence({
      symbol: "BTC/USD",
      arena: "CRYPTO",
      bars: flat(30, 100),
      bid: 100,
      ask: 100.02,
      now: T0,
      regime: {},
      world: null,
      catalyst: {
        candidateId: "c",
        kind: "news",
        headline: "h",
        source: "s",
        url: null,
        ageMinutes: 1,
        tier1: null,
      },
      held: [],
      forecast: {
        model: "NeoQuasar/Kronos-base",
        horizon_hours: 48,
        age_minutes: 30,
        p_up: 0.7,
        p_win: 0.66,
        p_target_first: 0.1,
        p_stop_first: 0.05,
        exp_ret: 0.01,
      },
    });
    expect(e?.forecast?.confidence).toBe("LOW");
    expect(e?.forecast?.about).toMatch(/never as a reason to trade/);
    expect(e?.forecast?.view).toMatch(/leans up: 70%/);
    expect(e?.receipts.some((r) => r.evidence_id === "kronos")).toBe(true);
  });

  it("serves the panel's forecast view: Kronos fan beside the robot's own plan (ADR-047)", async () => {
    const t = setup();
    const fan = { p10: [98, 97], p50: [100.5, 101], p90: [103, 105] };
    await t.brain.ingestBatch(kronosBatch([{ ...fc("BTC/USD", 100), hist: [99, 100], fan }]));
    const v = t.brain.forecastView("BTC/USD", T0);
    expect(v.symbols).toEqual(["BTC/USD"]);
    expect(v.kronos?.fan).toEqual(fan);
    expect(v.kronos?.confidence).toBe("LOW");
    expect(v.robot.position).toBeNull();
    expect(t.brain.forecastView("ETH/USD", T0).kronos).toBeNull();
    expect(t.brain.forecastView("BTC/USD", T0 + 6 * HOUR).kronos?.stale).toBe(true);
  });

  it("rejects stale or malformed batches and feeds fresh forecasts to the court evidence", async () => {
    const t = setup();
    expect((await t.brain.ingestBatch(kronosBatch([fc("BTC/USD", 100)], T0 - 6 * HOUR))).ok).toBe(false);
    expect((await t.brain.ingestBatch(kronosBatch([{ symbol: "BTC/USD" }]))).ok).toBe(false);
    expect((await t.brain.ingestBatch(kronosBatch([fc("BTC/USD", 100)]))).ok).toBe(true);
    expect(t.brain.kronosFor("BTC/USD", T0)?.p_win).toBe(0.7);
    expect(t.brain.kronosFor("BTC/USD", T0 + 6 * HOUR)).toBeNull();
  });
});

describe("Clairic in the funnel (ADR-043)", () => {
  it("extracts each candidate once, caches it, and fails soft", async () => {
    let calls = 0;
    const clairic: ClairicApi = {
      async run() {
        calls++;
        return {
          answers: { eps_surprise_pct: { value: 4.8, confidence: 0.95 } },
          usage: { input_tokens: 500 },
        };
      },
    };
    const t = setup({ clairic });
    const b = t.brain as unknown as {
      catalystFacts(id: string, text: string, at: number, now: number): Promise<{ values: object } | null>;
    };
    const text =
      "NVIDIA beat EPS estimates by 4.8% and raised guidance well above consensus for next quarter.";
    expect((await b.catalystFacts("c1", text, T0, T0))?.values).toEqual({ eps_surprise_pct: 4.8 });
    await b.catalystFacts("c1", text, T0, T0);
    expect(calls).toBe(1);
    expect(await b.catalystFacts("c2", "too short", T0, T0)).toBeNull();
    const broken = setup({ clairic: { run: async () => Promise.reject(new Error("503")) } });
    const bb = broken.brain as unknown as typeof b;
    await expect(bb.catalystFacts("c3", text, T0, T0)).rejects.toThrow("503");
    expect(await bb.catalystFacts("c3", text, T0, T0)).toBeNull(); // cached as "none", never retried
  });
});

describe("LAB pulse (ADR-045)", () => {
  it("runs the lab strategies and places a paper order from the trend rule", async () => {
    const t = setup({ d: labDoctrine(doctrine) });
    const up = Array.from({ length: 130 }, (_, i) => {
      const c = 50 + (70 * i) / 129;
      return { t: T0 - (130 - i) * 86_400_000, o: c, h: c + 1, l: c - 1, c, v: 1 };
    });
    t.market.bars["SOL/USD"] = up;
    t.market.bars["BTC/USD"] = up;
    const lastClose = up.at(-1)?.c as number;
    t.market.set("SOL/USD", lastClose + 1.5, lastClose + 1.52); // above the 20-day high (last high = close + 1)
    const r = await t.brain.pulse();
    expect(r.entries).toBeGreaterThanOrEqual(1);
    const ids = (
      t.d1.db.prepare("SELECT strategy_id FROM decision_contracts").all() as { strategy_id: string }[]
    ).map((x) => x.strategy_id);
    expect(ids).toContain("CRYPTO_TREND_V1");
    expect(ids).not.toContain("CRYPTO_BREAKOUT_BASELINE_V1"); // PAPER strategies never run in LAB
  });
});

describe("Backtest lab report (ADR-046)", () => {
  it("stores the report, posts the card and journals the verdicts; refuses a bad payload", async () => {
    const t = setup();
    const batch = (results: unknown) => ({
      schema_version: 1,
      job: "backtest",
      produced_at: T0,
      run_url: null,
      items: [
        {
          skill_id: "backtest-lab",
          version: "bt@1",
          as_of: T0,
          inputs_sha256: "d".repeat(64),
          payload: { years: 3, start: "2023-10-24", results, limits: "daily bars" },
        },
      ],
      posture: null,
    });
    const ok = await t.brain.ingestBatch(
      batch({
        EQUITY_RSI2_PULLBACK_V1: {
          n: 104,
          win_rate: 0.779,
          expectancy_r: 0.271,
          profit_factor: 2.5,
          q_value: 0,
          last_third_r: 0.17,
          verdict: "PASS",
        },
        CRYPTO_TREND_V1: { n: 174, expectancy_r: -0.084, verdict: "LOSES", lab: true },
      }),
    );
    expect(ok.ok).toBe(true);
    const card = t.notifier.sent.find((m) => m.channel === "governor");
    expect(card?.msg.embeds?.[0]?.description).toMatch(/🟢 `EQUITY_RSI2_PULLBACK_V1` \*\*PASS\*\*/);
    expect(card?.msg.embeds?.[0]?.description?.indexOf("RSI2")).toBeLessThan(
      card?.msg.embeds?.[0]?.description?.indexOf("TREND") ?? 0,
    );
    expect((await t.brain.ingestBatch(batch({ X: { n: 1, verdict: "GREAT" } }))).ok).toBe(false);
  });
});

describe("Audit fixes (2026-10-24)", () => {
  it("a fill that cannot be applied is retried, then quarantined loudly — never silently lost", async () => {
    const t = setup();
    await t.brain.pulse(); // baseline the activity cursor
    t.advance(60_000);
    const bad = {
      id: "act-bad",
      activity_type: "FILL",
      transaction_time: new Date(T0 + 60_000).toISOString(),
      type: "fill",
      price: "not-a-number",
      qty: "1",
      side: "buy",
      symbol: "SOL/USD",
      order_id: "nope",
      net_amount: null,
    };
    (t.paper as unknown as { acts: unknown[] }).acts.push(bad);
    const kinds = () =>
      (t.d1.db.prepare("SELECT kind FROM journal ORDER BY seq").all() as { kind: string }[]).map(
        (r) => r.kind,
      );
    for (let i = 0; i < 2; i++) {
      t.advance(60_000);
      await t.brain.pulse();
      expect(t.sql.exec("SELECT id FROM seen_activities WHERE id = 'act-bad'")).toHaveLength(0);
    }
    t.advance(60_000);
    await t.brain.pulse();
    expect(kinds()).toContain("ACTIVITY_QUARANTINE");
    expect(t.sql.exec("SELECT id FROM seen_activities WHERE id = 'act-bad'")).toHaveLength(1);
  });

  it("outbox: a poison row is quarantined while the healthy rows still reach D1; an outage quarantines nothing", async () => {
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    const j = new Journal(sql);
    for (let i = 0; i < 5; i++) j.append("SYSTEM", "K", null, { i }, T0);
    sql.exec("INSERT INTO d1_outbox (tbl, row_json, created_at) VALUES ('nope', '{}', ?)", T0); // not whitelisted
    const sent: unknown[][] = [];
    const ok = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async (s: unknown[]) => {
        sent.push(s);
        return s;
      },
    };
    expect(await j.flush(ok)).toBe(5);
    expect(j.quarantined()).toBe(1);
    expect(j.pending()).toBe(1); // the OUTBOX_QUARANTINE journal row itself, queued for the next flush

    const down = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => Promise.reject(new Error("D1 down")),
    };
    for (let i = 0; i < 4; i++) await expect(j.flush(down)).rejects.toThrow("D1 down");
    expect(j.quarantined()).toBe(1); // nothing new: an outage is not a poison pill
  });

  it("outbox: quarantined rows are requeued for another try (audit F-A3-02); a replayed journal row is ignored", async () => {
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    const j = new Journal(sql);
    sql.exec("INSERT INTO d1_outbox (tbl, row_json, created_at) VALUES ('nope', '{}', ?)", T0);
    const sqls: string[] = [];
    const ok = {
      prepare: (q: string) => {
        sqls.push(q);
        return { bind: () => ({}) };
      },
      batch: async (s: unknown[]) => s,
    };
    await j.flush(ok);
    expect(j.quarantined()).toBe(1);
    expect(j.requeueQuarantined(T0 + 1)).toBe(1);
    expect(j.quarantined()).toBe(0);
    expect(j.pending()).toBeGreaterThanOrEqual(2); // the row is back, plus the OUTBOX_REQUEUE journal row
    await j.flush(ok);
    expect(sqls.some((q) => q.startsWith("INSERT OR IGNORE INTO journal"))).toBe(true);
  });

  it("compacts per-day keys and old contracts but keeps live state", async () => {
    const t = setup();
    const old = T0 - 30 * 86_400_000;
    t.sql.exec(
      "INSERT INTO settings (key, value, updated_at) VALUES ('count:tier2:2026-09-20', '3', ?)",
      old,
    );
    t.sql.exec("INSERT INTO settings (key, value, updated_at) VALUES ('X:BTC/USD:2026-09-20', 'k', ?)", old);
    t.sql.exec("INSERT INTO settings (key, value, updated_at) VALUES ('earnings_as_of', '1', ?)", old);
    (t.brain as unknown as { compactHotState(now: number): void }).compactHotState(T0);
    const keys = (t.sql.exec("SELECT key FROM settings") as { key: string }[]).map((r) => r.key);
    expect(keys).not.toContain("count:tier2:2026-09-20");
    expect(keys).not.toContain("X:BTC/USD:2026-09-20");
    expect(keys).toContain("earnings_as_of");
  });
});

describe("any account size, account changes, margin, local metering (ADR-081)", () => {
  it("local mode trades a $100k account from where it started; the cloud still fails closed", async () => {
    const t = setup({ adoptAccountSize: true });
    t.paper.cash = 100_000;
    t.paper.lastEquity = 100_000;
    breakout(t);
    const r = await t.brain.pulse();
    const a = t.brain.status().accounts.find((x) => x.account === "PAPER");
    expect(a?.mode).toBe("NORMAL");
    expect(a?.startUsd).toBe(100_000);
    expect(r.entries).toBeGreaterThan(0);
    // the cloud keeps the doctrine's check (existing test above); and its start is the doctrine's $54 when unseen
    expect(setup().brain.startEquityUsd("PAPER")).toBe(54);
  });

  it("a different broker account behind PAPER starts fresh (demo → paper)", async () => {
    const t = setup({ adoptAccountSize: true });
    await t.brain.pulse();
    t.advance(3_600_000);
    await t.brain.pulse();
    expect(t.brain.status().accounts.find((x) => x.account === "PAPER")?.startUsd).toBe(54);
    // now the user connects their own $100k paper account
    t.paper.cash = 100_000;
    t.paper.lastEquity = 100_000;
    const real = t.paper.account.bind(t.paper);
    t.paper.account = async () => ({ ...(await real()), id: "alpaca-uuid-1" });
    t.advance(60_000);
    await t.brain.pulse();
    const a = t.brain.status().accounts.find((x) => x.account === "PAPER");
    expect(a?.startUsd).toBe(100_000);
    expect(a?.hwmUsd).toBe(100_000);
    const eq = t.brain.equityHistory(0).PAPER ?? [];
    expect(eq.every(([, v]) => (v as number) > 1000)).toBe(true); // no $54 points left
    await t.brain.flushJournal();
    const reset = t.d1.db.prepare("SELECT payload_json FROM journal WHERE kind = 'RESET'").all() as {
      payload_json: string;
    }[];
    expect(reset.at(-1)?.payload_json).toMatch(/broker account changed/);
  });

  it("a margin account is reduce-only unless its own configuration caps borrowing at 1x", async () => {
    const t = setup({ adoptAccountSize: true });
    const real = t.paper.account.bind(t.paper);
    t.paper.account = async () => ({ ...(await real()), multiplier: "4" });
    let capped = false;
    (t.paper as unknown as { configuration: () => Promise<unknown> }).configuration = async () => ({
      max_margin_multiplier: capped ? "1" : "4",
    });
    await t.brain.pulse();
    expect(t.brain.status().accounts.find((x) => x.account === "PAPER")?.modeReason).toMatch(/margin/);
    capped = true; // the user pressed "make it cash-only" (which also drops the cached answer)
    t.sql.exec("DELETE FROM settings WHERE key = 'broker_cash_only:PAPER'");
    t.advance(60_000);
    await t.brain.pulse();
    expect(t.brain.status().accounts.find((x) => x.account === "PAPER")?.mode).toBe("NORMAL");
  });

  it("a paper margin account is made cash-only automatically (UX-01)", async () => {
    const t = setup({ adoptAccountSize: true });
    const real = t.paper.account.bind(t.paper);
    t.paper.account = async () => ({ ...(await real()), multiplier: "4" });
    let mult = "4";
    const p = t.paper as unknown as Record<string, unknown>;
    p.configuration = async () => ({ max_margin_multiplier: mult });
    p.configure = async (patch: { max_margin_multiplier?: string }) => {
      mult = patch.max_margin_multiplier ?? mult;
      return { max_margin_multiplier: mult };
    };
    await t.brain.pulse();
    expect(mult).toBe("1");
    expect(t.brain.status().accounts.find((x) => x.account === "PAPER")?.modeReason ?? "").not.toMatch(
      /margin/,
    );
  });

  it("local metering: nothing without Cloudflare AI, only neurons with it", async () => {
    const none = setup({ budgetScope: "none" });
    await none.brain.pulse();
    const s0 = none.brain.status().budget;
    expect(s0).toMatchObject({ scope: "none", mode: "NORMAL", fractions: {} });
    expect(none.brain.budget.canSpendNeurons("neurons_tier2", 1e9, T0)).toBe(true);
    const ai = setup({ budgetScope: "workers_ai" });
    await ai.brain.pulse();
    ai.brain.budget.add("neurons_tier1", 1500, T0);
    const s1 = ai.brain.status().budget;
    expect(s1.fractions).toEqual({}); // no Worker / DO / D1 quotas on the user's computer
    expect(s1.neurons.neurons_tier1).toBeCloseTo(0.5, 5);
    expect(ai.brain.budget.canSpendNeurons("neurons_tier1", 2000, T0)).toBe(false);
  });
});

describe("exit-path liveness (audit BL-4, F-A1-01…04)", () => {
  const pos = (t: ReturnType<typeof setup>, symbol: string, arena: string, qty: string, stop: string) =>
    t.sql.exec(
      `INSERT INTO positions (account, symbol, arena, contract_id, qty, avg_entry, stop_price, target_price, fee_rt,
         opened_at, max_hold_until) VALUES ('PAPER', ?, ?, 'c-live1', ?, '100', ?, '130', 0.004, ?, ?)`,
      symbol,
      arena,
      qty,
      stop,
      T0,
      T0 + 72 * HOUR,
    );

  it("a failed broker sync still runs the synthetic stop from the last known position", async () => {
    const t = setup();
    t.paper.positionsBySymbol.set("SOL/USD", { qty: 0.1, avg: 100 });
    pos(t, "SOL/USD", "CRYPTO", "0.1", "95");
    await t.brain.pulse(); // a normal sync first
    t.paper.account = async () => {
      throw new Error("503 from the broker");
    };
    t.advance(60_000);
    t.market.set("SOL/USD", 94, 94.02); // below the stop
    const r = await t.brain.pulse();
    expect(r.accounts.PAPER?.ok).toBe(false);
    expect(t.paper.calls.some((c) => c === "submit:sell:limit:SOL/USD")).toBe(true);
    expect(r.entries).toBe(0);
  });

  it("a whole-share equity stop rests GTC even while the market is closed; fractional waits for the session", async () => {
    const t = setup();
    t.paper.isOpen = false;
    t.market.set("NVDA", 100, 100.05);
    t.paper.positionsBySymbol.set("NVDA", { qty: 3, avg: 100 });
    pos(t, "NVDA", "EQUITIES", "3", "92");
    await t.brain.pulse();
    const stop = [...t.paper.orders.values()].find((o) => o.symbol === "NVDA" && o.type === "stop");
    expect(stop?.time_in_force).toBe("gtc");
    const u = setup();
    u.paper.isOpen = false;
    u.market.set("NVDA", 100, 100.05);
    u.paper.positionsBySymbol.set("NVDA", { qty: 0.25, avg: 100 });
    pos(u, "NVDA", "EQUITIES", "0.25", "92");
    await u.brain.pulse();
    expect([...u.paper.orders.values()].some((o) => o.symbol === "NVDA" && o.type === "stop")).toBe(false);
  });

  it("a stop left over from a position closed outside the robot is cancelled", async () => {
    const t = setup();
    t.paper.positionsBySymbol.set("SOL/USD", { qty: 0.1, avg: 100 });
    const o = await t.paper.submitOrder({
      symbol: "SOL/USD",
      side: "sell",
      type: "stop_limit",
      time_in_force: "gtc",
      qty: "0.1",
      stop_price: "90",
      limit_price: "89",
      client_order_id: "c54-P-orphan01-S-1",
    });
    t.sql.exec(
      `INSERT INTO orders (client_order_id, account, contract_id, role, attempt, broker_order_id, state, side, symbol,
         arena, order_type, tif, qty, created_at, updated_at) VALUES ('c54-P-orphan01-S-1','PAPER','orphan01','STOP',1,
         ?, 'new','sell','SOL/USD','CRYPTO','stop_limit','gtc','0.1',?,?)`,
      o.id,
      T0,
      T0,
    );
    t.paper.positionsBySymbol.delete("SOL/USD"); // sold by hand in the broker's app; no local position either
    await t.brain.pulse();
    expect(t.paper.calls).toContain(`cancel:${o.id}`);
  });

  it("an equity exit that rests unfilled is cancelled after N pulses so it can be re-priced", async () => {
    const t = setup();
    t.market.set("NVDA", 100, 100.05);
    t.paper.positionsBySymbol.set("NVDA", { qty: 3, avg: 100 });
    pos(t, "NVDA", "EQUITIES", "3", "92");
    t.sql.exec("UPDATE positions SET state = 'EXITING', exit_reason = 'TARGET' WHERE symbol = 'NVDA'");
    const o = await t.paper.submitOrder({
      symbol: "NVDA",
      side: "sell",
      type: "limit",
      time_in_force: "day",
      qty: "3",
      limit_price: "120",
      client_order_id: "c54-P-clive001-X-1",
    });
    t.sql.exec(
      `INSERT INTO orders (client_order_id, account, contract_id, role, attempt, broker_order_id, state, side, symbol,
         arena, order_type, tif, qty, limit_price, pulses_unfilled, created_at, updated_at)
         VALUES ('c54-P-clive001-X-1','PAPER','c-live1','EXIT',1,?,'new','sell','NVDA','EQUITIES','limit','day','3',
         '120', ?, ?, ?)`,
      o.id,
      doctrine.execution.max_unfilled_pulses,
      T0,
      T0,
    );
    await t.brain.pulse();
    expect(t.paper.calls).toContain(`cancel:${o.id}`);
  });

  it("RULE-256: a resting entry is cancelled after N unfilled pulses and is not re-pegged", async () => {
    const t = setup();
    t.market.set("NVDA", 100, 100.05);
    const o = await t.paper.submitOrder({
      symbol: "NVDA",
      side: "buy",
      type: "limit",
      time_in_force: "day",
      qty: "0.1",
      limit_price: "90",
      client_order_id: "c54-P-centry01-E-1",
    });
    t.sql.exec(
      `INSERT INTO orders (client_order_id, account, contract_id, role, attempt, broker_order_id, state, side, symbol,
         arena, order_type, tif, qty, limit_price, pulses_unfilled, created_at, updated_at)
         VALUES ('c54-P-centry01-E-1','PAPER','c-entry1','ENTRY',1,?,'new','buy','NVDA','EQUITIES','limit','day','0.1',
         '90', ?, ?, ?)`,
      o.id,
      doctrine.execution.max_unfilled_pulses - 1,
      T0,
      T0,
    );
    await t.brain.pulse();
    expect(t.paper.calls).toContain(`cancel:${o.id}`);
    expect(t.paper.calls.some((c) => c.includes("c54-P-centry01-E-2"))).toBe(false);
  });
});

describe("finish pass: brain gaps the audit found untested", () => {
  it("F-019 / F-053: a position Savant didn't open blocks entries and the user is told", async () => {
    const t = setup();
    await t.paper.submitOrder({
      symbol: "SOL/USD",
      side: "buy",
      type: "limit",
      limit_price: "101",
      qty: "0.05",
      time_in_force: "gtc",
      client_order_id: "manual-outside-1",
    } as Parameters<FakeBroker["submitOrder"]>[0]);
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.entries).toBe(0);
    const told = t.notifier.sent.find((m) => JSON.stringify(m.msg).includes("didn't open"));
    expect(told).toBeTruthy();
    expect(JSON.stringify(told?.msg)).toContain("SOL/USD");
  });

  it("F-022: with the whole model pool out, new entries wait but stops still exit", async () => {
    let out = false;
    const llm = {
      depleted: () => out,
      providerStatus: () => [{ provider: "groq", cooling_until: out ? Date.now() + 3_600_000 : null }],
    } as unknown as LlmRouter;
    const t = setup({ llm });
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    expect(t.brain.status().accounts[0]?.positions.length).toBe(1);
    out = true;
    t.advance(60_000);
    t.market.set("SOL/USD", 97.9, 97.95);
    t.paper.tick();
    const r = await t.brain.pulse();
    expect(r.llmDepleted).toBe(true);
    expect(r.accounts.PAPER?.positions).toBe(0); // the stop still closed it
    expect(t.notifier.sent.some((m) => JSON.stringify(m.msg).includes("holds new trades"))).toBe(true);
  });
});
