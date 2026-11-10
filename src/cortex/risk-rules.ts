/**
 * ADR-117: the risk rules a LIVE owner agreed to. An update can change how much a trade risks or what the robot
 * trades (ADR-111 risk per trade, ADR-114 stocks, ADR-115 slots). A real-money account must not take that on because
 * someone clicked Update: LIVE records the version it was ratified under, and new LIVE entries wait until the owner
 * ratifies the current rules again (two RATIFYs, like the first time). Stops and exits are never held.
 *
 * Bump RISK_RULES_VERSION whenever a release changes any section `riskFingerprint` covers in a way that adds risk or
 * widens what is traded; the pin in test/risk-rules.test.ts fails until you do.
 */
import type { Doctrine } from "../contracts/doctrine.ts";
import { sha256Hex } from "../lib/sha256.ts";

/**
 * 1 = everything up to 0.1.9; 2 = ADR-111/112/113/114/115 (retuned breakout, profiles, stocks, more slots);
 * 3 = ADR-125 (trend-following is the rule strategy; breakout and stock dip-buying off; hourly stop check; streak pause;
 * drawdown memory).
 */
export const RISK_RULES_VERSION = 3;

/** What changed in each version, said plainly (shown to the LIVE owner before they ratify again). */
export const RISK_RULES_CHANGES: Record<number, string[]> = {
  2: [
    "Crypto trades risk more per trade (about 0.8% of the account at the middle size tier, was about 0.4%) and can hold several positions at once.",
    "Crypto trading starts at $250; smaller accounts trade stocks only.",
    "Stocks: 16 large US companies and index funds (was 4 index funds), bought on sharp dips in an uptrend and sold a few days later.",
    "Accounts from $2,500 to $25,000 can hold up to 10 positions at once.",
    "Risk profiles: Standard by default; Growth and Aggressive only if you choose them.",
  ],
  3: [
    "The rule-based trades are now crypto trend-following: it buys coins in an established uptrend while Bitcoin is above its 200-day average, and holds them for days to weeks. The crypto breakout and the stock dip-buying rules are switched off (in replays with realistic fills they did not earn their risk).",
    "Each trend trade risks about 1.2% of the account at the middle size tier, and accounts from $250 to $2,500 can hold up to 8 positions at once (was 4).",
    "The stop on a trend position is checked once an hour instead of every minute, so a brief price spike on a thin market doesn't sell it; a second, wider stop stays at the broker at all times.",
    "Three stop-outs within 24 hours now pause new trades for a day instead of selling everything and locking the account. The drawdown and daily-loss locks are unchanged.",
    "Growth now scales the trend strategy (2% risk per trade). The Aggressive profile is removed; an account that had chosen it returns to Standard.",
    "New in Growth: a drawdown memory. Once the account is 10% under its best-ever balance, new trades are half size (a quarter size at 15% under) until it recovers, even after a lock has been cleared. Standard does not use it.",
  ],
};

const SECTIONS = [
  "accounts",
  "rungs",
  "breakers",
  "sizing",
  "strategies",
  "universe",
  "watchlists",
  "exits",
  "presets",
];

/** Hash of the doctrine sections that decide how much is risked and what is traded. */
export function riskFingerprint(d: Doctrine): string {
  const rec = d as unknown as Record<string, unknown>;
  const pick: Record<string, unknown> = {};
  for (const k of SECTIONS) pick[k] = rec[k] ?? null;
  return sha256Hex(stable(pick));
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/** The version a stored LIVE ratification covers (a ratification from before ADR-117 covers version 1). */
export function ratifiedRulesVersion(raw: string | null): number | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as { rules?: number };
    return typeof r.rules === "number" ? r.rules : 1;
  } catch {
    return 1;
  }
}
