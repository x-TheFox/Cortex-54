import type { Plugin } from "vite";
import type { CourtSession } from "../src/cortex/cards.ts";
import { replaySteps } from "../src/court/replay.ts";
import aapl from "./demo-hearings/aapl.json";
import btcusd from "./demo-hearings/btcusd.json";
import solusd from "./demo-hearings/solusd.json";

interface RecordedHearing {
  recorded_at: string;
  session: { symbol: string; arena: string; verdict: string };
}
const HEARINGS: { id: string; file: RecordedHearing }[] = [
  { id: "recorded-aapl", file: aapl as RecordedHearing },
  { id: "recorded-btcusd", file: btcusd as RecordedHearing },
  { id: "recorded-solusd", file: solusd as RecordedHearing },
];

/**
 * Dev-only mock of the worker's /api routes (`pnpm web:dev`). Every value here is SYNTHETIC design material,
 * shaped exactly like the real responses; it is never bundled or deployed. `?empty` in the page URL serves the
 * day-one state (no trades, no memory) and `?alert` a lit caution scenario; the choice rides a dev-only cookie.
 * `?moment=NN` renders one FinTwit teardown's historical replay (audit §6.11, momentRoute below).
 */
const H = 3_600_000;

function curve(now: number, start: number, n: number, seed: number): number[][] {
  let v = start;
  return Array.from({ length: n }, (_, i) => {
    v += Math.sin(i * seed) * 0.22 + Math.cos(i * 0.31) * 0.08 + 0.02;
    return [now - (n - i) * H, Math.round(v * 100) / 100];
  });
}

function state(now: number, empty: boolean) {
  return {
    now,
    lastPulseAt: now - 37_000,
    modelUse: {
      worst: { provider: "gemini", fraction: 0.31 },
      providers: [
        { provider: "groq", calls: 64, cap: 900 },
        { provider: "gemini", calls: 41, cap: 130 },
      ],
    },
    budget: {
      mode: "NORMAL",
      worst: { resource: "neurons_tier2", fraction: 0.42 },
      fractions: {
        worker_requests: 0.06,
        do_duration_gb_s: 0.18,
        neurons_tier1: 0.21,
        neurons_tier2: 0.42,
        d1_rows_read: 0.03,
      },
    },
    journalHead: { seq: 1184, sha: "9f2c4a81d0e3b7c6a5f41e2d9b8c7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b" },
    outboxPending: 0,
    equity: empty ? {} : { PAPER: curve(now, 54, 96, 0.7) },
    benchmark: empty ? {} : { PAPER: { btc: curve(now, 54, 96, 1.6), spy: curve(now, 54, 96, 0.4) } },
    regimes: [
      {
        arena: "CRYPTO",
        posture: "NEW_ENTRY_ALLOWED",
        score: 61.4,
        ceiling: null,
        ageMinutes: 74,
        fresh: true,
        source: "batch",
      },
      {
        arena: "EQUITIES",
        posture: "REDUCE_ONLY",
        score: 38.0,
        ceiling: 0.35,
        ageMinutes: 312,
        fresh: true,
        source: "batch",
      },
      {
        arena: "WORLD",
        posture: "INFO",
        score: null,
        ceiling: null,
        ageMinutes: 41,
        fresh: true,
        source: "gdelt",
      },
      {
        arena: "CRYPTO_PROXY",
        posture: "RISK_ON",
        score: null,
        ceiling: null,
        ageMinutes: 2,
        fresh: true,
        source: "baseline-proxy",
      },
    ],
    accounts: [
      {
        account: "PAPER",
        configured: true,
        equityUsd: empty ? 54 : 55.87,
        brokerEquityUsd: empty ? 54 : 56.02,
        modeledCostUsd: empty ? 0 : 0.15,
        hwmUsd: empty ? 54 : 56.31,
        rung: "R1",
        autonomyStop: 2,
        breaker: "GREEN",
        locked: false,
        mode: "NORMAL",
        modeReason: null,
        reconciledAt: now - 38_000,
        lastError: null,
        ordersToday: empty ? 0 : 2,
        positions: empty
          ? []
          : [
              {
                symbol: "SOL/USD",
                qty: "0.0912",
                avgEntry: "184.20",
                stop: "176.80",
                target: "198.60",
                state: "OPEN",
                brokerStop: true,
              },
              {
                symbol: "NVDA",
                qty: "0.0814",
                avgEntry: "212.27",
                stop: "204.10",
                target: "228.00",
                state: "OPEN",
                brokerStop: false,
              },
            ],
        openOrders: empty
          ? []
          : [
              {
                coid: "c54-P-7c8d9e0f-E-1",
                role: "ENTRY",
                symbol: "LINK/USD",
                side: "buy",
                qty: "0.71",
                state: "new",
              },
            ],
      },
      {
        account: "LIVE",
        configured: false,
        equityUsd: null,
        brokerEquityUsd: null,
        modeledCostUsd: 0,
        hwmUsd: null,
        rung: "R1",
        autonomyStop: 0,
        breaker: "GREEN",
        locked: false,
        mode: "DORMANT",
        modeReason: "awaiting ratification",
        reconciledAt: null,
        lastError: null,
        ordersToday: 0,
        positions: [],
        openOrders: [],
      },
    ],
  };
}

const court = (now: number) => [
  {
    ts: now - 2.4 * H,
    payload_json: JSON.stringify({
      sprint: "s1",
      symbol: "SOL/USD",
      win_raw: 0.68,
      win_cal: 0.554,
      bear: 0.31,
      notes: ["targets clipped to 3·ATR·√(h/24)"],
    }),
    symbol: "SOL/USD",
    thesis_summary:
      "SOL reclaims its 20-day high on rising spot volume after the ETF filing headline; the move holds above 182.",
    bear_case_brief:
      "Funding is already positive and the headline may be priced in; a loss of 180 invalidates the breakout and the weekend book is thin.",
    proposed_conviction: 6,
    models_used: JSON.stringify([
      { role: "BULL", provider: "gemini", model: "gemini-3.5-flash" },
      { role: "BEAR", provider: "groq", model: "openai/gpt-oss-120b" },
      { role: "SYNTH", provider: "workers-ai", model: "@cf/cloudflare/clef" },
    ]),
  },
  {
    ts: now - 7.9 * H,
    payload_json: JSON.stringify({
      sprint: "s2",
      symbol: "AAPL",
      win_raw: 0.52,
      win_cal: 0.506,
      bear: 0.64,
      notes: [],
    }),
    symbol: "AAPL",
    thesis_summary: "AAPL momentum burst off a nine-day base with the services headline as catalyst.",
    bear_case_brief: "Earnings on Nov 2 sit inside the hold window; the burst came on 0.87× average volume.",
    proposed_conviction: 3,
    models_used: JSON.stringify([
      { role: "BULL", provider: "groq", model: "qwen/qwen3.8-27b" },
      { role: "BEAR", provider: "nim", model: "nvidia/nemotron-3-ultra-550b-a55b" },
      { role: "SYNTH", provider: "workers-ai", model: "@cf/cloudflare/clef" },
    ]),
  },
];

const rejections = (now: number) => [
  {
    ts: now - 0.4 * H,
    stage: "TIER1",
    symbol: "DOGE/USD",
    arena: "CRYPTO",
    reason_codes: JSON.stringify(["P(material) 0.18 < 0.55"]),
  },
  {
    ts: now - 1.1 * H,
    stage: "SCAR",
    symbol: "ADA/USD",
    arena: "CRYPTO",
    reason_codes: JSON.stringify(["SCAR-001: cool down ADA/USD after 3 losses"]),
  },
  {
    ts: now - 2.0 * H,
    stage: "VALIDATOR",
    symbol: "ETH/USD",
    arena: "CRYPTO",
    reason_codes: JSON.stringify(["correlated with SOL/USD (ρ=0.83 > 0.7)"]),
  },
  {
    ts: now - 7.9 * H,
    stage: "VALIDATOR",
    symbol: "AAPL",
    arena: "EQUITIES",
    reason_codes: JSON.stringify(["earnings on 2026-11-02 (inside the 72 h blackout)"]),
  },
  {
    ts: now - 9.2 * H,
    stage: "TIER2",
    symbol: "TSLA",
    arena: "EQUITIES",
    reason_codes: JSON.stringify(["long_favored 0.41 < 0.72"]),
  },
];

const memory = (now: number, empty: boolean) =>
  empty
    ? { beliefs: [], reputation: {}, scars: [], scarFile: 0, report: null }
    : {
        beliefs: [
          {
            subject: "SOL/USD",
            statement: "SOL/USD: 4 closed trades in 30 days, 3 winners, E[R] +0.62.",
            confidence: 0.41,
          },
          {
            subject: "CRYPTO",
            statement: "CRYPTO_CATALYST_COURT_V1 in CRYPTO: 7 closed trades, 4 winners, E[R] +0.18.",
            confidence: 0.38,
          },
        ],
        reputation: {
          "news:benzinga": { weight: 1.06, signals: 24 },
          "screener:momentum-burst": { weight: 1, signals: 6 },
          filing: { weight: 1, signals: 3 },
        },
        scars: [
          {
            id: "SCAR-001",
            kind: "hard_filter",
            rule: "Cool down ADA/USD: 3 losing trades in 14 days (sum R −2.40).",
            expires: "2026-11-22",
          },
        ],
        scarFile: 1,
        report: {
          produced_at: now - 26 * H,
          payload_json: JSON.stringify({
            card: {
              title: "🧬 Governor report · 2026-W43",
              sections: [
                { name: "Trades", value: "9 closed · CRYPTO_CATALYST_COURT_V1: n=7 E[R]=0.18 PF=1.31" },
                {
                  name: "LIVE gate",
                  value:
                    "✅ Journal hash chain intact (U7): 1184 rows verified\n❌ (b) ≥30 days fully autonomous: 6.2 days\n❌ (b) ≥25 closed PAPER trades: 9\n✅ (b) post-fee expectancy > 0: 0.14\n❌ (b) profit factor > 1.2: 1.13\n✅ (b) zero rail violations: 0\n✅ (b) heartbeat (max daily gap ≤ 10 min): worst 412s over 6 day(s)\n⏳ (b) calibrated Brier < 0.25 (≥20 pairs): 11 pairs",
                },
              ],
              post: true,
            },
          }),
        },
      };

const options = (now: number, empty: boolean) =>
  empty
    ? []
    : [
        {
          trade_id: "t1",
          kind: "CLOSE",
          ts: now - 3 * H,
          strategy: "OPTIONS_BULL_PUT_SPREAD_V1",
          underlying: "QQQ",
          cash: -0.61,
          max_loss_cents: 48020,
          pnl_cents: 6110,
          r: 0.127,
          reason: "TARGET",
        },
        {
          trade_id: "t2",
          kind: "OPEN",
          ts: now - 26 * H,
          strategy: "OPTIONS_PMCC_V1",
          underlying: "AAPL",
          cash: -70.88,
          max_loss_cents: 708820,
          pnl_cents: null,
          r: null,
          reason: null,
        },
        {
          trade_id: "t1",
          kind: "OPEN",
          ts: now - 50 * H,
          strategy: "OPTIONS_BULL_PUT_SPREAD_V1",
          underlying: "QQQ",
          cash: 1.22,
          max_loss_cents: 48020,
          pnl_cents: null,
          r: null,
          reason: null,
        },
      ];

/** Synthetic /api/forecast (ADR-047): a drifting price, a widening amber fan, and a robot plan on BTC. */
function forecast(now: number, symbol: string, empty: boolean) {
  const symbols = [
    "BTC/USD",
    "ETH/USD",
    "SOL/USD",
    "XRP/USD",
    "LINK/USD",
    "AVAX/USD",
    "DOGE/USD",
    "LTC/USD",
    "COIN",
    "MSTR",
    "SPY",
    "QQQ",
    "NVDA",
    "AAPL",
  ];
  const stock = !symbol.includes("/");
  const base = { "BTC/USD": 80_500, "ETH/USD": 2_360, "SOL/USD": 142 }[symbol] ?? 12;
  const hist = Array.from(
    { length: 42 },
    (_, i) => +(base * (1 + 0.02 * Math.sin(i / 6) - 0.0006 * (42 - i))).toPrecision(6),
  );
  const last = hist[hist.length - 1] as number;
  const mid = Array.from({ length: 12 }, (_, i) => +(last * (1 + 0.0012 * (i + 1))).toPrecision(6));
  const spread = (i: number) => last * 0.006 * Math.sqrt(i + 1) * 2.2;
  const hasPlan = symbol === "BTC/USD";
  return {
    symbol,
    symbols: empty ? [] : symbols,
    now,
    kronos: empty
      ? null
      : {
          model: "NeoQuasar/Kronos-base",
          produced_at: now - 75 * 60_000,
          stale: false,
          horizon_hours: 48,
          horizon_label: stock ? "2 trading days" : "48 h",
          candle_hours: stock ? 24 : 4,
          confidence: "LOW",
          about:
            "Kronos-base is a mid-sized (102M-parameter) open-source model trained only on past candlestick charts: it sees no news, fundamentals or order flow. The numbers are shares of 24 randomly sampled 48 h price paths, stretched to match recent volatility. It has not been validated on this account. LOW confidence: treat it as a weak tiebreaker at most, never as a reason to trade, and let any real evidence overrule it.",
          last,
          hist,
          fan: {
            p10: mid.map((v, i) => +(v - spread(i)).toPrecision(6)),
            p50: mid,
            p90: mid.map((v, i) => +(v + spread(i)).toPrecision(6)),
          },
          p_up: 0.71,
          p_win: 0.62,
          exp_ret: 0.0144,
        },
    robot: {
      position: null,
      plan: hasPlan
        ? {
            strategy: "CRYPTO_CATALYST_COURT_V1",
            origin: "COURT",
            created_at: now - 3 * 3_600_000,
            entry_low: last * 0.998,
            entry_high: last * 1.002,
            stop: last * 0.962,
            target: last * 1.045,
            win_prob: 0.39,
            bear_lethality: 0.56,
            thesis: "ETF inflows support a rebound toward the EMA20.",
          }
        : null,
      regime: { posture: "NEW_ENTRY_ALLOWED", score: 60.7 },
    },
  };
}

/** Synthetic /api/feed (ADR-071): one card per kind, newest first. */
function feed(now: number, channel: string | null) {
  const items = [
    {
      id: 6,
      ts: now - 4 * 60_000,
      channel: "executions",
      msg: {
        embeds: [
          {
            title: "🟢 BUY BTC/USD filled · PAPER",
            color: 0x10b981,
            description: "0.00016 @ **$62,410.50** · stop $61,180 · target $64,900",
            fields: [
              { name: "Strategy", value: "CRYPTO_BREAKOUT_BASELINE_V1", inline: true },
              { name: "Risk", value: "$0.19 (0.4% of equity)", inline: true },
            ],
          },
        ],
      },
    },
    {
      id: 5,
      ts: now - 22 * 60_000,
      channel: "court",
      msg: {
        embeds: [
          {
            title: "⚖️ Court · NVDA",
            color: 0x38bdf8,
            description:
              "Bull (gemini-3.5-flash): earnings beat by 12%, guidance raised.\nBear (gpt-oss-120b): priced in; gap above the 20-day range.",
            fields: [{ name: "Verdict", value: "Not traded: bear lethality 0.71 over the 0.6 bar" }],
            footer: { text: "6 calls · 41 s" },
          },
        ],
      },
    },
    {
      id: 7,
      ts: now - 30 * 60_000,
      channel: "briefs",
      msg: {
        content:
          "🛡️ PAPER · yesterday: 9 trade setups reached the risk check. Took 2, passed on 7.\n3 of the passes would have hit their stop. Not taking them avoided about $4.10 of losses, net.\n(Estimated from hourly prices at your usual trade size. Shown on days the passes avoided a net loss; skipped trades never touched your money.)",
      },
    },
    {
      id: 4,
      ts: now - 50 * 60_000,
      channel: "alarms",
      msg: { content: "⚠️ Groq rate-limited for 10 minutes; the court rotated to the next model." },
    },
    {
      id: 3,
      ts: now - 2 * 3_600_000,
      channel: "world_intel",
      msg: {
        embeds: [
          {
            title: "📰 SOL: network upgrade date set",
            color: 0xf59e0b,
            description: "Triage 0.62 material · priority 1.4",
          },
        ],
      },
    },
  ];
  return channel ? items.filter((i) => i.channel === channel) : items;
}

/**
 * The synthetic API as a pure function: the dev server (`pnpm web:dev`) and the static demo cockpit (`pnpm web:demo`,
 * ADR-077) both answer from here. Scenario: normal | empty | alert | live.
 */

/** ADR-123: real hearings recorded with the shipped court on live data (scripts/court-smoke.ts --save), replayed. */
function hearingsRoute(params: URLSearchParams): { status: number; body: unknown } {
  const okH = (body: unknown) => ({ status: 200, body });
  // ADR-123: real hearings recorded with the shipped court on live data (scripts/court-smoke.ts --save), replayed
  const id = params.get("id");
  if (id) {
    const h = HEARINGS.find((x) => x.id === id);
    return h
      ? okH({
          steps: replaySteps(h.file.session as unknown as CourtSession),
          eli5: null,
          eli5_enabled: false,
          recorded: {
            at: h.file.recorded_at,
            label: `A real hearing on ${h.file.session.symbol}: a real headline, real AI models, the shipped court rules.`,
          },
        })
      : { status: 404, body: { error: "not found" } };
  }
  return okH(
    HEARINGS.map((h) => ({
      sprint_id: h.id,
      symbol: h.file.session.symbol,
      arena: h.file.session.arena,
      started_at: Date.parse(h.file.recorded_at),
      ended_at: Date.parse(h.file.recorded_at),
      ok: 0,
      verdict: `Historical simulation · ${h.file.session.verdict}`,
    })),
  );
}

export function mockRoute(
  path: string,
  params: URLSearchParams,
  sc: string,
  now: number,
): { status: number; body: unknown } {
  const empty = sc === "empty";
  const alert = sc === "alert";
  const live = sc === "live";
  const ok = (body: unknown, status = 200) => ({ status, body });
  // ADR-122: the demo shows the report preview and a receipt, but nothing leaves the browser
  if (path === "/api/settings/report")
    return ok({
      ok: true,
      message: "(demo) This is what a report looks like. Nothing is sent from the demo.",
      bundle: {
        kind: "savant-bug-report",
        format: 1,
        made_at: new Date(now).toISOString(),
        metadata_only: false,
        app: { version: "demo", mode: "demo" },
        os: { platform: "browser", arch: "-", release: "-" },
        state: {
          hot_schema_version: 11,
          journal_head: {
            seq: 1842,
            sha: "9f2c1d0e8b7a6f5e4d3c2b1a09f8e7d6c5b4a3928170615f4e3d2c1b0a998877",
          },
          accounts: [
            {
              account: "PAPER",
              rung: "R2",
              breaker: "GREEN",
              mode: "NORMAL",
              locked: false,
              autonomy_stop: 2,
            },
          ],
        },
        doctor: [{ check: "Alpaca paper", ok: true, detail: "connected, equity [amount]" }],
        note: "",
        reply_to: "",
        logs: ["daemon.log: 10:01 warn gemini 429 for key [redacted key], trying the next model"],
      },
    });
  if (path === "/api/settings/contact")
    return ok({
      ok: false,
      message: "(demo) The demo doesn't send messages. Use getsavant.pro/contact or email sam@getsavant.pro.",
    });
  if (path.startsWith("/api/settings/"))
    return ok({ ok: true, message: "(demo) Nothing is saved here: this cockpit runs on synthetic data." });
  if (path === "/api/hearings") return hearingsRoute(params);
  switch (path) {
    case "/api/state": {
      const st = state(now, empty);
      if (live) {
        // synthetic: LIVE keys present but still dormant (Stop 0), to exercise the ratify guard
        Object.assign(st.accounts[1] ?? {}, {
          configured: true,
          equityUsd: 54,
          brokerEquityUsd: 54,
          hwmUsd: 54,
          mode: "NORMAL",
          modeReason: null,
          reconciledAt: now - 40_000,
        });
      }
      if (alert) {
        // synthetic caution scenario: YELLOW band, reduce-only, stale equity regime
        Object.assign(st.accounts[0] ?? {}, {
          breaker: "YELLOW",
          equityUsd: 53.94,
          mode: "REDUCE_ONLY",
          modeReason: "equity regime stale (fail closed)",
        });
        Object.assign(st.regimes[1] ?? {}, { fresh: false, ageMinutes: 2100 });
      }
      return ok(st);
    }
    case "/api/court":
      return ok(empty ? [] : court(now));
    case "/api/rejections":
      return ok(empty ? [] : rejections(now));
    case "/api/memory":
      return ok(memory(now, empty));
    case "/api/options":
      return ok(options(now, empty));
    case "/api/forecast":
      return ok(forecast(now, params.get("symbol") ?? "BTC/USD", empty));
    case "/api/equity":
      return ok(empty ? {} : { PAPER: curve(now, 54, 24 * 14, 0.7) });
    case "/api/feed":
      return ok(empty || params.get("before") ? [] : feed(now, params.get("channel")));
    case "/api/models":
      return ok(empty ? [] : scoreboard());
    case "/api/settings":
      // ?first (dev only): a brand-new install, so the paced opening and the terms show (ADR-123)
      if (sc === "first")
        return ok({
          managed: "local",
          mode: "demo",
          onboarded: true,
          terms: { current: "dev", accepted: false, acceptedAt: null },
          keys: {},
          llm: { prefs: {}, endpoints: [] },
        });
      return ok({
        managed: "cloud",
        message:
          "Settings live in the app on your own computer. This cockpit runs on synthetic data; download Savant to set yours up.",
      });
    case "/api/command":
      return ok({
        ok: true,
        message: "(demo) Command accepted. Nothing was sent anywhere: this cockpit runs on synthetic data.",
      });
    case "/api/login":
    case "/api/logout":
      return ok({ ok: true });
    default:
      return ok({ error: "not found" }, 404);
  }
}

function scoreboard() {
  return [
    {
      provider: "groq",
      model: "openai/gpt-oss-120b",
      calls: 64,
      ok: 61,
      schema_fail: 1,
      rate_limited: 2,
      timeouts: 0,
      errors: 0,
      avg_ok_ms: 1300,
      input_tokens: 210_000,
      output_tokens: 38_000,
    },
    {
      provider: "gemini",
      model: "gemini-3.5-flash",
      calls: 41,
      ok: 33,
      schema_fail: 0,
      rate_limited: 7,
      timeouts: 1,
      errors: 0,
      avg_ok_ms: 14_800,
      input_tokens: 150_000,
      output_tokens: 22_000,
    },
    {
      provider: "nim",
      model: "nvidia/nemotron-3-ultra-550b-a55b",
      calls: 22,
      ok: 21,
      schema_fail: 1,
      rate_limited: 0,
      timeouts: 0,
      errors: 0,
      avg_ok_ms: 3100,
      input_tokens: 80_000,
      output_tokens: 41_000,
    },
  ];
}

// ------------------------------------------------------------------ teardown moments (audit §6.11)

/**
 * `?moment=NN` (dev server only): the cockpit as it stood at one simulated instant of a teardown's historical replay.
 * Data comes from web/demo-moments/NN-<slug>/journal.json (scripts/lab/moments.ts: the shipped Brain on
 * a simulated broker) and the instant T from that folder's provenance.json (`simulated_T`), or `&t=<ISO>`. Only rows
 * up to T are served, through the same shapes the cockpit already reads. HISTORICAL REPLAY, NOT LIVE DATA.
 */
interface MomentSnap {
  t: number;
  eq: number;
  hwm: number | null;
  breaker: string;
  mode: string;
  modeReason: string | null;
  locked: boolean;
  rung?: string;
  brokerEq?: number | null;
  modeledCost?: number;
  ordersToday?: number;
  regimes?: { arena: string; posture: string; score: number | null; as_of: number }[];
  positions: {
    symbol: string;
    qty: string;
    avgEntry: string;
    stop: string;
    target: string;
    state: string;
    brokerStop: boolean;
  }[];
  openOrders: unknown[];
}
export interface MomentData {
  episode: string;
  title: string;
  /** the banner's second sentence (provenance.json `banner`), else the deterministic-replay wording */
  detail?: string;
  t: number;
  equity0: number;
  rows: { seq: number; ts: number; kind: string; payload: Record<string, unknown> }[];
  cards: { ts: number; channel: string; msg: { content?: string; embeds?: unknown[] } }[];
  snapshots: MomentSnap[];
  curve: { t: number; eq: number; hold: Record<string, number | null> }[];
}

const upTo = <T extends { ts: number }>(xs: T[], t: number) => xs.filter((x) => x.ts <= t);

/** The synthetic API for one moment, a pure function like mockRoute (null = fall back to mockRoute's empty state). */
export function momentRoute(
  path: string,
  params: URLSearchParams,
  m: MomentData,
): { status: number; body: unknown } | null {
  const T = m.t;
  const ok = (body: unknown) => ({ status: 200, body });
  const snap =
    [...m.snapshots].reverse().find((x) => x.t <= T) ?? (m.snapshots[0] as MomentSnap | undefined) ?? null;
  const pts = m.curve.filter((c) => c.t <= T);
  const hold = (a: string) =>
    pts.flatMap((c) => (typeof c.hold[a] === "number" ? [[c.t, c.hold[a] as number]] : []));
  switch (path) {
    case "/api/state": {
      if (!snap) return null;
      const st = state(T, true);
      const regimes = (snap.regimes ?? []).map((r) => ({
        arena: r.arena,
        posture: r.posture,
        score: r.score,
        ceiling: null,
        ageMinutes: Math.max(0, Math.round((T - r.as_of) / 60_000)),
        fresh: true,
        source: "replay",
      }));
      return ok({
        ...st,
        lastPulseAt: T - 37_000, // the replay pulses hourly; the cockpit shows a healthy brain at T
        modelUse: { worst: { provider: "none", fraction: 0 }, providers: [] },
        // no models and no Cloudflare quotas in a replay: the FREE TIER dial reads zero
        budget: { mode: "NORMAL", worst: { resource: "none", fraction: 0 }, fractions: {}, scope: "none" },
        journalHead: {
          seq: upTo(m.rows, T).at(-1)?.seq ?? 0,
          sha: "historical replay · see journal.json",
        },
        equity: { PAPER: pts.map((c) => [c.t, c.eq]) },
        benchmark: { PAPER: { btc: hold("BTC/USD"), spy: hold("SPY") } },
        regimes: regimes.length ? regimes : st.regimes,
        readiness: {
          ready: false,
          headline: `HISTORICAL REPLAY (SIMULATED) · ${m.episode} · ${new Date(T).toISOString().slice(0, 16).replace("T", " ")} UTC`,
          detail: `${m.title}. ${m.detail ?? "The shipped rules on a simulated broker over cached history; not live trading, not a forecast, not typical results."}`,
          fix: null,
          level: "info",
        },
        accounts: [
          {
            ...(st.accounts[0] as object),
            equityUsd: snap.eq,
            brokerEquityUsd: snap.brokerEq ?? snap.eq,
            modeledCostUsd: snap.modeledCost ?? 0,
            hwmUsd: snap.hwm,
            startUsd: m.equity0,
            rung: snap.rung ?? "R1",
            breaker: snap.breaker,
            locked: snap.locked,
            mode: snap.mode,
            modeReason: snap.modeReason,
            reconciledAt: snap.t,
            ordersToday: snap.ordersToday ?? 0,
            positions: snap.positions.map(({ symbol, qty, avgEntry, stop, target, state, brokerStop }) => ({
              symbol,
              qty,
              avgEntry,
              stop,
              target,
              state,
              brokerStop,
            })),
            openOrders: snap.openOrders,
          },
          st.accounts[1],
        ],
      });
    }
    case "/api/equity":
      return ok({ PAPER: pts.map((c) => [c.t, c.eq]) });
    case "/api/feed": {
      const ch = params.get("channel");
      const before = Number(params.get("before") ?? 0);
      const limit = Number(params.get("limit") ?? 40);
      const items = upTo(m.cards, T)
        .map((c, i) => ({ id: i + 1, ts: c.ts, channel: c.channel, msg: c.msg }))
        .filter((c) => (!ch || c.channel === ch) && (!before || c.id < before))
        .reverse()
        .slice(0, limit);
      return ok(items);
    }
    case "/api/court":
      // rule contracts (origin RULE): the replay runs no models, so there are no bull/bear transcripts
      return ok(
        upTo(m.rows, T)
          .filter((r) => r.kind === "CONTRACT")
          .slice(-6)
          .reverse()
          .map((r) => ({
            ts: r.ts,
            payload_json: JSON.stringify({ symbol: r.payload.symbol, win_raw: r.payload.win }),
            symbol: String(r.payload.symbol ?? ""),
            thesis_summary: `${String(r.payload.origin ?? "RULE")} · ${String(r.payload.strategy ?? "")}: ${String(r.payload.thesis ?? "")}`,
            bear_case_brief: null,
            proposed_conviction: null,
            models_used: "[]",
          })),
      );
    case "/api/rejections":
      return ok(
        upTo(m.rows, T)
          .filter((r) => r.kind === "REJECT")
          .slice(-40)
          .reverse()
          .map((r) => ({
            ts: r.ts,
            stage: String(r.payload.stage ?? "VALIDATOR"),
            symbol: String(r.payload.symbol ?? ""),
            arena: String(r.payload.symbol ?? "").includes("/") ? "CRYPTO" : "EQUITIES",
            reason_codes: JSON.stringify(r.payload.reasons ?? r.payload.reason_codes ?? []),
          })),
      );
    case "/api/hearings":
      return ok([]); // a historical moment has no recorded hearings
    default:
      return null;
  }
}

type FsLike = {
  readFileSync(p: URL, enc: "utf8"): string;
  readdirSync(p: URL): string[];
};
/**
 * Reads a teardown folder on every request, so edits to journal.json / provenance.json show on reload (Node only: the
 * dev server's middleware; never in the browser demo bundle).
 */
function loadMoment(id: string, tOverride: string | null): MomentData | null {
  const fs = process.getBuiltinModule("node:fs") as unknown as FsLike;
  const root = new URL("../web/demo-moments/", import.meta.url);
  const dir = fs.readdirSync(root).find((d) => d.startsWith(`${id.padStart(2, "0")}-`));
  if (!dir) return null;
  try {
    const j = JSON.parse(fs.readFileSync(new URL(`${dir}/journal.json`, root), "utf8")) as Omit<
      MomentData,
      "t" | "title"
    >;
    let prov: { simulated_T?: string; title?: string; banner?: string } = {};
    try {
      prov = JSON.parse(fs.readFileSync(new URL(`${dir}/provenance.json`, root), "utf8"));
    } catch {
      /* no provenance yet: the end of the window */
    }
    const t = Date.parse(tOverride ?? prov.simulated_T ?? "") || (j.curve.at(-1)?.t ?? Date.now());
    return {
      ...j,
      rows: j.rows ?? [],
      cards: j.cards ?? [],
      t,
      title: prov.title ?? dir,
      ...(prov.banner ? { detail: prov.banner } : {}),
    };
  } catch {
    return null;
  }
}

export function mockApi(): Plugin {
  return {
    name: "cortex-mock-api",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith("/api/")) {
          // page loads pick the synthetic scenario: /?empty, /?alert, or plain /
          if (req.url === "/" || req.url?.startsWith("/?")) {
            const q = new URL(req.url, "http://dev").searchParams;
            const mo = q.get("moment");
            if (mo && /^\d{1,2}$/.test(mo)) {
              // a teardown moment (audit §6.11): T rides its own cookie when given as &t=<ISO>
              const t = q.get("t");
              res.setHeader("set-cookie", [
                `mock=moment${mo}; Path=/; SameSite=Strict`,
                `mockt=${t ? encodeURIComponent(t) : ""}; Path=/; SameSite=Strict`,
              ]);
              return next();
            }
            const sc = req.url.includes("alert")
              ? "alert"
              : req.url.includes("empty")
                ? "empty"
                : req.url.includes("live")
                  ? "live"
                  : req.url.includes("first")
                    ? "first"
                    : "normal";
            res.setHeader("set-cookie", `mock=${sc}; Path=/; SameSite=Strict`);
          }
          return next();
        }
        const sc = /(?:^|;\s*)mock=(\w+)/.exec(req.headers.cookie ?? "")?.[1] ?? "normal";
        const url = new URL(req.url, "http://dev");
        const mo = /^moment(\d{1,2})$/.exec(sc)?.[1];
        if (mo) {
          const t = /(?:^|;\s*)mockt=([^;]*)/.exec(req.headers.cookie ?? "")?.[1];
          const m = loadMoment(mo, t ? decodeURIComponent(t) : null);
          const r = m
            ? (momentRoute(url.pathname, url.searchParams, m) ??
              mockRoute(url.pathname, url.searchParams, "empty", m.t))
            : { status: 404, body: { error: `no teardown moment ${mo}` } };
          res.statusCode = r.status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(r.body));
          return;
        }
        const r = mockRoute(url.pathname, url.searchParams, sc, Date.now());
        res.statusCode = r.status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(r.body));
      });
    },
  };
}
