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
  return d;
})();

/** Doctrine copy with the baseline strategy enabled on both accounts (for LIVE-path tests). */
export function doctrineWith(mutate: (d: Doctrine) => void): Doctrine {
  const d = structuredClone(doctrine);
  mutate(d);
  return d;
}
