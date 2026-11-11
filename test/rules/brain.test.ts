/**
 * Rules register (first half): behaviour of the Brain pulse that a rule promises, exercised against the simulated
 * broker. Each test title starts with its rule id. `it.fails("RULE-xxx BUG: …")` marks a rule the code does not meet
 * yet; the assertion states the correct behaviour.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ClefAnswer, ClefApi, ClefQuestion, ClefResult } from "../../src/clef/ClefClient.ts";
import { ConstitutionSchema } from "../../src/contracts/constitution.ts";
import type { DecisionContract } from "../../src/contracts/decision-contract.ts";
import type { Doctrine } from "../../src/contracts/doctrine.ts";
import { effectiveRung } from "../../src/risk/rungs.ts";
import { doctrine, doctrineWith } from "../helpers.ts";
import {
  acct,
  breakout,
  DAY,
  HOUR,
  journalKinds,
  openPosition,
  ratifyLive,
  rejections,
  type Sim,
  setup,
  T0,
} from "./brain-setup.ts";

const enableLive = (d: Doctrine) => {
  const k = d.strategies.find((x) => x.id === "CRYPTO_BREAKOUT_BASELINE_V1");
  if (k) k.accounts = ["PAPER", "LIVE"];
};
const accountRow = (t: Sim, a: string) =>
  t.sql.exec<{
    rung: string;
    autonomy_stop: number;
    modeled_cost_cents: number;
    broker_equity_cents: number;
    hwm_cents: number;
    mode: string;
    mode_reason: string | null;
    locked: number;
    breaker: string;
  }>("SELECT * FROM accounts WHERE account = ?", a)[0];
const orders = (t: Sim) =>
  t.sql.exec<{
    client_order_id: string;
    account: string;
    contract_id: string;
    role: string;
    side: string;
    qty: string;
    limit_price: string | null;
    risk_cents: number;
    notional_cents: number;
    created_at: number;
    updated_at: number;
    state: string;
  }>("SELECT * FROM orders ORDER BY created_at, client_order_id");

describe("boot (RULE-001)", () => {
  const raw = readFileSync("config/constitution.json", "utf8");
  const sha = createHash("sha256").update(raw).digest("hex");

  it("RULE-001: a boot journals a BOOT row carrying the constitution SHA-256", async () => {
    const t = setup();
    t.brain.init({ constitution_sha256: sha, hot_schema_version: 1 });
    const boots = await journalKinds(t, "BOOT");
    expect(boots.some((b) => JSON.parse(b.payload_json).constitution_sha256 === sha)).toBe(true);
  });

  it("RULE-001: a constitution that fails its schema is refused (boot fails closed)", () => {
    const bad = JSON.parse(raw) as { untouchables: unknown[]; hard_limits: Record<string, unknown> };
    bad.untouchables = bad.untouchables.slice(0, 7);
    expect(() => ConstitutionSchema.parse(bad)).toThrow();
    const loose = JSON.parse(raw) as { hard_limits: Record<string, unknown> };
    loose.hard_limits.max_per_trade_risk_pct = 2; // not a fraction
    expect(() => ConstitutionSchema.parse(loose)).toThrow();
  });

  it("RULE-001: the constitution SHA is journaled when it changes and at least once per day", async () => {
    const t = setup();
    const info = { constitution_sha256: sha, hot_schema_version: 1 };
    t.brain.init(info);
    t.advance(60_000);
    t.brain.init(info); // a restart the same day with the same constitution: no extra row
    t.advance(86_400_000);
    t.brain.init(info); // the next day: journaled again
    t.brain.init({ ...info, constitution_sha256: "f".repeat(64) }); // changed: journaled at once
    await t.brain.pulse();
    const boots = (await journalKinds(t, "BOOT")).map((b) => JSON.parse(b.payload_json).constitution_sha256);
    expect(boots.filter((x) => x === sha)).toHaveLength(2);
    expect(boots).toContain("f".repeat(64));
  });
});

/** Opens a position, then crashes equity through RED. `keepPosition` removes the quote so the flatten can't fill. */
async function tripRed(t: Sim, opts: { keepPosition?: boolean } = {}) {
  await openPosition(t);
  if (opts.keepPosition) delete t.market.quotes["SOL/USD"];
  t.paper.cash -= 8;
  t.advance(60_000);
  await t.brain.pulse();
  t.advance(60_000);
  await t.brain.pulse();
}

describe("PAPER RED auto-unlock (RULE-017 / 075 / 118 / 205)", () => {
  const coolH = doctrine.breakers.paper_auto_unlock_hours;

  it("RULE-017: PAPER stays RED-locked before paper_auto_unlock_hours have passed, even when flat", async () => {
    const t = setup();
    await tripRed(t);
    expect(acct(t, "PAPER")?.locked).toBe(true);
    expect(acct(t, "PAPER")?.positions).toHaveLength(0);
    t.advance((coolH - 1) * HOUR);
    await t.brain.pulse();
    expect(acct(t, "PAPER")?.locked).toBe(true);
    t.advance(2 * HOUR);
    await t.brain.pulse();
    expect(acct(t, "PAPER")?.locked).toBe(false); // control: past the cooldown and flat → unlocks
  });

  it("RULE-017: PAPER stays RED-locked after the cooldown while a position is still open", async () => {
    const t = setup();
    await tripRed(t, { keepPosition: true });
    expect(acct(t, "PAPER")?.locked).toBe(true);
    expect(t.sql.exec("SELECT symbol FROM positions WHERE account = 'PAPER'")).toHaveLength(1);
    t.advance((coolH + 1) * HOUR);
    await t.brain.pulse();
    expect(acct(t, "PAPER")?.locked).toBe(true);
  });

  it("RULE-075: the doctrine cooldown is never shorter than the constitution floor, and the unlock writes a machine postmortem", async () => {
    expect(coolH).toBeGreaterThanOrEqual(12);
    const t = setup();
    await tripRed(t);
    t.advance(coolH * HOUR);
    await t.brain.pulse();
    const unlocks = await journalKinds(t, "UNLOCK");
    const p = JSON.parse(unlocks.at(-1)?.payload_json ?? "{}") as { by: string; postmortem: string };
    expect(p.by).toBe("auto");
    expect(p.postmortem).toMatch(/Automatic PAPER recovery/);
  });

  it("RULE-118: LIVE never self-unlocks from RED, however long it waits flat", async () => {
    const t = setup({ live: true });
    await t.brain.pulse();
    t.live.cash -= 20;
    t.advance(60_000);
    await t.brain.pulse();
    expect(acct(t, "LIVE")?.locked).toBe(true);
    for (let i = 0; i < 3; i++) {
      t.advance(coolH * HOUR);
      await t.brain.pulse();
    }
    expect(acct(t, "LIVE")?.locked).toBe(true);
  });

  it("RULE-205: RED flattens and locks; the auto-unlock only comes once flat and cooled down", async () => {
    const t = setup();
    await tripRed(t);
    expect((await journalKinds(t, "RED_LOCK")).length).toBe(1);
    expect((await journalKinds(t, "FLATTEN")).length).toBeGreaterThanOrEqual(1);
    expect(acct(t, "PAPER")?.locked).toBe(true);
  });
});

describe("capital ladder (RULE-026)", () => {
  it("RULE-026: a rung never promotes itself when equity grows; it only demotes", async () => {
    expect(effectiveRung("R1", 5_000, doctrine)).toBe("R1");
    expect(effectiveRung("R3", 50, doctrine)).toBe("R1");
    const t = setup();
    await t.brain.pulse();
    expect(accountRow(t, "PAPER")?.rung).toBe("R1");
    t.paper.cash += 446; // equity $500: R2/R3 territory by equity
    t.advance(60_000);
    await t.brain.pulse();
    expect(accountRow(t, "PAPER")?.rung).toBe("R1"); // promotion needs ratification, not equity
  });
});

describe("one brain, two accounts (RULE-058 / 119 / 172)", () => {
  it("RULE-058: one contract executes on PAPER and LIVE (once ratified), each sized on its own equity", async () => {
    const t = setup({ live: true, d: doctrineWith(enableLive), equity: 100, liveEquity: 54 });
    ratifyLive(t);
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.contracts).toBe(1);
    const buys = orders(t).filter((o) => o.role === "ENTRY");
    const p = buys.find((o) => o.account === "PAPER");
    const l = buys.find((o) => o.account === "LIVE");
    expect(p).toBeDefined();
    expect(l).toBeDefined();
    expect(Number(l?.qty)).toBeLessThan(Number(p?.qty)); // $54 LIVE sizes smaller than $100 PAPER
    expect(Number(l?.qty) * 102).toBeLessThanOrEqual(54 * 0.35 + 1e-9);
  });

  it("RULE-119: PAPER and LIVE orders of one thought reference the same contract_id", async () => {
    const t = setup({ live: true, d: doctrineWith(enableLive) });
    ratifyLive(t);
    breakout(t);
    await t.brain.pulse();
    const buys = orders(t).filter((o) => o.role === "ENTRY");
    expect(new Set(buys.map((o) => o.account))).toEqual(new Set(["PAPER", "LIVE"]));
    expect(new Set(buys.map((o) => o.contract_id)).size).toBe(1);
    expect(t.sql.exec("SELECT contract_id FROM contracts")).toHaveLength(1);
  });

  it("RULE-172: the shared contract id is encoded in both accounts' client_order_ids (P and L)", async () => {
    const t = setup({ live: true, d: doctrineWith(enableLive) });
    ratifyLive(t);
    breakout(t);
    await t.brain.pulse();
    const ids = orders(t)
      .filter((o) => o.role === "ENTRY")
      .map((o) => o.client_order_id);
    const short = ids.map((x) => x.split("-")[2]);
    expect(ids.some((x) => x.startsWith("c54-P-"))).toBe(true);
    expect(ids.some((x) => x.startsWith("c54-L-"))).toBe(true);
    expect(new Set(short).size).toBe(1);
  });
});

describe("pulse cadence (RULE-086 / 161 / 162)", () => {
  it("RULE-086: 300 s while flat (market closed), 60 s while exposed", async () => {
    const flat = setup();
    flat.paper.isOpen = false;
    expect((await flat.brain.pulse()).nextPulseSeconds).toBe(300);
    const exposed = setup();
    breakout(exposed);
    const r = await exposed.brain.pulse();
    expect(r.entries).toBe(1);
    expect(r.nextPulseSeconds).toBe(60);
  });

  it("RULE-086: a flat account pulses every 60 s while the equity session is open (in-session)", async () => {
    const t = setup();
    t.paper.isOpen = true;
    const r = await t.brain.pulse();
    expect(r.nextPulseSeconds).toBe(doctrine.cadence.pulse_seconds_exposed);
  });
});

/** An equity RULE contract the baseline equity strategy could emit. */
function equityContract(id: string, now: number): DecisionContract {
  return {
    contract_id: id,
    created_at: now,
    schema_version: 1,
    origin: "RULE",
    symbol: "AAPL",
    arena: "EQUITIES",
    strategy_id: "EQUITY_RSI2_PULLBACK_V1",
    thesis_summary: "AAPL pulled back into support inside an uptrend; invalid below 190.",
    bull_case_receipts: [{ evidence_id: "x", source_skill: "t", metric: "m", metric_value: 1, as_of: now }],
    bear_case_brief: "Deterministic rule: pullbacks can keep falling through support.",
    kill_criteria: ["Bid at or below 190"],
    invalidation_criteria: { stop_price: "190", max_hold_hours: 72 },
    entry_plan: { zone_low: "199", zone_high: "201", urgency: "NORMAL", targets: ["215"] },
    clef_probabilities: null,
    win_prob_used: 0.6,
    bear_lethality: 0,
    atr: 3,
    cost_and_fee_drag: { entry_fee_bps: 0, exit_fee_bps: 1, expected_slippage_bps: 5, cognitive_cost_usd: 0 },
    proposed_conviction: 5,
    models_used: [
      { role: "RULE", provider: "cortex", model: "x", family: "deterministic", prompt_version: "n/a" },
    ],
  };
}

describe("market session from the broker clock (RULE-101)", () => {
  it("RULE-101: an equity entry follows broker.clock(), not the UTC hour", async () => {
    // 15:00 UTC on a Thursday is inside the regular US session by the hour, but the broker says closed (a holiday)
    const t = setup();
    t.setNow(Date.UTC(2026, 9, 22, 15, 0, 0));
    t.market.set("AAPL", 200, 200.02);
    await t.brain.pulse();
    t.paper.isOpen = false;
    const k1 = equityContract("01928f4e-7b2a-7c3d-8e4f-5a6b7c8d9e01", t.now());
    t.brain.recordContract(k1, t.now());
    expect(await t.brain.executeEntry("PAPER", k1, { bid: 200, ask: 200.02, at: t.now() })).toBe(false);
    // 03:00 UTC is outside the session by the hour, but the broker says open: the session gate does not refuse
    t.setNow(Date.UTC(2026, 9, 23, 3, 0, 0));
    t.market.set("AAPL", 200, 200.02);
    t.paper.isOpen = true;
    const k2 = equityContract("01928f4e-7b2a-7c3d-8e4f-5a6b7c8d9e02", t.now());
    t.brain.recordContract(k2, t.now());
    await t.brain.executeEntry("PAPER", k2, { bid: 200, ask: 200.02, at: t.now() });
    const rej = await rejections(t);
    const closedFor = rej.filter((r) => r.reason_codes.includes("market closed"));
    expect(closedFor).toHaveLength(1);
  });
});

describe("money and time representations (RULE-125 / 126)", () => {
  it("RULE-125: ledgers, reservations and order risk are stored as integer cents", async () => {
    const t = setup();
    await openPosition(t);
    expect(orders(t).length).toBeGreaterThan(0);
    for (const o of orders(t)) {
      expect(Number.isInteger(o.risk_cents)).toBe(true);
      expect(Number.isInteger(o.notional_cents)).toBe(true);
    }
    const a = accountRow(t, "PAPER");
    for (const v of [a?.modeled_cost_cents, a?.broker_equity_cents, a?.hwm_cents])
      expect(Number.isInteger(v)).toBe(true);
    await t.brain.flushJournal();
    for (const f of t.d1.db.prepare("SELECT fee_cents FROM fills").all() as { fee_cents: number }[])
      expect(Number.isInteger(f.fee_cents)).toBe(true);
  });

  it("RULE-126: internal timestamps are epoch milliseconds UTC", async () => {
    const t = setup();
    await openPosition(t);
    const near = (x: number) => x > T0 - DAY && x < t.now() + DAY;
    for (const o of orders(t)) {
      expect(near(o.created_at)).toBe(true);
      expect(near(o.updated_at)).toBe(true);
    }
    for (const p of t.sql.exec<{ opened_at: number; max_hold_until: number }>("SELECT * FROM positions")) {
      expect(near(p.opened_at)).toBe(true);
      expect(p.max_hold_until - p.opened_at).toBe(72 * HOUR); // ms arithmetic, not seconds
    }
    await t.brain.flushJournal();
    for (const r of t.d1.db.prepare("SELECT ts FROM journal").all() as { ts: number }[])
      expect(near(r.ts)).toBe(true);
  });
});

/** Clef that answers by question id (item prefixes stripped) and records each call's model. */
class ScriptedClef implements ClefApi {
  calls: string[] = [];
  constructor(private readonly a: Record<string, ClefAnswer>) {}
  async run(model: "clef-flash" | "clef", _s: unknown, q: Record<string, ClefQuestion>): Promise<ClefResult> {
    this.calls.push(model);
    const answers: ClefResult["answers"] = {};
    for (const id of Object.keys(q)) {
      const x = this.a[id.replace(/^i\d+\./, "")];
      if (x) answers[id] = x;
    }
    return { model, answers, usage: { input_tokens: 800, output_tokens: 0 } };
  }
}
const passAnswers: Record<string, ClefAnswer> = {
  material: { type: "noul", noul: 0.9 },
  direction: { type: "choice", choice: "up", probabilities: { up: 0.8, down: 0.1, unclear: 0.1 } },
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
const enqueueTier2 = (t: Sim, id: string) =>
  t.sql.exec(
    "INSERT INTO triage_queue (candidate_id, tier, symbol, payload_json, enqueued_at) VALUES (?, 2, 'BTC/USD', ?, ?)",
    id,
    JSON.stringify({
      symbols: ["BTCUSD"],
      headline: `Headline ${id}`,
      summary: "s",
      source: "benzinga",
      tier1: { material: 0.9, direction: "up", escalate: 2.7 },
      createdAt: t.now() - 5 * 60_000,
    }),
    t.now(),
  );

describe("Workers AI budget gate (RULE-130)", () => {
  it("RULE-130: Tier 2 calls Clef when neurons allow, and skips the call when canSpendNeurons says no", async () => {
    const run = async (d: Doctrine) => {
      const clef = new ScriptedClef(passAnswers);
      const t = setup({ clef, d });
      await t.brain.ingestBatch(cryptoBatch);
      t.market.set("BTC/USD", 130, 130.02);
      enqueueTier2(t, "a");
      await t.brain.pulse();
      return { clef, t };
    };
    const ok = await run(doctrine);
    expect(ok.clef.calls.filter((m) => m === "clef")).toHaveLength(1);
    const starved = await run(
      doctrineWith((d) => {
        d.budgets.workers_ai_neurons_per_day.tier2 = 0.001;
      }),
    );
    expect(starved.clef.calls.filter((m) => m === "clef")).toHaveLength(0);
    expect(starved.t.sql.exec("SELECT candidate_id FROM triage_queue")).toHaveLength(1); // waits, not dropped
  });
});

describe("exits (RULE-163)", () => {
  it("RULE-163: a position past max_hold_hours (72 h) is exited with a time stop", async () => {
    const t = setup();
    await openPosition(t);
    expect(acct(t, "PAPER")?.positions).toHaveLength(1);
    t.advance(73 * HOUR);
    t.market.set("SOL/USD", 102.5, 102.52); // between stop and target: only the clock can end it
    await t.brain.pulse();
    const starts = (await journalKinds(t, "EXIT_START")).map((r) => JSON.parse(r.payload_json).reason);
    expect(starts).toContain("TIME_STOP");
  });
});

describe("risk reservations (RULE-165 / 166)", () => {
  it("RULE-165: a failed submit releases its reservation", async () => {
    const t = setup();
    breakout(t);
    t.paper.failNextSubmit = '{"message":"rejected"}';
    const r = await t.brain.pulse();
    expect(r.contracts).toBe(1);
    expect(r.entries).toBe(0);
    expect(await journalKinds(t, "ORDER_FAILED")).toHaveLength(1);
    expect(t.sql.exec("SELECT * FROM risk_reservations")).toHaveLength(0);
  });

  it("RULE-165: expired reservations are swept by the pulse; live ones are kept", async () => {
    const t = setup();
    await t.brain.pulse();
    const ins = (id: string, exp: number) =>
      t.sql.exec(
        "INSERT INTO risk_reservations (contract_id, account, symbol, risk_cents, notional_cents, expires_at) VALUES (?, 'PAPER', 'ETH/USD', 10, 100, ?)",
        id,
        exp,
      );
    ins("expired", t.now() - 1);
    ins("live", t.now() + 10 * 60_000);
    t.advance(1_000);
    await t.brain.pulse();
    expect(t.sql.exec<{ contract_id: string }>("SELECT contract_id FROM risk_reservations")).toEqual([
      { contract_id: "live" },
    ]);
  });

  it("RULE-166: an active reservation counts as heat, so the next entry is refused on heat", async () => {
    const t = setup();
    t.sql.exec(
      "INSERT INTO risk_reservations (contract_id, account, symbol, risk_cents, notional_cents, expires_at) VALUES ('other', 'PAPER', 'ETH/USD', 5400, 1000, ?)",
      t.now() + 10 * 60_000,
    );
    breakout(t);
    const r = await t.brain.pulse();
    expect(r.contracts).toBe(1);
    expect(r.entries).toBe(0);
    const rej = await rejections(t);
    expect(rej.some((x) => x.reason_codes.includes("heat budget exhausted"))).toBe(true);
  });
});

describe("passive entries (RULE-189)", () => {
  it("RULE-189: an unfilled passive entry is cancelled after max_unfilled_pulses and never re-pegged above the bid", async () => {
    const t = setup();
    breakout(t); // bid 102, ask 102.02: our limit at the bid rests
    await t.brain.pulse();
    const entry = orders(t).find((o) => o.role === "ENTRY");
    expect(entry?.limit_price).toBe("102.000");
    for (let i = 0; i < doctrine.execution.max_unfilled_pulses; i++) {
      t.advance(60_000);
      t.market.set("SOL/USD", 102, 102.02);
      await t.brain.pulse();
    }
    const broker = [...t.paper.orders.values()].find((o) => o.client_order_id === entry?.client_order_id);
    expect(broker?.status).toBe("canceled");
    for (const o of [...t.paper.orders.values()].filter((x) => x.side === "buy"))
      expect(Number(o.limit_price)).toBeLessThanOrEqual(102); // no chasing up through the spread
    expect(orders(t).filter((o) => o.contract_id === entry?.contract_id && o.role === "ENTRY")).toHaveLength(
      1,
    );
  });
});

describe("paper cost model (RULE-190 / 191 / 192)", () => {
  type Fill = { side: string; qty: string; price: string; fee_cents: number; modeled_slippage_bps: number };
  const fills = async (t: Sim) => {
    await t.brain.flushJournal();
    return t.d1.db
      .prepare("SELECT side, qty, price, fee_cents, modeled_slippage_bps FROM fills ORDER BY id")
      .all() as Fill[];
  };

  it("RULE-190: each paper fill is charged fee + paper_slippage_bps, both rounded up to the cent", async () => {
    const t = setup();
    await openPosition(t);
    const [buy] = await fills(t);
    expect(buy?.side).toBe("buy");
    const notional = Number(buy?.qty) * Number(buy?.price);
    const fee = Math.ceil(notional * doctrine.fees.crypto_maker * 100); // rested passive entry = maker
    const slip = Math.ceil(((notional * (doctrine.fees.paper_slippage_bps.CRYPTO ?? 0)) / 10_000) * 100);
    expect(buy?.fee_cents).toBe(fee);
    expect(buy?.modeled_slippage_bps).toBe(doctrine.fees.paper_slippage_bps.CRYPTO);
    expect(accountRow(t, "PAPER")?.modeled_cost_cents).toBe(fee + slip);
  });

  it("RULE-192: stop and exit fills are always priced as taker", async () => {
    const t = setup();
    await openPosition(t);
    t.advance(60_000);
    t.market.set("SOL/USD", 97.9, 97.95); // through the 98 stop: the broker stop_limit fires
    t.paper.tick();
    await t.brain.pulse();
    const sell = (await fills(t)).find((f) => f.side === "sell");
    expect(sell).toBeDefined();
    const notional = Number(sell?.qty) * Number(sell?.price);
    expect(sell?.fee_cents).toBe(Math.ceil(notional * doctrine.fees.crypto_taker * 100));
  });

  it("RULE-191: breakers and sizing run on effective equity (broker equity minus modeled costs)", async () => {
    const t = setup();
    await t.brain.pulse();
    expect(acct(t, "PAPER")?.breaker).toBe("GREEN");
    // broker equity stays $54; modeled costs alone take effective equity down 13%
    t.sql.exec("UPDATE accounts SET modeled_cost_cents = 702 WHERE account = 'PAPER'");
    t.advance(60_000);
    await t.brain.pulse();
    expect(accountRow(t, "PAPER")?.broker_equity_cents).toBe(5400);
    expect(acct(t, "PAPER")?.equityUsd).toBeCloseTo(46.98, 2);
    expect(acct(t, "PAPER")?.breaker).toBe("RED");
  });
});

describe("reconciliation (RULE-198 / 199)", () => {
  it("RULE-198: a fill for an order Savant didn't place (after the baseline) is journaled UNKNOWN_FILL and alerted", async () => {
    const t = setup();
    await t.brain.pulse(); // baseline: history before this is skipped
    t.advance(60_000);
    t.paper.acts.push({
      id: "act-foreign",
      activity_type: "FILL",
      transaction_time: new Date(t.now()).toISOString(),
      type: "fill",
      price: "100",
      qty: "0.01",
      side: "buy",
      symbol: "SOL/USD",
      order_id: "not-ours",
      net_amount: null,
    });
    await t.brain.pulse();
    expect((await journalKinds(t, "UNKNOWN_FILL")).length).toBe(1);
    expect(t.notifier.sent.some((m) => JSON.stringify(m.msg).includes("didn't place"))).toBe(true);
  });

  it("RULE-199: an unknown open position at the broker forces REDUCE_ONLY", async () => {
    const t = setup();
    t.paper.positionsBySymbol.set("ETH/USD", { qty: 0.001, avg: 3000 });
    await t.brain.pulse();
    expect(acct(t, "PAPER")?.mode).toBe("REDUCE_ONLY");
    breakout(t);
    t.advance(60_000);
    expect((await t.brain.pulse()).entries).toBe(0);
  });
});

describe("operator governance (RULE-203 / 204)", () => {
  it("RULE-203: unlocking LIVE after RED resets the dial to Stop 0 and needs a fresh RATIFY", async () => {
    const t = setup({ live: true });
    await t.brain.pulse();
    ratifyLive(t);
    expect(accountRow(t, "LIVE")?.autonomy_stop).toBe(3);
    t.live.cash -= 20;
    t.advance(60_000);
    await t.brain.pulse();
    expect(acct(t, "LIVE")?.locked).toBe(true);
    expect(
      t.brain.unlock(
        "LIVE",
        "Postmortem: a test loss drained the account through the RED band; sizing reviewed.",
        "op",
      ),
    ).toMatch(/Stop 0/);
    expect(accountRow(t, "LIVE")?.autonomy_stop).toBe(0);
    expect(t.brain.setDial("LIVE", 3, "op", false)).toMatch(/RATIFY/);
    expect(accountRow(t, "LIVE")?.autonomy_stop).toBe(0);
  });

  it("RULE-204: an operator pause and the starting-equity guard stay sticky; only auto: blocks clear themselves", async () => {
    const t = setup();
    await t.brain.pulse();
    t.brain.pause("PAPER", "op");
    for (let i = 0; i < 3; i++) {
      t.advance(60_000);
      await t.brain.pulse();
    }
    expect(accountRow(t, "PAPER")?.mode).toBe("PAUSED");

    const big = setup({ equity: 5_000 }); // far above the doctrine's starting equity, cloud mode
    await big.brain.pulse();
    expect(accountRow(big, "PAPER")?.mode).toBe("REDUCE_ONLY");
    expect(accountRow(big, "PAPER")?.mode_reason?.startsWith("auto:")).toBe(false);
    for (let i = 0; i < 3; i++) {
      big.advance(60_000);
      await big.brain.pulse();
    }
    expect(accountRow(big, "PAPER")?.mode).toBe("REDUCE_ONLY");
  });
});

describe("intake memory (RULE-220 / 222)", () => {
  it("RULE-220: seen_items older than 3 days are deleted at the day roll; newer ones stay", async () => {
    const t = setup();
    await t.brain.pulse();
    t.sql.exec("INSERT INTO seen_items (id, at) VALUES ('news:old', ?)", T0 - 4 * DAY);
    t.sql.exec("INSERT INTO seen_items (id, at) VALUES ('news:recent', ?)", T0 - DAY);
    t.advance(13 * HOUR); // past 00:00 UTC: the day rolls
    await t.brain.pulse();
    const ids = t.sql.exec<{ id: string }>("SELECT id FROM seen_items").map((r) => r.id);
    expect(ids).not.toContain("news:old");
    expect(ids).toContain("news:recent");
  });

  it("RULE-222: the news cursor steps 1 s past the newest item", async () => {
    const t = setup();
    const newest = T0 - 10 * 60_000;
    t.market.news.push(
      {
        id: "a",
        createdAt: T0 - 30 * 60_000,
        headline: "Headline a",
        summary: "s",
        symbols: ["BTCUSD"],
        source: "benzinga",
        url: null,
      },
      {
        id: "b",
        createdAt: newest,
        headline: "Headline b",
        summary: "s",
        symbols: ["BTCUSD"],
        source: "benzinga",
        url: null,
      },
    );
    await t.brain.pulse();
    const cur = t.sql.exec<{ value: string }>("SELECT value FROM cursors WHERE name = 'news'")[0]?.value;
    expect(Date.parse(cur ?? "")).toBe(newest + 1000);
  });
});

describe("order sides (RULE-046 / 013 / 051 / 070)", () => {
  it("RULE-046: over a full trade the robot only ever buys to open and sells what it holds (sell-to-close)", async () => {
    const t = setup();
    const heldBefore: number[] = [];
    const orig = t.paper.submitOrder.bind(t.paper);
    t.paper.submitOrder = async (req) => {
      if (req.side === "sell") heldBefore.push(t.paper.positionsBySymbol.get(req.symbol)?.qty ?? 0);
      return orig(req);
    };
    await openPosition(t);
    t.advance(60_000);
    t.market.set("SOL/USD", 112, 112.02); // target: cancel the stop and exit
    await t.brain.pulse();
    const all = orders(t);
    expect(all.some((o) => o.side === "sell")).toBe(true);
    for (const o of all) {
      if (o.side === "buy") expect(o.role).toBe("ENTRY");
      else expect(["STOP", "EXIT"]).toContain(o.role);
    }
    const sells = [...t.paper.orders.values()].filter((o) => o.side === "sell");
    sells.forEach((o, i) => {
      expect(Number(o.qty)).toBeLessThanOrEqual((heldBefore[i] ?? 0) + 1e-12);
    });
    expect(await journalKinds(t, "ORDER_FAILED")).toHaveLength(0); // the venue never had to refuse a short
  });
});
