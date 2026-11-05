/**
 * T+1 settled-cash tracking for equities.
 * Sources: CLAUDE.md §6 ("Equities: fractional, $0 commission, track per-lot settlement (T+1) to avoid good-faith
 * violations"); Brain.applyFill (a stock sell inserts an `unsettled` row that settles at addBusinessDays(fill, 2),
 * i.e. T+1 plus a one-day buffer, because holidays are not modeled); Brain.accountView (available cash = broker cash
 * minus pending notional minus unsettled proceeds); Brain.reconcile (settled rows are deleted).
 */
import { describe, expect, it } from "vitest";
import type { DecisionContract } from "../src/contracts/decision-contract.ts";
import { Brain, type KillFlag } from "../src/cortex/Brain.ts";
import { addBusinessDays } from "../src/cortex/cards.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";
import { NullNotifier } from "../src/discord/notifier.ts";
import type { AccountId } from "../src/lib/ids.ts";
import type { Bar } from "../src/strategy/indicators.ts";
import { constitution, doctrine } from "./helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "./sim/FakeBroker.ts";
import { memoryD1, memorySql } from "./sim/sqlite.ts";

// Thursday 2026-10-22 12:00 UTC. T+2 business days = Monday 2026-10-26 (weekend skipped).
const T0 = Date.UTC(2026, 9, 22, 12, 0, 0);
const DAY = 86_400_000;
const HOUR = 3_600_000;

function flat(n: number, price: number): Bar[] {
  return Array.from({ length: n }, (_, i) => ({
    t: T0 - (n - i) * DAY,
    o: price,
    h: price + 1,
    l: price - 1,
    c: price,
    v: 1,
  }));
}

function setup() {
  let now = T0;
  const clock = () => now;
  const market = new Market(clock);
  market.bars["SOL/USD"] = flat(30, 100);
  const paper = new FakeBroker(market, 54, clock);
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  const d1 = memoryD1();
  const kill: { on: KillFlag } = { on: false };
  const brokers: Partial<Record<AccountId, FakeBroker>> = { PAPER: paper };
  const brain = new Brain({
    sql,
    d: doctrine,
    c: constitution,
    brokers,
    market: new FakeMarketData(market),
    notifier: new NullNotifier(),
    d1,
    readKillFlag: async () => kill.on,
    now: clock,
    clef: null,
    llm: null,
    dispatcher: null,
    scar: null,
    clairic: null,
  });
  brain.init({ test: true });
  return {
    brain,
    sql,
    d1,
    market,
    paper,
    advance(ms: number) {
      now += ms;
      market.touch();
    },
    now: () => now,
  };
}
type T = ReturnType<typeof setup>;

/** Adopt an open position into hot state with a target the market has already reached, so the pulse sells it. */
function holdAtTarget(t: T, symbol: string, arena: "EQUITIES" | "CRYPTO", qty: number, target: number) {
  t.paper.positionsBySymbol.set(symbol, { qty, avg: 100 });
  t.sql.exec(
    `INSERT INTO positions (account, symbol, arena, contract_id, qty, avg_entry, stop_price, target_price, fee_rt,
       opened_at, max_hold_until) VALUES ('PAPER', ?, ?, 'c-settle1', ?, '100', '90', ?, 0.001, ?, ?)`,
    symbol,
    arena,
    String(qty),
    String(target),
    T0 - HOUR,
    T0 + 72 * HOUR,
  );
  t.market.set(symbol, target + 1, target + 1.05);
}

const unsettledRows = (t: T) =>
  t.sql.exec<{ account: string; amount_cents: number; settles_at: number }>(
    "SELECT account, amount_cents, settles_at FROM unsettled",
  );

/** Pulse until the position is gone (exit order placed, then fill observed). */
async function sellAll(t: T, symbol: string) {
  for (let i = 0; i < 6; i++) {
    await t.brain.pulse();
    t.advance(60_000);
    if (
      !t.paper.positionsBySymbol.has(symbol) &&
      t.sql.exec("SELECT 1 FROM positions WHERE state != 'CLOSED'").length === 0
    )
      break;
  }
  await t.brain.pulse();
}

describe("addBusinessDays (settlement clock)", () => {
  it("skips Saturday and Sunday", () => {
    // Thu + 2 business days = Mon
    expect(new Date(addBusinessDays(T0, 2)).getUTCDay()).toBe(1);
    // Fri + 1 = Mon
    expect(new Date(addBusinessDays(Date.UTC(2026, 9, 23, 12), 1)).toISOString()).toBe(
      "2026-10-26T12:00:00.000Z",
    );
  });
  it("is the identity for 0 days", () => {
    expect(addBusinessDays(T0, 0)).toBe(T0);
  });
});

describe("equity settlement (T+1 with a one-day buffer)", () => {
  it("a stock sale's proceeds are held out of available cash until settled, then released", async () => {
    const t = setup();
    holdAtTarget(t, "AAPL", "EQUITIES", 0.25, 130);
    await sellAll(t, "AAPL");

    const rows = unsettledRows(t);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.account).toBe("PAPER");
    expect(row?.amount_cents).toBeGreaterThan(3000); // ~0.25 x $131 ≈ $32.75
    expect(row?.settles_at).toBeGreaterThan(t.now());

    // The broker already shows the cash, but the brain must not count unsettled proceeds as spendable.
    const brokerCash = t.paper.cash;
    expect(brokerCash).toBeGreaterThan(54);
    const view = t.brain.accountView("PAPER", t.now());
    const proceeds = (row?.amount_cents ?? 0) / 100;
    expect(view?.availableCashUsd).toBeCloseTo(Math.max(0, brokerCash - proceeds), 2);
    expect(view?.availableCashUsd).toBeLessThan(brokerCash - proceeds + 0.01);

    // Not yet settled one day later (settlement is at least T+1 business days)
    expect(row?.settles_at).toBeGreaterThanOrEqual(t.now() + DAY - 2 * 60_000);

    // After the settlement time the proceeds are usable and the row is purged on the next reconcile.
    t.advance((row?.settles_at ?? 0) - t.now() + 1000);
    const after = t.brain.accountView("PAPER", t.now());
    expect(after?.availableCashUsd).toBeCloseTo(t.paper.cash, 2);
    await t.brain.pulse();
    expect(unsettledRows(t)).toHaveLength(0);
  });

  it("settlement lands on a business day (weekend sale)", async () => {
    const t = setup();
    holdAtTarget(t, "AAPL", "EQUITIES", 0.25, 130);
    await sellAll(t, "AAPL");
    const at = unsettledRows(t)[0]?.settles_at ?? 0;
    const dow = new Date(at).getUTCDay();
    expect(dow).not.toBe(0);
    expect(dow).not.toBe(6);
  });

  it("crypto proceeds are unaffected: no unsettled row and cash is available immediately", async () => {
    const t = setup();
    holdAtTarget(t, "SOL/USD", "CRYPTO", 0.25, 130);
    await sellAll(t, "SOL/USD");
    expect(t.paper.positionsBySymbol.has("SOL/USD")).toBe(false);
    expect(unsettledRows(t)).toHaveLength(0);
    const view = t.brain.accountView("PAPER", t.now());
    expect(view?.availableCashUsd).toBeCloseTo(t.paper.cash, 2);
    expect(t.paper.cash).toBeGreaterThan(54);
  });

  it("unsettled proceeds are per account: another account's rows do not reduce this one's cash", () => {
    const t = setup();
    t.sql.exec(
      "INSERT INTO unsettled (account, amount_cents, settles_at) VALUES ('LIVE', 4000, ?)",
      t.now() + 2 * DAY,
    );
    t.sql.exec("UPDATE accounts SET cash_cents = 5400, buying_power_cents = 5400 WHERE account = 'PAPER'");
    expect(t.brain.accountView("PAPER", t.now())?.availableCashUsd).toBeCloseTo(54, 2);
    t.sql.exec(
      "INSERT INTO unsettled (account, amount_cents, settles_at) VALUES ('PAPER', 4000, ?)",
      t.now() + 2 * DAY,
    );
    expect(t.brain.accountView("PAPER", t.now())?.availableCashUsd).toBeCloseTo(14, 2);
    // unsettled larger than cash never yields negative spendable cash
    t.sql.exec(
      "INSERT INTO unsettled (account, amount_cents, settles_at) VALUES ('PAPER', 9000, ?)",
      t.now() + 2 * DAY,
    );
    expect(t.brain.accountView("PAPER", t.now())?.availableCashUsd).toBe(0);
  });

  it("a new stock buy cannot spend unsettled proceeds, and can once they settle", async () => {
    const t = setup();
    // The account's whole cash is yesterday's sale proceeds, still unsettled.
    t.sql.exec("UPDATE accounts SET cash_cents = 5400, buying_power_cents = 5400 WHERE account = 'PAPER'");
    t.sql.exec(
      "INSERT INTO unsettled (account, amount_cents, settles_at) VALUES ('PAPER', 5400, ?)",
      t.now() + DAY,
    );
    expect(t.brain.accountView("PAPER", t.now())?.availableCashUsd).toBe(0);
    t.advance(DAY + 1000);
    expect(t.brain.accountView("PAPER", t.now())?.availableCashUsd).toBeCloseTo(54, 2);
  });

  it("an equity entry is refused on unsettled cash alone, and goes through on the same cash once settled", async () => {
    const mk = setup;
    const contractFor = (id: string): DecisionContract => ({
      contract_id: id,
      created_at: T0,
      schema_version: 1,
      origin: "RULE",
      symbol: "AAPL",
      arena: "EQUITIES",
      strategy_id: "EQUITY_CATALYST_COURT_V1",
      thesis_summary: "Settlement test contract: buy with only unsettled cash.",
      bull_case_receipts: [{ evidence_id: "x", source_skill: "t", metric: "m", metric_value: 1, as_of: T0 }],
      bear_case_brief: "Test: unsettled cash must not fund a new buy.",
      kill_criteria: ["stop hit"],
      invalidation_criteria: { stop_price: "96", max_hold_hours: 72 },
      entry_plan: { zone_low: "99", zone_high: "101", urgency: "NORMAL", targets: ["112"] },
      clef_probabilities: null,
      win_prob_used: 0.6,
      bear_lethality: 0,
      atr: 2,
      cost_and_fee_drag: {
        entry_fee_bps: 0,
        exit_fee_bps: 1,
        expected_slippage_bps: 5,
        cognitive_cost_usd: 0,
      },
      proposed_conviction: 5,
      models_used: [
        { role: "RULE", provider: "cortex", model: "x", family: "deterministic", prompt_version: "n/a" },
      ],
    });
    // Fresh earnings calendar (no event near) and an open equities posture, so only cash can stop the entry.
    const prime = async (t: T) => {
      await t.brain.pulse();
      t.market.set("AAPL", 100, 100.02);
      t.market.bars.AAPL = flat(30, 100);
      const far = new Date(T0 + 40 * DAY).toISOString().slice(0, 10);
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
            payload: { events: [{ symbol: "MSFT", date: far }] },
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
    };
    const buys = (t: T) => [...t.paper.orders.values()].filter((o) => o.side === "buy");

    // Control: settled cash only -> the buy is placed (proves the setup is otherwise valid).
    const control = mk();
    await prime(control);
    const kc = contractFor("01930f4e-7b2a-7c3d-8e4f-5a6b7c8d0a01");
    control.brain.recordContract(kc, control.now());
    expect(await control.brain.executeEntry("PAPER", kc, { bid: 100, ask: 100.02, at: control.now() })).toBe(
      true,
    );
    expect(buys(control).length).toBeGreaterThan(0);

    // Same account, but all its cash is unsettled sale proceeds -> refused, no order reaches the broker.
    const t = mk();
    await prime(t);
    t.sql.exec(
      "INSERT INTO unsettled (account, amount_cents, settles_at) VALUES ('PAPER', 5400, ?)",
      t.now() + 2 * DAY,
    );
    const k = contractFor("01930f4e-7b2a-7c3d-8e4f-5a6b7c8d0a02");
    t.brain.recordContract(k, t.now());
    expect(await t.brain.executeEntry("PAPER", k, { bid: 100, ask: 100.02, at: t.now() })).toBe(false);
    expect(buys(t)).toHaveLength(0);

    // Once settled the very same entry is allowed.
    t.advance(2 * DAY + 1000);
    t.market.set("AAPL", 100, 100.02);
    const k2 = contractFor("01930f4e-7b2a-7c3d-8e4f-5a6b7c8d0a03");
    t.brain.recordContract(k2, t.now());
    await t.brain.pulse();
    expect(await t.brain.executeEntry("PAPER", k2, { bid: 100, ask: 100.02, at: t.now() })).toBe(true);
    expect(buys(t).length).toBeGreaterThan(0);
  });
});
