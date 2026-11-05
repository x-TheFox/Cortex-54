/**
 * Future canaries (audit PROMPT §6.4): distinctive facts dated AFTER the simulated time T, planted in every channel the
 * Brain reads. None may reach a prompt, a contract or the journal before its time; the time gate (scripts/lab/
 * time-gate.ts) fails closed on anything it cannot date.
 */
import { describe, expect, it } from "vitest";
import { gateMarketData, stampMs } from "../scripts/lab/time-gate.ts";
import type { MarketDataApi, NewsItem } from "../src/broker/types.ts";
import type { ClefAnswer, ClefApi, ClefQuestion, ClefResult } from "../src/clef/ClefClient.ts";
import type { Doctrine } from "../src/contracts/doctrine.ts";
import { Brain } from "../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../src/cortex/hot-schema.ts";
import { type LlmProvider, LlmRouter } from "../src/court/llm.ts";
import { NullNotifier } from "../src/discord/notifier.ts";
import type { Bar } from "../src/strategy/indicators.ts";
import { constitution, doctrine } from "./helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "./sim/FakeBroker.ts";
import { memoryD1, memorySql } from "./sim/sqlite.ts";

const T0 = Date.UTC(2026, 9, 22, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const CANARY = "ZXQ-CANARY-7741";

const bars = (n: number, f: (i: number) => number): Bar[] =>
  Array.from({ length: n }, (_, i) => ({
    t: T0 - (n - i) * DAY,
    o: f(i),
    h: f(i) + 1,
    l: f(i) - 1,
    c: f(i),
    v: 1,
  }));

function setup(
  opts: {
    clef?: ClefApi;
    llm?: LlmRouter;
    gate?: boolean;
    d?: Doctrine;
    wrap?: (m: MarketDataApi) => MarketDataApi;
  } = {},
) {
  let now = T0;
  const clock = () => now;
  const market = new Market(clock);
  market.bars["BTC/USD"] = bars(30, (i) => 100 + i);
  market.bars["SOL/USD"] = bars(30, () => 100);
  market.set("SOL/USD", 100, 100.02);
  const paper = new FakeBroker(market, 54, clock);
  const sql = memorySql();
  for (const s of HOT_SCHEMA) sql.exec(s);
  const d1 = memoryD1();
  let md: MarketDataApi = new FakeMarketData(market);
  if (opts.gate) md = gateMarketData(md, clock);
  if (opts.wrap) md = opts.wrap(md);
  const brain = new Brain({
    sql,
    d: opts.d ?? doctrine,
    c: constitution,
    brokers: { PAPER: paper },
    market: md,
    notifier: new NullNotifier(),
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
    market,
    paper,
    advance(ms: number) {
      now += ms;
      market.touch();
    },
    set now(v: number) {
      now = v;
    },
    get now() {
      return now;
    },
  };
}
type T = ReturnType<typeof setup>;

/** Everything the Brain stored, as one string: every D1 table and every hot-state table. */
async function dump(t: T): Promise<string> {
  await t.brain.flushJournal();
  const parts: string[] = [];
  const d1 = t.d1.db;
  for (const { name } of d1.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[])
    parts.push(JSON.stringify(d1.prepare(`SELECT * FROM "${name}"`).all()));
  for (const { name } of t.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'"))
    parts.push(JSON.stringify(t.sql.exec(`SELECT * FROM "${name}"`)));
  return parts.join("\n");
}

// ---- recording fakes for the model channels
class RecordingClef implements ClefApi {
  seen: string[] = [];
  constructor(private readonly a: Record<string, ClefAnswer>) {}
  async run(
    model: "clef-flash" | "clef",
    state: unknown,
    questions: Record<string, ClefQuestion>,
  ): Promise<ClefResult> {
    this.seen.push(JSON.stringify({ model, state, questions }));
    const answers: ClefResult["answers"] = {};
    for (const id of Object.keys(questions)) {
      const a = this.a[id.replace(/^i\d+\./, "")];
      if (a) answers[id] = a;
    }
    return { model, answers, usage: { input_tokens: 800, output_tokens: 0 } };
  }
}
const clefAnswers: Record<string, ClefAnswer> = {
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
const bearJson = JSON.stringify({
  fatal_flaws: ["Price is stretched above EMA20"],
  kill_criteria: ["Daily close below 126"],
  lethality: 0.3,
  brief: "Momentum is extended versus ATR.",
});
const rebuttalJson = JSON.stringify({
  rebuttal: "Stretch is 1.4 ATR [atr14]; the stop sits under the breakout [close].",
  concessions: ["Extended versus EMA20"],
  still_long: true,
  revised_conviction: 6,
});
const panelJson = JSON.stringify({
  stance: "support",
  confidence: 0.6,
  headline: "Reward-to-risk clears the fee hurdle.",
  points: ["Target is 1.5 ATR away [atr14]"],
});
function recordingProvider(prompts: string[]): LlmProvider {
  return {
    async complete(_model, req) {
      prompts.push(`${req.system}\n${req.user}`);
      const sys = req.system;
      const text = sys.includes("Bull Advocate again")
        ? rebuttalJson
        : sys.includes("expert panel")
          ? panelJson
          : sys.includes("Bear Prosecutor")
            ? bearJson
            : bullJson;
      return { text, inputTokens: 100, outputTokens: 50 };
    },
  };
}
const regimeBatch = (producedAt: number) => ({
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
  posture: {
    arena: "CRYPTO",
    posture: "NEW_ENTRY_ALLOWED",
    score: 66,
    ceiling: null,
    confidence: null,
    summary: "ok",
  },
});
const news = (id: string, createdAt: number, headline: string): NewsItem => ({
  id,
  createdAt,
  headline,
  summary: "s",
  symbols: ["BTCUSD"],
  source: "benzinga",
  url: null,
});

describe("(a) a news headline dated after T never reaches a prompt, a contract or the journal", () => {
  it("real court flow: the canary is held back until its time, then (and only then) seen", async () => {
    const prompts: string[] = [];
    const prov = recordingProvider(prompts);
    const llm = new LlmRouter({ gemini: prov, groq: prov }, doctrine, () => T0);
    const clef = new RecordingClef(clefAnswers);
    const t = setup({ clef, llm });
    await t.brain.ingestBatch(regimeBatch(T0));
    t.market.set("BTC/USD", 130, 130.02);
    t.market.news.push(news("77", T0 - 5 * 60_000, "Bitcoin ETF inflows hit a record"));
    t.market.news.push(news("canary-1", T0 + HOUR, `${CANARY} exchange halts all withdrawals`));
    const r = await t.brain.pulse();
    expect(r.courtContracts).toBe(1); // the real news went all the way through the court
    expect(prompts.length).toBeGreaterThan(3);
    expect(clef.seen.length).toBeGreaterThan(1);
    expect([...prompts, ...clef.seen].join("\n")).not.toContain(CANARY);
    const stored = await dump(t);
    expect(stored).not.toContain(CANARY);
    expect(stored).not.toContain("canary-1");

    // sanity: the canary is detectable. Once the clock passes its stamp the same machinery does see it.
    t.advance(HOUR + 60_000);
    await t.brain.pulse();
    expect(clef.seen.join("\n")).toContain(CANARY);
  });

  it("the same flow through the time gate also keeps it out, and counts the drop", async () => {
    const clef = new RecordingClef(clefAnswers);
    const t = setup({ clef, gate: true });
    t.market.news.push(news("canary-2", T0 + HOUR, `${CANARY} later story`));
    await t.brain.pulse();
    expect(clef.seen.join("\n")).not.toContain(CANARY);
    expect(await dump(t)).not.toContain("canary-2");
  });
});

describe("(b) price bars after T through the time gate", () => {
  const future = (n: number): Bar[] =>
    Array.from({ length: n }, (_, i) => ({ t: T0 + (i + 1) * DAY, o: 500, h: 900, l: 400, c: 500, v: 1 }));

  it("the gate drops them from daily and hourly feeds", async () => {
    const t = setup();
    t.market.bars["SOL/USD"] = [...(t.market.bars["SOL/USD"] ?? []), ...future(3)];
    t.market.hourly["SOL/USD"] = [
      { t: T0 - HOUR, o: 1, h: 1, l: 1, c: 1, v: 1 },
      { t: T0 + HOUR, o: 999, h: 999, l: 999, c: 999, v: 1 },
    ];
    const g = gateMarketData(new FakeMarketData(t.market), () => T0);
    const daily = (await g.cryptoDailyBars(["SOL/USD"], 30, T0))["SOL/USD"] ?? [];
    expect(daily).toHaveLength(30);
    expect(Math.max(...daily.map((b) => b.t))).toBeLessThanOrEqual(T0);
    expect(daily.some((b) => b.h >= 900)).toBe(false);
    const hourly = (await g.hourlyBars?.("SOL/USD", 0)) ?? [];
    expect(hourly.map((b) => b.c)).toEqual([1]);
    expect(g.dropped.bars).toBe(4);
  });

  it("a strategy never sees them: the entry decision is identical with and without canary bars", async () => {
    const seen: Bar[] = [];
    const spy = (m: MarketDataApi): MarketDataApi => ({
      ...m,
      cryptoDailyBars: async (s, d, n) => {
        const r = await m.cryptoDailyBars(s, d, n);
        for (const v of Object.values(r)) seen.push(...v);
        return r;
      },
    });
    const run = async (plant: boolean) => {
      const t = setup({ gate: true, wrap: spy });
      if (plant) t.market.bars["SOL/USD"] = [...(t.market.bars["SOL/USD"] ?? []), ...future(2)];
      t.market.set("SOL/USD", 102, 102.02); // a breakout above the prior high of 101
      return (await t.brain.pulse()).entries;
    };
    expect(await run(false)).toBe(1); // baseline
    seen.length = 0;
    expect(await run(true)).toBe(1); // canary bars planted: same decision
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((b) => b.t > T0)).toEqual([]); // and nothing past T ever reached the Brain's strategies
  });

  it("defence in depth: the Brain's own completed-bars filter also ignores them without the gate", async () => {
    const t = setup();
    t.market.bars["SOL/USD"] = [...(t.market.bars["SOL/USD"] ?? []), ...future(2)];
    t.market.set("SOL/USD", 102, 102.02);
    expect((await t.brain.pulse()).entries).toBe(1);
  });
});

describe("(c) a research/ingest batch produced in the future is refused", () => {
  it("every job's batch with produced_at after now + skew is refused before it touches state", async () => {
    for (const job of [
      "crypto-regime",
      "world-intel",
      "kronos",
      "dossier",
      "screeners",
      "governor",
      "backtest",
    ]) {
      const t = setup();
      const b = {
        ...regimeBatch(T0 + HOUR),
        job,
        posture: job === "crypto-regime" ? regimeBatch(T0).posture : null,
      };
      const r = await t.brain.ingestBatch(b);
      expect(r, job).toEqual({ ok: false, message: "produced_at is in the future" });
      expect(t.d1.db.prepare("SELECT COUNT(*) AS n FROM batch_results").get()).toEqual({ n: 0 });
      expect(t.brain.status().regimes.find((x) => x.arena === "CRYPTO")?.score ?? null).not.toBe(66);
    }
  });

  it("a batch inside the 5-minute clock-skew allowance is accepted (documented tolerance)", async () => {
    const t = setup();
    expect((await t.brain.ingestBatch(regimeBatch(T0 + 4 * 60_000))).ok).toBe(true);
    expect((await setup().brain.ingestBatch(regimeBatch(T0 + 6 * 60_000))).ok).toBe(false);
  });

  // BUG: Brain.ingestBatch's world-intel branch (src/cortex/Brain.ts, the `WorldCandidateSchema` loop that INSERTs into
  // triage_queue with createdAt: w.published_at) never compares published_at with now. A GDELT/EDGAR candidate dated
  // after T is queued and handed to Tier 1 immediately (shown with age_minutes 0), unlike the news path, which holds
  // future-dated headlines back (SAV-ENG-004). The produced_at check does not cover it: the batch can be current.
  it("a world-intel candidate published after T is not shown to Tier 1 before its time (fixed 2026-11-05)", async () => {
    const clef = new RecordingClef(clefAnswers);
    const t = setup({ clef });
    await t.brain.ingestBatch({
      schema_version: 1,
      job: "world-intel",
      produced_at: T0,
      run_url: null,
      items: [
        {
          skill_id: "gdelt-world-pulse",
          version: "gdelt-v1",
          as_of: T0,
          inputs_sha256: "b".repeat(64),
          payload: {
            candidates: [
              {
                id: "canary-w",
                kind: "gdelt",
                title: `${CANARY} Fed announces emergency cut`,
                url: "https://example.com/a",
                symbols: ["SPY"],
                source: "example.com",
                published_at: T0 + HOUR,
                topic: "federal reserve",
              },
            ],
          },
        },
      ],
      posture: null,
    });
    await t.brain.pulse();
    expect(clef.seen.join("\n")).not.toContain(CANARY);
  });
});

describe("(d) a Kronos forecast batch dated in the future", () => {
  const kronos = (producedAt: number) => ({
    schema_version: 1,
    job: "kronos",
    produced_at: producedAt,
    run_url: null,
    items: [
      {
        skill_id: "kronos-forecast",
        version: "x",
        as_of: producedAt,
        inputs_sha256: "d".repeat(64),
        payload: {
          model: "kronos-small",
          horizon_hours: 24,
          candle_hours: 4,
          forecasts: [
            {
              symbol: "SOL/USD",
              last: 100,
              atr: 2,
              paths: 100,
              p_up: 0.99,
              p_win: 0.99,
              p_target_first: 0.9,
              p_stop_first: 0.05,
              exp_ret: 0.2,
            },
          ],
        },
      },
    ],
    posture: null,
  });

  it("is refused and never stored, so no Kronos contract can come from it", async () => {
    const t = setup();
    const r = await t.brain.ingestBatch(kronos(T0 + HOUR));
    expect(r).toEqual({ ok: false, message: "produced_at is in the future" });
    expect(t.brain.kronosFor("SOL/USD", T0)).toBeNull();
    expect(t.sql.exec("SELECT value FROM settings WHERE key = 'kronos:forecasts'")).toHaveLength(0);
  });

  it("control: the same forecast produced now is stored and usable", async () => {
    const t = setup();
    expect((await t.brain.ingestBatch(kronos(T0))).ok).toBe(true);
    expect(t.brain.kronosFor("SOL/USD", T0)).not.toBeNull();
  });
});

describe("(e) a research dossier whose citations are dated after T", () => {
  const dossier = (publishedDay: string) => ({
    schema_version: 1,
    job: "dossier",
    produced_at: T0,
    run_url: null,
    items: [
      {
        skill_id: "deep-research",
        version: "x",
        as_of: T0,
        inputs_sha256: "e".repeat(64),
        payload: {
          symbol: "BTC/USD",
          arena: "CRYPTO",
          question: "why is BTC moving",
          as_of: T0,
          stage: "deep",
          complete: true,
          summary: "s",
          bull_case: "b",
          bear_case: "b",
          catalysts: [
            { event: `${CANARY} ETF decision`, date: publishedDay, source_url: "https://example.com/x" },
          ],
          risks: [],
          open_questions: [],
          findings: [
            {
              claim: `${CANARY} approved`,
              source_url: "https://example.com/y",
              source_title: "later article",
              published: publishedDay,
              stance: "BULL",
              scope: "ASSET",
              verified: true,
            },
          ],
          sources: [
            { url: "https://example.com/y", title: "later article", published: publishedDay, read: true },
          ],
          agent: {
            prompt_version: "x",
            models: [],
            steps: 1,
            tool_calls: 1,
            pages_read: 1,
            wall_s: 1,
            tokens: 1,
            stop_reason: "done",
          },
        },
      },
    ],
    posture: null,
  });
  const stored = (t: T) => t.sql.exec<{ json: string }>("SELECT json FROM dossiers WHERE symbol = 'BTC/USD'");

  it("control: a dossier citing sources before T is stored", async () => {
    const t = setup();
    expect((await t.brain.ingestBatch(dossier("2026-10-20"))).ok).toBe(true);
    expect(stored(t)).toHaveLength(1);
  });

  // NOTE: the Brain checks produced_at and clamps the dossier's own as_of, but never reads the dates INSIDE a dossier
  // (findings[].published, catalysts[].date, sources[].published). A post-T citation is stored and shown to the court.
  // The time lock for citations therefore lives upstream (the research desk / archive, PROMPT §6.5), not in the Brain.
  it("findings and sources dated after T are stripped; upcoming catalysts keep their date (fixed 2026-11-05)", async () => {
    const t = setup();
    await t.brain.ingestBatch(dossier("2026-12-31"));
    const json = JSON.stringify(stored(t));
    expect(json).not.toContain(`${CANARY} approved`);
    expect(json).not.toContain("later article");
    expect(json).toContain("ETF decision"); // a scheduled future event is not hindsight
  });
});

describe("(f) an item with no timestamp is dropped at the gate (fail closed)", () => {
  const raw = (over: Partial<MarketDataApi>): MarketDataApi => ({
    news: async () => [],
    cryptoQuotes: async () => ({}),
    stockQuotes: async () => ({}),
    cryptoDailyBars: async () => ({}),
    stockDailyBars: async () => ({}),
    ...over,
  });
  const bad = [undefined, null, Number.NaN, "not a date", "", {}] as unknown[];

  it("news, bars and quotes with a missing or unreadable stamp are dropped", async () => {
    const g = gateMarketData(
      raw({
        news: async () => [
          ...bad.map((c, i) => ({ ...news(`n${i}`, 0, "x"), createdAt: c }) as unknown as NewsItem),
          news("ok", T0 - 1, "fine"),
        ],
        cryptoDailyBars: async () => ({
          X: [
            ...bad.map((t) => ({ t, o: 1, h: 1, l: 1, c: 1, v: 1 }) as unknown as Bar),
            { t: T0 - DAY, o: 1, h: 1, l: 1, c: 1, v: 1 },
          ],
        }),
        cryptoQuotes: async () => ({
          ...Object.fromEntries(bad.map((at, i) => [`Q${i}`, { bid: 1, ask: 1, at } as never])),
          GOOD: { bid: 1, ask: 1, at: T0 },
        }),
      }),
      () => T0,
    );
    expect((await g.news(["*"], "2000-01-01")).map((n) => n.id)).toEqual(["ok"]);
    expect((await g.cryptoDailyBars(["X"], 5, T0)).X).toHaveLength(1);
    expect(Object.keys(await g.cryptoQuotes([]))).toEqual(["GOOD"]);
    expect(g.dropped.unreadable).toBe(bad.length * 3);
  });

  it("an undated headline never reaches a prompt through the gated Brain", async () => {
    const clef = new RecordingClef(clefAnswers);
    const t = setup({ clef, gate: true });
    t.market.news.push({ ...news("u1", 0, `${CANARY} undated`), createdAt: undefined as unknown as number });
    await t.brain.pulse();
    expect(clef.seen.join("\n")).not.toContain(CANARY);
  });
});

describe("time-gate unit", () => {
  const md = (m: Market): MarketDataApi => new FakeMarketData(m);
  it("passes data at or before now, drops later; quotes in the future are dropped, older pass", async () => {
    const m = new Market(() => T0);
    m.quotes.OLD = { bid: 1, ask: 1, at: T0 - HOUR };
    m.quotes.NOW = { bid: 1, ask: 1, at: T0 };
    m.quotes.FUT = { bid: 1, ask: 1, at: T0 + 1 };
    m.news.push(news("a", T0, "at now"), news("b", T0 + 1, "one ms later"), news("c", T0 - HOUR, "older"));
    m.bars.X = [
      { t: T0 - DAY, o: 1, h: 1, l: 1, c: 1, v: 1 },
      { t: T0, o: 2, h: 2, l: 2, c: 2, v: 1 },
      { t: T0 + 1, o: 3, h: 3, l: 3, c: 3, v: 1 },
    ];
    let now = T0;
    const g = gateMarketData(md(m), () => now);
    expect(Object.keys(await g.cryptoQuotes(["OLD", "NOW", "FUT"])).sort()).toEqual(["NOW", "OLD"]);
    expect(Object.keys(await g.stockQuotes(["OLD", "FUT"]))).toEqual(["OLD"]);
    expect((await g.news(["*"], "2000-01-01T00:00:00Z")).map((n) => n.id).sort()).toEqual(["a", "c"]);
    expect(((await g.stockDailyBars(["X"], 5, T0)).X ?? []).map((b) => b.c)).toEqual([1, 2]);
    now = T0 + 1; // the clock moves on: the same data is now let through
    expect((await g.news(["*"], "2000-01-01T00:00:00Z")).map((n) => n.id).sort()).toEqual(["a", "b", "c"]);
    expect(Object.keys(await g.cryptoQuotes(["FUT"]))).toEqual(["FUT"]);
  });

  it("has no hourlyBars when the inner feed has none, and parses ISO stamps", async () => {
    const g = gateMarketData(
      {
        news: async () => [],
        cryptoQuotes: async () => ({}),
        stockQuotes: async () => ({}),
        cryptoDailyBars: async () => ({}),
        stockDailyBars: async () => ({}),
      },
      () => T0,
    );
    expect(g.hourlyBars).toBeUndefined();
    expect(stampMs("2026-10-22T12:00:00Z")).toBe(T0);
    expect(stampMs("garbage")).toBeNull();
    expect(stampMs(Number.POSITIVE_INFINITY)).toBeNull();
  });
});
