/**
 * Numbers and lists the buyer docs print (`%%TOKEN%%` in landing/docs/*.md), computed from the shipped config so the
 * docs can never disagree with the engine. Unknown tokens fail the docs build (scripts/build-docs.ts).
 */
import { readFileSync } from "node:fs";
import { DOCTRINE, ENGINE_SUMMARY } from "../src/generated/config.ts";

/** ADR-126: the results page's figures, from the same results.json the home page prints (never typed). */
type R = { annual: number; total: number; max_drop: number };
type P = {
  id: string;
  label: string;
  savant_1k: R;
  savant_10k: R | null;
  benchmarks: (R & { label: string })[];
};
function resultVars(): Record<string, string> {
  const res = JSON.parse(readFileSync(new URL("../landing/results.json", import.meta.url), "utf8")) as {
    periods: P[];
  };
  const held = res.periods.find((x) => x.id === "2023-2025");
  const post = res.periods.find((x) => x.id === "2026");
  if (!held || !post) throw new Error("docs: results.json lacks the 2023-2025 or 2026 period");
  const a = (x: number) => `${x < 0 ? "−" : ""}${Math.round(Math.abs(x) * 1000) / 10}%`;
  const btc = held.benchmarks.find((b) => /bitcoin/i.test(b.label));
  return {
    RES_HELD_1K: a(held.savant_1k.annual),
    RES_HELD_10K: held.savant_10k ? a(held.savant_10k.annual) : "n/a",
    RES_HELD_DROP: a(held.savant_1k.max_drop),
    RES_POST_10K_TOTAL: post.savant_10k ? a(post.savant_10k.total) : "n/a",
    RES_POST_1K_TOTAL: a(post.savant_1k.total),
    RES_BTC_HELD: btc ? a(btc.annual) : "n/a",
    RES_BTC_DROP: btc ? a(btc.max_drop) : "n/a",
    VARIANTS: ENGINE_SUMMARY.variants.count.toLocaleString("en-US"),
    DSR: ENGINE_SUMMARY.dsr.value.toFixed(2),
  };
}

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const money = (x: number) => `$${x.toLocaleString("en-US")}`;

export function docsVars(d = DOCTRINE): Record<string, string> {
  const active = d.strategies.filter((s) => s.status === "ACTIVE" && s.accounts.includes("PAPER"));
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
  const rungs = Object.entries(d.rungs)
    .map(([name, r], i) => {
      const range =
        r.equity_max === null
          ? `${money(r.equity_min)} and up`
          : r.equity_min === 0
            ? `under ${money(r.equity_max)}`
            : `${money(r.equity_min)} – ${money(r.equity_max)}`;
      return `| ${i + 1} (${name}) | ${range} | ${pct(r.per_trade_risk)} | ${pct(r.max_position_notional)} | ${r.max_positions} | ${pct(r.total_heat)} |`;
    })
    .join("\n");
  const presets = Object.entries(d.presets ?? {})
    .map(([, p]) => `### ${p.label}\n\n${p.summary}\n\n> **Before you switch:** ${p.warning}`)
    .join("\n\n");
  const b = d.breakers;
  return {
    CRYPTO_COUNT: String(crypto.length),
    CRYPTO_LIST: crypto.map((x) => x.replace("/USD", "")).join(", "),
    STOCK_COUNT: String(stocks.length),
    STOCK_LIST: stocks.join(", "),
    CRYPTO_MIN: money(Math.max(0, ...mins)),
    RUNG_TABLE: `| Size tier | Account | Most one trade can lose | Largest position | Positions at once | All open trades together |\n|---|---|---|---|---|---|\n${rungs}`,
    PROFILES: presets,
    B_YELLOW: pct(b.yellow_drawdown),
    B_ORANGE: pct(b.orange_drawdown),
    B_RED: pct(b.red_drawdown),
    B_RED_DAILY: pct(b.red_daily_loss),
    B_YELLOW_SIZE: pct(b.multipliers.YELLOW),
    // JP-P4.4: the costs every replayed fill pays, from the same fee model the app uses
    FEE_CRYPTO_MAKER: `${(d.fees.crypto_maker * 100).toFixed(2)}%`,
    FEE_CRYPTO_TAKER: `${(d.fees.crypto_taker * 100).toFixed(2)}%`,
    SLIP_CRYPTO_BPS: String(d.fees.paper_slippage_bps.CRYPTO),
    SLIP_EQUITY_BPS: String(d.fees.paper_slippage_bps.EQUITIES),
    ...resultVars(),
  };
}
