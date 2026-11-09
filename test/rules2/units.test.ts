import { afterEach, describe, expect, it, vi } from "vitest";
import { CLEF_TIMEOUT_MS, type ClefResult, WorkersAiClef } from "../../src/clef/ClefClient.ts";
import { WorkersAiClairic } from "../../src/clef/clairic.ts";
import { interpretTier1, type TriageItem } from "../../src/clef/triage.ts";
import type { DecisionContract } from "../../src/contracts/decision-contract.ts";
import { Brain } from "../../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../../src/cortex/hot-schema.ts";
import { buildEvidence } from "../../src/court/evidence.ts";
import { LlmRouter } from "../../src/court/llm.ts";
import { buildProviders } from "../../src/court/providers.ts";
import { CORE_SEATS, SPECIALISTS, shortlist } from "../../src/court/roster.ts";
import { NullNotifier } from "../../src/discord/notifier.ts";
import type { AccountId } from "../../src/lib/ids.ts";
import { InboxNotifier } from "../../src/notify/inbox.ts";
import { holdOrHarvest } from "../../src/portfolio/exits.ts";
import { correlationVeto } from "../../src/risk/correlation.ts";
import { modeledPaperCostCents } from "../../src/risk/fees.ts";
import { type SizingInput, sizePosition } from "../../src/risk/PositionSizer.ts";
import { screenAsset } from "../../src/universe/screen.ts";
import { Universe } from "../../src/universe/Universe.ts";
import { constitution, doctrine, doctrineWith, shippedDoctrine } from "../helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "../sim/FakeBroker.ts";
import { memoryD1, memorySql } from "../sim/sqlite.ts";
import { courtContract, DAY, flat, HOUR, T0 } from "./brain-setup.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("Tier 1 promotion thresholds (RULE-262, F-027)", () => {
  const item: TriageItem = {
    candidateId: "c",
    kind: "news",
    symbols: ["BTC/USD"],
    headline: "h",
    summary: "s",
    source: "x",
    ageMinutes: 1,
  };
  const res = (m: number, esc: number): ClefResult => ({
    model: "clef-flash",
    answers: {
      "i0.material": { type: "noul", noul: m },
      "i0.direction": { type: "choice", choice: "up", probabilities: { up: 1 } },
      "i0.escalate": { type: "score", score: esc },
    },
    usage: {},
  });
  const promote = (m: number, e: number) => interpretTier1([item], res(m, e), shippedDoctrine)[0]?.promote;

  it("RULE-262: promotes at P(material) >= 0.45 and priority >= 1.2, not below either", () => {
    expect(shippedDoctrine.funnel.tier1.escalate_threshold).toBe(0.45);
    expect(shippedDoctrine.funnel.tier1.min_escalate_score).toBe(1.2);
    expect(promote(0.45, 1.2)).toBe(true);
    expect(promote(0.4499, 1.2)).toBe(false);
    expect(promote(0.45, 1.1999)).toBe(false);
    expect(promote(0.99, 3)).toBe(true);
  });

  it("RULE-262: Clef 27B Tier 2 is capped at 40/day and the court at 12/day in the shipped doctrine", () => {
    expect(shippedDoctrine.funnel.tier2.max_per_day).toBe(40);
    expect(shippedDoctrine.funnel.tier3.max_sprints_per_day).toBe(12);
  });

  it("F-027: a missing or malformed answer drops the item (fail closed)", () => {
    const r = res(0.9, 3);
    delete (r.answers as Record<string, unknown>)["i0.direction"];
    expect(interpretTier1([item], r, shippedDoctrine)[0]?.promote).toBe(false);
  });
});

describe("Workers AI timeouts (RULE-301)", () => {
  const hung = { run: () => new Promise<unknown>(() => {}) };

  it("RULE-301: a Clef call is abandoned at 45 s, not before", async () => {
    vi.useFakeTimers();
    expect(CLEF_TIMEOUT_MS).toBe(45_000);
    let err: unknown = null;
    const p = new WorkersAiClef(hung)
      .run("clef", {}, { q: { type: "noul", instructions: "x" } })
      .catch((e) => {
        err = e;
      });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(err).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(String(err)).toMatch(/timed out after 45000 ms/);
  });

  it("RULE-301: a Clairic call is abandoned at 20 s, not before", async () => {
    vi.useFakeTimers();
    let err: unknown = null;
    const p = new WorkersAiClairic(hung)
      .run("text", { entity: { type: "text", instructions: "x" } }, "2026-10-22")
      .catch((e) => {
        err = e;
      });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(err).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(String(err)).toMatch(/clairic timed out after 20000 ms/);
  });
});

describe("venue minimum ticket (RULE-279, RULE-280, RULE-281, F-009)", () => {
  const d = doctrine;
  const base: SizingInput = {
    equityUsd: 54,
    rung: d.rungs.R1,
    conviction: 5,
    pWin: 0.56,
    bearLethality: 0,
    reputationWeight: 1,
    breakerMultiplier: 1,
    entry: 100,
    stop: 96,
    atr: 2,
    feeRt: 0.004,
    spreadFrac: 0.001,
    availableCashUsd: 54,
    heatRoomUsd: 54 * 0.12,
    minNotionalUsd: 10,
    minQty: 0.0001,
    qtyIncrement: 0.0001,
  };

  it("RULE-279: venue minimums are $10 crypto and $1 equities", () => {
    expect(shippedDoctrine.execution.min_order_notional_usd).toMatchObject({ CRYPTO: 10, EQUITIES: 1 });
  });

  it("RULE-279: an equity order sized under $1 is lifted to the $1 minimum (+0.5%, rounded up)", () => {
    // risk-sized notional at p=0.505 is ~$0.30 (< $1): lifted to $1 x 1.005, rounded up to the increment
    const r = sizePosition({ ...base, pWin: 0.505, minNotionalUsd: 1 }, d);
    expect(r).toMatchObject({ ok: true, binding: "venue_min", qty: "0.0101", notionalUsd: 1.01 });
    // 5.5x the risk size is past max_upscale: refused
    const far = sizePosition({ ...base, pWin: 0.503, minNotionalUsd: 1 }, d);
    expect(far.ok).toBe(false);
  });

  it("RULE-280: the lift is refused past max_upscale (4x) of the risk-sized notional", () => {
    expect(d.sizing.min_ticket.max_upscale).toBe(4);
    // find the boundary: risk size just over $10/4 is liftable, just under is not
    const at = (p: number) => sizePosition({ ...base, pWin: p }, d);
    let lifted = false;
    let refused = false;
    for (let p = 0.501; p < 0.6; p += 0.001) {
      const r = at(p);
      if (r.ok && r.binding === "venue_min") lifted = true;
      if (!r.ok && /risk size/.test(r.reasons[0] ?? "")) refused = true;
    }
    expect(lifted && refused).toBe(true);
  });

  it("RULE-281: a concentration-bound order is never lifted to the minimum", () => {
    // tiny account: 35% concentration cap is $3.50 < $10 minimum, and concentration binds before risk
    const r = sizePosition(
      { ...base, equityUsd: 10, availableCashUsd: 10, heatRoomUsd: 10, conviction: 10, pWin: 0.9 },
      d,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reasons[0]).toMatch(/binding: concentration/);
  });

  it("RULE-281: cash- and heat-bound orders are never lifted to the minimum", () => {
    const cash = sizePosition({ ...base, conviction: 10, pWin: 0.9, availableCashUsd: 5 }, d);
    expect(cash.ok).toBe(false);
    if (!cash.ok) expect(cash.reasons[0]).toMatch(/binding: cash/);
    const heat = sizePosition({ ...base, conviction: 10, pWin: 0.9, heatRoomUsd: 0.2 }, d);
    expect(heat.ok).toBe(false);
    if (!heat.ok) expect(heat.reasons[0]).toMatch(/binding: heat/);
  });
});

describe("correlation and modeled costs (RULE-345, F-047)", () => {
  it("RULE-345: an arena without a modeled slippage is charged 25 bps, never 0", () => {
    const d = doctrineWith((x) => {
      x.fees.paper_slippage_bps = {} as typeof x.fees.paper_slippage_bps;
    });
    const r = modeledPaperCostCents("CRYPTO", "buy", "taker", 100, d);
    expect(r.slippageBps).toBe(25);
    expect(r.slippageCents).toBe(25);
  });

  it("F-047: a held symbol with no overlapping bars cannot veto (correlation unknown), a correlated one does", () => {
    const bars = (f: (i: number) => number) =>
      Array.from({ length: 40 }, (_, i) => ({ t: T0 - (40 - i) * DAY, o: 1, h: 1, l: 1, c: f(i), v: 1 }));
    const a = bars((i) => 100 + Math.sin(i) * 5);
    expect(correlationVeto(a, { SAME: a }, 0.8, T0 - 30 * DAY)?.symbol).toBe("SAME");
    expect(correlationVeto(a, { EMPTY: [] }, 0.8, T0 - 30 * DAY)).toBeNull();
  });
});

describe("evidence freshness (RULE-343)", () => {
  const ev = (quoteAgeMin: number, catalystAgeMin: number) =>
    buildEvidence({
      symbol: "BTC/USD",
      arena: "CRYPTO",
      bars: flat(30, 100),
      bid: 100,
      ask: 100.02,
      quoteAt: T0 - quoteAgeMin * 60_000,
      now: T0,
      regime: {},
      world: null,
      catalyst: {
        candidateId: "c",
        kind: "news",
        headline: "h",
        source: "s",
        url: null,
        ageMinutes: catalystAgeMin,
        tier1: null,
      },
      held: [],
    });

  it("RULE-343: quotes are FRESH <= 5 min, STALE <= 30 min, OLD beyond; catalysts FRESH <= 2 h, STALE <= 24 h", () => {
    expect(ev(5, 0)?.freshness.quote?.class).toBe("FRESH");
    expect(ev(6, 0)?.freshness.quote?.class).toBe("STALE");
    expect(ev(30, 0)?.freshness.quote?.class).toBe("STALE");
    expect(ev(31, 0)?.freshness.quote?.class).toBe("OLD");
    expect(ev(0, 120)?.freshness.catalyst?.class).toBe("FRESH");
    expect(ev(0, 121)?.freshness.catalyst?.class).toBe("STALE");
    expect(ev(0, 24 * 60 + 1)?.freshness.catalyst?.class).toBe("OLD");
    expect(ev(0, 0)?.freshness.research?.class).toBe("NONE");
  });
});

describe("sanity veto edges (RULE-384)", () => {
  function rig(coinbaseMid: number) {
    const now = Date.UTC(2026, 9, 26, 15);
    const m = new Market(() => now);
    m.set("USDT/USD", 0.9999, 1.0001);
    m.set("USDC/USD", 0.9999, 1.0001);
    m.set("BTC/USD", 100, 100);
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    const brain = new Brain({
      sql,
      d: doctrine,
      c: constitution,
      brokers: { PAPER: new FakeBroker(m, 54, () => now) },
      market: new FakeMarketData(m),
      notifier: new NullNotifier(),
      d1: memoryD1(),
      readKillFlag: async () => false,
      now: () => now,
      http: async () => Response.json({ bid: String(coinbaseMid), ask: String(coinbaseMid) }),
    });
    const veto = (k: Partial<DecisionContract>) =>
      (brain as unknown as { sanityVeto: (c: unknown, n: number) => Promise<string | null> }).sanityVeto(
        k,
        now,
      );
    return { m, veto };
  }

  it("RULE-384: a stablecoin 49 bps off $1 passes, 51 bps is refused", async () => {
    expect(shippedDoctrine.execution.sanity).toMatchObject({ max_depeg_bps: 50, max_venue_gap_pct: 1 });
    const a = rig(100);
    a.m.set("USDT/USD", 0.9951, 0.9951);
    expect(await a.veto({ arena: "CRYPTO", symbol: "BTC/USD" })).toBeNull();
    const b = rig(100);
    b.m.set("USDC/USD", 0.9949, 0.9949);
    expect(await b.veto({ arena: "CRYPTO", symbol: "BTC/USD" })).toMatch(/USDC is 51 bps off/);
  });

  it("RULE-384: Alpaca 0.99% from Coinbase passes, 1.01% is refused", async () => {
    expect(await rig(99.02).veto({ arena: "CRYPTO", symbol: "BTC/USD" })).toBeNull();
    expect(await rig(99).veto({ arena: "CRYPTO", symbol: "BTC/USD" })).toMatch(/disagree by 1.01%/);
  });
});

describe("exits and resting (RULE-372, RULE-376)", () => {
  const cfg = shippedDoctrine.exits;
  const ok = { regimeOpen: true, aboveEma20: true, rsi14: 60, kronosPUp: 0.6 };

  it("RULE-372: hold-or-harvest trails while everything agrees; RSI 78 is exhausted, 77.9 is not", () => {
    expect(cfg.harvest.max_extra_hours).toBe(48);
    expect(cfg.harvest.max_rsi).toBe(78);
    expect(holdOrHarvest(cfg, ok).action).toBe("TRAIL");
    expect(holdOrHarvest(cfg, { ...ok, rsi14: 77.9 }).action).toBe("TRAIL");
    expect(holdOrHarvest(cfg, { ...ok, rsi14: 78 }).action).toBe("HARVEST");
    expect(holdOrHarvest(cfg, { ...ok, regimeOpen: false }).action).toBe("HARVEST");
    expect(holdOrHarvest(cfg, { ...ok, aboveEma20: null }).action).toBe("HARVEST");
    expect(holdOrHarvest(cfg, { ...ok, kronosPUp: 0.49 }).action).toBe("HARVEST");
  });

  function rig() {
    const now = T0;
    const market = new Market(() => now);
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    const brain = new Brain({
      sql,
      d: doctrine,
      c: constitution,
      brokers: { PAPER: new FakeBroker(market, 54, () => now) },
      market: new FakeMarketData(market),
      notifier: new NullNotifier(),
      d1: memoryD1(),
      readKillFlag: async () => false,
      now: () => now,
    });
    brain.init({ test: true });
    return { brain, sql };
  }
  type Internals = {
    maybeRest: (a: AccountId, k: DecisionContract, why: string[], now: number) => Promise<string | null>;
  };

  it("RULE-376: a court contract rests at most 48 h and at most half its horizon", async () => {
    expect(shippedDoctrine.entry_timing.resting.max_hours).toBe(48);
    const until = async (holdHours: number) => {
      const t = rig();
      const k = courtContract("ETH/USD", [99, 100.5], 96, 108, { holdHours });
      t.brain.recordContract(k, T0);
      await (t.brain as unknown as Internals).maybeRest("PAPER", k, ["price ran past the entry zone"], T0);
      return t.sql.exec<{ until_at: number }>("SELECT until_at FROM resting")[0]?.until_at;
    };
    expect(await until(48)).toBe(T0 + 24 * HOUR); // half the horizon
    expect(await until(200)).toBe(T0 + 48 * HOUR); // the 48 h cap
    const t = rig();
    const k = courtContract("ETH/USD", [99, 100.5], 96, 108);
    expect(
      await (t.brain as unknown as Internals).maybeRest("PAPER", k, ["max positions (3) reached"], T0),
    ).not.toBeNull();
  });
});

describe("universe scout (RULE-369, RULE-370)", () => {
  const d = doctrineWith((x) => {
    x.universe = {
      enabled: true,
      news_scope: "all",
      max_dynamic: 3,
      ttl_days: 7,
      min_price_usd: 3,
      min_dollar_volume_usd: { CRYPTO: 1000, EQUITIES: 5_000_000 },
      max_spread_bps: { CRYPTO: 40, EQUITIES: 60 },
      max_ports_per_day: 5,
      max_watch: 4,
      prefilter_min_score: 2,
      max_open_intake_per_day: 3,
    };
  });
  const bars = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      t: T0 - (n - i) * DAY,
      o: 199,
      h: 203,
      l: 195,
      c: 199,
      v: 500_000,
    }));
  const asset = {
    symbol: "PLTR",
    class: "us_equity",
    tradable: true,
    fractionable: true,
    status: "active",
    min_order_size: null,
    min_trade_increment: null,
    price_increment: "0.01",
    name: "Palantir Technologies Inc. Class A Common Stock",
    exchange: "NASDAQ",
  };
  const screen = (n: number) =>
    screenAsset(
      { symbol: "PLTR", arena: "EQUITIES", asset, bars: bars(n), quote: { bid: 199, ask: 199.1 } },
      d,
      constitution,
    );

  it("RULE-369: 29 daily bars are refused, 30 are accepted", () => {
    expect(screen(29)).toMatchObject({ ok: false });
    expect(screen(29).reasons).toContain("only 29 daily bars (need 30)");
    expect(screen(30)).toMatchObject({ ok: true, reasons: [] });
  });

  it("RULE-370: a hot-port trades for 7 days, a held one stays, a refusal is cached for 1 day, a renewal extends", () => {
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    const u = new Universe(sql, d, constitution);
    const pass = screen(40);
    const fail = screen(10);
    u.record("PLTR", "EQUITIES", pass, "news", "catalyst", T0);
    u.record("HOOD", "EQUITIES", pass, "news", "catalyst", T0);
    u.record("BAD", "EQUITIES", fail, "news", "x", T0);
    expect(u.tradeable(T0 + 7 * DAY - 1).has("PLTR")).toBe(true);
    expect(u.tradeable(T0 + 7 * DAY).has("PLTR")).toBe(false);
    expect(u.row("BAD")?.expires_at).toBe(T0 + DAY);
    // held: stays tradeable past expiry
    sql.exec(
      `INSERT INTO positions (account, symbol, arena, contract_id, qty, avg_entry, stop_price, target_price, fee_rt,
         opened_at, max_hold_until) VALUES ('PAPER', 'HOOD', 'EQUITIES', 'k', '1', '10', '9', '12', 0, ?, ?)`,
      T0,
      T0 + 2 * DAY,
    );
    expect(u.tradeable(T0 + 8 * DAY).has("HOOD")).toBe(true);
    // a new catalyst renews the 7 days
    u.record("PLTR", "EQUITIES", pass, "news", "new catalyst", T0 + 6 * DAY);
    expect(u.tradeable(T0 + 12 * DAY).has("PLTR")).toBe(true);
  });
});

describe("model pool (RULE-390, RULE-395)", () => {
  it("RULE-390: NIM asks for at least 4,096 output tokens", async () => {
    const bodies: Record<string, unknown>[] = [];
    const f = async (_u: string, i?: RequestInit) => {
      bodies.push(JSON.parse(String(i?.body)));
      return Response.json({ choices: [{ message: { content: "{}" } }], usage: {} });
    };
    const nim = buildProviders({ NVIDIA_API_KEY: "nvapi-test" }, f).nim;
    await nim?.complete("m", { system: "s", user: "u", maxOutputTokens: 1500, schema: {} }, 1000);
    expect(bodies[0]?.max_tokens).toBe(4096);
    await nim?.complete("m", { system: "s", user: "u", maxOutputTokens: 6000, schema: {} }, 1000);
    expect(bodies[1]?.max_tokens).toBe(6000);
  });

  it("RULE-390: Groq retries once without JSON mode on a 'Failed to validate JSON' 400", async () => {
    const bodies: Record<string, unknown>[] = [];
    let n = 0;
    const f = async (_u: string, i?: RequestInit) => {
      bodies.push(JSON.parse(String(i?.body)));
      if (n++ === 0) return new Response('{"error":{"message":"Failed to validate JSON"}}', { status: 400 });
      return Response.json({ choices: [{ message: { content: "{}" } }], usage: {} });
    };
    const groq = buildProviders({ GROQ_API_KEY: "gsk_test" }, f).groq;
    await groq?.complete("m", { system: "s", user: "u", maxOutputTokens: 100, schema: {} }, 1000);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.response_format).toEqual({ type: "json_object" });
    expect(bodies[1]?.response_format).toBeUndefined();
  });

  it("RULE-395: a rate-limited or timed-out model sits out exactly 5 minutes", async () => {
    let now = 1_000_000;
    const calls: string[] = [];
    const prov = {
      async complete(model: string) {
        calls.push(model);
        if (model === "slow" && now === 1_000_000)
          throw new Error("The operation was aborted due to timeout");
        return { text: '{"ok":1}', inputTokens: 1, outputTokens: 1 };
      },
    };
    const router = new LlmRouter({ x: prov }, doctrine, () => now);
    expect(router.cooldownMs).toBe(5 * 60_000);
    const chain = [
      { provider: "x", model: "slow" },
      { provider: "x", model: "fast" },
    ];
    const req = { system: "s", user: "u", maxOutputTokens: 10, schema: {} };
    const run = async () => {
      calls.length = 0;
      await router.run(
        chain,
        req,
        (j) => j,
        [],
        () => undefined,
      );
      return [...calls];
    };
    expect(await run()).toEqual(["slow", "fast"]);
    now += 5 * 60_000 - 1;
    expect(await run()).toEqual(["fast"]); // still sitting out
    now += 2;
    expect(await run()).toEqual(["slow"]); // back first after 5 min
  });
});

describe("app feed inbox bounds (RULE-392)", () => {
  it("RULE-392: rows older than 30 days and beyond the newest 3,000 are pruned", async () => {
    const sql = memorySql();
    for (const s of HOT_SCHEMA) sql.exec(s);
    let now = T0;
    const inbox = new InboxNotifier(sql, new NullNotifier(), () => now);
    const count = () => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM inbox")[0]?.n;
    await inbox.post("alarms", { content: "old" });
    now = T0 + 30 * DAY + 1;
    for (let i = 0; i < 3049; i++) await inbox.post("alarms", { content: `n${i}` });
    // pruning runs on writes 1, 51, 101, ...: the 3,051st write prunes
    await inbox.post("alarms", { content: "last" });
    expect(sql.exec("SELECT * FROM inbox WHERE msg_json LIKE '%\"old\"%'")).toHaveLength(0);
    expect(count()).toBeLessThanOrEqual(3001);
    expect(count()).toBeGreaterThanOrEqual(3000);
  });
});

describe("court seats (RULE-444)", () => {
  it("RULE-444: 8 core seats; at most 6 specialists; a shortlist of 16 drawn from the 100+ pool", () => {
    expect(CORE_SEATS).toHaveLength(8);
    expect(shippedDoctrine.llm_routing.open_court.max_specialist_seats).toBe(6);
    expect(shippedDoctrine.llm_routing.open_court.shortlist).toBe(16);
    expect(SPECIALISTS.length).toBeGreaterThanOrEqual(100);
    const s = shortlist(
      { arena: "EQUITIES", symbol: "PFE", text: "FDA approves Pfizer drug after phase 3 trial" },
      16,
    );
    expect(s.length).toBeLessThanOrEqual(16);
  });

  it.fails("RULE-444 BUG: the specialist pool is 106 seats (code has a different count)", () => {
    expect(SPECIALISTS).toHaveLength(106);
  });
});
