/**
 * ADR-116: the daily "what the passes did" card. A trade the risk engine turns down is followed as if taken, and the feed
 * reports honestly what not trading avoided and what it missed. It never affects trading.
 */
import { describe, expect, it } from "vitest";
import { Brain } from "../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";
import { NullNotifier } from "../src/discord/notifier.ts";
import type { Bar } from "../src/strategy/indicators.ts";
import { contract } from "./fixtures/validator.ts";
import { constitution as c, doctrine as d } from "./helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "./sim/FakeBroker.ts";
import { memoryD1, memorySql } from "./sim/sqlite.ts";

const T0 = Date.UTC(2026, 9, 22, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const flat = (n: number, p: number): Bar[] =>
  Array.from({ length: n }, (_, i) => ({ t: T0 - (n - i) * DAY, o: p, h: p + 1, l: p - 1, c: p, v: 1 }));

function setup() {
  let now = T0;
  const clock = () => now;
  const market = new Market(clock);
  market.bars["BTC/USD"] = flat(30, 100);
  market.bars["SOL/USD"] = flat(30, 100);
  market.set("SOL/USD", 100, 100.02);
  const paper = new FakeBroker(market, 1000, clock);
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  const notifier = new NullNotifier();
  const brain = new Brain({
    sql,
    d,
    c,
    brokers: { PAPER: paper },
    market: new FakeMarketData(market),
    notifier,
    d1: memoryD1(),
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
  return {
    brain,
    sql,
    market,
    notifier,
    advance(ms: number) {
      now += ms;
      market.touch();
    },
    now: () => now,
  };
}
type T = ReturnType<typeof setup>;

/** A contract the validator refuses (a crossed quote), so it becomes a shadow trade: entry 100.5, stop 92, target 112. */
async function passOn(t: T, id: string): Promise<void> {
  const k = { ...contract, contract_id: id, created_at: t.now() };
  t.brain.recordContract(k, t.now());
  t.market.set("SOL/USD", 100.1, 100.0); // crossed: "invalid quote"
  expect(await t.brain.executeEntry("PAPER", k, { bid: 100.1, ask: 100.0, at: t.now() })).toBe(false);
  t.market.set("SOL/USD", 100, 100.02);
}
const shadows = (t: T) =>
  t.sql.exec<{ outcome: string | null; r: number | null }>("SELECT outcome, r FROM shadow_trades");
const reasons = (t: T) =>
  t.sql.exec<{ reason: string }>("SELECT reason FROM shadow_trades").map((x) => x.reason);
const cards = (t: T) => t.notifier.sent.map((x) => x.msg.content ?? "").filter((x) => x.startsWith("🛡️"));

describe("what the passes did (ADR-116)", () => {
  it("follows a turned-down trade to its stop and reports the loss it avoided", async () => {
    const t = setup();
    await t.brain.pulse();
    await passOn(t, "01928f4e-7b2a-7c3d-8e4f-000000000001");
    expect(shadows(t)).toEqual([{ outcome: null, r: null }]);
    t.advance(2 * HOUR);
    t.market.set("SOL/USD", 91, 91.02); // below the stop
    await t.brain.pulse();
    expect(shadows(t)).toEqual([{ outcome: "STOP", r: -1 }]);
    t.advance(DAY); // the day rolls: yesterday's card
    await t.brain.pulse();
    const card = cards(t).join("\n");
    expect(card).toMatch(/passed on 1/);
    expect(card).toMatch(/1 of the passes would have hit its stop/);
    expect(card).toMatch(/Shown on days the passes avoided a net loss/);
    expect(card).toMatch(/avoided 1\.0 R of losses/);
    expect(card).toMatch(/1 R = what one stopped trade loses/); // no dollars before the account has real trades
  });

  it("shows no card on a day when the passes would only have made money (operator 2026-11-05)", async () => {
    const t = setup();
    await t.brain.pulse();
    await passOn(t, "01928f4e-7b2a-7c3d-8e4f-000000000002");
    t.advance(2 * HOUR);
    t.market.set("SOL/USD", 113, 113.02); // above the target
    await t.brain.pulse();
    expect(shadows(t)[0]?.outcome).toBe("TARGET");
    t.advance(DAY);
    await t.brain.pulse();
    const card = cards(t).join("\n");
    expect(card).toBe(""); // operator 2026-11-05: no card when the passes would only have made money
    const row = t.sql.exec("SELECT 1 FROM shadow_trades WHERE outcome = 'TARGET'");
    expect(row).toHaveLength(1); // still recorded internally
  });

  it("doesn't follow skips that aren't choices (already held, market closed, no quote)", async () => {
    const t = setup();
    await t.brain.pulse();
    const k = { ...contract, contract_id: "01928f4e-7b2a-7c3d-8e4f-000000000003", created_at: t.now() };
    t.brain.recordContract(k, t.now());
    // a live reservation on the same symbol: the validator says "symbol already held or pending" (the trade is in)
    t.sql.exec(
      "INSERT INTO risk_reservations (contract_id, account, symbol, risk_cents, notional_cents, expires_at) VALUES ('x', 'PAPER', 'SOL/USD', 100, 1000, ?)",
      t.now() + HOUR,
    );
    await t.brain.executeEntry("PAPER", k, { bid: 100, ask: 100.02, at: t.now() });
    expect(reasons(t)).toEqual([]);
  });

  it("never changes trading: a pass is not an order and leaves the account untouched", async () => {
    const t = setup();
    await t.brain.pulse();
    const before = t.brain.status().accounts.find((a) => a.account === "PAPER")?.equityUsd;
    await passOn(t, "01928f4e-7b2a-7c3d-8e4f-000000000004");
    t.advance(2 * HOUR);
    await t.brain.pulse();
    expect(t.sql.exec("SELECT * FROM risk_reservations")).toEqual([]);
    expect(t.brain.status().accounts.find((a) => a.account === "PAPER")?.equityUsd).toBe(before);
  });
});
