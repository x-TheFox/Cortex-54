/**
 * Rules-register gaps (the rules register): behaviour that the docs promise and no other test pins.
 * Each test names the rule id(s) and the doc/ADR it comes from.
 */
import { describe, expect, it } from "vitest";
import type { ClefAnswer, ClefApi, ClefQuestion, ClefResult } from "../src/clef/ClefClient.ts";
import { DecisionContractSchema } from "../src/contracts/decision-contract.ts";
import type { Doctrine } from "../src/contracts/doctrine.ts";
import { Brain } from "../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";
import { type LlmProvider, LlmRouter } from "../src/court/llm.ts";
import { NullNotifier } from "../src/discord/notifier.ts";
import type { AccountId } from "../src/lib/ids.ts";
import { floorToIncrement } from "../src/lib/num.ts";
import { sizePosition } from "../src/risk/PositionSizer.ts";
import { validateEntry } from "../src/risk/PreTradeValidator.ts";
import type { Bar } from "../src/strategy/indicators.ts";
import { account, contract, input } from "./fixtures/validator.ts";
import { constitution as c, doctrine as d, doctrineWith } from "./helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "./sim/FakeBroker.ts";
import { memoryD1, memorySql } from "./sim/sqlite.ts";

const T0 = Date.UTC(2026, 9, 22, 12, 0, 0);
const DAY = 86_400_000;

function rising(n: number, start: number): Bar[] {
  return Array.from({ length: n }, (_, i) => ({
    t: T0 - (n - i) * DAY,
    o: start + i,
    h: start + i + 1,
    l: start + i - 1,
    c: start + i,
    v: 1,
  }));
}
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

function setup(opts: { clef?: ClefApi; llm?: LlmRouter; d?: Doctrine } = {}) {
  let now = T0;
  const clock = () => now;
  const market = new Market(clock);
  market.bars["BTC/USD"] = rising(30, 100);
  market.bars["SOL/USD"] = flat(30, 100);
  market.set("SOL/USD", 100, 100.02);
  const paper = new FakeBroker(market, 54, clock);
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  const d1 = memoryD1();
  const notifier = new NullNotifier();
  const brokers: Partial<Record<AccountId, FakeBroker>> = { PAPER: paper };
  const brain = new Brain({
    sql,
    d: opts.d ?? d,
    c,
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
  });
  brain.init({ test: true });
  return {
    brain,
    sql,
    d1,
    notifier,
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

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const setCount = (t: T, key: string, n: number) =>
  t.sql.exec(
    "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
    `count:${key}:${day(t.now())}`,
    String(n),
    t.now(),
  );
const count = (t: T, key: string): number =>
  Number(
    t.sql.exec<{ value: string }>(
      "SELECT value FROM settings WHERE key = ?",
      `count:${key}:${day(t.now())}`,
    )[0]?.value ?? 0,
  );
const queueRows = (t: T) =>
  t.sql.exec<{ candidate_id: string; tier: number }>(
    "SELECT candidate_id, tier FROM triage_queue ORDER BY candidate_id",
  );
const enqueue = (t: T, id: string, tier: number, headline = `Headline ${id}`) =>
  t.sql.exec(
    "INSERT INTO triage_queue (candidate_id, tier, symbol, payload_json, enqueued_at) VALUES (?, ?, 'BTC/USD', ?, ?)",
    id,
    tier,
    JSON.stringify({
      symbols: ["BTCUSD"],
      headline,
      summary: "s",
      source: "benzinga",
      tier1: { material: 0.9, direction: "up", escalate: 2.7 },
      createdAt: t.now() - 5 * 60_000,
    }),
    t.now(),
  );

/** Clef that answers by question id (item prefixes stripped) and counts calls per model. */
class ScriptedClef implements ClefApi {
  calls: string[] = [];
  fail: Error | null = null;
  constructor(private readonly a: Record<string, ClefAnswer>) {}
  async run(
    model: "clef-flash" | "clef",
    _state: unknown,
    questions: Record<string, ClefQuestion>,
  ): Promise<ClefResult> {
    this.calls.push(model);
    if (this.fail) throw this.fail;
    const answers: ClefResult["answers"] = {};
    for (const id of Object.keys(questions)) {
      const a = this.a[id.replace(/^i\d+\./, "")];
      if (a) answers[id] = a;
    }
    return { model, answers, usage: { input_tokens: 800, output_tokens: 0 } };
  }
}
const lowMaterial: Record<string, ClefAnswer> = {
  material: { type: "noul", noul: 0.1 },
  direction: { type: "choice", choice: "up", probabilities: { up: 0.8, down: 0.1, unclear: 0.1 } },
  escalate: { type: "score", score: 0.1 },
};
const passAnswers: Record<string, ClefAnswer> = {
  ...lowMaterial,
  material: { type: "noul", noul: 0.9 },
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

describe("funnel caps (CLAUDE.md §3 funnel table; doctrine funnel.*)", () => {
  // RULE-089
  it("Tier 1 makes at most funnel.tier1.max_batches_per_pulse (8) clef-flash calls per pulse", async () => {
    expect(d.funnel.tier1.max_batches_per_pulse).toBe(8);
    const clef = new ScriptedClef(lowMaterial);
    const t = setup({ clef });
    for (let i = 0; i < 12; i++) enqueue(t, `n${String(i).padStart(2, "0")}`, 1);
    const r = await t.brain.pulse();
    expect(clef.calls.filter((m) => m === "clef-flash")).toHaveLength(8);
    expect(r.triaged).toBe(8);
    expect(queueRows(t).filter((q) => q.tier === 1)).toHaveLength(4); // the rest wait for the next pulse
    await t.brain.pulse();
    expect(clef.calls.filter((m) => m === "clef-flash")).toHaveLength(12);
    expect(queueRows(t)).toHaveLength(0);
  });

  // RULE-091
  it("Tier 2 runs at most once per pulse", async () => {
    const clef = new ScriptedClef(passAnswers);
    const t = setup({ clef });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    for (const id of ["a", "b", "c"]) enqueue(t, id, 2);
    const r = await t.brain.pulse();
    expect(clef.calls.filter((m) => m === "clef")).toHaveLength(1);
    expect(r.tier2).toBe(1);
    expect(count(t, "tier2")).toBe(1);
    expect(queueRows(t)).toHaveLength(3); // a (now tier 3) + b + c still waiting; nothing was processed twice
    expect(queueRows(t).filter((q) => q.tier === 2)).toHaveLength(2);
  });

  // RULE-091
  it("Tier 2 stops at funnel.tier2.max_per_day (40)", async () => {
    expect(d.funnel.tier2.max_per_day).toBe(40);
    const clef = new ScriptedClef(passAnswers);
    const t = setup({ clef });
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    setCount(t, "tier2", 39);
    enqueue(t, "last", 2);
    enqueue(t, "over", 2);
    await t.brain.pulse();
    expect(clef.calls.filter((m) => m === "clef")).toHaveLength(1); // the 40th is allowed
    expect(count(t, "tier2")).toBe(40);
    t.advance(60_000);
    await t.brain.pulse();
    expect(clef.calls.filter((m) => m === "clef")).toHaveLength(1); // the 41st is not
    expect(count(t, "tier2")).toBe(40);
    expect(queueRows(t).find((q) => q.candidate_id === "over")?.tier).toBe(2); // waits for tomorrow
  });

  // RULE-093: ADR-097 makes hearings unlimited only for pools with a paid or local model; this is the free default.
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
  const courtSetup = async () => {
    let now = T0;
    const provider: LlmProvider = {
      async complete() {
        return { text: bullJson, inputTokens: 100, outputTokens: 50 };
      },
    };
    const llm = new LlmRouter({ gemini: provider, groq: provider }, d, () => now);
    const t = setup({ clef: new ScriptedClef(passAnswers), llm });
    now = T0;
    await t.brain.ingestBatch(cryptoBatch);
    t.market.set("BTC/USD", 130, 130.02);
    return t;
  };

  it("the court convenes at most one sprint per pulse", async () => {
    const t = await courtSetup();
    for (const id of ["x1", "x2", "x3"]) enqueue(t, id, 3);
    await t.brain.pulse();
    expect(count(t, "court")).toBe(1);
    expect(queueRows(t)).toHaveLength(2); // one shot per candidate, one candidate per pulse
  });

  it("the court stops at funnel.tier3.max_sprints_per_day (12) on a free pool", async () => {
    expect(d.funnel.tier3.max_sprints_per_day).toBe(12);
    const t = await courtSetup();
    setCount(t, "court", 11);
    enqueue(t, "twelfth", 3);
    enqueue(t, "thirteenth", 3);
    await t.brain.pulse();
    expect(count(t, "court")).toBe(12);
    expect(queueRows(t).map((q) => q.candidate_id)).toEqual(["thirteenth"]);
    t.advance(60_000);
    await t.brain.pulse();
    expect(count(t, "court")).toBe(12); // capped
    expect(queueRows(t).map((q) => q.candidate_id)).toEqual(["thirteenth"]); // untouched, waits for tomorrow
  });

  // RULE-333: docs/DECISIONS.md:701 (audit W1-20)
  it("a Tier 1 candidate that Clef fails on 3 times is retired with a TIER1 rejection", async () => {
    const clef = new ScriptedClef(lowMaterial);
    clef.fail = new Error("model unavailable");
    const t = setup({ clef });
    enqueue(t, "poison", 1);
    for (let i = 1; i <= 2; i++) {
      await t.brain.pulse();
      t.advance(60_000);
      expect(queueRows(t).map((q) => q.candidate_id)).toEqual(["poison"]); // tries 1 and 2: still queued
    }
    await t.brain.pulse();
    expect(queueRows(t)).toHaveLength(0); // third failure retires it
    await t.brain.flushJournal();
    const rej = t.d1.db
      .prepare("SELECT stage, reason_codes FROM rejections WHERE candidate_id = 'poison'")
      .all() as { stage: string; reason_codes: string }[];
    expect(rej).toHaveLength(1);
    expect(rej[0]?.stage).toBe("TIER1");
    expect(rej[0]?.reason_codes).toContain("Clef failed 3 times");
  });
});

describe("PreTradeValidator gates (constitution hard_limits)", () => {
  const reasons = (over: Partial<typeof input>, doc = d) => {
    const r = validateEntry({ ...input, ...over }, doc, c);
    return r.ok ? [] : r.reasons;
  };

  // RULE-037
  it("refuses the 31st order of the day (max_orders_per_day_per_account = 30)", () => {
    expect(c.hard_limits.max_orders_per_day_per_account).toBe(30);
    expect(reasons({ account: { ...account, ordersToday: 29 } })).not.toContain("daily order cap reached");
    expect(validateEntry({ ...input, account: { ...account, ordersToday: 29 } }, d, c).ok).toBe(true);
    expect(reasons({ account: { ...account, ordersToday: 30 } })).toContain("daily order cap reached");
    expect(reasons({ account: { ...account, ordersToday: 31 } })).toContain("daily order cap reached");
  });

  // RULE-041
  it("the constitution's 180 s quote cap applies even if doctrine is looser", () => {
    expect(c.hard_limits.max_quote_staleness_seconds).toBe(180);
    const loose = doctrineWith((x) => {
      x.staleness.quote_seconds = 600;
    });
    const at = (ageS: number) => {
      const now = 1_000 + ageS * 1000;
      return reasons({ now, account: { ...account, reconciledAt: now } }, loose);
    };
    expect(at(179)).not.toContain("quote is stale");
    expect(at(181)).toContain("quote is stale");
    expect(at(300)).toContain("quote is stale");
    // and a tighter doctrine still wins over the constitution
    const tight = doctrineWith((x) => {
      x.staleness.quote_seconds = 30;
    });
    const now = 1_000 + 31_000;
    expect(reasons({ now, account: { ...account, reconciledAt: now } }, tight)).toContain("quote is stale");
  });

  // RULE-042
  it("reconciliation older than 600 s refuses entries", () => {
    expect(c.hard_limits.max_reconcile_age_seconds).toBe(600);
    const now = 1_000 + 2_000; // quote is 2 s old
    const withRecon = (ageS: number) =>
      reasons({
        now,
        market: { bid: 100, ask: 100.05, quoteAt: now },
        account: { ...account, reconciledAt: now - ageS * 1000 },
      });
    expect(withRecon(599)).not.toContain("broker state not reconciled recently");
    expect(withRecon(600)).not.toContain("broker state not reconciled recently"); // limit is "older than"
    expect(withRecon(601)).toContain("broker state not reconciled recently");
  });

  // RULE-353
  it("refuses a crossed quote (bid > ask) and prices a normal one at the bid", () => {
    expect(reasons({ market: { bid: 100.1, ask: 100.0, quoteAt: 1_000 } })).toContain("invalid quote");
    expect(reasons({ market: { bid: 0, ask: 100.0, quoteAt: 1_000 } })).toContain("invalid quote");
    const ok = validateEntry(input, d, c);
    expect(ok.ok && ok.entryPrice).toBe(input.market.bid); // passive limit at the bid, inside the zone
  });

  // RULE-433: audit F-A2-04. Equity sells pay a $0.01 minimum regulatory fee, so a tiny real order pays a bigger rate.
  describe("fee hurdle and per-trade risk are re-checked at the actual order size", () => {
    const equity = (over: object) => ({
      ...contract,
      arena: "EQUITIES" as const,
      proposed_conviction: 1,
      atr: 0.5,
      ...over,
    });
    const k = (target: string, stop = "98") =>
      equity({
        invalidation_criteria: { ...contract.invalidation_criteria, stop_price: stop },
        entry_plan: { ...contract.entry_plan, targets: [target] },
      });

    it("a 1% target clears the hurdle at the largest notional but not at the real (tiny) one", () => {
      const r = validateEntry({ ...input, contract: k("101") }, d, c);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reasons[0]).toMatch(/fee hurdle at the real order size/);
      // a 2% target clears it at the same size
      const ok = validateEntry({ ...input, contract: k("102") }, d, c);
      expect(ok.ok).toBe(true);
      if (ok.ok) expect(ok.sizing.notionalUsd).toBeLessThan(3); // the order really is tiny
    });

    it("risk including the higher real fee is held to the constitution's per-trade cap", () => {
      const wide = equity({
        proposed_conviction: 10,
        win_prob_used: 0.95,
        bear_lethality: 0,
        atr: 1,
        invalidation_criteria: { ...contract.invalidation_criteria, stop_price: "92" },
        entry_plan: { ...contract.entry_plan, targets: ["130"] },
      });
      const r = validateEntry(
        {
          ...input,
          contract: wide,
          market: { bid: 100, ask: 100, quoteAt: 1_000 }, // zero spread: a full-risk order sits exactly on the cap
          asset: { ...input.asset, qtyIncrement: 1e-9, minQty: 0 },
        },
        d,
        c,
      );
      expect(r).toEqual({ ok: false, reasons: ["U3 per-trade risk (real fees)"] });
    });
  });
});

describe("DecisionContract schema (constitution U1/U2)", () => {
  // RULE-006, RULE-067: conviction is an integer 1..10 (docs: models output conviction 1-10 only)
  it("conviction outside 1..10 (or non-integer) fails the schema", () => {
    const parse = (n: number) => DecisionContractSchema.safeParse({ ...contract, proposed_conviction: n });
    expect(parse(5).success).toBe(true);
    expect(parse(1).success).toBe(true);
    expect(parse(10).success).toBe(true);
    expect(parse(0).success).toBe(false);
    expect(parse(11).success).toBe(false);
    expect(parse(-3).success).toBe(false);
    expect(parse(5.5).success).toBe(false);
    expect(parse(Number.NaN).success).toBe(false);
  });
});

describe("rounding direction (CLAUDE.md §6: round quantity down, risk up)", () => {
  // RULE-107
  it("the sizer floors quantity to the increment, so the order never exceeds the risk-bound size", () => {
    const base = {
      equityUsd: 54,
      rung: d.rungs.R1,
      conviction: 7,
      pWin: 0.66,
      bearLethality: 0.4,
      reputationWeight: 1,
      breakerMultiplier: 1,
      entry: 100,
      stop: 96,
      atr: 2,
      feeRt: 0.004,
      spreadFrac: 0.001,
      availableCashUsd: 54,
      heatRoomUsd: 54 * 0.12,
      minNotionalUsd: 1,
      minQty: 0.01,
      qtyIncrement: 0.05,
    };
    const r = sizePosition(base, d);
    if (!r.ok) throw new Error(r.reasons.join("; "));
    const unrounded = (54 * r.rEff) / r.dStop / 100; // ≈ 0.12 units
    expect(unrounded).toBeGreaterThan(0.1);
    expect(unrounded).toBeLessThan(0.15);
    expect(r.qty).toBe("0.10"); // down to 0.10, not up to 0.15
    expect(Number(r.qty)).toBeLessThanOrEqual(unrounded);
    expect(r.riskUsd).toBeLessThanOrEqual(54 * r.rEff + 1e-9);
    expect(floorToIncrement(0.149999, 0.05)).toBe("0.10");
  });

  // RULE-107: the Brain stores risk and notional in whole cents rounded up (Brain.ts executeEntry)
  it("the reserved/recorded order risk and notional are rounded UP to whole cents", async () => {
    const t = setup();
    t.market.set("SOL/USD", 102, 102.02); // breakout of the 101 prior high
    await t.brain.pulse();
    const o = [...t.paper.orders.values()].find((x) => x.side === "buy");
    expect(o).toBeDefined();
    const row = t.sql.exec<{ risk_cents: number; notional_cents: number }>(
      "SELECT risk_cents, notional_cents FROM orders WHERE role = 'ENTRY'",
    )[0];
    const qty = Number(o?.qty);
    const notionalUsd = qty * 102;
    expect(Number.isInteger(row?.risk_cents)).toBe(true);
    expect(row?.notional_cents).toBe(Math.ceil(notionalUsd * 100 - 1e-9));
    expect((row?.notional_cents ?? 0) / 100).toBeGreaterThanOrEqual(notionalUsd - 1e-9);
    // risk is at least the raw stop distance (98) and is never rounded below its exact value
    expect((row?.risk_cents ?? 0) / 100).toBeGreaterThanOrEqual(qty * (102 - 98));
    expect((row?.risk_cents ?? 0) / 100).toBeLessThanOrEqual(
      54 * c.hard_limits.max_per_trade_risk_pct + 0.01,
    );
  });
});

describe("No contract, no order (constitution U1; RULE-004, RULE-059, RULE-066)", () => {
  it("every entry the Brain sends has a persisted contract first", async () => {
    const t = setup();
    t.market.set("SOL/USD", 102, 102.02);
    await t.brain.pulse();
    const entry = t.sql.exec<{ contract_id: string }>(
      "SELECT contract_id FROM orders WHERE role = 'ENTRY'",
    )[0];
    expect(entry).toBeDefined();
    expect(
      t.sql.exec("SELECT contract_id FROM contracts WHERE contract_id = ?", entry?.contract_id ?? ""),
    ).toHaveLength(1);
  });

  // U1: "schema-valid DecisionContract persisted before submission". executeEntry is public and does not check that
  // the contract was recorded, so a caller that skips recordContract still gets an order.
  it("SAV-ENG-013 (fixed): executeEntry refuses a contract that was never persisted", async () => {
    const t = setup();
    await t.brain.pulse(); // reconcile first so the account is otherwise tradable
    const k = {
      ...contract,
      contract_id: "01928f4e-7b2a-7c3d-8e4f-aaaaaaaaaaaa",
      created_at: T0,
    };
    expect(t.sql.exec("SELECT contract_id FROM contracts WHERE contract_id = ?", k.contract_id)).toHaveLength(
      0,
    );
    const ok = await t.brain.executeEntry("PAPER", k, { bid: 100, ask: 100.02, at: t.now() });
    expect(ok).toBe(false);
    expect(t.paper.orders.size).toBe(0);
  });

  it("a schema-invalid contract never reaches the broker", async () => {
    const t = setup();
    await t.brain.pulse();
    const bad = {
      ...contract,
      contract_id: "01928f4e-7b2a-7c3d-8e4f-bbbbbbbbbbbb",
      created_at: T0,
      proposed_conviction: 11,
    };
    const ok = await t.brain.executeEntry("PAPER", bad, { bid: 100, ask: 100.02, at: t.now() });
    expect(ok).toBe(false);
    expect(t.paper.orders.size).toBe(0);
    await t.brain.flushJournal();
    const why = t.d1.db.prepare("SELECT reason_codes FROM rejections").all() as { reason_codes: string }[];
    expect(why.some((w) => w.reason_codes.includes("conviction"))).toBe(true);
  });
});

describe("journal anchor (constitution U7; RULE-022, RULE-080)", () => {
  it("posts the daily chain head to the notifier at the day roll", async () => {
    const t = setup();
    await t.brain.pulse();
    const anchors = () =>
      t.notifier.sent.filter((m) => m.channel === "briefs" && m.msg.content?.startsWith("🔗 Journal anchor"));
    expect(anchors()).toHaveLength(1);
    await t.brain.flushJournal();
    const roll = t.d1.db
      .prepare("SELECT payload_json AS payload FROM journal WHERE kind = 'DAY_ROLL' ORDER BY seq")
      .all() as {
      payload: string;
    }[];
    expect(roll).toHaveLength(1);
    const head = (JSON.parse(roll[0]?.payload ?? "{}") as { head: { seq: number; sha: string } }).head;
    const text = anchors()[0]?.msg.content ?? "";
    expect(text).toContain(day(T0));
    expect(text).toContain(`seq ${head.seq}`);
    expect(text).toContain(head.sha);
    // same day: no second anchor; next UTC day: a new one
    t.advance(300_000);
    await t.brain.pulse();
    expect(anchors()).toHaveLength(1);
    t.advance(DAY);
    await t.brain.pulse();
    expect(anchors()).toHaveLength(2);
    expect(anchors()[1]?.msg.content).toContain(day(T0 + DAY + 300_000));
  });
});

describe("broker-side accounting", () => {
  const orphan = (t: T, coid: string, qty: string, limit: string) => {
    t.paper.orders.set("sim-orphan", {
      id: "sim-orphan",
      client_order_id: coid,
      status: "new",
      symbol: "SOL/USD",
      asset_class: "crypto",
      side: "buy",
      type: "limit",
      time_in_force: "gtc",
      qty,
      notional: null,
      filled_qty: "0",
      filled_avg_price: null,
      limit_price: limit,
      stop_price: null,
      created_at: new Date(T0).toISOString(),
      updated_at: new Date(T0).toISOString(),
      triggered: false,
    });
  };

  // RULE-349: docs/DECISIONS.md:743 (W3-15)
  it("an adopted entry order with no matching contract counts its full notional as heat", async () => {
    const t = setup();
    orphan(t, "c54-P-deadbeef-E-1", "0.1", "99"); // $9.90 resting below the ask; no contract anywhere
    await t.brain.pulse();
    const row = t.sql.exec<{ contract_id: string; risk_cents: number; notional_cents: number }>(
      "SELECT contract_id, risk_cents, notional_cents FROM orders WHERE client_order_id = 'c54-P-deadbeef-E-1'",
    )[0];
    expect(row?.contract_id).toBe("ADOPTED-deadbeef");
    expect(row?.notional_cents).toBe(990);
    expect(row?.risk_cents).toBe(990); // fail closed: the whole notional is risk
    const view = t.brain.accountView("PAPER", t.now());
    expect(view?.heatUsedUsd).toBeGreaterThanOrEqual(9.9 - 1e-9);
    expect(view?.heldOrPendingSymbols).toContain("SOL/USD");
    await t.brain.flushJournal();
    const j = t.d1.db
      .prepare("SELECT payload_json AS payload FROM journal WHERE kind = 'ORDER_ADOPTED'")
      .all() as {
      payload: string;
    }[];
    expect(JSON.parse(j[0]?.payload ?? "{}")).toMatchObject({ risk_cents: 990, matched_contract: false });
  });

  it("an adopted entry order whose contract is known re-derives risk from the contract's stop", async () => {
    const t = setup();
    const k = { ...contract, created_at: T0 }; // id ends …7c8d9e0f, stop 92
    t.brain.recordContract(k, T0);
    orphan(t, "c54-P-7c8d9e0f-E-1", "0.1", "99");
    await t.brain.pulse();
    const row = t.sql.exec<{ contract_id: string; risk_cents: number }>(
      "SELECT contract_id, risk_cents FROM orders WHERE client_order_id = 'c54-P-7c8d9e0f-E-1'",
    )[0];
    expect(row?.contract_id).toBe(k.contract_id);
    expect(row?.risk_cents).toBe(Math.ceil(0.1 * (99 - 92) * 100 - 1e-9)); // 70¢
    expect(t.brain.accountView("PAPER", t.now())?.heatUsedUsd).toBeGreaterThanOrEqual(0.7 - 1e-9);
  });

  // RULE-350: docs/DECISIONS.md:745 (W2-36, W3-09, W3-13); doctrine execution.exit_collar_bps = 75
  describe("BAD_PRINT", () => {
    const filledAt = async (price: number) => {
      const t = setup();
      t.market.set("SOL/USD", 102, 102.02);
      await t.brain.pulse(); // resting buy limit at 102.000
      const o = [...t.paper.orders.values()].find((x) => x.side === "buy");
      if (!o) throw new Error("no entry");
      const qty = Number(o.qty);
      o.status = "filled";
      o.filled_qty = String(qty);
      o.filled_avg_price = String(price);
      t.paper.cash -= qty * price;
      t.paper.positionsBySymbol.set("SOL/USD", { qty, avg: price });
      t.paper.acts.push({
        id: "act-bad",
        activity_type: "FILL",
        transaction_time: new Date(T0 + 30_000).toISOString(),
        type: "fill",
        price: String(price),
        qty: String(qty),
        side: "buy",
        symbol: "SOL/USD",
        order_id: o.id,
        net_amount: null,
      });
      t.advance(60_000);
      await t.brain.pulse();
      await t.brain.flushJournal();
      return (
        t.d1.db.prepare("SELECT payload_json AS payload FROM journal WHERE kind = 'BAD_PRINT'").all() as {
          payload: string;
        }[]
      ).map((r) => JSON.parse(r.payload) as { price: number; expected: number; bps: number });
    };

    it("a fill more than 75 bps through the order price is journaled BAD_PRINT", async () => {
      expect(d.execution.exit_collar_bps).toBe(75);
      const bad = await filledAt(103); // 98 bps worse than the 102.000 limit
      expect(bad).toHaveLength(1);
      expect(bad[0]).toMatchObject({ price: 103, expected: 102 });
      expect(bad[0]?.bps).toBeGreaterThan(75);
    });

    it("a fill inside the collar is not a bad print", async () => {
      expect(await filledAt(102.5)).toHaveLength(0); // 49 bps
    });
  });
});
