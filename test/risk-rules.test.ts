import { describe, expect, it } from "vitest";
import {
  RISK_RULES_CHANGES,
  RISK_RULES_VERSION,
  ratifiedRulesVersion,
  riskFingerprint,
} from "../src/cortex/risk-rules.ts";
import { doctrineWith, shippedDoctrine } from "./helpers.ts";

/**
 * ADR-117: the shipped risk rules are pinned to a version. Changing sizing, rungs, breakers, strategies, universe,
 * exits or profiles fails here until RISK_RULES_VERSION is bumped (so LIVE owners are asked again) — or, for a change
 * that only lowers risk, the pin is updated with a note in the ADR.
 */
const PIN: Record<number, string> = {
  2: "95f07bd8b1223371a70ff5b8c6feab1cccfe78bba2e4f15b1a66c4b751090fcc",
  // ADR-125; re-pinned by ADR-126 for the Growth profile's texts only (numbers now filled from the runs; no limit,
  // size or setting changed, so LIVE owners are not asked again)
  3: "b907e21872215873a58af7d5e7342e8eb0cf2ae6bc5ae29c6985e5cce2c00eba",
};

describe("ADR-117 risk rules version", () => {
  it("the shipped doctrine matches the fingerprint pinned for this version", () => {
    expect(riskFingerprint(shippedDoctrine)).toBe(PIN[RISK_RULES_VERSION]);
  });

  it("a change to risk per trade changes the fingerprint", () => {
    const looser = doctrineWith((d) => {
      d.sizing.min_stop_atr_multiple += 0.1;
    });
    expect(riskFingerprint(looser)).not.toBe(riskFingerprint(shippedDoctrine));
  });

  it("every version has plain-language notes for the LIVE owner", () => {
    expect(RISK_RULES_CHANGES[RISK_RULES_VERSION]?.length).toBeGreaterThan(0);
  });

  it("a ratification from before ADR-117 counts as version 1; none at all is null", () => {
    expect(ratifiedRulesVersion(null)).toBeNull();
    expect(ratifiedRulesVersion(JSON.stringify({ stop: 3 }))).toBe(1);
    expect(ratifiedRulesVersion(JSON.stringify({ stop: 3, rules: 2 }))).toBe(2);
    expect(ratifiedRulesVersion(JSON.stringify({ stop: 3, rules: 3 }))).toBe(3);
    expect(ratifiedRulesVersion("not json")).toBe(1);
  });
});
