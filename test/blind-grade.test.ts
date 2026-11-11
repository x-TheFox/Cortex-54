import { describe, expect, it } from "vitest";
import {
  buildUserPrompt,
  type Decision,
  type FetchLike,
  type Graded,
  gradeOne,
  parseGrade,
  permutationP,
  rMultiple,
  sampleEvenly,
  spearman,
  summarize,
} from "../scripts/lab/blind-grade.ts";

const dec = (): Decision => ({
  contract_id: "c1",
  symbol: "BTC/USD",
  strategy_id: "CRYPTO_BREAKOUT_BASELINE_V1",
  kind: "crypto",
  t: 1,
  thesis: "Breakout above the 20 day high on rising volume",
  entry_low: 20000,
  entry_high: 20100,
  stop: 19000,
  targets: [22000],
  max_hold_hours: 96,
  win_prob: 0.55,
  conviction: 6,
  bars: Array.from({ length: 30 }, (_, i) => ({
    o: 19000 + i,
    h: 19100 + i,
    l: 18900 + i,
    c: 19000 + 10 * i,
    v: 100,
  })),
});

describe("blind grading helpers", () => {
  it("samples evenly in time and keeps everything when small", () => {
    const xs = Array.from({ length: 100 }, (_, i) => ({ t: 100 - i }));
    const s = sampleEvenly(xs, 40);
    expect(s).toHaveLength(40);
    expect(s[0]?.t).toBeLessThan(s[39]?.t as number);
    expect(sampleEvenly(xs.slice(0, 5), 40)).toHaveLength(5);
  });

  it("the prompt hides symbol and dates, rebases prices, and holds no outcome", () => {
    const p = buildUserPrompt(dec());
    expect(p).not.toMatch(/BTC/);
    expect(p).not.toMatch(/20\d\d-\d\d/);
    expect(p).toContain("D-1:");
    expect(p).toMatch(/D-1: [\d.]+\/[\d.]+\/[\d.]+\/100\//); // last close rebased to 100
    expect(p).not.toMatch(/outcome|result|pnl|realized/i);
  });

  it("parses plain, fenced and buried JSON, and rejects out-of-range grades", () => {
    expect(parseGrade('{"grade": 4, "reason": "fits"}').grade).toBe(4);
    expect(parseGrade('```json\n{"grade":"2","reason":"weak"}\n```').grade).toBe(2);
    expect(parseGrade('thinking... final: {"grade": 5, "reason": "x"} done').grade).toBe(5);
    expect(parseGrade('{"grade": 7, "reason": "x"}').grade).toBeNull();
    expect(parseGrade("no json here").grade).toBeNull();
  });

  it("gradeOne sends temperature 0 and the model, keeps the key in the header only, and retries a 429", async () => {
    const calls: { body: string; auth: string }[] = [];
    const fake: FetchLike = async (_u, init) => {
      calls.push({ body: init.body, auth: init.headers.authorization ?? "" });
      if (calls.length === 1)
        return { ok: false, status: 429, headers: { get: () => "0" }, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ choices: [{ message: { content: '{"grade":3,"reason":"ok"}' } }] }),
      };
    };
    const g = await gradeOne(fake, "TESTKEY", dec(), async () => {});
    expect(g.grade).toBe(3);
    expect(calls).toHaveLength(2);
    const body = JSON.parse(calls[0]?.body as string);
    expect(body.temperature).toBe(0);
    expect(body.model).toBe("openai/gpt-oss-120b");
    expect(calls[0]?.body).not.toContain("TESTKEY");
    expect(calls[0]?.auth).toBe("Bearer TESTKEY");
  });

  it("gradeOne reports an http error instead of throwing", async () => {
    const fake: FetchLike = async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      json: async () => ({}),
    });
    expect((await gradeOne(fake, "k", dec(), async () => {})).reason).toBe("http 401");
  });

  it("R multiple divides pnl by money at risk", () => {
    expect(rMultiple(2, 1, 100, 98)).toBeCloseTo(1);
    expect(rMultiple(-2, 1, 100, 98)).toBeCloseTo(-1);
    expect(rMultiple(1, 1, 100, 100)).toBeNull();
  });

  it("spearman is 1 for a monotone relation and the permutation test flags it", () => {
    const g = [1, 2, 3, 4, 5, 1, 2, 3, 4, 5];
    const r = [-2, -1, 0, 1, 2, -1.5, -0.5, 0.2, 1.1, 2.4];
    expect(spearman(g, r)).toBeGreaterThan(0.9);
    expect(permutationP(g, r)).toBeLessThan(0.01);
  });

  it("summarize buckets by grade, and calls pure noise a non-predictor", () => {
    const rows: Graded[] = [];
    for (let i = 0; i < 40; i++)
      rows.push({ id: String(i), grade: 1 + (i % 5), reason: "", r: i % 2 === 0 ? 1 : -1 });
    rows.push({ id: "u", grade: null, reason: "", r: 5 });
    const s = summarize(rows);
    expect(s.graded).toBe(40);
    expect(s.ungraded).toBe(1);
    expect(s.buckets).toHaveLength(5);
    expect(s.buckets[0]?.n).toBe(8);
    expect(s.verdict).toMatch(/do not predict/);
    expect(summarize(rows.slice(0, 10)).verdict).toMatch(/insufficient/);
  });

  it("summarize recognises grades that track outcomes", () => {
    const rows: Graded[] = [];
    for (let i = 0; i < 40; i++) {
      const g = 1 + (i % 5);
      rows.push({ id: String(i), grade: g, reason: "", r: g - 3 + ((i * 7) % 3) * 0.1 });
    }
    const s = summarize(rows);
    expect(s.spearman).toBeGreaterThan(0.8);
    expect(s.verdict).toMatch(/grades predict/);
    expect((s.highMeanR as number) > (s.lowMeanR as number)).toBe(true);
  });
});
