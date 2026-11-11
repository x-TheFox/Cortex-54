/**
 * LLM meta-labelling experiment (audit §7.3 "LLM influence" / "meta-labelling", §6.4 blinding).
 * Rules propose (TREND_CORE T4 entries from the lab); models decide take/skip and a win probability from a BLINDED
 * technical summary: asset anonymised, prices rebased to 100, no dates, no news — so a model can't recall what happened.
 * Every call is cached in a cassette (.lab/runs/cassettes/metalabel.jsonl, keyed by sha256 of model + prompt);
 * reruns read the cassette and never call a model unless --live and the entry is missing.
 *
 *   pnpm exec tsx scripts/lab/metalabel.ts --set tuning --models groq:openai/gpt-oss-120b,gemini:gemini-3.5-flash [--live]
 * Output: per model, outcome of trades taken vs skipped, and of size ∝ p.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { atr, sma } from "../../src/strategy/indicators.ts";
import { loadDoctrine, loadUniverse, metrics, run, SETS, type Strategy } from "./lab.ts";
import { T1, trend } from "./lab-trend.ts";

const DAY = 86_400_000;
const CASSETTE = ".lab/runs/cassettes/metalabel.jsonl";
const PROMPT_VERSION = "metalabel-v1";
const argv = process.argv.slice(2);
const opt = (k: string, d: string) =>
  argv.includes(`--${k}`) ? (argv[argv.indexOf(`--${k}`) + 1] as string) : d;
const live = argv.includes("--live");
const set = opt("set", "tuning");
const models = opt("models", "groq:openai/gpt-oss-120b").split(",");

// ---------------------------------------------------------------- keys (never logged)
const env: Record<string, string> = {};
for (const line of readFileSync(`${process.env.HOME}/.savant-audit/secrets.env`, "utf8").split("\n")) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#"))
    env[line.slice(0, i).trim()] =
      line
        .slice(i + 1)
        .split(" #")[0]
        ?.trim()
        .replace(/^["']|["']$/g, "") ?? "";
}
const keys = {
  groq: (env.GROQ_API_KEYS ?? "").split(",").filter(Boolean),
  gemini: (env.GEMINI_API_KEYS ?? "").split(",").filter(Boolean),
  openrouter: (env.OPENROUTER_API_KEYS ?? "").split(",").filter(Boolean),
};
const cursor: Record<string, number> = { groq: 0, gemini: 0, openrouter: 0 };
export const ledger: Record<string, { calls: number; errors: number; r429: number }> = {};

// ---------------------------------------------------------------- cassette
mkdirSync(".lab/runs/cassettes", { recursive: true });
const cache = new Map<string, string>();
if (existsSync(CASSETTE))
  for (const l of readFileSync(CASSETTE, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(l) as { prompt_sha256: string; text: string };
    cache.set(r.prompt_sha256, r.text);
  }

async function ask(model: string, prompt: string): Promise<string | null> {
  const key = createHash("sha256").update(`${model}\n${prompt}`).digest("hex");
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  if (!live) throw new Error(`cassette miss for ${model} (prompt changed?) — rerun with --live to record`);
  const [prov, id] = [model.split(":")[0] as keyof typeof keys, model.slice(model.indexOf(":") + 1)];
  const pool = keys[prov];
  for (let attempt = 0; attempt < pool.length * 2; attempt++) {
    const k = pool[cursor[prov]! % pool.length] as string;
    cursor[prov] = (cursor[prov] ?? 0) + 1;
    const L = (ledger[`${prov}#${((cursor[prov]! - 1) % pool.length) + 1}`] ??= {
      calls: 0,
      errors: 0,
      r429: 0,
    });
    L.calls++;
    try {
      let text: string | null = null;
      if (prov === "gemini") {
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${id}:generateContent?key=${k}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0, responseMimeType: "application/json" },
            }),
            signal: AbortSignal.timeout(90_000),
          },
        );
        if (r.status === 429) {
          L.r429++;
          continue;
        }
        if (!r.ok) {
          L.errors++;
          continue;
        }
        const j = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
        text = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? null;
      } else {
        const base = prov === "groq" ? "https://api.groq.com/openai/v1" : "https://openrouter.ai/api/v1";
        const r = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${k}` },
          body: JSON.stringify({
            model: id,
            temperature: 0,
            messages: [{ role: "user", content: prompt }],
            response_format: { type: "json_object" },
          }),
          signal: AbortSignal.timeout(90_000),
        });
        if (r.status === 429) {
          L.r429++;
          await new Promise((s) => setTimeout(s, 1500));
          continue;
        }
        if (!r.ok) {
          L.errors++;
          continue;
        }
        const j = (await r.json()) as { choices?: { message?: { content?: string } }[]; model?: string };
        text = j.choices?.[0]?.message?.content ?? null;
      }
      if (text) {
        cache.set(key, text);
        appendFileSync(
          CASSETTE,
          `${JSON.stringify({ prompt_sha256: key, model, prompt_version: PROMPT_VERSION, text })}\n`,
        );
        return text;
      }
    } catch {
      L.errors++;
    }
  }
  return null;
}

// ---------------------------------------------------------------- blinded features
function blind(bars: { c: number; h: number; l: number }[], regimeUp: boolean): string {
  const closes = bars.map((b) => b.c);
  const base = closes.at(-121) ?? closes[0]!;
  const series = closes
    .slice(-120)
    .filter((_, i) => i % 5 === 4)
    .map((c) => Math.round((c / base) * 1000) / 10);
  const a = atr(bars as never, 20) ?? 0;
  const last = closes.at(-1)!;
  const m100 = sma(closes, 100) ?? last;
  const m20 = sma(closes, 20) ?? last;
  const ret = (n: number) => Math.round((last / (closes.at(-1 - n) ?? last) - 1) * 1000) / 10;
  return JSON.stringify({
    weekly_closes_rebased_to_100: series,
    atr20_pct_of_price: Math.round((a / last) * 1000) / 10,
    pct_above_sma100: Math.round((last / m100 - 1) * 1000) / 10,
    pct_above_sma20: Math.round((last / m20 - 1) * 1000) / 10,
    return_20d_pct: ret(20),
    return_60d_pct: ret(60),
    return_120d_pct: ret(120),
    market_leader_above_200d_average: regimeUp,
  });
}
const PROMPT = (
  f: string,
) => `You are the risk reviewer of a systematic, long-only trend-following trader. A rule has proposed BUYING an anonymised liquid asset now. The position would use a stop 6×ATR below entry, trailed upward, and would close when the price falls below its 100-day average or after 30 days. Judge only from the data below (no other knowledge applies: the asset and dates are hidden on purpose).

DATA (JSON): ${f}

Answer ONLY with JSON: {"take": true|false, "p_win": <probability 0..1 that this trade ends in profit>, "conviction": <1..10>, "reason": "<one sentence>"}`;

// ---------------------------------------------------------------- run
const d = loadDoctrine();
const uni = loadUniverse();
const [from, to] = SETS[set] as [string, string];
const base = trend(T1);
const ship: Strategy = {
  ...base,
  signals: (c) =>
    base.signals(c).map((p) => {
      const { riskFrac: _r, ...rest } = p;
      return { ...rest, conviction: 6, pWin: 0.75, maxHoldDays: 30 };
    }),
};
const res = run({ d, equity: 10_000, from, to, strategies: [ship] }, uni);
const trades = res.trades;
console.log(`${set}: ${trades.length} T4 trades to label`);
const bySym = new Map(uni.map((s) => [s.sym, s]));
const out: Record<string, unknown> = { set, trades: trades.length, models: {} };
for (const model of models) {
  const labels: { take: boolean; p: number; r: number }[] = [];
  let failed = 0;
  for (const t of trades) {
    const s = bySym.get(t.sym)!;
    const i = s.idx.get(t.entryT - DAY);
    if (i === undefined) continue;
    const bars = s.bars.slice(Math.max(0, i - 200), i + 1);
    const btc = bySym.get("BTC/USD")!;
    const bi = btc.idx.get(t.entryT - DAY) ?? 0;
    const bc = btc.bars.slice(Math.max(0, bi - 200), bi + 1).map((b) => b.c);
    const regimeUp = (bc.at(-1) ?? 0) > (sma(bc, 200) ?? Infinity);
    const text = await ask(model, PROMPT(blind(bars, regimeUp)));
    try {
      const j = JSON.parse((text ?? "").replace(/^```json|```$/g, "").trim()) as {
        take: boolean;
        p_win: number;
      };
      labels.push({ take: !!j.take, p: Number(j.p_win), r: t.r });
    } catch {
      failed++;
    }
  }
  const taken = labels.filter((x) => x.take);
  const skipped = labels.filter((x) => !x.take);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const sumR = (xs: { r: number }[]) => xs.reduce((a, b) => a + b.r, 0);
  const brier = avg(labels.map((x) => (x.p - (x.r > 0 ? 1 : 0)) ** 2));
  const corr = (() => {
    const ps = labels.map((x) => x.p),
      rs = labels.map((x) => x.r);
    const mp = avg(ps),
      mr = avg(rs);
    const num = ps.reduce((a, p, i) => a + (p - mp) * ((rs[i] as number) - mr), 0);
    const den = Math.sqrt(
      ps.reduce((a, p) => a + (p - mp) ** 2, 0) * rs.reduce((a, r) => a + (r - mr) ** 2, 0),
    );
    return den > 0 ? num / den : 0;
  })();
  (out.models as Record<string, unknown>)[model] = {
    labelled: labels.length,
    failed,
    taken: taken.length,
    skipped: skipped.length,
    allR: sumR(labels),
    takenR: sumR(taken),
    skippedR: sumR(skipped),
    takenWin: avg(taken.map((x) => (x.r > 0 ? 1 : 0))),
    skippedWin: avg(skipped.map((x) => (x.r > 0 ? 1 : 0))),
    brier,
    corr_p_vs_R: corr,
  };
  console.log(model, JSON.stringify((out.models as Record<string, unknown>)[model]));
}
out.ledger = ledger;
writeFileSync(`.lab/runs/metalabel-${set}.json`, JSON.stringify(out, null, 1));
void metrics;
