/**
 * SAV-ENG-015 (found by the teardown pass): the broker returns activities from the cursor on, inclusive, and the seen-ids
 * table was pruned after 7 days, so after a quiet week the newest fill was processed again (journaled twice).
 */
import { describe, expect, it } from "vitest";
import { Brain } from "../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";
import { NullNotifier } from "../src/discord/notifier.ts";
import { constitution as c, doctrine as d } from "./helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "./sim/FakeBroker.ts";
import { memoryD1, memorySql } from "./sim/sqlite.ts";

const T0 = Date.UTC(2026, 9, 22, 12, 0, 0);
const DAY = 86_400_000;

describe("an old fill is never processed twice (SAV-ENG-015)", () => {
  it("survives ten quiet days of day rolls and seen-id pruning", async () => {
    let now = T0;
    const clock = () => now;
    const market = new Market(clock);
    const paper = new FakeBroker(market, 1000, clock);
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    const d1 = memoryD1();
    const brain = new Brain({
      sql,
      d,
      c,
      brokers: { PAPER: paper },
      market: new FakeMarketData(market),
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
    await brain.pulse(); // baseline
    now += 60_000;
    paper.acts.push({
      id: "fill-after-baseline",
      activity_type: "FILL",
      transaction_time: new Date(now).toISOString(),
      price: "100",
      qty: "1",
      side: "buy",
      symbol: "AMD",
      order_id: "not-ours",
      net_amount: null,
    });
    await brain.pulse();
    for (let i = 0; i < 10; i++) {
      now += DAY;
      market.touch();
      await brain.pulse();
    }
    await brain.flushJournal();
    const n = (d1 as unknown as { db: { prepare(q: string): { get(): { n: number } } } }).db
      .prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'UNKNOWN_FILL'")
      .get().n;
    expect(n).toBe(1);
  });
});
