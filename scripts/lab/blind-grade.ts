/**
 * Outcome-blind grading (audit §6.9): does the reasoning behind a decision carry skill, or are results luck/rules?
 *
 * Replays the real Brain over a held-out year (default 2023-01-31 → 2023-12-31, --arena all, shipped doctrine, rule
 * strategies — the replay has no models), samples 40 CONTRACTs that later closed, and asks a reviewer model the court
 * does NOT use (Groq openai/gpt-oss-120b, temperature 0) to grade each decision 1–5 from what was known at T only:
 * thesis, entry zone, stop, targets, max hold, stated win probability, and the 30 completed daily bars before entry.
 * It never sees the outcome. Prices are rebased (last close = 100), dates become day offsets and the symbol is hidden,
 * so the reviewer cannot recall what the market did next. Grades are then compared with the realized R multiple.
 *
 *   GROQ_API_KEY=... pnpm exec tsx scripts/lab/blind-grade.ts [--from 2023-01-31] [--to 2023-12-31] [--n 40]
 *
 * The key is read from process.env only; it is never printed or written. Without it the script still replays, writes
 * the sample (with outcomes held back in the file, not in any prompt) and prints the command to run.
 * Output: .lab/runs/blind-grade.json and blind-grade.md.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { DecisionContract } from "../../src/contracts/decision-contract.ts";

export const REVIEWER_MODEL = "openai/gpt-oss-120b";
export const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

export type DayBar = { o: number; h: number; l: number; c: number; v: number };
export type Decision = {
  contract_id: string;
  symbol: string;
  strategy_id: string;
  kind: "crypto" | "equity";
  t: number;
  thesis: string;
  entry_low: number;
  entry_high: number;
  stop: number;
  targets: number[];
  max_hold_hours: number;
  win_prob: number;
  conviction: number;
  bars: DayBar[]; // 30 completed daily bars before entry, oldest first
};
export type Outcome = { r: number; pnl_usd: number; reason: string };
export type Sample = Decision & { outcome: Outcome };
export type Graded = { id: string; grade: number | null; reason: string; r: number };

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers (unit-tested in test/blind-grade.test.ts)
// ---------------------------------------------------------------------------------------------------------------

/** Deterministic, evenly spaced sample in time order (all of them if there are fewer than n). */
export function sampleEvenly<T extends { t: number }>(xs: T[], n: number): T[] {
  const s = [...xs].sort((a, b) => a.t - b.t);
  if (s.length <= n) return s;
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(s[Math.floor(((i + 0.5) * s.length) / n)] as T);
  return out;
}

export const SYSTEM_PROMPT = [
  "You are an independent trading-desk reviewer. You grade the quality of ONE trading decision's reasoning using only",
  "what was known when the decision was made. You are not told what happened next and must not guess it.",
  "Grade 1 to 5:",
  "1 = reasoning is wrong or reckless for this setup; 2 = weak (thesis not supported by the bars, stop or target",
  "unreasonable); 3 = acceptable but unremarkable; 4 = good (thesis fits the bars, stop respects recent range, target",
  "realistic, risk and reward sensible); 5 = excellent.",
  "Judge: does the thesis match the 30 daily bars; is the stop placed sensibly against recent volatility; are the",
  "targets reachable within the hold limit; is the reward worth the risk. Prices are rebased so the last close is 100.",
  'Reply with ONLY compact JSON: {"grade": <1-5 integer>, "reason": "<one sentence>"}.',
].join("\n");

/** Fingerprint of the full instruction text a reviewer sees (system prompt + user template). */
export const USER_TEMPLATE = [
  "Decision at day D0 (asset class: {class}; strategy: {strategy}).",
  "Thesis: {thesis}",
  "Entry zone: {zone}; stop: {stop}; targets: {targets}; max hold: {hold} h; stated win probability: {p}; conviction: {conv}/10.",
  "Last 30 completed daily bars (D-30 oldest … D-1 newest), rebased, as o/h/l/c/volume-relative:",
  "{bars}",
].join("\n");
export const PROMPT_HASH = createHash("sha256")
  .update(`${SYSTEM_PROMPT}\n---\n${USER_TEMPLATE}\n---\ntemp=0;reasoning_effort=low`)
  .digest("hex")
  .slice(0, 16);

const f2 = (x: number) => (Math.round(x * 100) / 100).toString();

/** Rebases prices so the last close is 100, hides the symbol and the dates. The outcome is never in here. */
export function buildUserPrompt(d: Decision): string {
  const last = d.bars.at(-1)?.c ?? 1;
  const k = 100 / last;
  const vmean = d.bars.reduce((a, b) => a + b.v, 0) / Math.max(1, d.bars.length) || 1;
  const bars = d.bars
    .map(
      (b, i) =>
        `D-${d.bars.length - i}: ${f2(b.o * k)}/${f2(b.h * k)}/${f2(b.l * k)}/${f2(b.c * k)}/${f2(b.v / vmean)}`,
    )
    .join("\n");
  return USER_TEMPLATE.replace("{class}", d.kind)
    .replace("{strategy}", d.strategy_id)
    .replace("{thesis}", d.thesis)
    .replace("{zone}", `${f2(d.entry_low * k)}–${f2(d.entry_high * k)}`)
    .replace("{stop}", f2(d.stop * k))
    .replace("{targets}", d.targets.map((x) => f2(x * k)).join(", "))
    .replace("{hold}", String(d.max_hold_hours))
    .replace("{p}", f2(d.win_prob))
    .replace("{conv}", String(d.conviction))
    .replace("{bars}", bars);
}

/** Pulls {grade, reason} out of a model reply (plain JSON, fenced JSON, or JSON buried in prose). */
export function parseGrade(text: string): { grade: number | null; reason: string } {
  const body = text.replace(/```(?:json)?/gi, "");
  const candidates = body.match(/\{[^{}]*\}/g) ?? [];
  for (const c of candidates.reverse()) {
    try {
      const j = JSON.parse(c) as { grade?: unknown; reason?: unknown };
      const g = typeof j.grade === "string" ? Number(j.grade) : j.grade;
      if (typeof g === "number" && Number.isInteger(g) && g >= 1 && g <= 5)
        return { grade: g, reason: typeof j.reason === "string" ? j.reason.slice(0, 400) : "" };
    } catch {
      /* try the next candidate */
    }
  }
  return { grade: null, reason: "unparseable reply" };
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(k: string): string | null };
  json(): Promise<unknown>;
}>;

/** One graded call to Groq. Retries 429/5xx a few times (honouring retry-after). The key is only in the header. */
export async function gradeOne(
  fetchFn: FetchLike,
  apiKey: string,
  d: Decision,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ grade: number | null; reason: string }> {
  const body = JSON.stringify({
    model: REVIEWER_MODEL,
    temperature: 0,
    seed: 7,
    reasoning_effort: "low",
    max_completion_tokens: 2000,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: buildUserPrompt(d) },
    ],
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetchFn(GROQ_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body,
    });
    if (res.status === 429 || res.status >= 500) {
      const ra = Number(res.headers.get("retry-after"));
      await sleep(Math.min(60_000, (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2000 * 2 ** attempt) + 250));
      continue;
    }
    if (!res.ok) return { grade: null, reason: `http ${res.status}` };
    const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return parseGrade(j.choices?.[0]?.message?.content ?? "");
  }
  return { grade: null, reason: "rate limited after retries" };
}

/** Realized R multiple: pnl divided by the money at risk at the fill (qty × (fill − stop)). */
export function rMultiple(pnlUsd: number, qty: number, fill: number, stop: number): number | null {
  const risk = qty * (fill - stop);
  return risk > 0 ? pnlUsd / risk : null;
}

function ranks(xs: number[]): number[] {
  const idx = xs.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array<number>(xs.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (
      j + 1 < idx.length &&
      (idx[j + 1] as readonly [number, number])[0] === (idx[i] as readonly [number, number])[0]
    )
      j++;
    for (let k = i; k <= j; k++) r[(idx[k] as readonly [number, number])[1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
}
export function pearson(a: number[], b: number[]): number {
  const n = a.length;
  const ma = a.reduce((x, y) => x + y, 0) / n;
  const mb = b.reduce((x, y) => x + y, 0) / n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    const da = (a[i] as number) - ma;
    const db = (b[i] as number) - mb;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}
export const spearman = (a: number[], b: number[]) => pearson(ranks(a), ranks(b));

/** One-sided permutation p-value for a positive rank correlation (seeded, so it is reproducible). */
export function permutationP(grades: number[], rs: number[], iters = 5000, seed = 12345): number {
  const obs = spearman(grades, rs);
  let s = seed >>> 0;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  const perm = [...rs];
  let ge = 0;
  for (let it = 0; it < iters; it++) {
    for (let i = perm.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [perm[i], perm[j]] = [perm[j] as number, perm[i] as number];
    }
    if (spearman(grades, perm) >= obs - 1e-12) ge++;
  }
  return (ge + 1) / (iters + 1);
}

export type Bucket = { grade: number; n: number; meanR: number | null; winRate: number | null };
export type Summary = {
  graded: number;
  ungraded: number;
  buckets: Bucket[];
  lowMeanR: number | null; // grades 1–2
  highMeanR: number | null; // grades 4–5
  spearman: number | null;
  permutationP: number | null;
  verdict: string;
};

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function summarize(rows: Graded[]): Summary {
  const ok = rows.filter((r): r is Graded & { grade: number } => r.grade !== null);
  const buckets: Bucket[] = [1, 2, 3, 4, 5].map((g) => {
    const rs = ok.filter((r) => r.grade === g).map((r) => r.r);
    return {
      grade: g,
      n: rs.length,
      meanR: mean(rs),
      winRate: rs.length ? rs.filter((x) => x > 0).length / rs.length : null,
    };
  });
  const low = ok.filter((r) => r.grade <= 2).map((r) => r.r);
  const high = ok.filter((r) => r.grade >= 4).map((r) => r.r);
  const grades = ok.map((r) => r.grade);
  const rs = ok.map((r) => r.r);
  const sp = ok.length >= 3 ? spearman(grades, rs) : null;
  const p = ok.length >= 8 ? permutationP(grades, rs) : null;
  let verdict: string;
  if (ok.length < 20) verdict = "insufficient: fewer than 20 graded decisions, no conclusion";
  else if (new Set(grades).size < 2)
    verdict = "no information: the reviewer gave every decision the same grade";
  else if (sp !== null && p !== null && sp > 0.2 && p < 0.1)
    verdict = "grades predict outcomes: the reasoning carries some skill beyond the rules";
  else verdict = "grades do not predict outcomes: results look like luck and rules, not reasoning";
  return {
    graded: ok.length,
    ungraded: rows.length - ok.length,
    buckets,
    lowMeanR: mean(low),
    highMeanR: mean(high),
    spearman: sp,
    permutationP: p,
    verdict,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Replay (copy of the setup in scripts/lab/brain-replay.ts, shipped variant, no court / models)
// ---------------------------------------------------------------------------------------------------------------

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const COINS = ["BTC", "ETH", "SOL", "XRP", "LINK", "AVAX", "DOGE", "LTC", "BCH", "DOT", "UNI", "AAVE", "ADA"];

export async function replayDecisions(fromStr: string, toStr: string): Promise<Sample[]> {
  const { OPEN_ORDER_STATUSES } = await import("../../src/broker/types.ts");
  const { applyPreset } = await import("../../src/contracts/presets.ts");
  const { Brain } = await import("../../src/cortex/Brain.ts");
  const { HOT_SCHEMA } = await import("../../src/cortex/hot-schema.ts");
  const { setKV } = await import("../../src/cortex/store.ts");
  const { NullNotifier } = await import("../../src/discord/notifier.ts");
  const { constitution } = await import("../../test/helpers.ts");
  const { FakeBroker, FakeMarketData, Market } = await import("../../test/sim/FakeBroker.ts");
  const { memoryD1, memorySql } = await import("../../test/sim/sqlite.ts");
  const { EQUITY, loadDoctrine } = await import("./lab.ts");
  type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };

  const from = Date.parse(`${fromStr}T00:00:00Z`);
  const to = Date.parse(`${toStr}T00:00:00Z`);
  const equity0 = 1000;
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
  const eqDaily: Record<string, Bar[]> = {};
  const eqByDay: Record<string, Map<number, Bar>> = {};
  for (const s of EQUITY) {
    try {
      const bars = load(`alpaca-${s}-1d-all`).map((b) => ({ ...b, t: Math.floor(b.t / DAY) * DAY }));
      eqDaily[s] = bars;
      eqByDay[s] = new Map(bars.map((b) => [b.t, b]));
    } catch {
      /* not fetched */
    }
  }
  const ETFS = new Set(["SPY", "QQQ", "IWM", "DIA", "SH", "PSQ", "RWM", "BITI", "TLT", "GLD", "IBIT"]);
  const earningsDays: [string, string][] = [];
  for (const [sym, bars] of Object.entries(eqDaily)) {
    if (ETFS.has(sym)) continue;
    const best = new Map<string, { gap: number; t: number }>();
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i] as Bar;
      const dt = new Date(b.t);
      const q = `${dt.getUTCFullYear()}Q${Math.floor(dt.getUTCMonth() / 3)}`;
      const gap = Math.abs(b.o / (bars[i - 1] as Bar).c - 1);
      if (gap > (best.get(q)?.gap ?? -1)) best.set(q, { gap, t: b.t });
    }
    for (const { t } of best.values()) earningsDays.push([sym, new Date(t).toISOString().slice(0, 10)]);
  }
  const tradingDays = [...(eqByDay.SPY?.keys() ?? [])].sort((a, b) => a - b);
  const SESSION_FIRST = 14;
  const SESSION_LAST = 20;
  const nextSessionOpen = (t: number): number => {
    for (const td of tradingDays) if (td + SESSION_FIRST * HOUR > t) return td + SESSION_FIRST * HOUR;
    return t + DAY;
  };
  const pathPrice = (b: Bar, k: number): number => {
    const [x1, x2] = b.c >= b.o ? [b.l, b.h] : [b.h, b.l];
    const pts = [b.o, (b.o + x1) / 2, x1, (x1 + x2) / 2, x2, (x2 + b.c) / 2, b.c];
    return pts[Math.min(pts.length - 1, Math.max(0, k))] as number;
  };
  const sma = (xs: number[], n: number) =>
    xs.length >= n ? xs.slice(-n).reduce((a, b) => a + b, 0) / n : null;

  const d = applyPreset(loadDoctrine(), "standard");
  for (const s of d.strategies) {
    if (s.id === "CRYPTO_TREND_CORE_V1") s.status = "SHADOW"; // variant "shipped"
    if (s.id.includes("CATALYST_COURT")) s.status = "SHADOW"; // no models in this replay
  }

  // Fidelity patch: a RESTING limit fills at its limit price (same as brain-replay.ts)
  {
    const proto = FakeBroker.prototype as unknown as { tick(): void; match(o: unknown): void };
    const origMatch = proto.match;
    let resting = false;
    proto.tick = function (this: { orders: Map<string, { status: string }> }) {
      resting = true;
      try {
        for (const o of this.orders.values())
          if (OPEN_ORDER_STATUSES.has(o.status as never)) origMatch.call(this, o);
      } finally {
        resting = false;
      }
    };
    proto.match = function (
      this: { market: { quotes: Record<string, { bid: number; ask: number }> } },
      o: unknown,
    ) {
      const ord = o as { type: string; side: string; limit_price?: string; symbol: string };
      if (!resting || ord.type !== "limit") return origMatch.call(this, o);
      const q = this.market.quotes[ord.symbol];
      if (!q) return;
      const lim = Number(ord.limit_price);
      const saved = { ...q };
      if (ord.side === "buy" && q.ask <= lim) this.market.quotes[ord.symbol] = { ...q, ask: lim };
      if (ord.side === "sell" && q.bid >= lim) this.market.quotes[ord.symbol] = { ...q, bid: lim };
      try {
        origMatch.call(this, o);
      } finally {
        this.market.quotes[ord.symbol] = saved;
      }
    };
  }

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
    c: structuredClone(constitution),
    brokers: { PAPER: paper },
    market: new FakeMarketData(market),
    notifier: new NullNotifier(),
    d1,
    readKillFlag: async () => false,
    now: clock,
    clef: null,
    llm: null,
    dispatcher: null,
    scar: null,
    clairic: null,
    adoptAccountSize: true,
  });
  brain.init({ test: true });
  for (const [sym, date] of earningsDays)
    sql.exec("INSERT OR IGNORE INTO earnings (symbol, date) VALUES (?, ?)", sym, date);
  paper.clock = async () => {
    const iso = (t: number) => new Date(t).toISOString();
    const dayStart = Math.floor(now / DAY) * DAY;
    const isOpen =
      eqByDay.SPY?.has(dayStart) === true &&
      (now - dayStart) / HOUR >= SESSION_FIRST &&
      (now - dayStart) / HOUR <= SESSION_LAST;
    return {
      timestamp: iso(now),
      is_open: isOpen,
      next_open: iso(isOpen ? now : nextSessionOpen(now)),
      next_close: iso(isOpen ? dayStart + (SESSION_LAST + 1) * HOUR : nextSessionOpen(now) + 7 * HOUR),
    };
  };

  for (now = from; now <= to; now += HOUR) {
    if (now % DAY === 0)
      for (const [sym, bars] of [...Object.entries(daily), ...Object.entries(eqDaily)])
        market.bars[sym] = bars.filter((b) => b.t < now).slice(-260);
    {
      const dayStart = Math.floor(now / DAY) * DAY;
      const k = (now - dayStart) / HOUR - SESSION_FIRST;
      if (eqByDay.SPY?.has(dayStart) && k >= 0 && k <= SESSION_LAST - SESSION_FIRST)
        for (const [sym, m] of Object.entries(eqByDay)) {
          const b = m.get(dayStart);
          if (!b) continue;
          const px = pathPrice(b, k);
          market.set(sym, px * 0.9998, px * 1.0002);
        }
      const spy = (market.bars.SPY ?? []).map((b) => b.c);
      const c = spy.at(-1);
      const s200 = sma(spy, 200);
      const s50 = sma(spy, 50);
      if (c !== undefined && s200 !== null && s50 !== null) {
        const posture = c > s200 ? "NEW_ENTRY_ALLOWED" : s50 > s200 ? "REDUCE_ONLY" : "CASH_PRIORITY";
        sql.exec(
          "INSERT INTO regime_state (arena, posture, score, ceiling, payload_json, as_of) VALUES ('EQUITIES', ?, ?, 1, '{}', ?) ON CONFLICT(arena) DO UPDATE SET posture = excluded.posture, score = excluded.score, as_of = excluded.as_of",
          posture,
          posture === "NEW_ENTRY_ALLOWED" ? 70 : 35,
          now,
        );
      }
      setKV(sql, "earnings_as_of", String(now), now);
    }
    const prices: Record<string, Bar> = {};
    for (const [sym, m] of Object.entries(hourly)) {
      const b = m.get(now - HOUR);
      if (b) prices[sym] = b;
    }
    for (const [sym, b] of Object.entries(prices)) market.set(sym, b.l * 0.9995, b.l * 1.0005);
    paper.tick();
    for (const [sym, b] of Object.entries(prices)) market.set(sym, b.c * 0.9995, b.c * 1.0005);
    market.touch();
    paper.tick();
    await brain.pulse();
  }
  await brain.flushJournal();

  // ---- collect decisions that closed ----
  const contracts = sql.exec<{ contract_id: string; json: string }>(
    "SELECT contract_id, json FROM contracts",
  );
  const exitsBy = new Map<string, { reason: string; pnl_cents: number | null }>();
  for (const e of sql.exec<{ contract_id: string; reason: string; pnl_cents: number | null }>(
    "SELECT contract_id, reason, pnl_cents FROM exits",
  ))
    exitsBy.set(e.contract_id, e);
  const jrows = (d1 as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db
    .prepare("SELECT kind, ref_id, payload_json FROM journal WHERE kind = 'FILL' ORDER BY seq")
    .all() as { kind: string; ref_id: string | null; payload_json: string }[];
  const entryFill = new Map<string, { qty: number; price: number }>();
  for (const r of jrows) {
    const p = JSON.parse(r.payload_json) as { role?: string; qty?: unknown; price?: unknown; side?: string };
    if (!r.ref_id || (p.role !== "ENTRY" && p.role !== "E")) continue;
    const short = r.ref_id.split("-")[2]; // c54-P-<contract8>-E-<n>
    if (short) entryFill.set(short, { qty: Number(p.qty), price: Number(p.price) });
  }

  const out: Sample[] = [];
  for (const row of contracts) {
    const c = JSON.parse(row.json) as DecisionContract;
    const ex = exitsBy.get(row.contract_id);
    const fill = entryFill.get(row.contract_id.replace(/-/g, "").slice(-8));
    if (!ex || ex.pnl_cents === null || !fill) continue;
    const stop = Number(c.invalidation_criteria?.stop_price);
    const r = rMultiple(ex.pnl_cents / 100, fill.qty, fill.price, stop);
    if (r === null) continue;
    const sym = String(c.symbol);
    const isCrypto = sym.includes("/");
    const src = (isCrypto ? daily[sym] : eqDaily[sym]) ?? [];
    const dayStart = Math.floor(Number(c.created_at) / DAY) * DAY;
    const bars = src.filter((b) => b.t < dayStart).slice(-30);
    if (bars.length < 30) continue;
    out.push({
      contract_id: row.contract_id,
      symbol: sym,
      strategy_id: String(c.strategy_id),
      kind: isCrypto ? "crypto" : "equity",
      t: Number(c.created_at),
      thesis: String(c.thesis_summary),
      entry_low: Number(c.entry_plan.zone_low),
      entry_high: Number(c.entry_plan.zone_high),
      stop,
      targets: (c.entry_plan.targets as string[]).map(Number),
      max_hold_hours: Number(c.invalidation_criteria.max_hold_hours),
      win_prob: Number(c.win_prob_used),
      conviction: Number(c.proposed_conviction),
      bars: bars.map((b) => ({ o: b.o, h: b.h, l: b.l, c: b.c, v: b.v })),
      outcome: { r, pnl_usd: ex.pnl_cents / 100, reason: ex.reason },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------------------------

function renderMd(j: {
  from: string;
  to: string;
  population: number;
  sampled: number;
  summary: Summary | null;
  command: string;
  promptHash: string;
}): string {
  const L: string[] = [];
  L.push("# Outcome-blind grading", "");
  L.push(
    `Reviewer: \`${REVIEWER_MODEL}\` (Groq; not a court model), temperature 0, prompt hash \`${j.promptHash}\`. ` +
      `Replay window ${j.from} → ${j.to} (--arena all, shipped doctrine, rule strategies; the replay has no models, so ` +
      `the decisions graded are rule contracts with their stated thesis). Population ${j.population} closed trades, ${j.sampled} sampled evenly in time.`,
    "",
  );
  L.push(
    "The reviewer saw the thesis, entry zone, stop, targets, hold limit, stated probability and 30 prior daily bars " +
      "(rebased to 100, dates and symbol hidden). It never saw the outcome.",
    "",
  );
  if (!j.summary) {
    L.push(
      "**Not graded yet.** No `GROQ_API_KEY` was available to the run. Run this as the operator:",
      "",
      "```",
      j.command,
      "```",
      "",
    );
    return L.join("\n");
  }
  const s = j.summary;
  L.push(`**Verdict: ${s.verdict}.**`, "");
  L.push(
    `Graded ${s.graded} (ungraded ${s.ungraded}). Spearman(grade, R) = ${s.spearman?.toFixed(3) ?? "n/a"}, permutation p = ${s.permutationP?.toFixed(3) ?? "n/a"}.`,
  );
  L.push(
    `Mean R: grades 1–2 = ${s.lowMeanR?.toFixed(2) ?? "n/a"}, grades 4–5 = ${s.highMeanR?.toFixed(2) ?? "n/a"}.`,
    "",
  );
  L.push("| Grade | n | Mean R | Win rate |", "|---:|---:|---:|---:|");
  for (const b of s.buckets)
    L.push(
      `| ${b.grade} | ${b.n} | ${b.meanR?.toFixed(2) ?? "-"} | ${b.winRate === null ? "-" : `${Math.round(b.winRate * 100)}%`} |`,
    );
  L.push("");
  return L.join("\n");
}

async function main(): Promise<void> {
  const arg = (k: string, dflt: string) => {
    const i = process.argv.indexOf(`--${k}`);
    return i > 0 ? (process.argv[i + 1] as string) : dflt;
  };
  const from = arg("from", "2023-01-31");
  const to = arg("to", "2023-12-31");
  const n = Number(arg("n", "40"));
  const command = `GROQ_API_KEY=<your key> pnpm exec tsx scripts/lab/blind-grade.ts --from ${from} --to ${to} --n ${n}`;
  const all = await replayDecisions(from, to);
  const sample = sampleEvenly(all, n);
  const key = process.env.GROQ_API_KEY;
  const graded: Graded[] = [];
  if (key) {
    for (const s of sample) {
      const g = await gradeOne(fetch as unknown as FetchLike, key, s);
      graded.push({ id: s.contract_id, grade: g.grade, reason: g.reason, r: s.outcome.r });
    }
  }
  const summary = key ? summarize(graded) : null;
  mkdirSync(".lab/runs", { recursive: true });
  const meta = {
    reviewer_model: REVIEWER_MODEL,
    temperature: 0,
    prompt_hash: PROMPT_HASH,
    from,
    to,
    population: all.length,
    sampled: sample.length,
    status: key ? "graded" : "not_graded_no_key",
    command: key ? null : command,
    summary,
    // outcomes sit next to, never inside, the prompts; grades are keyed by contract id
    decisions: sample.map((s) => {
      const g = graded.find((x) => x.id === s.contract_id);
      return {
        contract_id: s.contract_id,
        symbol: s.symbol,
        strategy_id: s.strategy_id,
        t: new Date(s.t).toISOString(),
        thesis: s.thesis,
        grade: g?.grade ?? null,
        grade_reason: g?.reason ?? null,
        r: Math.round(s.outcome.r * 1000) / 1000,
        exit_reason: s.outcome.reason,
      };
    }),
  };
  writeFileSync(".lab/runs/blind-grade.json", JSON.stringify(meta, null, 1));
  writeFileSync(
    ".lab/runs/blind-grade.md",
    renderMd({
      from,
      to,
      population: all.length,
      sampled: sample.length,
      summary,
      command,
      promptHash: PROMPT_HASH,
    }),
  );
  console.log(
    key
      ? `graded ${summary?.graded}/${sample.length}; ${summary?.verdict}`
      : `replayed ${all.length} closed decisions, sampled ${sample.length}; no GROQ_API_KEY set. Run:\n${command}`,
  );
}

if (process.argv[1]?.endsWith("blind-grade.ts")) await main();
