import { describe, expect, it } from "vitest";
import { Brain, type KillFlag } from "../src/cortex/Brain.ts";
import { DispatchBusy, type WorkflowDispatcher } from "../src/cortex/dispatch.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";
import {
  exitWhy,
  firstBreakerCard,
  licenceLapseCard,
  modelsOutCard,
  plainReason,
  quietStretchCard,
} from "../src/cortex/moments.ts";
import { type DiscordMessage, NullNotifier } from "../src/discord/notifier.ts";
import { InboxNotifier } from "../src/notify/inbox.ts";
import type { Bar } from "../src/strategy/indicators.ts";
import { constitution, doctrine } from "./helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "./sim/FakeBroker.ts";
import { memoryD1, memorySql } from "./sim/sqlite.ts";

/** ADR-123: the moments that decide whether people stay, shown once, in plain words, from real facts. */
const T0 = Date.UTC(2026, 9, 22, 12, 0, 0);
const DAY = 86_400_000;
const bars = (n: number, f: (i: number) => number): Bar[] =>
  Array.from({ length: n }, (_, i) => ({
    t: T0 - (n - i) * DAY,
    o: f(i),
    h: f(i) + 1,
    l: f(i) - 1,
    c: f(i),
    v: 1,
  }));

function setup(dispatcher: WorkflowDispatcher | null = null) {
  let now = T0;
  const market = new Market(() => now);
  market.bars["BTC/USD"] = bars(30, (i) => 100 + i);
  market.bars["SOL/USD"] = bars(30, () => 100);
  market.set("SOL/USD", 100, 100.02);
  const paper = new FakeBroker(market, 54, () => now);
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  const notifier = new NullNotifier();
  const kill: { on: KillFlag } = { on: false };
  const brain = new Brain({
    sql,
    d: doctrine,
    c: constitution,
    brokers: { PAPER: paper },
    market: new FakeMarketData(market),
    notifier,
    d1: memoryD1(),
    readKillFlag: async () => kill.on,
    now: () => now,
    clef: null,
    llm: null,
    dispatcher,
    scar: null,
    clairic: null,
  });
  brain.init({ test: true });
  return {
    brain,
    sql,
    notifier,
    market,
    paper,
    kill,
    advance(ms: number) {
      now += ms;
      market.touch();
    },
  };
}
type T = ReturnType<typeof setup>;
const cards = (t: T, kind: string) => t.notifier.sent.filter((m) => m.msg.app?.kind === kind);

/** Enter on a breakout, then let the broker stop take it out at a loss. */
async function stopOut(t: T, low = 97.9) {
  t.market.set("SOL/USD", 102, 102.02);
  await t.brain.pulse();
  t.advance(60_000);
  t.market.set("SOL/USD", 101.99, 102);
  t.paper.tick();
  await t.brain.pulse();
  t.advance(60_000);
  t.market.set("SOL/USD", low, low + 0.05);
  t.paper.tick();
  await t.brain.pulse();
  t.advance(60_000);
}

describe("first losing trade (ADR-123)", () => {
  it("explains the first loss once: what happened, inside the plan, what the limits did, what changes next", async () => {
    const t = setup();
    await stopOut(t);
    const loss = t.sql.exec<{ pnl_cents: number }>("SELECT pnl_cents FROM exits")[0]?.pnl_cents ?? 0;
    expect(loss).toBeLessThan(0);
    const c = cards(t, "first_loss");
    expect(c).toHaveLength(1);
    const m = c[0]?.msg as DiscordMessage;
    expect(c[0]?.channel).toBe("briefs");
    expect(m.app).toMatchObject({ hallmark: "BULWARK", open: "engine-card" });
    const text = m.embeds?.[0]?.description ?? "";
    expect(text).toContain("Savant bought SOL/USD");
    expect(text).toContain("held it under an hour");
    expect(text).toContain(`It lost $${(-loss / 100).toFixed(2)}`);
    expect(text).toMatch(
      /It was inside the plan\.\*\* Before buying, Savant set the most this trade could lose at \$\d+\.\d\d/,
    );
    expect(text).toContain("its stop at the broker closed it");
    expect(text).toContain("What changes next.");
    // a second loss is just a line in the FEED
    t.market.set("SOL/USD", 100, 100.02);
    t.advance(DAY);
    await stopOut(t);
    expect(cards(t, "first_loss")).toHaveLength(1);
  });
});

describe("licence lapsing with open positions (ADR-123)", () => {
  it("says open trades keep their stops, once per lapse, and again only after a new lapse", async () => {
    const t = setup();
    t.market.set("SOL/USD", 102, 102.02);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    expect(t.brain.status().accounts[0]?.positions.length).toBe(1);
    t.kill.on = { accounts: ["ALL"], reason: "no valid licence" };
    for (let i = 0; i < 3; i++) {
      t.advance(60_000);
      await t.brain.pulse();
    }
    const c = cards(t, "licence_lapse");
    expect(c).toHaveLength(1);
    expect(c[0]?.msg.embeds?.[0]?.description).toContain("Your open trades are safe");
    expect(t.brain.status().accounts[0]?.positions.length).toBe(1); // nothing was sold because of it
    t.kill.on = false;
    t.advance(60_000);
    await t.brain.pulse();
    t.kill.on = { accounts: ["ALL"], reason: "no valid licence" };
    t.advance(60_000);
    await t.brain.pulse();
    expect(cards(t, "licence_lapse")).toHaveLength(2);
  });

  it("stays quiet for a kill switch, and for a lapse with nothing open", async () => {
    const t = setup();
    t.kill.on = { accounts: ["ALL"], reason: "no valid licence" };
    await t.brain.pulse();
    t.kill.on = { accounts: ["ALL"], reason: "kill switch" };
    t.advance(60_000);
    await t.brain.pulse();
    expect(cards(t, "licence_lapse")).toHaveLength(0);
  });
});

describe("quiet stretch (ADR-123)", () => {
  it("after three days with no trade: what it watched, why it passed, what it waits for; at most every three days", async () => {
    const t = setup();
    t.market.bars["BTC/USD"] = bars(30, (i) => 130 - i); // falling: the crypto regime keeps it in cash
    for (let d = 0; d < 9; d++) {
      t.advance(DAY);
      t.market.bars["BTC/USD"] = bars(30, (i) => 130 - i);
      await t.brain.pulse();
    }
    const c = cards(t, "quiet_stretch");
    expect(c.length).toBeGreaterThanOrEqual(1);
    expect(c.length).toBeLessThanOrEqual(2);
    const m = c[0]?.msg as DiscordMessage;
    expect(m.app).toMatchObject({ hallmark: "RIFFLE" });
    const text = m.embeds?.[0]?.description ?? "";
    expect(text).toMatch(/What it watched\./);
    expect(text).toMatch(/Why it passed\./);
    expect(text).toMatch(/What it's waiting for\./);
    expect(text).toContain("Bitcoin's trend is down or unclear");
    expect(m.embeds?.[0]?.title).toMatch(/^\d+ quiet days · PAPER$/);
  });

  it("the card's own words for a stretch", () => {
    const m = quietStretchCard({
      account: "PAPER",
      days: 4,
      seen: 1234,
      triaged: 40,
      deep: 6,
      hearings: 1,
      setups: 9,
      reasons: [
        ["The expected move was too small to beat fees and spread", 5],
        ["Enough money was already at risk in open trades", 2],
      ],
      waiting: ["Crypto: x"],
    });
    const text = m.embeds?.[0]?.description ?? "";
    expect(text).toContain(
      "read 1,234 headlines, had models rate 40, looked closely at 6, held 1 court hearing",
    );
    expect(text).toContain("• The expected move was too small to beat fees and spread (5)");
    expect(text).toContain("cash can't lose money");
  });
});

describe("first update (ADR-123)", () => {
  it("a fresh install records its version silently; a change posts once per version", () => {
    const t = setup();
    t.brain.noteAppVersion("0.2.0", "https://x/0.2.0");
    expect(cards(t, "update")).toHaveLength(0);
    t.brain.noteAppVersion("0.3.0", "https://x/0.3.0");
    t.brain.noteAppVersion("0.3.0", "https://x/0.3.0");
    t.brain.noteAppVersion("dev", "https://x/dev");
    const c = cards(t, "update");
    expect(c).toHaveLength(1);
    expect(c[0]?.msg.embeds?.[0]?.title).toBe("Savant updated: 0.2.0 → 0.3.0");
    expect(c[0]?.msg.embeds?.[0]?.description).toContain("https://x/0.3.0");
  });
});

describe("plain words, numbers from the doctrine (ADR-123)", () => {
  const b = doctrine.breakers;
  const limits = {
    yellow: b.yellow_drawdown,
    orange: b.orange_drawdown,
    red: b.red_drawdown,
    redDaily: b.red_daily_loss,
    yellowSize: b.multipliers.YELLOW,
  };
  it("breaker cards quote the doctrine's thresholds and say what clears them", () => {
    const y = firstBreakerCard("PAPER", "YELLOW", 0.034, limits).embeds?.[0]?.description ?? "";
    expect(y).toContain(`${(b.yellow_drawdown * 100).toFixed(0)}% or more below its highest value`);
    expect(y).toContain("3.4% below the high");
    const r = firstBreakerCard("LIVE", "RED", 0.11, limits).embeds?.[0]?.description ?? "";
    expect(r).toContain(`fell ${(b.red_drawdown * 100).toFixed(0)}% from its high`);
    expect(r).toContain("A real-money account stays locked until you write what happened");
  });
  it("models-out and licence cards never suggest anything was sold", () => {
    const m = modelsOutCard(["groq", "gemini"]).embeds?.[0]?.description ?? "";
    expect(m).toContain("groq, gemini hit their daily limit");
    expect(m).toContain("nothing is closed because of this");
    expect(licenceLapseCard("PAPER", 2, "x").embeds?.[0]?.title).toContain("2 open positions");
  });
  it("rejection codes and exit reasons read as sentences", () => {
    expect(plainReason("U3: fee hurdle not met")).toBe(
      "The expected move was too small to beat fees and spread",
    );
    expect(plainReason("V7 total heat 12% reached")).toBe("Enough money was already at risk in open trades");
    expect(plainReason("??")).toBe("Another risk rule said no");
    expect(exitWhy("STOP_SYNTHETIC")).toContain("checked by Savant");
    expect(exitWhy("WEIRD_THING")).toBe("it closed (weird thing)");
  });
  it("the cockpit-only fields never reach Discord", async () => {
    const inner = new NullNotifier();
    const inbox = new InboxNotifier(memoryInbox(), inner, () => T0);
    await inbox.post("briefs", modelsOutCard([]));
    expect(inner.sent[0]?.msg.app).toBeUndefined();
  });
});

function memoryInbox() {
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  return sql;
}

describe("full job slots are not a failure (SAV-UX-004)", () => {
  it("a busy dispatcher raises no alert and the job is dispatched on a later pulse", async () => {
    let busy = true;
    const sent: string[] = [];
    const t = setup({
      dispatch: async (workflow: string) => {
        if (busy) throw new DispatchBusy();
        sent.push(workflow);
      },
    } as unknown as WorkflowDispatcher);
    await t.brain.pulse();
    expect(t.notifier.sent.some((m) => JSON.stringify(m.msg).includes("batch dispatch failed"))).toBe(false);
    expect(sent).toHaveLength(0);
    busy = false;
    t.advance(60_000);
    await t.brain.pulse();
    expect(sent.length).toBeGreaterThan(0);
  });
});
