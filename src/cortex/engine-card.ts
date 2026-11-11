import type { Doctrine } from "../contracts/doctrine.ts";
import { duration, type EngineSummary, publishablePeriod } from "../contracts/engine-summary.ts";
import { applyPreset, STANDARD } from "../contracts/presets.ts";
import { rungForEquity } from "../risk/rungs.ts";

/**
 * The engine card, "KEEL" (ADR-123; ENGINE.md §8 plus the longest time under water). What the engine trades, how it
 * decides, the limits on this account at its size and profile, and how it behaved in replays on the shipped commit,
 * including the stress runs, so the buyer's expectations are set before the first loss. Pure: config, the account's
 * equity and the generated replay summary in; plain text and numbers out. Nothing here is typed by hand.
 */
export interface EngineCard {
  hallmark: "KEEL";
  subline: string;
  profile: { name: string; label: string; warning: string | null };
  trades: { crypto: string[]; stocks: string[]; cryptoMinUsd: number | null };
  decides: string[];
  account: {
    equityUsd: number | null;
    tier: number;
    tiers: number;
    riskPerTradePct: number;
    riskPerTradeUsd: number | null;
    maxPositionPct: number;
    maxPositions: number;
    totalRiskPct: number;
    cryptoAllowed: boolean;
  };
  breakers: { halfAt: number; stopAt: number; lockAt: number; lockDaily: number; yellowSize: number };
  history: {
    commit: string;
    periods: {
      label: string;
      cagr: number;
      maxDrop: number;
      worstDay: number;
      underwater: string;
      trades: number;
    }[];
    stress: { label: string; maxDrop: number; worstDay: number; underwater: string; cagr: number }[];
    worstDrop: number;
    longestUnderwater: string;
  } | null;
  firstLoss: string;
  footnote: string;
}

const TIERS = ["R1", "R2", "R3", "R4", "R5"] as const;

export function engineCard(
  base: Doctrine,
  presetName: string | null,
  equityUsd: number | null,
  summary: EngineSummary | null,
): EngineCard {
  const name = presetName || STANDARD;
  const d = applyPreset(base, name);
  const preset = name === STANDARD ? null : base.presets?.[name];
  const active = d.strategies.filter(
    (s) => s.status === "ACTIVE" && (s.accounts ?? ["PAPER"]).includes("PAPER"),
  );
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  const crypto = uniq(
    active.filter((s) => s.arena === "CRYPTO").flatMap((s) => (s.universe ?? []) as string[]),
  );
  const stocks = uniq(
    active.filter((s) => s.arena === "EQUITIES").flatMap((s) => (s.universe ?? []) as string[]),
  );
  const mins = active
    .filter((s) => s.arena === "CRYPTO")
    .map((s) => (s as { min_equity_usd?: number }).min_equity_usd ?? 0);
  const cryptoMin = mins.length ? Math.max(...mins) : null;
  const rung = rungForEquity(equityUsd ?? d.accounts.PAPER.starting_equity_usd, d);
  const r = d.rungs[rung];
  const b = d.breakers;
  const allProfiles = summary?.profiles[name] ?? summary?.profiles[STANDARD] ?? null;
  // W5-D-001: only the periods replayed on Alpaca's bars reach the customer
  const profiles = allProfiles
    ? Object.fromEntries(
        Object.entries(allProfiles)
          .filter(([id]) => publishablePeriod(id))
          // oldest first (a numeric id like "2026" would otherwise sort before "2023-2025")
          .sort(([a], [b]) => a.localeCompare(b)),
      )
    : null;
  const stressNew = (summary?.stress ?? []).filter((x) => x.engine === "new" && publishablePeriod(x.period));
  const history =
    summary && profiles
      ? {
          commit: summary.commit.slice(0, 7),
          periods: Object.entries(profiles)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([id, p]) => ({
              label: summary.periods[id] ?? id,
              cagr: p.cagr,
              maxDrop: p.max_dd,
              worstDay: p.worst_day,
              underwater: duration(p.underwater_days),
              trades: p.trades,
            })),
          stress: stressNew
            .filter((x) => x.equity === 1000)
            .map((x) => ({
              label: `${x.label}, ${summary.periods[x.period] ?? x.period}`,
              maxDrop: x.max_dd,
              worstDay: x.worst_day,
              underwater: duration(x.underwater_days),
              cagr: x.cagr,
            })),
          worstDrop: Math.max(
            ...Object.values(profiles).map((p) => p.max_dd),
            ...stressNew.map((x) => x.max_dd),
          ),
          longestUnderwater: duration(
            Math.max(
              ...Object.values(profiles).map((p) => p.underwater_days),
              ...stressNew.map((x) => x.underwater_days),
            ),
          ),
        }
      : null;
  const pctS = (x: number) => `${Math.round(x * 100)}%`;
  return {
    hallmark: "KEEL",
    subline: "The engine that sizes every trade and places it.",
    profile: { name, label: preset?.label ?? "Standard", warning: preset?.warning ?? null },
    trades: { crypto, stocks, cryptoMinUsd: cryptoMin },
    decides: [
      "Code finds the setups: crypto breakouts above recent highs while Bitcoin's trend is up, and sharp dips in shares that are still in a long-term uptrend, away from earnings reports.",
      "AI models read the news and argue each news-driven trade in a court. They give odds, never a size.",
      "The risk engine sizes every trade from the account and the stop distance, or says no. Every trade has a stop at the broker and a plan to exit.",
      "Long only and cash only: no borrowing, no short selling.",
    ],
    account: {
      equityUsd,
      tier: TIERS.indexOf(rung) + 1,
      tiers: TIERS.length,
      riskPerTradePct: r.per_trade_risk,
      riskPerTradeUsd: equityUsd === null ? null : Math.round(equityUsd * r.per_trade_risk * 100) / 100,
      maxPositionPct: r.max_position_notional,
      maxPositions: r.max_positions,
      totalRiskPct: r.total_heat,
      cryptoAllowed: cryptoMin === null || equityUsd === null || equityUsd >= cryptoMin,
    },
    breakers: {
      halfAt: b.yellow_drawdown,
      stopAt: b.orange_drawdown,
      lockAt: b.red_drawdown,
      lockDaily: b.red_daily_loss,
      yellowSize: b.multipliers.YELLOW,
    },
    history,
    firstLoss: `Most trades lose a little or win a little. A ${pctS(b.yellow_drawdown)} slide from the account's high makes new trades smaller automatically, a ${pctS(b.orange_drawdown)} slide stops new trades, and a ${pctS(b.red_drawdown)} slide (or a ${pctS(b.red_daily_loss)} day) closes everything and locks.`,
    footnote: history
      ? `Historical simulation on code version ${history.commit}: replays of past prices with fees and slippage charged, not real money and not a promise of future results.`
      : "Replay history isn't available in this build.",
  };
}
