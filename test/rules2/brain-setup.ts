/**
 * Shared harness for the rules2 regression tests: a full Brain against the simulated broker (copied from the
 * `setup()` pattern in test/brain.test.ts), plus the court fixtures (scripted Clef, role-aware LLM provider).
 */
import type { ClefAnswer, ClefApi, ClefQuestion, ClefResult } from "../../src/clef/ClefClient.ts";
import type { ClairicApi } from "../../src/clef/clairic.ts";
import type { DecisionContract } from "../../src/contracts/decision-contract.ts";
import type { Doctrine } from "../../src/contracts/doctrine.ts";
import { Brain, type KillFlag } from "../../src/cortex/Brain.ts";
import type { WorkflowDispatcher } from "../../src/cortex/dispatch.ts";
import { HOT_SCHEMA } from "../../src/cortex/hot-schema.ts";
import type { LlmProvider, LlmRouter } from "../../src/court/llm.ts";
import { NullNotifier } from "../../src/discord/notifier.ts";
import { type AccountId, uuidv7 } from "../../src/lib/ids.ts";
import type { ScarTissue } from "../../src/risk/scar.ts";
import type { Bar } from "../../src/strategy/indicators.ts";
import { constitution, doctrine } from "../helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "../sim/FakeBroker.ts";
import { memoryD1, memorySql } from "../sim/sqlite.ts";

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

export interface SetupOpts {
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
  equity?: number;
  extra?: Record<string, unknown>;
}

export function setup(opts: SetupOpts = {}) {
  let now = T0;
  const clock = () => now;
  const market = new Market(clock);
  market.bars["BTC/USD"] = rising(30, 100);
  market.bars["SOL/USD"] = flat(30, 100);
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
    ...(opts.extra ?? {}),
  } as ConstructorParameters<typeof Brain>[0]);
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
    setNow(ms: number) {
      now = ms;
    },
  };
}
export type Rig = ReturnType<typeof setup>;

export const breakout = (t: Rig) => t.market.set("SOL/USD", 102, 102.02);

/** Rows from the simulated D1. */
export function rows<T>(t: Rig, q: string, ...args: unknown[]): T[] {
  return t.d1.db.prepare(q).all(...(args as never[])) as T[];
}
export function journalKinds(t: Rig): string[] {
  return rows<{ kind: string }>(t, "SELECT kind FROM journal ORDER BY seq").map((r) => r.kind);
}

/** Clef that answers by question id (item prefixes like "i0." stripped), in the real response format. */
export class ScriptedClef implements ClefApi {
  calls: string[] = [];
  states: unknown[] = [];
  constructor(public a: Record<string, ClefAnswer>) {}
  async run(
    model: "clef-flash" | "clef",
    state: unknown,
    questions: Record<string, ClefQuestion>,
  ): Promise<ClefResult> {
    this.calls.push(model);
    this.states.push(state);
    const answers: ClefResult["answers"] = {};
    for (const id of Object.keys(questions)) {
      const a = this.a[id.replace(/^i\d+\./, "")];
      if (a) answers[id] = a;
    }
    return { model, answers, usage: { input_tokens: 800, output_tokens: 0 } };
  }
}

export const courtAnswers: Record<string, ClefAnswer> = {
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
export const bullJson = JSON.stringify({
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
export const bearJson = JSON.stringify({
  fatal_flaws: ["Price is stretched above EMA20"],
  kill_criteria: ["Daily close below 126"],
  lethality: 0.3,
  brief: "Momentum is extended versus ATR and inflow headlines often mark short-term tops.",
});
export const rebuttalJson = JSON.stringify({
  rebuttal:
    "Stretch is 1.4 ATR [atr14], normal for record-inflow days; the stop sits under the breakout [close].",
  concessions: ["Extended versus EMA20"],
  still_long: true,
  revised_conviction: 6,
});
export const panelJson = JSON.stringify({
  stance: "support",
  confidence: 0.6,
  headline: "Reward-to-risk clears the fee hurdle comfortably.",
  points: ["Target is 1.5 ATR away [atr14]"],
});

export interface CourtScript {
  bull?: string;
  bear?: string;
  rebuttal?: string;
  panel?: string;
  /** called before every answer; may throw or wait */
  hook?: (role: string, sys: string) => Promise<void> | void;
}

/** Answers by role, read from the system prompt. Records model and system prompt per call. */
export function courtProvider(
  calls: { model: string; role: string; system: string; user: string }[],
  s: CourtScript = {},
): LlmProvider {
  return {
    async complete(model, req) {
      const sys = req.system;
      const role = sys.includes("Bull Advocate again")
        ? "rebuttal"
        : sys.includes("expert panel")
          ? "panel"
          : sys.includes("Bear Prosecutor")
            ? "bear"
            : sys.includes("Bull Advocate")
              ? "bull"
              : "other";
      calls.push({ model, role, system: sys, user: req.user });
      await s.hook?.(role, sys);
      const out =
        role === "rebuttal"
          ? (s.rebuttal ?? rebuttalJson)
          : role === "panel"
            ? (s.panel ?? panelJson)
            : role === "bear"
              ? (s.bear ?? bearJson)
              : role === "bull"
                ? (s.bull ?? bullJson)
                : "{}";
      return { text: out, inputTokens: 100, outputTokens: 50 };
    },
  };
}

export const cryptoBatch = (posture = "NEW_ENTRY_ALLOWED", producedAt = T0) => ({
  schema_version: 1,
  job: "crypto-regime",
  produced_at: producedAt,
  run_url: null,
  items: [
    {
      skill_id: "crypto-regime-analyzer",
      version: "x",
      as_of: producedAt,
      inputs_sha256: "c".repeat(64),
      payload: {},
    },
  ],
  posture: { arena: "CRYPTO", posture, score: 66, ceiling: null, confidence: null, summary: "ok" },
});
export const btcNews = (id = "77", at = T0 - 5 * 60_000) => ({
  id,
  createdAt: at,
  headline: "Bitcoin ETF inflows hit a record",
  summary: "s",
  symbols: ["BTCUSD"],
  source: "benzinga",
  url: null,
});

/** A COURT contract in the shape the brain persists (entry-timing.test.ts pattern). */
export function courtContract(
  symbol: string,
  zone: [number, number],
  stop: number,
  target: number,
  o: { win?: number; holdHours?: number; arena?: "CRYPTO" | "EQUITIES"; at?: number; strategy?: string } = {},
): DecisionContract {
  const win = o.win ?? 0.65;
  const at = o.at ?? T0;
  const arena = o.arena ?? "CRYPTO";
  return {
    contract_id: uuidv7(at),
    created_at: at,
    schema_version: 1,
    origin: "COURT",
    symbol,
    arena,
    strategy_id: o.strategy ?? (arena === "CRYPTO" ? "CRYPTO_CATALYST_COURT_V1" : "EQUITY_CATALYST_COURT_V1"),
    thesis_summary: "Record inflows extend the uptrend; invalid below the stop.",
    bull_case_receipts: [
      { evidence_id: "close", source_skill: "t", metric: "close", metric_value: 100, as_of: at },
    ],
    bear_case_brief: "Momentum is extended versus ATR and may fade quickly.",
    kill_criteria: ["Daily close below the stop"],
    invalidation_criteria: { stop_price: String(stop), max_hold_hours: o.holdHours ?? 48 },
    entry_plan: {
      zone_low: String(zone[0]),
      zone_high: String(zone[1]),
      urgency: "PATIENT",
      targets: [String(target)],
    },
    clef_probabilities: {
      raw: { win_prob: win, regime_fit_prob: 0.7, bear_lethality_prob: 0.3 },
      calibrated_win_prob: win,
      composite_suitability_score: 70,
    },
    win_prob_used: win,
    bear_lethality: 0.3,
    atr: 2,
    cost_and_fee_drag: {
      entry_fee_bps: 25,
      exit_fee_bps: 25,
      expected_slippage_bps: 5,
      cognitive_cost_usd: 0,
    },
    proposed_conviction: 7,
    models_used: [
      { role: "BULL", provider: "groq", model: "m", family: "qwen", prompt_version: "b@1" },
      { role: "BEAR", provider: "gemini", model: "g", family: "gemini", prompt_version: "x@1" },
    ],
  };
}
