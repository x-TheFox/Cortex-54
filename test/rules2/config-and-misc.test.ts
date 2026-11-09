import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyMap, CalibrationMapSchema } from "../../src/contracts/calibration.ts";
import { doctrineViolations } from "../../src/contracts/doctrine.ts";
import { calibrate } from "../../src/court/court.ts";
import { ScarRuleSchema, scarVetoes } from "../../src/risk/scar.ts";
import { constitution, shippedDoctrine } from "../helpers.ts";
import { journalKinds, rows, setup } from "./brain-setup.ts";

const read = (p: string) => readFileSync(p, "utf8");

describe("boot record (F-001)", () => {
  it("F-001: boot journals BOOT with the constitution and doctrine hashes, once per distinct boot info", async () => {
    const t = setup();
    const info = {
      constitution_sha256: "a".repeat(64),
      doctrine_sha256: "b".repeat(64),
      hot_schema_version: 9,
    };
    t.brain.init(info);
    t.brain.init(info);
    await t.brain.flushJournal();
    const boots = rows<{ payload_json: string }>(
      t,
      "SELECT payload_json FROM journal WHERE kind = 'BOOT'",
    ).map((r) => JSON.parse(r.payload_json));
    expect(boots.filter((b) => b.constitution_sha256 === "a".repeat(64))).toHaveLength(1);
    t.brain.init({ ...info, constitution_sha256: "c".repeat(64) });
    await t.brain.flushJournal();
    expect(journalKinds(t).filter((k) => k === "BOOT").length).toBe(boots.length + 1);
  });
});

describe("doctrine may only tighten (F-002)", () => {
  const h = constitution.hard_limits;
  const clone = () => structuredClone(shippedDoctrine);
  it.each([
    [
      "breakers.red_daily_loss",
      (d: typeof shippedDoctrine) => (d.breakers.red_daily_loss = h.max_daily_loss_pct + 0.01),
    ],
    [
      "breakers.red_drawdown",
      (d: typeof shippedDoctrine) => (d.breakers.red_drawdown = h.red_breaker_max_drawdown_pct + 0.01),
    ],
    [
      "R1.max_positions",
      (d: typeof shippedDoctrine) => (d.rungs.R1.max_positions = h.max_concurrent_positions + 1),
    ],
    [
      "budgets.hard_stop_fraction",
      (d: typeof shippedDoctrine) => (d.budgets.hard_stop_fraction = h.free_tier_hard_stop_fraction + 0.01),
    ],
    [
      "breakers.paper_auto_unlock_hours",
      (d: typeof shippedDoctrine) =>
        (d.breakers.paper_auto_unlock_hours = h.paper_red_auto_unlock_min_hours - 1),
    ],
    [
      "sizing.min_stop_atr_multiple",
      (d: typeof shippedDoctrine) => (d.sizing.min_stop_atr_multiple = h.min_stop_atr_multiple - 0.1),
    ],
  ])("F-002: loosening %s past the constitution fails the build gate", (name, mutate) => {
    const d = clone();
    mutate(d);
    expect(doctrineViolations(d, constitution).some((v) => v.startsWith(name))).toBe(true);
  });
});

describe("memory and maps only tighten (RULE-249, F-033, RULE-363)", () => {
  it("RULE-249: any calibration map the schema accepts never raises a probability above max(raw, 0.5)", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true })),
          {
            minLength: 2,
            maxLength: 8,
          },
        ),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (pts, raw) => {
          const sorted = [...pts].sort((a, b) => a[0] - b[0]);
          const r = CalibrationMapSchema.safeParse({ n: 500, points: sorted });
          if (!r.success) return true;
          return applyMap(r.data, raw) <= Math.max(raw, 0.5) + 1e-9;
        },
      ),
    );
    // a map that would inflate confidence is refused outright
    expect(
      CalibrationMapSchema.safeParse({
        n: 500,
        points: [
          [0, 0],
          [0.6, 0.9],
          [1, 1],
        ],
      }).success,
    ).toBe(false);
  });

  it("F-033: scar rules (Governor, pack or hand-written) can only reject; any other action is refused", () => {
    const base = {
      id: "SCAR-001",
      kind: "hard_filter",
      rule: "No SOL/USD entries for a while.",
      evidence: ["a", "b", "c"],
      added: "2026-10-01",
    };
    for (const action of ["allow", "boost", "size_up"])
      expect(
        ScarRuleSchema.safeParse({
          ...base,
          expression: { all: [{ field: "symbol", op: "==", value: "SOL/USD" }], action },
        }).success,
      ).toBe(false);
    const ok = ScarRuleSchema.parse({
      ...base,
      expression: { all: [{ field: "symbol", op: "==", value: "SOL/USD" }], action: "reject" },
    });
    // the evaluator only returns vetoes; nothing it returns can add or enlarge a trade
    expect(scarVetoes([ok], { symbol: "SOL/USD" }, "2026-10-22")).toEqual([ok]);
    expect(scarVetoes([ok], { symbol: "ETH/USD" }, "2026-10-22")).toEqual([]);
  });

  it("RULE-363: warm-up trust floor 0.5 until 50 graded outcomes", () => {
    const d = shippedDoctrine;
    expect(d.funnel.calibration).toMatchObject({
      warmup_min_weight: 0.5,
      min_outcomes_before_trusting: 50,
      shrink_to: 0.5,
    });
    expect(calibrate(0.9, 0, d)).toBeCloseTo(0.7, 12); // 0.5 + 0.4 × 0.5
    expect(calibrate(0.9, 24, d)).toBeCloseTo(0.7, 12); // 24/50 < 0.5: the floor holds
    expect(calibrate(0.9, 40, d)).toBeCloseTo(0.5 + 0.4 * 0.8, 12);
    expect(calibrate(0.9, 50, d)).toBeCloseTo(0.9, 12);
    const map = CalibrationMapSchema.parse({
      n: 49,
      points: [
        [0, 0],
        [1, 0.6],
      ],
    });
    expect(calibrate(0.9, 0, d, map)).toBeCloseTo(0.7, 12); // a map under 50 outcomes isn't trusted
    expect(calibrate(0.9, 0, d, { ...map, n: 50 })).toBeCloseTo(0.54, 12);
  });
});

describe("product surfaces (RULE-425, RULE-449, RULE-453, RULE-456, F-136)", () => {
  it("RULE-425: the landing motion chunk is imported only when reduced motion is not requested", () => {
    const m = read("landing/src/main.ts");
    expect(m).toMatch(
      /const reduce = window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\);\s*const startMotion = \(\) => \{\s*if \(reduce\.matches\) return;\s*import\("\.\/motion\.ts"\)/,
    );
    // the only import of the motion module is that dynamic one
    expect(m.match(/motion\.ts/g)).toHaveLength(1);
  });

  it("RULE-449: the model catalog is re-read daily; benchmarks rerun weekly or when the catalog changed", () => {
    expect(read("local/runtime.ts")).toContain("setInterval(() => void this.refreshModels(), 86_400_000)");
    const cat = read("local/catalog.ts");
    expect(cat).toContain("export const WEEK_MS = 7 * 86_400_000;");
    expect(cat).toContain(
      "o.force || !prevBench || now - prevBench.at >= WEEK_MS || catalogChanged(catalog)",
    );
  });

  it("RULE-453: the desktop daemon log is created 0600 and the login token never goes to it", () => {
    const rs = read("desktop/src-tauri/src/lib.rs");
    expect(rs).toContain("opts.mode(0o600)");
    expect(rs).toContain("std::fs::Permissions::from_mode(0o600)");
    expect(read("local/cli.ts")).toMatch(
      /process\.env\.CORTEX_PARENT_PID \? `\$\{c\.url\(\)\} \(open it from the app\)` : link/,
    );
  });

  it("RULE-456: the product tour has 19 steps; the default short tour 8", () => {
    const g = read("web/src/guide.tsx");
    const body = g.slice(g.indexOf("function allSteps"), g.indexOf("\n}\n", g.indexOf("function allSteps")));
    const steps = body.match(/\n {6}title: /g)?.length ?? 0;
    const more = body.match(/more: true/g)?.length ?? 0;
    expect(steps).toBe(19);
    expect(steps - more).toBe(8);
    expect(g).toContain("allSteps(eq).filter((x) => full || !x.more)");
  });

  it("F-136: the research desk's page reader (r.jina.ai) is named in the privacy policy", () => {
    expect(read("research/cortex_research/deep/tools.py")).toContain("https://r.jina.ai/");
    expect(read("docs/legal/privacy.md")).toContain("r.jina.ai");
  });
});
