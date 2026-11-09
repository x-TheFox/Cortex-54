/**
 * Rules register (first half): pure risk-engine rules — long-only, arenas, rungs, the venue minimum, contract
 * structure, and the only-tighten guarantees on Governor proposals. Each test title starts with its rule id.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CalibrationMapSchema } from "../../src/contracts/calibration.ts";
import type { Constitution } from "../../src/contracts/constitution.ts";
import { contractViolations, type DecisionContract } from "../../src/contracts/decision-contract.ts";
import { sizePosition } from "../../src/risk/PositionSizer.ts";
import { validateEntry } from "../../src/risk/PreTradeValidator.ts";
import { rungForEquity } from "../../src/risk/rungs.ts";
import { type ScarRule, ScarRuleSchema, scarLessons, scarVetoes } from "../../src/risk/scar.ts";
import { isLeveragedOrInverse } from "../../src/universe/screen.ts";
import { account, contract, input } from "../fixtures/validator.ts";
import { constitution as c, doctrine as d } from "../helpers.ts";

const withC = (mutate: (x: Constitution) => void): Constitution => {
  const x = structuredClone(c);
  mutate(x);
  return x;
};
const reasons = (r: ReturnType<typeof validateEntry>) => (r.ok ? [] : r.reasons);
const k = (over: Partial<DecisionContract>): DecisionContract => ({ ...contract, ...over });
const sizing = {
  equityUsd: 54,
  rung: d.rungs.R1,
  conviction: 5,
  pWin: 0.6,
  bearLethality: 0,
  reputationWeight: 1,
  breakerMultiplier: 1,
  entry: 100,
  stop: 92,
  atr: 4,
  feeRt: 0.004,
  spreadFrac: 0.0005,
  availableCashUsd: 54,
  heatRoomUsd: 54 * d.rungs.R1.total_heat,
  minNotionalUsd: 1,
  minQty: 0.0001,
  qtyIncrement: 0.0001,
};

describe("long only (RULE-013 / 051 / 070)", () => {
  it("RULE-013: a short-shaped contract (stop above entry, target below) is refused before any order", () => {
    const short = k({
      invalidation_criteria: { stop_price: "108", max_hold_hours: 72 },
      entry_plan: { zone_low: "99.5", zone_high: "100.5", urgency: "NORMAL", targets: ["90"] },
    });
    const r = validateEntry({ ...input, contract: short }, d, c);
    expect(r.ok).toBe(false);
    expect(reasons(r).join(" ")).toMatch(/long-only/);
    expect(reasons(r).join(" ")).toMatch(/target must be above/);
  });

  it("RULE-051: the sizer refuses to size a position whose stop is above the entry (a short)", () => {
    const r = sizePosition({ ...sizing, stop: 108 }, d);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reasons.join(" ")).toMatch(/long-only/);
    expect(c.forbidden).toContain("short_selling");
  });

  it("RULE-070: leveraged/inverse products are refused unless the constitution lists them as 1x inverse ETFs; accounts are cash", () => {
    expect(isLeveragedOrInverse("TQQQ", "ProShares UltraPro QQQ 3x Shares", c)).toBe(true);
    expect(isLeveragedOrInverse("SQQQ", "ProShares UltraPro Short QQQ", c)).toBe(true);
    expect(isLeveragedOrInverse("SH", "ProShares Short S&P500", c)).toBe(false); // listed 1x inverse (ADR-040)
    expect(isLeveragedOrInverse("AAPL", "Apple Inc. Common Stock", c)).toBe(false);
    expect(c.allowed.account_types).toEqual(["cash"]);
    for (const f of ["margin", "short_selling", "naked_options", "leveraged_etf"])
      expect(c.forbidden).toContain(f);
  });
});

describe("arenas (RULE-045 / 098)", () => {
  it("RULE-045: PAPER may trade only the constitution's paper arenas (CRYPTO, EQUITIES, OPTIONS)", () => {
    expect(c.allowed.paper_arenas).toEqual(["CRYPTO", "EQUITIES", "OPTIONS"]);
    expect(reasons(validateEntry(input, d, c)).some((x) => x.includes("not allowed on PAPER"))).toBe(false);
    const noCrypto = withC((x) => {
      x.allowed.paper_arenas = ["EQUITIES", "OPTIONS"];
    });
    expect(reasons(validateEntry(input, d, noCrypto))).toContain("CRYPTO not allowed on PAPER");
  });

  it("RULE-098: options are refused on LIVE at any equity (live options list empty; options are paper shadow only)", () => {
    expect(c.allowed.options_structures_live).toEqual([]);
    expect(c.allowed.live_arenas).not.toContain("OPTIONS");
    for (const equityUsd of [54, 1_000, 1_000_000]) {
      const r = validateEntry(
        {
          ...input,
          contract: k({ arena: "OPTIONS" }),
          account: { ...account, account: "LIVE", equityUsd, availableCashUsd: equityUsd },
        },
        d,
        c,
      );
      expect(reasons(r)).toContain("OPTIONS not allowed on LIVE");
    }
  });
});

describe("rungs and the venue minimum (RULE-148 / 149)", () => {
  it("RULE-148: rungForEquity gives a rung for every account size from $10 to $1B, non-decreasing with equity", () => {
    const order = ["R1", "R2", "R3", "R4", "R5"];
    fc.assert(
      fc.property(
        fc.double({ min: 10, max: 1e9, noNaN: true }),
        fc.double({ min: 10, max: 1e9, noNaN: true }),
        (a, b) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          const rl = rungForEquity(lo, d);
          const rh = rungForEquity(hi, d);
          expect(order).toContain(rl);
          expect(order.indexOf(rl)).toBeLessThanOrEqual(order.indexOf(rh));
          const band = d.rungs[rl];
          expect(lo).toBeGreaterThanOrEqual(band.equity_min);
          if (band.equity_max !== null) expect(lo).toBeLessThan(band.equity_max);
        },
      ),
    );
    expect(rungForEquity(10, d)).toBe("R1");
    expect(rungForEquity(1e9, d)).toBe("R5");
  });

  it("RULE-149: a $10 crypto account sizes to no trade (the $10 crypto minimum is above its 35% notional cap)", () => {
    const r = sizePosition(
      {
        ...sizing,
        equityUsd: 10,
        availableCashUsd: 10,
        heatRoomUsd: 10 * d.rungs.R1.total_heat,
        minNotionalUsd: d.execution.min_order_notional_usd.CRYPTO ?? 10,
      },
      d,
    );
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reasons.join(" ")).toMatch(/venue minimum/);
  });
});

describe("contract structure (RULE-187 / 188)", () => {
  const court = (over: Partial<DecisionContract> = {}): DecisionContract =>
    k({
      origin: "COURT",
      strategy_id: "CRYPTO_CATALYST_COURT_V1",
      clef_probabilities: {
        raw: { win_prob: 0.6, regime_fit_prob: 0.6, bear_lethality_prob: 0.2 },
        calibrated_win_prob: 0.55,
        composite_suitability_score: 60,
      },
      models_used: [
        { role: "BULL", provider: "gemini", model: "g", family: "gemini", prompt_version: "bull@6" },
        { role: "BEAR", provider: "groq", model: "l", family: "llama", prompt_version: "bear@7" },
      ],
      ...over,
    });

  it("RULE-187: a RULE contract may not carry model probabilities or non-RULE models", () => {
    expect(contractViolations(contract)).toEqual([]);
    expect(contractViolations(k({ clef_probabilities: court().clef_probabilities }))).toContain(
      "RULE contracts carry no Clef probabilities",
    );
    expect(contractViolations(k({ models_used: court().models_used }))).toContain(
      "RULE contracts may only list RULE models",
    );
  });

  it("RULE-188: a COURT contract needs Clef probabilities and a cross-family bull/bear pair", () => {
    expect(contractViolations(court())).toEqual([]);
    expect(contractViolations(court({ clef_probabilities: null }))).toContain(
      "COURT contracts require Clef probabilities",
    );
    const sameFamily = court({
      models_used: [
        { role: "BULL", provider: "gemini", model: "g", family: "gemini", prompt_version: "bull@6" },
        { role: "BEAR", provider: "gemini", model: "g2", family: "gemini", prompt_version: "bear@7" },
      ],
    });
    expect(contractViolations(sameFamily)).toContain("bull and bear must come from different model families");
    expect(contractViolations(court({ models_used: [court().models_used[0] as never] }))).toContain(
      "a bear prosecution is mandatory",
    );
    // and the validator refuses it end to end
    const v = validateEntry({ ...input, contract: court({ clef_probabilities: null }) }, d, c);
    expect(v.ok).toBe(false);
  });
});

describe("Governor proposals only tighten (RULE-025)", () => {
  const scar = (over: Partial<ScarRule> = {}): ScarRule =>
    ScarRuleSchema.parse({
      id: "SCAR-001",
      kind: "hard_filter",
      rule: "No crypto breakouts on a Sunday (thin books).",
      expression: { all: [{ field: "utc_dow", op: "==", value: 0 }], action: "reject" },
      evidence: ["a", "b", "c"],
      added: "2026-10-01",
      ...over,
    });

  it("RULE-025: a scar rule can only reject: no other action parses, and a match only removes the trade", () => {
    for (const action of ["allow", "size_up", "loosen", "approve"])
      expect(
        ScarRuleSchema.safeParse({
          id: "SCAR-002",
          kind: "hard_filter",
          rule: "Try to widen something instead of rejecting.",
          expression: { all: [{ field: "arena", op: "==", value: "CRYPTO" }], action },
          evidence: ["a", "b", "c"],
          added: "2026-10-01",
        }).success,
      ).toBe(false);
    const r = scar();
    expect(scarVetoes([r], { utc_dow: 0, arena: "CRYPTO" }, "2026-10-25")).toEqual([r]);
    expect(scarVetoes([r], { utc_dow: 1, arena: "CRYPTO" }, "2026-10-26")).toEqual([]);
    expect(scarVetoes([r], { arena: "CRYPTO" }, "2026-10-25")).toEqual([]); // unknown fact never matches
    expect(scarVetoes([r], { utc_dow: 0 }, "2027-01-01")).toEqual([r]);
    expect(scarVetoes([scar({ expires: "2026-10-01" })], { utc_dow: 0 }, "2026-10-25")).toEqual([]);
    // a context rule is a lesson (data), never a veto
    const ctx = scar({ kind: "context", expression: undefined });
    expect(scarVetoes([ctx], { utc_dow: 0 }, "2026-10-25")).toEqual([]);
    expect(scarLessons([ctx], "CRYPTO", "2026-10-25")).toHaveLength(1);
  });

  it("RULE-025: a calibration map may only lower confidence above a coin flip", () => {
    const ok = {
      n: 60,
      points: [
        [0, 0.3],
        [0.6, 0.55],
        [1, 0.8],
      ],
    };
    expect(CalibrationMapSchema.safeParse(ok).success).toBe(true);
    const raises = {
      n: 60,
      points: [
        [0, 0.3],
        [0.6, 0.7],
        [1, 0.9],
      ],
    };
    expect(CalibrationMapSchema.safeParse(raises).success).toBe(false);
  });
});
