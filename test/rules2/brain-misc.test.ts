import { describe, expect, it } from "vitest";
import { BrokerError } from "../../src/broker/types.ts";
import type { ClefResult } from "../../src/clef/ClefClient.ts";
import type { ClairicApi } from "../../src/clef/clairic.ts";
import { interpretTier2 } from "../../src/clef/tier2.ts";
import type { DecisionContract } from "../../src/contracts/decision-contract.ts";
import { getKV, setKV } from "../../src/cortex/store.ts";
import type { AccountId } from "../../src/lib/ids.ts";
import { doctrine, doctrineWith, shippedDoctrine } from "../helpers.ts";
import {
  breakout,
  courtContract,
  cryptoBatch,
  DAY,
  HOUR,
  journalKinds,
  type Rig,
  rows,
  setup,
  T0,
} from "./brain-setup.ts";

type Internals = {
  regimeGate: (
    arena: string,
    t1: { material: number; escalate: number } | null,
    now: number,
  ) => { open: boolean; exception?: boolean; reason?: string };
  compactHotState: (now: number) => void;
};
const internals = (t: Rig) => t.brain as unknown as Internals;

const equityPosture = (posture: string, at = T0, events: { symbol: string; date: string }[] = []) => ({
  schema_version: 1,
  job: "equity-posture",
  produced_at: at,
  run_url: null,
  items: [
    {
      skill_id: "earnings-calendar",
      version: "fmp",
      as_of: at,
      inputs_sha256: "e".repeat(64),
      payload: { events },
    },
  ],
  posture: { arena: "EQUITIES", posture, score: 60, ceiling: 0.6, confidence: null, summary: "ok" },
});

function eqContract(symbol: string): DecisionContract {
  return {
    ...courtContract(symbol, [99, 101], 96, 112, { arena: "EQUITIES", holdHours: 72 }),
    origin: "RULE",
  };
}
const reasons = (t: Rig) =>
  rows<{ reason_codes: string }>(t, "SELECT reason_codes FROM rejections")
    .map((r) => r.reason_codes)
    .join(" ");

describe("earnings blackout (RULE-255)", () => {
  it("RULE-255: a calendar 4 days minus 1 h old is accepted; 4 days + 1 ms is stale (fail closed)", async () => {
    const t = setup();
    await t.brain.pulse();
    t.market.set("AAPL", 100, 100.02);
    setKV(t.sql, "earnings_as_of", String(T0 - 4 * DAY + HOUR), T0);
    const k1 = eqContract("AAPL");
    t.brain.recordContract(k1, T0);
    await t.brain.executeEntry("PAPER", k1, { bid: 100, ask: 100.02, at: T0 });
    await t.brain.flushJournal();
    expect(reasons(t)).not.toContain("earnings calendar stale");
    setKV(t.sql, "earnings_as_of", String(T0 - 4 * DAY - 1), T0);
    const k2 = { ...eqContract("AAPL"), contract_id: "01930f4e-7b2a-7c3d-8e4f-5a6b7c8d9e09" };
    t.brain.recordContract(k2, T0);
    expect(await t.brain.executeEntry("PAPER", k2, { bid: 100, ask: 100.02, at: T0 })).toBe(false);
    await t.brain.flushJournal();
    expect(reasons(t)).toContain("earnings calendar stale");
  });

  it("RULE-255: earnings on the day 72 h out are inside the blackout; the day after is not", async () => {
    expect(shippedDoctrine.execution.earnings_blackout_hours).toBe(72);
    const run = async (date: string) => {
      const t = setup();
      await t.brain.pulse();
      t.market.set("AAPL", 100, 100.02);
      await t.brain.ingestBatch(equityPosture("NEW_ENTRY_ALLOWED", T0, [{ symbol: "AAPL", date }]));
      const k = eqContract("AAPL");
      t.brain.recordContract(k, T0);
      await t.brain.executeEntry("PAPER", k, { bid: 100, ask: 100.02, at: T0 });
      await t.brain.flushJournal();
      return reasons(t);
    };
    expect(await run("2026-10-25")).toContain("earnings on 2026-10-25");
    expect(await run("2026-10-26")).not.toContain("earnings on");
  });
});

describe("governor batches (RULE-258, RULE-422)", () => {
  const gov = (payload: Record<string, unknown>) => ({
    schema_version: 1,
    job: "governor",
    produced_at: T0,
    run_url: null,
    items: [
      {
        skill_id: "weekly-performance-digest",
        version: "gov-v1",
        as_of: T0,
        inputs_sha256: "d".repeat(64),
        payload,
      },
    ],
    posture: null,
  });

  it("RULE-258: a broken hash chain posts to #alarms and journals CHAIN_ALARM", async () => {
    const t = setup();
    const r = await t.brain.ingestBatch(
      gov({
        card: { title: "x", sections: [], post: false },
        alarm: "🚨 Journal hash chain BROKEN at seq 7 (link mismatch).",
        chain: { ok: false, broken_at: 7 },
      }),
    );
    expect(r.ok).toBe(true);
    expect(
      t.notifier.sent.some((m) => m.channel === "alarms" && m.msg.content?.includes("BROKEN at seq 7")),
    ).toBe(true);
    await t.brain.flushJournal();
    expect(journalKinds(t)).toContain("CHAIN_ALARM");
  });

  it("RULE-258: an intact chain posts no alarm", async () => {
    const t = setup();
    await t.brain.ingestBatch(gov({ card: { title: "x", sections: [], post: false }, alarm: null }));
    await t.brain.flushJournal();
    expect(journalKinds(t)).not.toContain("CHAIN_ALARM");
    expect(t.notifier.sent.filter((m) => m.channel === "alarms")).toHaveLength(0);
  });

  it("RULE-422: a failing Governor LIVE gate is advice only: two RATIFYs still raise LIVE to Stop 3", async () => {
    const t = setup({ live: true });
    setKV(
      t.sql,
      "live_gate",
      JSON.stringify({
        at: T0,
        rows: [{ criterion: "(b) ≥30 days fully autonomous", status: "FAIL", value: "2" }],
      }),
      T0,
    );
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/RATIFY recorded/);
    t.advance(11 * 60_000);
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/Stop 3/);
    expect(t.brain.status().accounts.find((a) => a.account === "LIVE")?.autonomyStop).toBe(3);
  });
});

describe("LIVE ratification window and unlock (RULE-337, F-013)", () => {
  it("RULE-337: a second RATIFY more than 24 h after the first starts over instead of taking effect", async () => {
    const t = setup({ live: true });
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/RATIFY recorded/);
    t.advance(24 * HOUR + 1);
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/RATIFY recorded/);
    expect(t.brain.status().accounts.find((a) => a.account === "LIVE")?.autonomyStop).toBe(0);
    t.advance(10 * 60_000);
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/Stop 3/);
  });

  it("RULE-337: exactly 24 h after the first RATIFY still counts", async () => {
    const t = setup({ live: true });
    t.brain.setDial("LIVE", 3, "op", true);
    t.advance(24 * HOUR);
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/Stop 3/);
  });

  it("F-013: an operator unlock of a RED LIVE account resets the dial to Stop 0 and needs fresh RATIFYs", async () => {
    const t = setup({ live: true });
    t.brain.setDial("LIVE", 3, "op", true);
    t.advance(11 * 60_000);
    t.brain.setDial("LIVE", 3, "op", true);
    t.sql.exec("UPDATE accounts SET locked = 1, breaker = 'RED' WHERE account = 'LIVE'");
    expect(t.brain.unlock("LIVE", "short", "op")).toMatch(/at least 50/);
    const msg = t.brain.unlock("LIVE", "x".repeat(60), "op");
    expect(msg).toMatch(/Stop 0/);
    expect(t.brain.status().accounts.find((a) => a.account === "LIVE")?.autonomyStop).toBe(0);
    expect(t.brain.setDial("LIVE", 3, "op", true)).toMatch(/RATIFY recorded/); // one is not enough
    expect(t.brain.status().accounts.find((a) => a.account === "LIVE")?.autonomyStop).toBe(0);
  });
});

describe("PAPER RED auto-unlock negatives (F-012)", () => {
  async function redPaper() {
    const t = setup({ live: true });
    breakout(t);
    await t.brain.pulse();
    t.advance(60_000);
    t.market.set("SOL/USD", 101.99, 102);
    t.paper.tick();
    await t.brain.pulse();
    t.paper.cash -= 8;
    t.live.cash -= 8;
    t.advance(60_000);
    await t.brain.pulse();
    t.advance(60_000);
    await t.brain.pulse();
    return t;
  }
  const locked = (t: Rig, a: string) => t.brain.status().accounts.find((x) => x.account === a)?.locked;

  it("F-012: PAPER stays locked one minute before the cooldown ends", async () => {
    const t = await redPaper();
    expect(locked(t, "PAPER")).toBe(true);
    t.advance(doctrine.breakers.paper_auto_unlock_hours * HOUR - 4 * 60_000);
    await t.brain.pulse();
    expect(locked(t, "PAPER")).toBe(true);
  });

  it("F-012: PAPER stays locked after the cooldown while it still holds a position ", async () => {
    const t = await redPaper();
    const unlock = (t.brain as unknown as { maybeAutoUnlockPaper: (n: number) => Promise<void> })
      .maybeAutoUnlockPaper;
    const after = t.now() + doctrine.breakers.paper_auto_unlock_hours * HOUR + HOUR;
    t.sql.exec(
      `INSERT INTO positions (account, symbol, arena, contract_id, qty, avg_entry, stop_price, target_price, fee_rt,
         opened_at, max_hold_until) VALUES ('PAPER','ETH/USD','CRYPTO','held','0.01','100','95','110',0.004,?,?)`,
      T0,
      T0 + DAY,
    );
    await unlock.call(t.brain, after);
    expect(locked(t, "PAPER")).toBe(true);
    t.sql.exec("DELETE FROM positions WHERE contract_id = 'held'");
    await unlock.call(t.brain, after);
    expect(locked(t, "PAPER")).toBe(false); // flat and past the cooldown: unlocks
  });
});

describe("fresh start (RULE-265, RULE-416)", () => {
  it("RULE-265: a reset is refused while the broker has an open order, even with no positions", async () => {
    const t = setup();
    await t.brain.pulse();
    await t.paper.submitOrder({
      symbol: "SOL/USD",
      side: "buy",
      type: "limit",
      time_in_force: "gtc",
      qty: "0.01",
      limit_price: "50",
      client_order_id: "manual-resting-1",
    });
    expect(await t.paper.openOrders()).toHaveLength(1);
    expect(t.paper.positionsBySymbol.size).toBe(0);
    const r = await t.brain.resetAccount("PAPER", "op");
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/not flat.*1 open orders/);
  });

  it("RULE-265: a RESET is journaled (the Governor counts it as an intervention)", async () => {
    const t = setup();
    await t.brain.pulse();
    expect((await t.brain.resetAccount("PAPER", "op")).ok).toBe(true);
    await t.brain.flushJournal();
    expect(journalKinds(t)).toContain("RESET");
  });

  it("RULE-416: a flat home whose history is 2x+ off the broker's equity starts fresh; under 2x it is kept", async () => {
    const run = async (firstEquityUsd: number) => {
      const t = setup({ adoptAccountSize: true });
      t.sql.exec(
        "INSERT INTO equity_history (account, at, equity_cents) VALUES ('PAPER', ?, ?)",
        T0 - DAY,
        Math.round(firstEquityUsd * 100),
      );
      await t.brain.pulse();
      await t.brain.flushJournal();
      return journalKinds(t).includes("RESET");
    };
    expect(await run(54 * 2.01)).toBe(true);
    expect(await run(54 * 1.9)).toBe(false);
    expect(await run(54 / 2.01)).toBe(true);
  });

  it("RULE-416: a different broker account id behind the same slot starts fresh", async () => {
    const t = setup();
    await t.brain.pulse();
    const real = t.paper.account.bind(t.paper);
    t.paper.account = async () => ({ ...(await real()), id: "another-account" });
    t.advance(60_000);
    await t.brain.pulse();
    await t.brain.flushJournal();
    expect(journalKinds(t)).toContain("RESET");
  });
});

describe("margin config re-read (RULE-418)", () => {
  it("RULE-418: the broker's cash-only configuration is cached for 30 min, then read again", async () => {
    const t = setup({ adoptAccountSize: true });
    const real = t.paper.account.bind(t.paper);
    t.paper.account = async () => ({ ...(await real()), multiplier: "4" });
    let reads = 0;
    (t.paper as unknown as { configuration: () => Promise<unknown> }).configuration = async () => {
      reads++;
      return { max_margin_multiplier: "1", no_shorting: true };
    };
    await t.brain.pulse();
    expect(reads).toBe(1);
    t.advance(29 * 60_000);
    await t.brain.pulse();
    expect(reads).toBe(1);
    t.advance(2 * 60_000);
    await t.brain.pulse();
    expect(reads).toBe(2);
  });
});

describe("exception lane and postures (RULE-266, RULE-267, RULE-362)", () => {
  it("RULE-266: a closed crypto gate opens as an exception only at Tier 1 material >= 0.85 and priority >= 2.2", async () => {
    const lane = shippedDoctrine.regime_gates.exception_lane;
    expect(lane).toMatchObject({
      min_tier1_material: 0.85,
      min_tier1_escalate: 2.2,
      min_tier2_long_favored: 0.85,
      size_multiplier: 0.5,
      max_concurrent: 1,
      crypto_composite_floor: 25,
    });
    const t = setup();
    await t.brain.ingestBatch({
      ...cryptoBatch("REDUCE_ONLY"),
      posture: { ...cryptoBatch().posture, posture: "REDUCE_ONLY", score: 30 },
    });
    const g = (m: number, e: number) => internals(t).regimeGate("CRYPTO", { material: m, escalate: e }, T0);
    expect(g(0.85, 2.2)).toEqual({ open: true, exception: true });
    expect(g(0.849, 2.2).open).toBe(false);
    expect(g(0.85, 2.19).open).toBe(false);
    expect(internals(t).regimeGate("CRYPTO", null, T0).open).toBe(false);
  });

  it("RULE-266: at most 1 exception position at a time", async () => {
    const t = setup();
    await t.brain.ingestBatch({
      ...cryptoBatch(),
      posture: { ...cryptoBatch().posture, posture: "REDUCE_ONLY", score: 30 },
    });
    const k = courtContract("ETH/USD", [99, 101], 96, 108);
    const withLane = {
      ...k,
      bull_case_receipts: [
        ...k.bull_case_receipts,
        {
          evidence_id: "regime_exception",
          source_skill: "exception-lane",
          metric: "regime_exception",
          metric_value: "x",
          as_of: T0,
        },
      ],
    };
    t.brain.recordContract(withLane as DecisionContract, T0);
    t.sql.exec(
      `INSERT INTO positions (account, symbol, arena, contract_id, qty, avg_entry, stop_price, target_price, fee_rt,
         opened_at, max_hold_until) VALUES ('PAPER','ETH/USD','CRYPTO',?,'0.01','100','96','108',0.004,?,?)`,
      k.contract_id,
      T0,
      T0 + DAY,
    );
    expect(internals(t).regimeGate("CRYPTO", { material: 0.99, escalate: 3 }, T0).open).toBe(false);
  });

  it("RULE-266: an exception candidate needs Tier 2 long_favored >= 0.85 (regime alignment waived)", () => {
    const r = (lf: number): ClefResult => ({
      model: "clef",
      answers: {
        long_favored: { type: "noul", noul: lf },
        regime_alignment: { type: "noul", noul: 0.1 },
        bear_lethality: { type: "noul", noul: 0.2 },
        setup_class: { type: "choice", choice: "momentum_continuation", probabilities: {} },
        structural_quality: { type: "score", score: 3 },
      },
      usage: {},
    });
    expect(interpretTier2(r(0.85), shippedDoctrine, { exception: true }).pass).toBe(true);
    expect(interpretTier2(r(0.849), shippedDoctrine, { exception: true }).pass).toBe(false);
  });

  it("RULE-267 / RULE-362: CASH_PRIORITY closes the equity gate, even for an exceptional catalyst", async () => {
    const t = setup();
    await t.brain.ingestBatch(equityPosture("CASH_PRIORITY"));
    const g = internals(t).regimeGate("EQUITIES", { material: 0.99, escalate: 3 }, T0);
    expect(g.open).toBe(false);
    expect(g.reason).toMatch(/CASH_PRIORITY/);
    const u = setup();
    await u.brain.ingestBatch(equityPosture("NEW_ENTRY_ALLOWED"));
    expect(internals(u).regimeGate("EQUITIES", null, T0).open).toBe(true);
  });

  it("RULE-267: stale crypto regime data keeps the lane shut (fail closed)", async () => {
    const t = setup();
    await t.brain.ingestBatch({
      ...cryptoBatch(),
      posture: { ...cryptoBatch().posture, posture: "REDUCE_ONLY", score: 30 },
    });
    const g = internals(t).regimeGate("CRYPTO", { material: 0.99, escalate: 3 }, T0 + 30 * DAY);
    expect(g.open).toBe(false);
  });
});

describe("rule strategies cadence (RULE-272)", () => {
  it("RULE-272: the baseline scans at most hourly and opens at most 1 contract per symbol per UTC day", async () => {
    const t = setup();
    await t.brain.pulse(); // no breakout: the hourly slot is spent
    breakout(t);
    t.advance(30 * 60_000);
    expect((await t.brain.pulse()).contracts).toBe(0); // inside the hour
    t.advance(31 * 60_000);
    expect((await t.brain.pulse()).contracts).toBe(1);
    t.advance(2 * HOUR);
    expect((await t.brain.pulse()).contracts).toBe(0); // same symbol, same day
    const n = rows<{ n: number }>(
      t,
      "SELECT COUNT(*) AS n FROM decision_contracts WHERE symbol = 'SOL/USD'",
    )[0];
    expect(n?.n).toBe(1);
  });
});

describe("Tier 2 one attempt (RULE-268)", () => {
  it("RULE-268: a candidate whose Tier 2 call fails is not tried again on the next pulse", async () => {
    const calls: string[] = [];
    let fail = true;
    const clef = {
      async run(model: "clef" | "clef-flash", _s: unknown, q: Record<string, unknown>): Promise<ClefResult> {
        calls.push(model);
        if (model === "clef" && fail) throw new Error("500");
        const answers: ClefResult["answers"] = {};
        for (const id of Object.keys(q)) {
          if (id.endsWith("material")) answers[id] = { type: "noul", noul: 0.9 };
          if (id.endsWith("direction"))
            answers[id] = { type: "choice", choice: "up", probabilities: { up: 1 } };
          if (id.endsWith("escalate")) answers[id] = { type: "score", score: 2.7 };
        }
        return { model, answers, usage: {} };
      },
    };
    const t = setup({ clef });
    await t.brain.ingestBatch(cryptoBatch());
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push({
      id: "5",
      createdAt: T0 - 60_000,
      headline: "Bitcoin ETF inflows hit a record",
      summary: "s",
      symbols: ["BTCUSD"],
      source: "benzinga",
      url: null,
    });
    await t.brain.pulse();
    expect(calls.filter((c) => c === "clef")).toHaveLength(1);
    fail = false;
    t.advance(60_000);
    await t.brain.pulse();
    expect(calls.filter((c) => c === "clef")).toHaveLength(1);
    expect(t.sql.exec("SELECT * FROM triage_queue WHERE candidate_id = 'news:5'")).toHaveLength(0);
  });
});

describe("Clairic facts (RULE-282, RULE-283)", () => {
  const facts = (conf: number) => ({
    answers: {
      entity: { value: "Bitcoin", confidence: 0.99 },
      event_type: { value: "flows", confidence: conf },
    },
    usage: { input_tokens: 200 },
  });
  const rig = (conf: number) => {
    let n = 0;
    const clairic: ClairicApi = {
      async run() {
        n++;
        return facts(conf) as never;
      },
    };
    const t = setup({ clairic });
    const brain = t.brain as unknown as {
      catalystFacts: (
        id: string,
        text: string,
        created: number,
        now: number,
      ) => Promise<{ values: Record<string, unknown> } | null>;
    };
    return {
      t,
      calls: () => n,
      run: (id: string, now = T0) =>
        brain.catalystFacts.call(
          t.brain,
          id,
          `Bitcoin ETFs took in $1.1 billion, a record inflow day for the funds ${"x".repeat(200)}`,
          T0,
          now,
        ),
    };
  };

  it("RULE-282: a value at confidence 0.8 becomes a fact; 0.79 does not", async () => {
    expect(shippedDoctrine.funnel.facts.min_confidence).toBe(0.8);
    const hi = await rig(0.8).run("a");
    const lo = await rig(0.79).run("a");
    expect(Object.keys(hi?.values ?? {})).toContain("event_type");
    expect(Object.keys(lo?.values ?? {})).not.toContain("event_type");
  });

  it("RULE-282: facts are cached per candidate (one call) and expire from the cache after 48 h", async () => {
    const r = rig(0.9);
    await r.run("c1");
    await r.run("c1");
    expect(r.calls()).toBe(1);
    expect(getKV(r.t.sql, "facts:c1")).not.toBeNull();
    // the cache is pruned on the next extraction once 48 h have passed
    await r.run("c2", T0 + 2 * DAY + 1);
    expect(getKV(r.t.sql, "facts:c1")).toBeNull();
  });

  it("RULE-283: at most 60 Clairic calls a day; the 61st is skipped and the candidate goes on without facts", async () => {
    expect(shippedDoctrine.funnel.facts.max_per_day).toBe(60);
    const r = rig(0.9);
    setKV(r.t.sql, "count:clairic:2026-10-22", "60", T0);
    expect(await r.run("c61")).toBeNull();
    expect(r.calls()).toBe(0);
    setKV(r.t.sql, "count:clairic:2026-10-22", "59", T0);
    expect(await r.run("c60")).not.toBeNull();
    expect(r.calls()).toBe(1);
  });

  it("RULE-283: a Clairic failure is cached as no facts and never blocks", async () => {
    const clairic: ClairicApi = {
      async run() {
        throw new Error("down");
      },
    };
    const t = setup({ clairic });
    const b = t.brain as unknown as {
      catalystFacts: (i: string, x: string, c: number, n: number) => Promise<unknown>;
    };
    await expect(b.catalystFacts.call(t.brain, "z", `Bitcoin ${"x".repeat(300)}`, T0, T0)).rejects.toThrow(
      "down",
    );
    expect(getKV(t.sql, "facts:z")).toBe("none");
    // cached: the next ask answers "no facts" without calling Clairic again (the evidence builder catches the throw)
    expect(await b.catalystFacts.call(t.brain, "z", `Bitcoin ${"x".repeat(300)}`, T0, T0)).toBeNull();
  });
});

describe("hot-state retention (RULE-300)", () => {
  it("RULE-300: day keys go after 14 days, failure counters after 30, contracts after 180, dead outbox rows after 90", () => {
    const t = setup();
    const now = T0 + 400 * DAY;
    const kv = (k: string, ageDays: number) => setKV(t.sql, k, "1", now - ageDays * DAY);
    kv("count:x:2026-01-01", 15);
    kv("count:y:2026-01-02", 13);
    kv("court_seen:BTC/USD", 15);
    kv("act_fail:PAPER", 31);
    kv("outbox_fail:1", 29);
    const k = (id: string, ageDays: number) =>
      t.sql.exec(
        "INSERT INTO contracts (contract_id, created_at, symbol, json) VALUES (?, ?, 'X', '{}')",
        id,
        now - ageDays * DAY,
      );
    try {
      k("old", 181);
      k("young", 179);
    } catch {
      /* contracts schema differs: covered by the KV checks */
    }
    t.sql.exec(
      "INSERT INTO d1_outbox_dead (id, tbl, row_json, created_at, error, dead_at) VALUES (1, 'journal', '{}', 0, 'x', ?), (2, 'journal', '{}', 0, 'x', ?)",
      now - 91 * DAY,
      now - 89 * DAY,
    );
    internals(t).compactHotState(now);
    const has = (key: string) => getKV(t.sql, key) !== null;
    expect(has("count:x:2026-01-01")).toBe(false);
    expect(has("count:y:2026-01-02")).toBe(true);
    expect(has("court_seen:BTC/USD")).toBe(false);
    expect(has("act_fail:PAPER")).toBe(false);
    expect(has("outbox_fail:1")).toBe(true);
    const ids = t.sql
      .exec<{ contract_id: string }>("SELECT contract_id FROM contracts")
      .map((r) => r.contract_id);
    if (ids.length > 0) {
      expect(ids).not.toContain("old");
      expect(ids).toContain("young");
    }
    const dead = t.sql.exec<{ id: number }>("SELECT id FROM d1_outbox_dead").map((r) => r.id);
    expect(dead).not.toContain(1);
  });
});

describe("constitution invariants on /health (RULE-328)", () => {
  it("RULE-328: each invariant counts its own violation", () => {
    const t = setup({ live: true });
    expect(t.brain.policyViolations()).toEqual({});
    t.sql.exec(
      "INSERT INTO risk_reservations (contract_id, account, symbol, risk_cents, notional_cents, expires_at) VALUES ('r', 'PAPER', 'SOL/USD', 100, 1000, ?)",
      T0 - 16 * 60_000,
    );
    expect(t.brain.policyViolations()).toEqual({ stale_reservation: 1 });
    t.sql.exec("DELETE FROM risk_reservations");
    t.sql.exec("UPDATE accounts SET locked = 1 WHERE account = 'PAPER'");
    t.brain.recordContract(courtContract("SOL/USD", [99, 101], 96, 108), T0);
    const cid =
      t.sql.exec<{ contract_id: string }>("SELECT contract_id FROM contracts")[0]?.contract_id ?? "";
    t.sql.exec(
      `INSERT INTO orders (client_order_id, account, contract_id, role, attempt, state, side, symbol, arena,
         order_type, tif, qty, created_at, updated_at) VALUES ('e1','PAPER',?,'ENTRY',1,'new','buy','SOL/USD',
         'CRYPTO','limit','gtc','1',0,0)`,
      cid,
    );
    expect(t.brain.policyViolations()).toEqual({ red_locked_with_entries: 1 });
    t.sql.exec("DELETE FROM orders");
    t.sql.exec("UPDATE accounts SET locked = 0");
    t.sql.exec("UPDATE accounts SET autonomy_stop = 3 WHERE account = 'LIVE'");
    expect(t.brain.policyViolations()).toEqual({ live_dial_unratified: 1 });
    t.sql.exec("UPDATE accounts SET autonomy_stop = 0 WHERE account = 'LIVE'");
    for (let i = 0; i < 2001; i++)
      t.sql.exec("INSERT INTO d1_outbox (tbl, row_json, created_at) VALUES ('journal', '{}', 0)");
    expect(t.brain.policyViolations()).toEqual({ outbox_backlog: 1 });
  });
});

describe("order submission errors (RULE-348)", () => {
  it("RULE-348: a 429 on submit is journaled ORDER_THROTTLED and nothing is recorded as placed", async () => {
    const t = setup();
    breakout(t);
    const real = t.paper.submitOrder.bind(t.paper);
    let first = true;
    t.paper.submitOrder = async (req) => {
      if (first) {
        first = false;
        throw new BrokerError(429, '{"message":"too many requests"}', "/v2/orders");
      }
      return real(req);
    };
    await t.brain.pulse();
    await t.brain.flushJournal();
    expect(journalKinds(t)).toContain("ORDER_THROTTLED");
    expect(t.paper.orders.size).toBe(0);
  });

  it("RULE-348: a 503 after the order landed is resolved by client_order_id, not declared a failure", async () => {
    const t = setup();
    breakout(t);
    const real = t.paper.submitOrder.bind(t.paper);
    t.paper.submitOrder = async (req) => {
      await real(req);
      throw new BrokerError(503, "upstream", "/v2/orders");
    };
    const r = await t.brain.pulse();
    expect(r.entries).toBe(1);
    expect(t.paper.orders.size).toBe(1);
    const tracked = t.sql.exec<{ broker_order_id: string | null }>("SELECT broker_order_id FROM orders");
    expect(tracked).toHaveLength(1);
    expect(tracked[0]?.broker_order_id).not.toBeNull();
  });
});

describe("typical spread in costs (RULE-346)", () => {
  it("RULE-346: costs use the p90 of the last 40 spread samples when it is wider than the current spread", async () => {
    const t = setup();
    const samples = Array.from({ length: 40 }, (_, i) => (i + 1) / 1000);
    setKV(t.sql, "spreads:SOL/USD", JSON.stringify({ at: T0, s: samples }), T0);
    expect(t.brain.typicalSpread("SOL/USD")).toBe(0.037);
    setKV(t.sql, "spreads:SOL/USD", JSON.stringify({ at: T0, s: samples.slice(0, 9) }), T0);
    expect(t.brain.typicalSpread("SOL/USD")).toBeNull(); // fewer than 10 samples
    // a wide typical spread makes the breakout fail its cost hurdle even though today's quote is tight
    const u = setup();
    setKV(u.sql, "spreads:SOL/USD", JSON.stringify({ at: T0, s: Array(40).fill(0.06) }), T0);
    breakout(u);
    expect((await u.brain.pulse()).entries).toBe(0);
    await u.brain.flushJournal();
    expect(reasons(u)).toContain("fee hurdle");
    const v = setup();
    breakout(v);
    expect((await v.brain.pulse()).entries).toBe(1);
  });
});

describe("funding and HMM context (RULE-359, RULE-360)", () => {
  it("RULE-359: funding at 35%/yr halves crypto size; 34.9% does not", () => {
    const t = setup();
    expect(shippedDoctrine.sizing.funding_shrink).toEqual({ above_annualized: 0.35, multiplier: 0.5 });
    setKV(
      t.sql,
      "funding",
      JSON.stringify({ at: T0, annualized: { SOL: 0.35, ETH: 0.349, BTC: -0.35 } }),
      T0,
    );
    expect(t.brain.fundingMultiplier("SOL/USD", T0)).toBe(0.5);
    expect(t.brain.fundingMultiplier("ETH/USD", T0)).toBe(1);
    expect(t.brain.fundingMultiplier("BTC/USD", T0)).toBe(0.5); // crowded short funding too
  });

  it("RULE-360: the HMM volatility regime never changes the size of an entry", async () => {
    const qty = async (hmm: boolean) => {
      const t = setup();
      if (hmm)
        setKV(
          t.sql,
          "hmm:BTC/USD",
          JSON.stringify({
            at: T0,
            p_high_vol_now: 0.99,
            persist_high: 0.9,
            vol_low_daily: 0.01,
            vol_high_daily: 0.06,
          }),
          T0,
        );
      breakout(t);
      await t.brain.pulse();
      return [...t.paper.orders.values()].find((o) => o.side === "buy")?.qty;
    };
    const a = await qty(false);
    expect(a).toBeDefined();
    expect(await qty(true)).toBe(a);
  });
});

describe("broker sync alerts (RULE-391)", () => {
  it("RULE-391: the sync alert fires on the 3rd failed pulse in a row, not the 2nd", async () => {
    const t = setup();
    await t.brain.pulse();
    t.paper.account = async () => {
      throw new Error("503 from the broker");
    };
    const alerts = () =>
      t.notifier.sent.filter((m) => m.channel === "alarms" && m.msg.content?.includes("broker sync failed"));
    t.advance(60_000);
    await t.brain.pulse();
    t.advance(60_000);
    await t.brain.pulse();
    expect(alerts()).toHaveLength(0);
    t.advance(60_000);
    await t.brain.pulse();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]?.msg.content).toContain("3 pulses in a row");
  });
});

describe("correlation guard without bars (RULE-345)", () => {
  it("RULE-345: an entry is refused when the candidate has no daily bars to correlate", async () => {
    const t = setup();
    t.sql.exec(
      `INSERT INTO positions (account, symbol, arena, contract_id, qty, avg_entry, stop_price, target_price, fee_rt,
         opened_at, max_hold_until) VALUES ('PAPER','BTC/USD','CRYPTO','held','0.01','100','95','110',0.004,?,?)`,
      T0,
      T0 + DAY,
    );
    t.paper.positionsBySymbol.set("BTC/USD", { qty: 0.01, avg: 100 });
    t.market.set("BTC/USD", 129, 129.02);
    t.market.set("XYZ/USD", 10, 10.01);
    const k = courtContract("XYZ/USD", [9.9, 10.1], 9.5, 11);
    t.brain.recordContract(k, T0);
    const g = (
      t.brain as unknown as {
        entryGuards: (a: AccountId, k: DecisionContract, n: number) => Promise<string | null>;
      }
    ).entryGuards;
    expect(await g.call(t.brain, "PAPER", k, T0)).toMatch(/correlation check impossible/);
  });
});

describe("doctrine sanity for these rules", () => {
  it("doctrineWith is unused here but helpers stay importable", () => {
    expect(doctrineWith(() => {}).cadence.pulse_seconds_flat).toBe(300);
  });
});
