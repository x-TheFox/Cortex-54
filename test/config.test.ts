import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ConstitutionSchema } from "../src/contracts/constitution.ts";
import { type Doctrine, DoctrineSchema, doctrineViolations } from "../src/contracts/doctrine.ts";

const constitution = ConstitutionSchema.parse(JSON.parse(readFileSync("config/constitution.json", "utf8")));
const doctrine = DoctrineSchema.parse(parse(readFileSync("config/doctrine.yaml", "utf8")));
const clone = (): Doctrine => structuredClone(doctrine);

describe("config", () => {
  it("constitution has exactly the 8 untouchables U1..U8", () => {
    expect(constitution.untouchables.map((u) => u.id)).toEqual([
      "U1",
      "U2",
      "U3",
      "U4",
      "U5",
      "U6",
      "U7",
      "U8",
    ]);
  });

  it("shipped doctrine is within the constitution", () => {
    expect(doctrineViolations(doctrine, constitution)).toEqual([]);
  });

  it("ADR-125: the shipped default is the trend core alone, with its wick-proof stop and the $250 minimum", () => {
    const by = (id: string) => doctrine.strategies.find((x) => x.id === id);
    const active = doctrine.strategies.filter(
      (x) => x.status === "ACTIVE" && !x.id.includes("CATALYST_COURT"),
    );
    expect(active.map((x) => x.id)).toEqual(["CRYPTO_TREND_CORE_V1"]);
    const core = by("CRYPTO_TREND_CORE_V1");
    expect(core?.min_equity_usd).toBe(250);
    expect(core?.exits?.stop_check).toBe("hourly");
    expect(core?.exits?.broker_stop_extra_atr).toBeGreaterThan(0);
    expect(core?.params?.atr_mode).toBe("close");
    // the strategies that lost money with honest fills are measured in the LAB, not traded
    for (const id of ["CRYPTO_BREAKOUT_BASELINE_V1", "EQUITY_RSI2_PULLBACK_V1"]) {
      expect(by(id)?.status).toBe("SHADOW");
      expect(doctrine.lab.strategies).toContain(id);
    }
    expect(doctrine.breakers.stopout_streak_action).toBe("pause");
    // 8 positions at the trend core's 1.2% (and at Growth's 2%) fit inside the tier's heat cap
    const r3 = doctrine.rungs.R3;
    expect(r3.max_positions).toBe(8);
    expect(r3.max_positions * r3.per_trade_risk).toBeLessThanOrEqual(r3.total_heat + 1e-9);
    // every profile scales the strategy that is actually on
    for (const preset of Object.values(doctrine.presets ?? {}))
      for (const key of Object.keys(preset.set))
        if (key.startsWith("s.")) expect(key.split(".")[1]).toBe("CRYPTO_TREND_CORE_V1");
  });

  it("rejects a rung looser than the constitution", () => {
    const d = clone();
    d.rungs.R1.per_trade_risk = constitution.hard_limits.max_per_trade_risk_pct + 0.01;
    expect(doctrineViolations(d, constitution)).toContain("R1.per_trade_risk > constitution");
  });

  it("rejects options strategies whose structure the constitution does not allow", () => {
    const d = clone();
    const s = d.strategies.find((x) => x.arena === "OPTIONS");
    if (!s?.params) throw new Error("no options strategy in doctrine");
    s.params.structure = "naked_put";
    expect(doctrineViolations(d, constitution).some((v) => v.includes("naked_put"))).toBe(true);
  });

  it("only lets the inverse strategy hold constitution-approved 1x inverse ETFs (ADR-040)", () => {
    const d = clone();
    const s = d.strategies.find((x) => x.params?.instrument === "inverse_etf_1x");
    if (!s) throw new Error("no inverse strategy in doctrine");
    s.universe = [...(s.universe ?? []), "SQQQ"];
    expect(doctrineViolations(d, constitution).some((v) => v.includes("SQQQ"))).toBe(true);
    expect(constitution.forbidden).toContain("leveraged_etf");
  });

  it("rejects a strategy whose params don't match its schema (a doctrine typo fails the build, not a pulse)", () => {
    const d = clone();
    const s = d.strategies.find((x) => x.id === "CRYPTO_BREAKOUT_BASELINE_V1");
    if (!s?.params) throw new Error("baseline missing");
    s.params.atr_stop_multple = s.params.atr_stop_multiple; // typo: the real key goes missing
    delete s.params.atr_stop_multiple;
    expect(doctrineViolations(d, constitution).some((v) => v.includes("atr_stop_multiple"))).toBe(true);
    const k = d.strategies.find((x) => x.id === "CRYPTO_KRONOS_FORECAST_V1");
    if (!k?.params) throw new Error("kronos missing");
    k.params.lookback_hours = 4 * 600; // 600 candles > the 512 context
    expect(doctrineViolations(d, constitution).some((v) => v.includes("context"))).toBe(true);
  });

  it("rejects LIVE autonomy above the unratified maximum", () => {
    const d = clone();
    const live = d.accounts.LIVE;
    if (!live) throw new Error("LIVE account missing from doctrine");
    live.autonomy_stop = 3;
    expect(doctrineViolations(d, constitution).some((v) => v.startsWith("LIVE autonomy_stop"))).toBe(true);
  });

  it("rejects options strategies on LIVE", () => {
    const d = clone();
    d.strategies.push({ id: "OPT_TEST_V1", arena: "OPTIONS", status: "SHADOW", accounts: ["LIVE"] });
    expect(doctrineViolations(d, constitution)).toContain(
      "strategy OPT_TEST_V1 trades OPTIONS on LIVE, which the constitution forbids",
    );
  });

  it("rejects neuron allocations above the free 10,000/day", () => {
    const d = clone();
    d.budgets.workers_ai_neurons_per_day.tier1 = 9_000;
    expect(doctrineViolations(d, constitution)).toContain("neuron allocations exceed total_free");
  });

  it("rejects unordered breaker bands", () => {
    const d = clone();
    d.breakers.orange_drawdown = 0.02;
    expect(doctrineViolations(d, constitution)).toContain("breakers must be ordered yellow < orange < red");
  });
});
