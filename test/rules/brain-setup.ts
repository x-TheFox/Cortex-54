/**
 * Shared simulated-Brain harness for the rules-register tests (copied from the `setup()` in test/brain.test.ts so the
 * rules tests don't depend on that file's internals). Everything runs in Node against FakeBroker + node:sqlite.
 */
import type { ClefApi } from "../../src/clef/ClefClient.ts";
import type { Doctrine } from "../../src/contracts/doctrine.ts";
import { Brain } from "../../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../../src/cortex/hot-schema.ts";
import type { LlmRouter } from "../../src/court/llm.ts";
import { NullNotifier } from "../../src/discord/notifier.ts";
import type { AccountId } from "../../src/lib/ids.ts";
import type { Bar } from "../../src/strategy/indicators.ts";
import { constitution, doctrine } from "../helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "../sim/FakeBroker.ts";
import { memoryD1, memorySql } from "../sim/sqlite.ts";

/** Thursday 2026-10-22 12:00 UTC (08:00 ET). */
export const T0 = Date.UTC(2026, 9, 22, 12, 0, 0);
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export function rising(n: number, start: number): Bar[] {
  return Array.from({ length: n }, (_, i) => ({
    t: T0 - (n - i) * DAY,
    o: start + i,
    h: start + i + 1,
    l: start + i - 1,
    c: start + i,
    v: 1,
  }));
}
export function flat(n: number, price: number): Bar[] {
  return Array.from({ length: n }, (_, i) => ({
    t: T0 - (n - i) * DAY,
    o: price,
    h: price + 1,
    l: price - 1,
    c: price,
    v: 1,
  }));
}

export function setup(
  opts: {
    d?: Doctrine;
    live?: boolean;
    clef?: ClefApi;
    llm?: LlmRouter;
    /** starting PAPER equity (default $54) */
    equity?: number;
    /** starting LIVE equity (default: same as PAPER) */
    liveEquity?: number;
    adoptAccountSize?: boolean;
  } = {},
) {
  let now = T0;
  const clock = () => now;
  const market = new Market(clock);
  market.bars["BTC/USD"] = rising(30, 100); // close above EMA20 → regime proxy risk-on
  market.bars["SOL/USD"] = flat(30, 100); // ATR ≈ 2, prior high 101
  market.set("SOL/USD", 100, 100.02);
  const paper = new FakeBroker(market, opts.equity ?? 54, clock);
  const live = new FakeBroker(market, opts.liveEquity ?? opts.equity ?? 54, clock);
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  const d1 = memoryD1();
  const notifier = new NullNotifier();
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
    readKillFlag: async () => false,
    now: clock,
    clef: opts.clef ?? null,
    llm: opts.llm ?? null,
    dispatcher: null,
    scar: null,
    clairic: null,
    ...(opts.adoptAccountSize ? { adoptAccountSize: true } : {}),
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
    advance(ms: number) {
      now += ms;
      market.touch();
    },
    setNow(ms: number) {
      now = ms;
    },
    now: () => now,
  };
}
export type Sim = ReturnType<typeof setup>;

/** SOL/USD breaks its prior 20-day high: the baseline strategy emits a RULE contract. */
export const breakout = (t: Sim) => t.market.set("SOL/USD", 102, 102.02);

/** Breakout → passive entry → the seller comes down to our bid → filled position with a broker stop. */
export async function openPosition(t: Sim): Promise<void> {
  breakout(t);
  await t.brain.pulse();
  t.advance(60_000);
  t.market.set("SOL/USD", 101.99, 102);
  t.paper.tick();
  t.live.tick();
  await t.brain.pulse();
}

export const acct = (t: Sim, a: AccountId) => t.brain.status().accounts.find((x) => x.account === a);

export async function journalKinds(
  t: Sim,
  kind: string,
): Promise<{ payload_json: string; account: string }[]> {
  await t.brain.flushJournal();
  return t.d1.db
    .prepare("SELECT payload_json, account FROM journal WHERE kind = ? ORDER BY seq")
    .all(kind) as {
    payload_json: string;
    account: string;
  }[];
}

export async function rejections(t: Sim): Promise<{ stage: string; reason_codes: string; symbol: string }[]> {
  await t.brain.flushJournal();
  return t.d1.db.prepare("SELECT stage, reason_codes, symbol FROM rejections ORDER BY id").all() as {
    stage: string;
    reason_codes: string;
    symbol: string;
  }[];
}

/** Ratify LIVE at Stop 3 (two RATIFYs 10 min – 24 h apart, audit W3-24). */
export function ratifyLive(t: Sim): void {
  t.brain.setDial("LIVE", 3, "op", true);
  t.advance(11 * 60_000);
  t.brain.setDial("LIVE", 3, "op", true);
}
