/**
 * Court replay (audit round 3, EXPERIMENTS.md §6): the shipped Brain hour by hour over a window AFTER every pool model's
 * training cutoff, with real historical Alpaca news released as it was published, the real free model pool (court,
 * Tier 1/2 via the Clef shim) and the 13-coin hourly price history. Rule strategies run as shipped, so the result
 * shows what the court adds on top. Variants via --set (same syntax as brain-replay.ts); the constitution guard applies.
 *
 *   pnpm exec tsx scripts/lab/court-replay.ts --tag court-on --from 2026-10-01 --to 2026-10-31 [--equity 1000]
 *     [--news .lab/cache/news/news-2026-10-01-2026-10-31.json] [--set funnel.calibration.warmup_min_weight=1]
 *     [--cassette .lab/runs/cassettes/<tag>.jsonl [--replay]]
 *
 * Cassettes: with --cassette alone every model HTTP request/response is appended to the JSONL file (record mode, keyed by
 * sha256 of url host+path and request body). With --replay responses come only from the file, no keys are read and no
 * network is used; a request with no entry stops the run ("cassette miss: prompt changed?").
 *
 * Models know the past up to their cutoff, so only post-cutoff windows are honest for the court. One window is a small
 * sample: read results as evidence about the funnel's behaviour, not as an expected return.
 * Output: .lab/runs/court-<tag>-<from>-<to>-<equity>.json (no prompts; prompt text stays in memory).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { ModelChain, ShimClairic, ShimClef } from "../../src/clef/portable.ts";
import { Brain } from "../../src/cortex/Brain.ts";
import { HOT_SCHEMA } from "../../src/cortex/hot-schema.ts";
import { buildPool, poolRouter } from "../../src/court/pool.ts";
import { buildProviders } from "../../src/court/providers.ts";
import { NullNotifier } from "../../src/discord/notifier.ts";
import { verifyChain } from "../../src/journal/Journal.ts";
import type { Bar } from "../../src/strategy/indicators.ts";
import { constitution } from "../../test/helpers.ts";
import { FakeBroker, FakeMarketData, Market } from "../../test/sim/FakeBroker.ts";
import { memoryD1, memorySql } from "../../test/sim/sqlite.ts";
import { Cassette, CassetteMiss } from "./cassette.ts";
import { loadDoctrine } from "./lab.ts";
import { gateMarketData } from "./time-gate.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const COINS = ["BTC", "ETH", "SOL", "XRP", "LINK", "AVAX", "DOGE", "LTC", "BCH", "DOT", "UNI", "AAVE", "ADA"];
const arg = (k: string, dflt: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? (process.argv[i + 1] as string) : dflt;
};
const tag = arg("tag", "court");
const fromS = arg("from", "2026-10-01");
const toS = arg("to", "2026-10-31");
const from = Date.parse(`${fromS}T00:00:00Z`);
const to = Date.parse(`${toS}T23:00:00Z`);
const equity0 = Number(arg("equity", "1000"));
const newsPath = arg("news", `.lab/cache/news/news-${fromS}-${toS}.json`);

// ---- models: the same pool a customer with these free keys gets
const cassettePath = arg("cassette", "");
const replaying = process.argv.includes("--replay");
if (replaying && !cassettePath) throw new Error("--replay needs --cassette <file>");
const cassette = cassettePath ? new Cassette(cassettePath, replaying ? "replay" : "record") : null;
const env: Record<string, string> = replaying
  ? // replay never touches the keys file: placeholder keys only make the pool build its providers
    { GROQ_API_KEYS: "cassette", GEMINI_API_KEYS: "cassette", OPENROUTER_API_KEYS: "cassette" }
  : {};
for (const line of replaying
  ? []
  : readFileSync(`${process.env.HOME}/.savant-audit/secrets.env`, "utf8").split("\n")) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#"))
    env[line.slice(0, i).trim()] =
      line
        .slice(i + 1)
        .split(" #")[0]
        ?.trim()
        .replace(/^["']|["']$/g, "") ?? "";
}
const calls: Record<string, number> = {};
const limited: Record<string, number> = {};
// a replay compresses months of model calls into minutes; a live account spreads them out. On a rate limit, wait and
// retry (up to ~4 min) the way a patient live account would, so quota limits don't masquerade as the funnel's verdict.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fetcher = async (u: string, init?: RequestInit): Promise<Response> => {
  const host = new URL(u).host;
  for (let attempt = 0; ; attempt++) {
    calls[host] = (calls[host] ?? 0) + 1;
    const r = await fetch(u, init);
    if (r.status !== 429 || attempt >= 8) return r;
    limited[host] = (limited[host] ?? 0) + 1;
    const ra = Number(r.headers.get("retry-after"));
    await sleep(
      Math.min(60_000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 5_000 * 2 ** Math.min(attempt, 3)),
    );
  }
};
const cassetteFetch = cassette?.wrap(fetcher);
// the model chain and router catch provider errors and fail over; a cassette miss must end the run, not be absorbed
const fetchOut = cassetteFetch
  ? async (u: string, init?: RequestInit) => {
      try {
        return await cassetteFetch(u, init);
      } catch (e) {
        if (e instanceof CassetteMiss) {
          process.stderr.write(`\n${e.message}\nrun stopped: re-record with --cassette (no --replay)\n`);
          process.exit(3);
        }
        throw e;
      }
    }
  : fetcher;
const providers = buildProviders(
  {
    GROQ_API_KEY: env.GROQ_API_KEYS,
    GEMINI_API_KEY: env.GEMINI_API_KEYS,
    OPENROUTER_API_KEY: env.OPENROUTER_API_KEYS,
  } as never,
  fetchOut as never,
);
const prefs = { prefer: "free_first", round_robin: true, allow_same_model: false, demoted: [] } as never;
const built = buildPool(loadDoctrine(), providers, { endpoints: [], prefs } as never);
const router = poolRouter(built, prefs);
const pick =
  built.report.entries.find((e) => e.provider === "groq" && /gpt-oss-20b/.test(e.model)) ??
  built.report.entries[0];
const prov = pick ? built.providers[pick.provider] : undefined;
if (!pick || !prov) throw new Error("no model in pool");
// same failover chain as the app (SAV-ENG-009): the picked model, then the next distinct pool models
const links = [pick, ...built.report.entries.filter((e) => e.model !== pick.model)]
  .flatMap((e) =>
    built.providers[e.provider]
      ? [{ provider: built.providers[e.provider] as typeof prov, model: e.model }]
      : [],
  )
  .filter((l, i, a) => a.findIndex((x) => x.model === l.model) === i)
  .slice(0, 3);
const clef = new ShimClef(new ModelChain(links), pick.model);
const clairic = new ShimClairic(new ModelChain(links), pick.model);

// ---- doctrine: shipped, plus --set overrides; the constitution still binds
const d = structuredClone(built.d);
for (const s of d.strategies) if (s.id === "CRYPTO_TREND_CORE_V1") s.status = "SHADOW";
for (const kv of arg("set", "").split(",").filter(Boolean)) {
  const [path, raw] = kv.split("=") as [string, string];
  let v: unknown = raw;
  try {
    v = JSON.parse(raw);
  } catch {}
  const parts = path.split(".");
  let o: Record<string, unknown>;
  if (parts[0] === "s") {
    const st = d.strategies.find((x) => x.id === parts[1]);
    if (!st) throw new Error(`no strategy ${parts[1]}`);
    if (parts[2] === "status") {
      st.status = v as typeof st.status;
      continue;
    }
    st.params = st.params ?? {};
    o = st.params as Record<string, unknown>;
    parts.splice(0, 2);
  } else o = d as unknown as Record<string, unknown>;
  for (const k of parts.slice(0, -1)) o = o[k] as Record<string, unknown>;
  o[parts.at(-1) as string] = v;
}
{
  const h = constitution.hard_limits;
  for (const [id, r] of Object.entries(d.rungs))
    if (
      r.per_trade_risk > h.max_per_trade_risk_pct ||
      r.total_heat > h.max_total_heat_pct ||
      r.max_position_notional > h.max_position_notional_pct ||
      r.max_positions > h.max_concurrent_positions
    )
      throw new Error(`rung ${id} looser than the constitution`);
}

// ---- prices (hourly, completed bars only) and news (released at its publish time)
const load = (n: string): Bar[] =>
  (JSON.parse(gunzipSync(readFileSync(`.lab/cache/history/${n}.json.gz`)).toString()) as number[][]).map(
    (r) => ({
      t: r[0] as number,
      o: r[1] as number,
      h: r[2] as number,
      l: r[3] as number,
      c: r[4] as number,
      v: r[5] as number,
    }),
  );
const daily: Record<string, Bar[]> = {};
const hourly: Record<string, Map<number, Bar>> = {};
for (const c of COINS) {
  const sym = `${c}/USD`;
  daily[sym] = load(`binance-${c}USDT-1d`).map((b) => ({ ...b, t: Math.floor(b.t / DAY) * DAY }));
  hourly[sym] = new Map(load(`binance-${c}USDT-1h`).map((b) => [b.t, b]));
}
const raw = JSON.parse(readFileSync(newsPath, "utf8")) as {
  id: number;
  headline: string;
  summary?: string;
  source?: string;
  symbols?: string[];
  created_at: string;
  url?: string;
}[];
const news = raw
  .map((x) => ({
    id: String(x.id),
    headline: x.headline,
    summary: x.summary ?? "",
    source: x.source ?? "alpaca",
    symbols: x.symbols ?? [],
    createdAt: Date.parse(x.created_at),
    url: x.url ?? null,
  }))
  .filter((x) => x.createdAt >= from && x.createdAt <= to)
  .sort((a, b) => a.createdAt - b.createdAt);

let now = from;
const clock = () => now;
const market = new Market(clock);
const paper = new FakeBroker(market, equity0, clock);
const sql = memorySql();
for (const s of HOT_SCHEMA) sql.exec(s);
const d1 = memoryD1();
const brain = new Brain({
  sql,
  d,
  c: constitution,
  brokers: { PAPER: paper },
  market: gateMarketData(new FakeMarketData(market), clock),
  notifier: new NullNotifier(),
  d1,
  readKillFlag: async () => false,
  now: clock,
  clef,
  llm: router,
  dispatcher: null,
  scar: null,
  clairic,
  adoptAccountSize: true,
});
brain.init({ test: true });

const curve: { t: number; eq: number }[] = [];
let released = 0;
let regimeUp = false;
const started = Date.now();
for (now = from; now <= to; now += HOUR) {
  if (now % DAY === 0 || now === from) {
    for (const [sym, bars] of Object.entries(daily))
      market.bars[sym] = bars.filter((b) => b.t < Math.floor(now / DAY) * DAY).slice(-260);
    // stand-in for the research job's crypto regime (not run here): BTC above its 50-day average → 60, else 30.
    // Completed days only. Disclosed in EXPERIMENTS.md as a limitation of this replay.
    const btc = market.bars["BTC/USD"] ?? [];
    const sma = btc.slice(-50).reduce((a, b) => a + b.c, 0) / Math.max(1, Math.min(50, btc.length));
    regimeUp = (btc.at(-1)?.c ?? 0) > sma;
  }
  {
    const up = regimeUp;
    sql.exec(
      "INSERT OR REPLACE INTO regime_state (arena, posture, score, ceiling, payload_json, as_of) VALUES ('CRYPTO', ?, ?, NULL, '{}', ?)",
      up ? "NEW_ENTRY_ALLOWED" : "REDUCE_ONLY",
      up ? 60 : 30,
      now,
    );
  }
  for (const [sym, m] of Object.entries(hourly)) {
    const b = m.get(now - HOUR);
    if (!b) continue;
    market.set(sym, b.l * 0.9995, b.l * 1.0005);
  }
  paper.tick();
  for (const [sym, m] of Object.entries(hourly)) {
    const b = m.get(now - HOUR);
    if (b) market.set(sym, b.c * 0.9995, b.c * 1.0005);
  }
  market.touch();
  paper.tick();
  while (released < news.length && (news[released] as { createdAt: number }).createdAt <= now)
    market.news.push(news[released++] as (typeof market.news)[number]);
  await brain.pulse();
  const st = brain.status().accounts.find((a) => a.account === "PAPER");
  if (now % DAY === 0) curve.push({ t: now, eq: st?.equityUsd ?? paper.equity() });
  if (now % (DAY * 3) === 0)
    process.stderr.write(`${new Date(now).toISOString().slice(0, 10)} news ${released}/${news.length}\n`);
}
await brain.flushJournal();
const db = (d1 as unknown as { db: { prepare(q: string): { all(...a: unknown[]): unknown[] } } }).db;
const jrows = db
  .prepare("SELECT seq, ts, kind, payload_json, prev_row_sha256, row_sha256 FROM journal ORDER BY seq")
  .all() as Parameters<typeof verifyChain>[0];
const contracts = db
  .prepare("SELECT origin, strategy_id, COUNT(*) AS n FROM decision_contracts GROUP BY origin, strategy_id")
  .all();
const rejects = db
  .prepare(
    "SELECT stage, substr(reason_codes, 1, 80) AS r, COUNT(*) AS n FROM rejections GROUP BY stage, r ORDER BY n DESC LIMIT 25",
  )
  .all();
const exits = sql.exec<{ contract_id: string; reason: string; pnl_cents: number | null }>(
  "SELECT contract_id, reason, pnl_cents FROM exits",
);
const origin = (id: string) =>
  (
    db.prepare("SELECT origin FROM decision_contracts WHERE contract_id = ?").all(id)[0] as
      | { origin: string }
      | undefined
  )?.origin ?? "?";
const byOrigin: Record<string, { n: number; wins: number; pnl_usd: number }> = {};
for (const e of exits) {
  const o = origin(e.contract_id);
  const x = byOrigin[o] ?? { n: 0, wins: 0, pnl_usd: 0 };
  x.n++;
  if ((e.pnl_cents ?? 0) > 0) x.wins++;
  x.pnl_usd = Math.round((x.pnl_usd + (e.pnl_cents ?? 0) / 100) * 100) / 100;
  byOrigin[o] = x;
}
const end = curve.at(-1)?.eq ?? equity0;
let peak = equity0;
let mdd = 0;
for (const c of curve) {
  peak = Math.max(peak, c.eq);
  mdd = Math.max(mdd, (peak - c.eq) / peak);
}
const kinds: Record<string, number> = {};
for (const r of jrows as unknown as { kind: string }[]) kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
const queue = sql.exec<{ tier: number; n: number }>(
  "SELECT tier, COUNT(*) AS n FROM triage_queue GROUP BY tier",
);
const out = {
  tag,
  kinds,
  queueLeft: queue,
  from: fromS,
  to: toS,
  equity0,
  end,
  ret: end / equity0 - 1,
  maxDrawdown: mdd,
  news: news.length,
  contracts,
  exitsByOrigin: byOrigin,
  rejects,
  modelCallsByHost: calls,
  rateLimitedByHost: limited,
  cassette: cassette?.summary() ?? null,
  chain: { ok: verifyChain(jrows).ok, rows: jrows.length },
  seconds: Math.round((Date.now() - started) / 1000),
};
mkdirSync(".lab/runs", { recursive: true });
writeFileSync(
  `.lab/runs/court-${tag}-${fromS}-${toS}-${equity0}.json`,
  JSON.stringify({ ...out, curve }, null, 1),
);
console.log(JSON.stringify(out, null, 1));
