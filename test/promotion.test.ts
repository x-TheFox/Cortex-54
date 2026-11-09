import { describe, expect, it } from "vitest";
import { promotionGate } from "../src/risk/rungs.ts";
import { doctrine } from "./helpers.ts";

/** ADR-119 / RULE-026: moving up a size tier needs every gate, and only ever offers one step. */
const DAY = 86_400_000;
const now = 100 * DAY;
const wins = Array.from({ length: 10 }, () => 50);
const base = { earned: "R1" as const, equityUsd: 300, upSince: now - 15 * DAY, lastRedAt: null, now };

describe("RULE-026 promotion gate", () => {
  it("offers nothing when the balance doesn't support a higher tier", () => {
    expect(promotionGate({ ...base, equityUsd: 80, recentExitsCents: wins }, doctrine)).toBeNull();
  });

  it("offers one step up at a time, eligible only when every gate passes", () => {
    const p = promotionGate({ ...base, recentExitsCents: wins }, doctrine);
    expect(p?.to).toBe("R2"); // $300 supports R3, but promotion is one tier per ratification
    expect(p?.eligible).toBe(true);
  });

  it("waits 14 days at the new size", () => {
    const p = promotionGate({ ...base, upSince: now - 10 * DAY, recentExitsCents: wins }, doctrine);
    expect(p?.eligible).toBe(false);
    expect(p?.gates[0]?.ok).toBe(false);
  });

  it("waits 30 days after a RED lock", () => {
    const p = promotionGate({ ...base, lastRedAt: now - 5 * DAY, recentExitsCents: wins }, doctrine);
    expect(p?.eligible).toBe(false);
  });

  it("needs 10 trades and a positive net after fees", () => {
    expect(promotionGate({ ...base, recentExitsCents: wins.slice(0, 9) }, doctrine)?.eligible).toBe(false);
    expect(promotionGate({ ...base, recentExitsCents: [...wins, -600] }, doctrine)?.eligible).toBe(false);
  });
});
