import { type Doctrine, DoctrineSchema } from "./doctrine.ts";

/**
 * ADR-113: doctrine presets ("Standard", "Growth"). A preset is a named set of doctrine overrides the user picks in
 * Settings. It can never reach past the constitution: config:build applies every preset and runs the same
 * `doctrineViolations` check on the result, so a preset that loosens a hard limit fails the build (CLAUDE.md §2, U3).
 *
 * Paths: `s.<strategy id>.<param>` sets a strategy parameter, `s.<strategy id>.status` its status, anything else is a
 * dotted doctrine path (e.g. `rungs.R3.per_trade_risk`, `breakers.red_drawdown`). Pure.
 */
export const STANDARD = "standard";

export function presetNames(d: Doctrine): string[] {
  return [STANDARD, ...Object.keys(d.presets ?? {})];
}

export function applyPreset(d: Doctrine, name: string | null | undefined): Doctrine {
  if (!name || name === STANDARD) return d;
  const p = d.presets?.[name];
  if (!p) throw new Error(`unknown doctrine preset "${name}"`);
  const out = structuredClone(d) as unknown as Record<string, unknown>;
  for (const [path, value] of Object.entries(p.set)) {
    const parts = path.split(".");
    let o: Record<string, unknown>;
    if (parts[0] === "s") {
      const st = (out.strategies as { id: string; status: string; params?: Record<string, unknown> }[]).find(
        (x) => x.id === parts[1],
      );
      if (!st) throw new Error(`preset ${name}: no strategy ${parts[1]}`);
      if (parts[2] === "status") {
        st.status = String(value);
        continue;
      }
      st.params = st.params ?? {};
      o = st.params;
      parts.splice(0, 2);
    } else o = out;
    for (const k of parts.slice(0, -1)) {
      const next = o[k];
      if (!next || typeof next !== "object") throw new Error(`preset ${name}: bad path ${path}`);
      o = next as Record<string, unknown>;
    }
    const leaf = parts.at(-1) as string;
    if (!(leaf in o)) throw new Error(`preset ${name}: ${path} is not a doctrine setting`);
    o[leaf] = value;
  }
  // presets don't nest
  delete out.presets;
  return DoctrineSchema.parse(out);
}

/**
 * ADR-126: Growth is a separate plan. A paid tier unlocks the presets at or below it: Standard → Standard only, Growth
 * and Enterprise → every preset. Pure (the tier comes from a verified licence, local/license.ts licensedTier).
 */
const RANK = { standard: 0, growth: 1, enterprise: 2 } as const;
export function presetAllowed(name: string, tier: keyof typeof RANK): boolean {
  if (name === STANDARD) return true;
  return RANK[tier] >= RANK.growth;
}
