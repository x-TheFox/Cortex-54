import { describe, expect, it } from "vitest";
import type { ClefApi } from "../../src/clef/ClefClient.ts";
import type { Doctrine } from "../../src/contracts/doctrine.ts";
import type { WorkflowDispatcher } from "../../src/cortex/dispatch.ts";
import { setKV } from "../../src/cortex/store.ts";
import { LlmRouter } from "../../src/court/llm.ts";
import { BEAR_PERSONAS } from "../../src/court/prompts.ts";
import { ScarTissueSchema } from "../../src/risk/scar.ts";
import { doctrine } from "../helpers.ts";
import {
  btcNews,
  type CourtScript,
  courtAnswers,
  courtProvider,
  cryptoBatch,
  HOUR,
  rows,
  ScriptedClef,
  type SetupOpts,
  setup,
  T0,
} from "./brain-setup.ts";

const dossier = (asOf: number) => ({
  symbol: "BTC/USD",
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
  sources: [{ url: "https://example.com/etf", title: "ETF flows", published: "2026-10-23", read: true }],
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
});

type Call = { model: string; role: string; system: string; user: string };

async function court(
  o: {
    script?: CourtScript;
    clef?: ClefApi;
    d?: Doctrine;
    dispatcher?: WorkflowDispatcher;
    beforePulse?: (t: ReturnType<typeof setup>) => void;
    scar?: SetupOpts["scar"];
    answers?: typeof courtAnswers;
  } = {},
) {
  const calls: Call[] = [];
  const p = courtProvider(calls, o.script);
  const d = o.d ?? doctrine;
  const llm = new LlmRouter({ gemini: p, groq: p }, d, () => T0);
  const clef = o.clef ?? new ScriptedClef(o.answers ?? courtAnswers);
  const t = setup({
    clef,
    llm,
    d,
    ...(o.dispatcher ? { dispatcher: o.dispatcher } : {}),
    ...(o.scar ? { scar: o.scar } : {}),
  });
  await t.brain.ingestBatch(cryptoBatch());
  t.market.set("BTC/USD", 130, 130.02);
  t.market.news.push(btcNews());
  o.beforePulse?.(t);
  const r = await t.brain.pulse();
  return { t, r, calls, clef };
}

const courtJournal = (t: ReturnType<typeof setup>) => {
  const row = rows<{ payload_json: string }>(t, "SELECT payload_json FROM journal WHERE kind = 'COURT'")[0];
  return row ? (JSON.parse(row.payload_json) as Record<string, unknown>) : null;
};

describe("court harness", () => {
  it("convenes and rules on the scripted case (harness sanity)", async () => {
    const { r, calls } = await court();
    expect(r.courtContracts).toBe(1);
    expect(calls.map((c) => c.role)).toEqual(["bull", "bear", "rebuttal", "panel", "panel", "panel"]);
  });
});

describe("scar tissue vetoes before the court (RULE-244, RULE-245)", () => {
  const scar = (expr: Record<string, unknown>) =>
    ScarTissueSchema.parse({
      version: 1,
      rules: [
        {
          id: "SCAR-007",
          kind: "hard_filter",
          rule: "No court entries on BTC/USD after three stops.",
          expression: { all: [expr], action: "reject" },
          evidence: ["k1", "k2", "k3"],
          added: "2026-10-01",
        },
      ],
    });

  it("RULE-244: a hard-filter scar vetoes before the court convenes: no LLM call, a SCAR rejection", async () => {
    const { r, calls, t } = await court({ scar: scar({ field: "symbol", op: "==", value: "BTC/USD" }) });
    expect(r.courtContracts).toBe(0);
    expect(calls).toHaveLength(0);
    const rej = rows<{ stage: string; reason_codes: string }>(
      t,
      "SELECT stage, reason_codes FROM rejections",
    );
    expect(rej.some((x) => x.stage === "SCAR" && x.reason_codes.includes("SCAR-007"))).toBe(true);
    expect(rows(t, "SELECT * FROM journal WHERE kind = 'COURT'")).toHaveLength(0);
  });

  it("RULE-311: hand-edited scar ids must match SCAR-<3+ digits>; duplicates refused", () => {
    const rule = (id: string) => ({
      id,
      kind: "context",
      rule: "Lesson text long enough.",
      evidence: ["a", "b", "c"],
      added: "2026-10-01",
    });
    for (const bad of ["SCAR-xyz", "SCAR-01", "scar-001", "SCAR-001a", "SCAR-"])
      expect(ScarTissueSchema.safeParse({ version: 1, rules: [rule(bad)] }).success).toBe(false);
    expect(ScarTissueSchema.safeParse({ version: 1, rules: [rule("SCAR-001")] }).success).toBe(true);
    expect(ScarTissueSchema.safeParse({ version: 1, rules: [rule("SCAR-1234")] }).success).toBe(true);
    expect(
      ScarTissueSchema.safeParse({ version: 1, rules: [rule("SCAR-001"), rule("SCAR-001")] }).success,
    ).toBe(false);
    // and a rule citing fewer than 3 contracts is refused
    expect(
      ScarTissueSchema.safeParse({ version: 1, rules: [{ ...rule("SCAR-002"), evidence: ["a", "b"] }] })
        .success,
    ).toBe(false);
  });
});

describe("beliefs reach Tier 2 and the court (RULE-248)", () => {
  it("RULE-248: only the top 3 beliefs with decayed confidence >= 0.35 are passed", async () => {
    const { calls } = await court({
      beforePulse: (t) => {
        const add = (id: string, c0: number, ageDays: number, hl = 30) =>
          t.sql.exec(
            "INSERT INTO beliefs (belief_id, subject, statement, c0, half_life_days, validated_at, status) VALUES (?, 'BTC/USD', ?, ?, ?, ?, 'ACTIVE')",
            id,
            `belief ${id}`,
            c0,
            hl,
            T0 - ageDays * 86_400_000,
          );
        add("b1", 0.9, 0);
        add("b2", 0.8, 0);
        add("b3", 0.7, 0);
        add("b4", 0.6, 0); // valid but 4th
        add("b5", 0.7, 30); // decays to 0.35 exactly: allowed but ranks below
        add("b6", 0.69, 30); // 0.345 < 0.35: dropped
        t.sql.exec(
          "INSERT INTO beliefs (belief_id, subject, statement, c0, half_life_days, validated_at, status) VALUES ('b7', 'BTC/USD', 'belief b7', 0.99, 30, ?, 'ARCHIVED')",
          T0,
        );
      },
    });
    const bull = calls.find((c) => c.role === "bull");
    expect(bull).toBeDefined();
    const u = bull?.user ?? "";
    expect(u).toContain("belief b1");
    expect(u).toContain("belief b2");
    expect(u).toContain("belief b3");
    for (const no of ["belief b4", "belief b5", "belief b6", "belief b7"]) expect(u).not.toContain(no);
  });

  it("RULE-248: a belief decayed just below 0.35 is never passed even when it is the only one", async () => {
    const { calls } = await court({
      beforePulse: (t) => {
        t.sql.exec(
          "INSERT INTO beliefs (belief_id, subject, statement, c0, half_life_days, validated_at, status) VALUES ('x', 'CRYPTO', 'belief lowc', 0.69, 30, ?, 'ACTIVE')",
          T0 - 30 * 86_400_000,
        );
        t.sql.exec(
          "INSERT INTO beliefs (belief_id, subject, statement, c0, half_life_days, validated_at, status) VALUES ('y', 'CRYPTO', 'belief arena', 0.7, 30, ?, 'ACTIVE')",
          T0 - 30 * 86_400_000,
        );
      },
    });
    const u = calls.find((c) => c.role === "bull")?.user ?? "";
    expect(u).not.toContain("belief lowc");
    expect(u).toContain("belief arena"); // an arena-level belief at exactly 0.35 is kept
  });
});

describe("rebuttal, panel and judge (RULE-284, 285, 286, 339, 340, 341)", () => {
  it("RULE-284: a rebuttal may only lower conviction (a raised one is clamped to the bull's)", async () => {
    const up = JSON.stringify({
      rebuttal: "Even stronger now [atr14].",
      concessions: [],
      still_long: true,
      revised_conviction: 10,
    });
    const { t, r } = await court({ script: { rebuttal: up } });
    expect(r.courtContracts).toBe(1);
    const k = rows<{ conviction: number }>(
      t,
      "SELECT proposed_conviction AS conviction FROM decision_contracts WHERE strategy_id = 'CRYPTO_CATALYST_COURT_V1'",
    )[0];
    expect(k?.conviction).toBeLessThanOrEqual(7);
    const list = t.brain.hearingList();
    const rec = t.brain.hearing(list[0]?.sprint_id as string);
    expect((rec?.session.rebuttal as { revised_conviction: number } | undefined)?.revised_conviction).toBe(7);
  });

  it("RULE-284: a withdrawing bull ends the session at stage REBUTTAL", async () => {
    const quit = JSON.stringify({
      rebuttal: "The bear is right: the move is already priced in.",
      concessions: ["all"],
      still_long: false,
      revised_conviction: 1,
    });
    const { t, r, calls } = await court({ script: { rebuttal: quit } });
    expect(r.courtContracts).toBe(0);
    expect(calls.some((c) => c.role === "panel")).toBe(false);
    expect(rows<{ stage: string }>(t, "SELECT stage FROM rejections").map((x) => x.stage)).toContain(
      "REBUTTAL",
    );
  });

  it("RULE-285: panel seats run with a 25 s cap; a seat that times out is dropped and the hearing goes on", async () => {
    const timeouts: number[] = [];
    let seat = 0;
    const calls: Call[] = [];
    const base = courtProvider(calls);
    const p = {
      async complete(model: string, req: Parameters<typeof base.complete>[1], timeoutMs: number) {
        if (req.system.includes("expert panel")) {
          timeouts.push(timeoutMs);
          if (seat++ === 0) throw new Error("The operation was aborted due to timeout");
        }
        return base.complete(model, req, timeoutMs);
      },
    };
    const llm = new LlmRouter({ gemini: p, groq: p }, doctrine, () => T0);
    const t = setup({ clef: new ScriptedClef(courtAnswers), llm });
    await t.brain.ingestBatch(cryptoBatch());
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(btcNews());
    const r = await t.brain.pulse();
    expect(doctrine.llm_routing.panel.timeout_ms).toBe(25_000);
    expect(timeouts.length).toBeGreaterThanOrEqual(3);
    expect(new Set(timeouts)).toEqual(new Set([25_000]));
    expect(r.courtContracts).toBe(1);
    const rec = t.brain.hearing(t.brain.hearingList()[0]?.sprint_id as string);
    expect((rec?.session.panel ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("RULE-286: panel headcount never changes the size (three 'oppose' seats size the same as three 'support')", async () => {
    const oppose = JSON.stringify({
      stance: "oppose",
      confidence: 0.9,
      headline: "Too stretched.",
      points: ["Stretched [atr14]"],
    });
    const a = await court();
    const b = await court({ script: { panel: oppose } });
    const qty = (t: ReturnType<typeof setup>) =>
      [...t.paper.orders.values()].find((o) => o.side === "buy" && o.symbol === "BTC/USD")?.qty;
    expect(a.r.courtContracts).toBe(1);
    expect(b.r.courtContracts).toBe(1);
    expect(qty(b.t)).toBe(qty(a.t));
  });

  it("RULE-339: hearing budget 150 s; past 40% (60 s) the rebuttal is skipped, past 60% (90 s) the panel too", async () => {
    expect(doctrine.llm_routing.hearing_deadline_ms).toBe(150_000);
    const run = async (bearTakesMs: number) => {
      let t!: ReturnType<typeof setup>;
      const out = await court({
        script: {
          hook: (role) => {
            if (role === "bear") t.setNow(t.now() + bearTakesMs);
          },
        },
        beforePulse: (x) => {
          t = x;
        },
      });
      const deg = rows<{ payload_json: string }>(
        out.t,
        "SELECT payload_json FROM journal WHERE kind = 'HEARING_DEGRADED'",
      ).map((x) => JSON.parse(x.payload_json).dropped as string[]);
      return { roles: out.calls.map((c) => c.role), deg };
    };
    const fast = await run(59_000);
    expect(fast.deg).toEqual([]);
    expect(fast.roles).toContain("rebuttal");
    const mid = await run(61_000);
    expect(mid.deg).toEqual([["rebuttal"]]);
    expect(mid.roles).not.toContain("rebuttal");
    expect(mid.roles.filter((r) => r === "panel")).toHaveLength(3);
    const slow = await run(91_000);
    expect(slow.deg).toEqual([["rebuttal", "panel"]]);
    expect(slow.roles).not.toContain("panel");
  });

  it("RULE-340: the bear uses one of 3 lenses per hearing, and across hearings all 3 appear", async () => {
    expect(BEAR_PERSONAS).toHaveLength(3);
    const seen = new Set<string>();
    for (let i = 0; i < 24 && seen.size < 3; i++) {
      const { t } = await court();
      const j = courtJournal(t);
      seen.add(String(j?.bear_persona));
    }
    expect(seen.size).toBe(3);
  });

  it("RULE-341: a bull that retreats 2 conviction points makes the ruling contested; 1 point does not", async () => {
    const reb = (c: number) =>
      JSON.stringify({ rebuttal: "ok [atr14]", concessions: ["x"], still_long: true, revised_conviction: c });
    const one = await court({ script: { rebuttal: reb(6) } });
    expect(courtJournal(one.t)?.contested).toBe(false);
    const two = await court({ script: { rebuttal: reb(5) } });
    expect(courtJournal(two.t)?.contested).toBe(true);
  });

  it("RULE-341: a lethal bear (judge lethality >= 0.5) makes the ruling contested", async () => {
    // Tier 2's bear_lethality and the judge's share an answer id in the scripted Clef, so answer by call order
    const base = new ScriptedClef(courtAnswers);
    let n = 0;
    const clef: ClefApi = {
      async run(model, state, q) {
        const r = await base.run(model, state, q);
        if (model === "clef" && ++n === 2 && r.answers.bear_lethality)
          r.answers.bear_lethality = { type: "noul", noul: 0.5 };
        return r;
      },
    };
    const { t } = await court({ clef });
    expect(courtJournal(t)?.contested).toBe(true);
  });
});

describe("errors are rejections, not silent drops (RULE-306)", () => {
  it("RULE-306: a Tier 2 Clef exception writes a TIER2 rejection row", async () => {
    const base = new ScriptedClef(courtAnswers);
    const clef: ClefApi = {
      async run(model, state, q) {
        if (model === "clef") throw new Error("upstream 500");
        return base.run(model, state, q);
      },
    };
    const { t } = await court({ clef });
    const rej = rows<{ stage: string; reason_codes: string }>(
      t,
      "SELECT stage, reason_codes FROM rejections",
    );
    expect(rej).toEqual([expect.objectContaining({ stage: "TIER2" })]);
    expect(rej[0]?.reason_codes).toContain("Clef error");
  });

  it("RULE-306: a Clef judge exception writes a SYNTH rejection row", async () => {
    const base = new ScriptedClef(courtAnswers);
    let n = 0;
    const clef: ClefApi = {
      async run(model, state, q) {
        if (model === "clef" && ++n === 2) throw new Error("judge down");
        return base.run(model, state, q);
      },
    };
    const { t, r } = await court({ clef });
    expect(r.courtContracts).toBe(0);
    const rej = rows<{ stage: string; reason_codes: string }>(
      t,
      "SELECT stage, reason_codes FROM rejections",
    );
    expect(rej.some((x) => x.stage === "SYNTH" && x.reason_codes.includes("judge down"))).toBe(true);
  });
});

describe("research desk timing (RULE-321, 322, 367, 398)", () => {
  const dispatcher = () => {
    const sent: Record<string, string>[] = [];
    const d: WorkflowDispatcher = {
      async dispatch(_w, inputs) {
        if (inputs.job === "dossier") sent.push(inputs);
      },
    };
    return { d, sent };
  };

  it("RULE-321: the case waits up to 25 min for a dossier (held at 24 min, convenes after 25)", async () => {
    expect(doctrine.funnel.research.wait_minutes).toBe(25);
    const { d } = dispatcher();
    const { t, r } = await court({ dispatcher: d });
    expect(r.courtContracts).toBe(0);
    t.advance(24 * 60_000);
    expect((await t.brain.pulse()).courtContracts).toBe(0);
    t.advance(60_000 + 1);
    expect((await t.brain.pulse()).courtContracts).toBe(1);
  });

  it("RULE-321/322: at most 16 research dispatches per UTC day (the 17th case convenes without research)", async () => {
    expect(doctrine.funnel.research.max_per_day).toBe(16);
    const at = async (used: number) => {
      const { d, sent } = dispatcher();
      const { r } = await court({
        dispatcher: d,
        beforePulse: (t) => setKV(t.sql, "count:research:2026-10-22", String(used), t.now()),
      });
      return { sent: sent.length, court: r.courtContracts };
    };
    expect(await at(15)).toEqual({ sent: 1, court: 0 }); // 16th dispatch goes out, the case waits
    expect(await at(16)).toEqual({ sent: 0, court: 1 }); // cap spent: no dispatch, no wait
  });

  it("RULE-322: a dossier 12 h old is reused; 12 h + 1 ms is not", async () => {
    expect(doctrine.funnel.research.fresh_hours).toBe(12);
    const t = setup();
    const store = (asOf: number) =>
      t.sql.exec(
        "INSERT OR REPLACE INTO dossiers (symbol, as_of, json, received_at) VALUES ('BTC/USD', ?, ?, ?)",
        asOf,
        JSON.stringify(dossier(asOf)),
        asOf,
      );
    store(T0 - 12 * HOUR);
    expect(t.brain.dossierFor("BTC/USD", T0)).not.toBeNull();
    store(T0 - 12 * HOUR - 1);
    expect(t.brain.dossierFor("BTC/USD", T0)).toBeNull();
  });

  it("RULE-367: Tier 2 quality >= 90 asks for a deep dossier; 89 asks for standard", async () => {
    const depth = async (score: number) => {
      const { d, sent } = dispatcher();
      await court({
        dispatcher: d,
        answers: { ...courtAnswers, structural_quality: { type: "score", score } },
      });
      return sent[0]?.depth;
    };
    expect(await depth(3.6)).toBe("deep"); // 3.6 / 4 = 90
    expect(await depth(3.56)).toBe("standard"); // 89
  });

  it("RULE-398: after a partial fast dossier the court waits deep_wait_minutes (12) from dispatch, not 25", async () => {
    expect(doctrine.funnel.research.deep_wait_minutes).toBe(12);
    const { d } = dispatcher();
    const { t } = await court({ dispatcher: d });
    t.advance(2 * 60_000);
    const fast = { ...dossier(t.now()), complete: false };
    const ok = await t.brain.ingestBatch({
      schema_version: 1,
      job: "dossier",
      produced_at: t.now(),
      run_url: null,
      items: [
        {
          skill_id: "deep-research",
          version: "deep-research@1",
          as_of: t.now(),
          inputs_sha256: "d".repeat(64),
          payload: fast,
        },
      ],
      posture: null,
    });
    expect(ok.ok).toBe(true);
    t.advance(9 * 60_000); // 11 min after dispatch
    expect((await t.brain.pulse()).courtContracts).toBe(0);
    t.advance(2 * 60_000); // 13 min after dispatch: past 12, well before 25
    expect((await t.brain.pulse()).courtContracts).toBe(1);
  });
});

describe("stale quotes stop the court (RULE-343)", () => {
  it("RULE-343: a case whose quote went stale is refused at Tier 0 before any LLM call", async () => {
    const { r, calls, t } = await court({
      beforePulse: (x) => {
        // the clock moves 10 min without fresh quotes: the BTC quote is now older than the 180 s cap
        x.setNow(x.now() + 10 * 60_000);
      },
    });
    expect(r.courtContracts).toBe(0);
    expect(calls).toHaveLength(0);
    expect(rows(t, "SELECT * FROM journal WHERE kind = 'COURT'")).toHaveLength(0);
    const why = rows<{ stage: string; reason_codes: string }>(
      t,
      "SELECT stage, reason_codes FROM rejections",
    );
    expect(why.some((w) => /stale/i.test(w.reason_codes))).toBe(true);
  });
});
