import type { Doctrine } from "../contracts/doctrine.ts";

export type RungName = "R1" | "R2" | "R3" | "R4" | "R5";
export type Rung = Doctrine["rungs"]["R1"];

const ORDER: RungName[] = ["R1", "R2", "R3", "R4", "R5"];

/** Rung for an equity level. Rungs only move up through graduation (RISK_DOCTRINE §7); this gives the cap. */
export function rungForEquity(equityUsd: number, d: Doctrine): RungName {
  for (const name of ORDER) {
    const r = d.rungs[name];
    if (r.equity_max === null || equityUsd < r.equity_max) return name;
  }
  return "R5";
}

/** The effective rung is the lower of the earned rung and what the equity supports. */
export function effectiveRung(earned: RungName, equityUsd: number, d: Doctrine): RungName {
  const byEquity = rungForEquity(equityUsd, d);
  return ORDER.indexOf(earned) <= ORDER.indexOf(byEquity) ? earned : byEquity;
}

/** The next rung up, or null at the top. */
export function nextRung(r: RungName): RungName | null {
  return ORDER[ORDER.indexOf(r) + 1] ?? null;
}

export interface PromotionFacts {
  earned: RungName;
  equityUsd: number;
  /** when equity first reached the next rung's minimum and has stayed there since (null if it isn't there now) */
  upSince: number | null;
  /** last RED lock on this account (null if never) */
  lastRedAt: number | null;
  /** post-fee P&L of each trade closed in the last 60 days, cents */
  recentExitsCents: number[];
  now: number;
}

export interface Promotion {
  from: RungName;
  to: RungName;
  /** every gate passes: the owner may ratify the move */
  eligible: boolean;
  /** each gate in plain words, with whether it passes */
  gates: { gate: string; ok: boolean }[];
}

const DAY = 86_400_000;
/** RISK_DOCTRINE §7 (ADR-119): two weekly reviews at the new size, no RED for 30 days, positive expectancy. */
export const PROMOTION_HOLD_DAYS = 14;
export const PROMOTION_MIN_TRADES = 10;

/**
 * ADR-119 / RULE-026: whether an account may move up one rung (its size tier). Rungs never move up by themselves:
 * this only says when the owner may ratify it. Pure. Null when the account is already on the rung its equity supports.
 */
export function promotionGate(f: PromotionFacts, d: Doctrine): Promotion | null {
  const to = nextRung(f.earned);
  if (!to || ORDER.indexOf(rungForEquity(f.equityUsd, d)) <= ORDER.indexOf(f.earned)) return null;
  const held = f.upSince !== null ? (f.now - f.upSince) / DAY : 0;
  const n = f.recentExitsCents.length;
  const net = f.recentExitsCents.reduce((a, b) => a + b, 0);
  const min = d.rungs[to].equity_min.toLocaleString("en-US");
  const gates = [
    {
      gate: `Account at $${min} or more for ${PROMOTION_HOLD_DAYS} days (${Math.floor(held)} so far)`,
      ok: held >= PROMOTION_HOLD_DAYS,
    },
    {
      gate: "No big-loss lock (RED) in the last 30 days",
      ok: f.lastRedAt === null || f.now - f.lastRedAt >= 30 * DAY,
    },
    {
      gate: `At least ${PROMOTION_MIN_TRADES} closed trades in 60 days, net positive after fees (${n} so far, ${net >= 0 ? "+" : "−"}$${(Math.abs(net) / 100).toFixed(2)})`,
      ok: n >= PROMOTION_MIN_TRADES && net > 0,
    },
  ];
  return { from: f.earned, to, eligible: gates.every((g) => g.ok), gates };
}
