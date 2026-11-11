import { describe, expect, it } from "vitest";
import { publishablePeriod } from "../src/contracts/engine-summary.ts";
import { engineCard } from "../src/cortex/engine-card.ts";
import { DOCTRINE, ENGINE_SUMMARY } from "../src/generated/config.ts";

/** OI-25 / BR-27: the engine card the app shows at the end of onboarding and from the first losing trade. */
describe("engine card (ADR-123, ADR-125)", () => {
  it("prints the measured runs on the shipped engine, only from periods replayed on Alpaca's bars (W5-D-001)", () => {
    const c = engineCard(DOCTRINE, "standard", 1000, ENGINE_SUMMARY);
    expect(c.history).not.toBeNull();
    const h = c.history as NonNullable<typeof c.history>;
    expect(h.commit).toBe(ENGINE_SUMMARY.commit.slice(0, 7));
    expect(h.periods.map((p) => p.label)).toEqual(["Feb 2023 – Jun 2025", "Jul – Nov 2026"]);
    expect(h.stress.every((s) => !/2018/.test(s.label.split(", ").at(-1) ?? ""))).toBe(true);
    const held = ENGINE_SUMMARY.profiles.standard?.["2023-2025"];
    expect(h.periods[0]).toMatchObject({ cagr: held?.cagr, maxDrop: held?.max_dd });
    // the worst drop it warns about is the worst of every publishable run, stress included
    const all = ENGINE_SUMMARY.stress
      .filter((x) => x.engine === "new" && publishablePeriod(x.period))
      .map((x) => x.max_dd);
    expect(h.worstDrop).toBeGreaterThanOrEqual(Math.max(...all));
  });

  it("the Growth card carries Growth's own warning and runs", () => {
    const c = engineCard(DOCTRINE, "growth", 1000, ENGINE_SUMMARY);
    expect(c.profile.name).toBe("growth");
    expect(c.profile.warning).toMatch(/July to November 2026/);
    expect(c.profile.warning).toMatch(/February 2023 to June 2025/);
    expect(c.history?.periods[0]?.cagr).toBe(ENGINE_SUMMARY.profiles.growth?.["2023-2025"]?.cagr);
  });

  it("2018-2022 is not publishable, later periods are", () => {
    expect([
      publishablePeriod("2018-2022"),
      publishablePeriod("2023-2025"),
      publishablePeriod("2026"),
    ]).toEqual([false, true, true]);
  });
});
