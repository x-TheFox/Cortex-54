import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { type Constitution, ConstitutionSchema } from "../src/contracts/constitution.ts";
import { type Doctrine, DoctrineSchema } from "../src/contracts/doctrine.ts";

export const constitution: Constitution = ConstitutionSchema.parse(
  JSON.parse(readFileSync("config/constitution.json", "utf8")),
);
/** The doctrine exactly as shipped. */
export const shippedDoctrine: Doctrine = DoctrineSchema.parse(
  parse(readFileSync("config/doctrine.yaml", "utf8")),
);
/**
 * The doctrine most tests run on: as shipped, except that per-strategy account minimums (ADR-112) are lifted, because
 * the simulated pulses exercise stops, exits, breakers and the journal on a $54 account. The minimum itself is tested
 * against `shippedDoctrine` (test/brain.test.ts "ADR-112").
 */
export const doctrine: Doctrine = (() => {
  const d = structuredClone(shippedDoctrine);
  for (const s of d.strategies) delete s.min_equity_usd;
  // ADR-125: the shipped default trades the trend core only. The simulated pulses were written against the two
  // plumbing strategies (crypto breakout, stock RSI(2)), 4 slots at $250–$2,500 and the RED stop-out streak, and they
  // test the machinery (orders, stops, exits, breakers, journal), not the strategy choice, so those stay on here. The
  // shipped choices are tested against `shippedDoctrine` (test/brain.test.ts "ADR-125", test/config.test.ts).
  for (const s of d.strategies) {
    if (s.id === "CRYPTO_BREAKOUT_BASELINE_V1" || s.id === "EQUITY_RSI2_PULLBACK_V1") s.status = "ACTIVE";
    if (s.id === "CRYPTO_TREND_CORE_V1") s.status = "SHADOW";
  }
  d.lab.strategies = d.lab.strategies.filter((x) => x !== "CRYPTO_BREAKOUT_BASELINE_V1");
  d.breakers.stopout_streak_action = "flatten";
  delete d.breakers.peak_memory; // ADR-125 drawdown memory is tested on its own (test/risk.test.ts, brain.test.ts)
  d.rungs.R3.max_positions = 4;
  return d;
})();

/** Doctrine copy with the baseline strategy enabled on both accounts (for LIVE-path tests). */
export function doctrineWith(mutate: (d: Doctrine) => void): Doctrine {
  const d = structuredClone(doctrine);
  mutate(d);
  return d;
}
