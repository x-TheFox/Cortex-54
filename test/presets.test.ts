import { describe, expect, it } from "vitest";
import { safePreset } from "../local/runtime.ts";
import { doctrineViolations } from "../src/contracts/doctrine.ts";
import { applyPreset, presetNames, STANDARD } from "../src/contracts/presets.ts";
import { constitution, doctrineWith, shippedDoctrine } from "./helpers.ts";

/** ADR-113: doctrine presets can make the robot push harder, never past the constitution. */
const withPreset = (set: Record<string, number | string | boolean>) =>
  doctrineWith((d) => {
    d.presets = {
      test: {
        label: "Test",
        summary: "a test preset for the suite",
        warning: "this is only a test preset",
        set,
      },
    };
  });

describe("doctrine presets (ADR-113)", () => {
  it("applies overrides to rungs, breakers and strategy params", () => {
    const d = withPreset({
      "rungs.R3.per_trade_risk": 0.025,
      "breakers.red_drawdown": 0.12,
      "s.CRYPTO_BREAKOUT_BASELINE_V1.conviction": 10,
    });
    const g = applyPreset(d, "test");
    expect(g.rungs.R3.per_trade_risk).toBe(0.025);
    expect(g.breakers.red_drawdown).toBe(0.12);
    expect(g.strategies.find((s) => s.id === "CRYPTO_BREAKOUT_BASELINE_V1")?.params?.conviction).toBe(10);
    expect(g.presets).toBeUndefined();
    expect(applyPreset(d, STANDARD)).toBe(d);
    expect(presetNames(d)).toEqual(["standard", "test"]);
  });

  it("a preset that reaches past the constitution is caught by the build check", () => {
    const g = applyPreset(
      withPreset({ "rungs.R3.per_trade_risk": 0.05, "breakers.red_drawdown": 0.3 }),
      "test",
    );
    const v = doctrineViolations(g, constitution);
    expect(v).toContain("R3.per_trade_risk > constitution");
    expect(v).toContain("breakers.red_drawdown > constitution");
  });

  it("refuses unknown settings and unknown presets", () => {
    expect(() => applyPreset(withPreset({ "rungs.R3.leverage": 2 }), "test")).toThrow(
      /not a doctrine setting/,
    );
    expect(() => applyPreset(withPreset({ "s.NOPE.conviction": 2 }), "test")).toThrow(/no strategy/);
    expect(() => applyPreset(shippedDoctrine, "nope")).toThrow(/unknown doctrine preset/);
  });

  it("the app falls back to Standard for an unconfirmed or unknown preset, and never throws at boot", () => {
    const d = withPreset({ "rungs.R3.per_trade_risk": 0.025 });
    expect(safePreset(d, { name: "test", accepted_at: null })).toBe(d);
    expect(safePreset(d, { name: "nope", accepted_at: 1 })).toBe(d);
    expect(safePreset(d, { name: "test", accepted_at: 1 }).rungs.R3.per_trade_risk).toBe(0.025);
  });

  it("every shipped preset stays inside the constitution", () => {
    for (const name of presetNames(shippedDoctrine))
      expect(doctrineViolations(applyPreset(shippedDoctrine, name), constitution), name).toEqual([]);
  });
});
