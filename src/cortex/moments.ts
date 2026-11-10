import type { DiscordMessage } from "../discord/notifier.ts";
import { COLORS } from "../discord/notifier.ts";

/**
 * The moments that decide whether people stay (ADR-123): the first loss, a quiet stretch, the first breaker trip, the
 * model keys running out, a licence lapsing with positions open, and the first update. Each is a FEED card built only
 * from facts the brain already has (journal, hot state, config), in plain words, shown once. A card carries its
 * hallmark badge and plain subline (docs/HALLMARKS.md) in `app`, which only the cockpit reads (Discord never sees it).
 * Pure: the brain decides when; this file decides what it says.
 */

const usd = (cents: number) => `$${(Math.abs(cents) / 100).toFixed(2)}`;
const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
const held = (h: number) =>
  h < 1
    ? "under an hour"
    : h < 1.5
      ? "about an hour"
      : h < 48
        ? `${Math.round(h)} hours`
        : `${Math.round(h / 24)} days`;

export interface FirstLossFacts {
  account: string;
  symbol: string;
  entry: number;
  exit: number | null;
  qty: number;
  lossCents: number;
  /** what the plan allowed this trade to lose (qty × (entry − first stop) + modelled fees), when known */
  plannedCents: number | null;
  reason: string;
  breaker: string;
  equityCents: number | null;
  heldHours: number | null;
}

const REASON: Record<string, string> = {
  STOP_BROKER: "its stop at the broker closed it",
  STOP_SYNTHETIC: "its stop, checked by Savant every few minutes, closed it",
  TIME_STOP: "it ran out of time: the plan gave it a fixed number of hours to work",
  TARGET: "it reached its target",
  TRAIL: "its trailing stop closed it",
  REVIEW: "a review found the reason for the trade had gone, so Savant closed it",
  FLATTEN: "everything was closed on request",
};

/** Plain words for an exit reason the journal stores in capitals. */
export function exitWhy(reason: string): string {
  const k = Object.keys(REASON).find((x) => reason.toUpperCase().startsWith(x));
  return k ? (REASON[k] as string) : `it closed (${reason.toLowerCase().replace(/_/g, " ")})`;
}

/** The breaker thresholds from the doctrine (never typed into the text). */
export interface BreakerLimits {
  yellow: number;
  orange: number;
  red: number;
  redDaily: number;
  yellowSize: number;
}

function next(band: string, b: BreakerLimits): string {
  if (band === "YELLOW")
    return `The account is now ${pct(b.yellow, 0)} or more below its high, so new trades are ${b.yellowSize === 0.5 ? "half" : pct(b.yellowSize, 0)} size until it recovers. That is automatic.`;
  if (band === "ORANGE")
    return `The account is ${pct(b.orange, 0)} or more below its high, so no new trades open until it recovers. Stops keep working.`;
  if (band === "RED")
    return "The safety breaker tripped: everything is closed and new trades are locked. See the breaker card for what happens next.";
  return "Nothing changes. The next trade is sized by the same rules; one loss doesn't make it bolder or more timid.";
}

export function firstLossCard(f: FirstLossFacts, b: BreakerLimits): DiscordMessage {
  const inPlan = f.plannedCents !== null && f.lossCents <= f.plannedCents * 1.1;
  const share = f.equityCents ? f.lossCents / f.equityCents : null;
  const lines = [
    `**What happened.** Savant bought ${f.symbol} at $${f.entry.toFixed(f.entry < 10 ? 4 : 2)}${f.heldHours !== null ? ` and held it ${held(f.heldHours)}` : ""}. Then ${exitWhy(f.reason)}${f.exit ? ` at $${f.exit.toFixed(f.exit < 10 ? 4 : 2)}` : ""}. It lost ${usd(f.lossCents)}${share !== null ? ` (${pct(share, 2)} of the account)` : ""}.`,
    f.plannedCents !== null
      ? inPlan
        ? `**It was inside the plan.** Before buying, Savant set the most this trade could lose at ${usd(f.plannedCents)}. It lost ${usd(f.lossCents)}.`
        : `**It lost more than planned.** The plan allowed ${usd(f.plannedCents)}; the price jumped past the stop and it lost ${usd(f.lossCents)}. Gaps like this are why each trade risks only a small slice of the account.`
      : "**It was inside the rules.** Every trade is sized so a stopped trade costs a small, fixed slice of the account.",
    "**What the limits did.** The stop was set before the trade opened and never moved down. No model chose the size; the risk engine did.",
    `**What changes next.** ${next(f.breaker, b)}`,
    "Most trades lose a little or win a little. Losses like this one are part of how it works; what matters is that each stays small.",
  ];
  return {
    embeds: [
      {
        title: `Your first losing trade · ${f.account}`,
        color: COLORS.yellow,
        description: lines.join("\n\n"),
        footer: { text: "Shown once. Every trade, win or loss, is in the journal." },
      },
    ],
    app: {
      kind: "first_loss",
      hallmark: "BULWARK",
      subline: "The limits no model can change.",
      open: "engine-card",
      openLabel: "How the engine behaves",
    },
  };
}

export interface QuietFacts {
  account: string;
  days: number;
  seen: number;
  triaged: number;
  deep: number;
  hearings: number;
  setups: number;
  /** plain reason → count, most common first */
  reasons: [string, number][];
  /** what each arena is waiting for, in plain words */
  waiting: string[];
}

export function quietStretchCard(q: QuietFacts): DiscordMessage {
  const watched = [
    `read ${q.seen.toLocaleString("en-US")} headlines`,
    q.triaged ? `had models rate ${q.triaged}` : null,
    q.deep ? `looked closely at ${q.deep}` : null,
    q.hearings ? `held ${q.hearings} court hearing${q.hearings === 1 ? "" : "s"}` : null,
    `checked ${q.setups} trade setup${q.setups === 1 ? "" : "s"} against the risk rules`,
  ].filter(Boolean);
  const why = q.reasons.length
    ? q.reasons
        .slice(0, 4)
        .map(([r, n]) => `• ${r} (${n})`)
        .join("\n")
    : "• No setup met its entry rules, so none reached the risk check.";
  return {
    embeds: [
      {
        title: `${q.days} quiet days · ${q.account}`,
        color: COLORS.cyan,
        description: [
          `**What it watched.** In the last ${q.days} days Savant ${watched.join(", ")}.`,
          `**Why it passed.**\n${why}`,
          `**What it's waiting for.**\n${q.waiting.map((w) => `• ${w}`).join("\n")}`,
          "Not trading is a decision too: cash can't lose money. Savant trades again when a setup passes every rule.",
        ].join("\n\n"),
        footer: { text: "Shown after three days without a new trade, at most every three days." },
      },
    ],
    app: {
      kind: "quiet_stretch",
      hallmark: "RIFFLE",
      subline: "What it watched, why it passed, what it's waiting for.",
    },
  };
}

/** Rejection reason codes as the validator writes them → what a person reads. */
export function plainReason(code: string): string {
  const c = code.toLowerCase();
  if (c.includes("fee") || c.includes("hurdle"))
    return "The expected move was too small to beat fees and spread";
  if (c.includes("spread")) return "The spread between buy and sell prices was too wide";
  if (c.includes("stale")) return "Prices were out of date, so it didn't trade on a guess";
  if (c.includes("heat") || c.includes("total risk"))
    return "Enough money was already at risk in open trades";
  if (c.includes("correlat")) return "It moved too much like a position already held";
  if (c.includes("venue minimum") || c.includes("minimum"))
    return "The smallest order the broker allows was too big for the risk rules";
  if (c.includes("regime") || c.includes("posture")) return "The market's trend didn't support new buys";
  if (c.includes("earnings")) return "An earnings report was due before the trade could finish";
  if (c.includes("max_positions") || c.includes("positions"))
    return "The account already held as many positions as its size allows";
  if (c.includes("cash") || c.includes("settled")) return "Not enough settled cash";
  if (c.includes("breaker") || c.includes("reduce")) return "A safety breaker allows exits only right now";
  if (c.includes("session") || c.includes("market closed")) return "The stock market was closed";
  if (c.includes("conviction") || c.includes("edge") || c.includes("prob"))
    return "The odds weren't good enough after calibration";
  return "Another risk rule said no";
}

function breakerText(band: string, b: BreakerLimits): { what: string; when: string } {
  if (band === "RED")
    return {
      what: `The account fell ${pct(b.red, 0)} from its high, or lost ${pct(b.redDaily, 0)} in one day. Savant closed everything and locked new trades.`,
      when: "A paper account unlocks itself after a cooling-off period once it's flat. A real-money account stays locked until you write what happened and unlock it yourself.",
    };
  if (band === "ORANGE")
    return {
      what: `The account is ${pct(b.orange, 0)} or more below its highest value, so no new trades open. Open trades keep their stops and exits.`,
      when: "New trades resume by themselves once the account recovers. A paper account that stays flat this way starts fresh after a cooling-off period.",
    };
  return {
    what: `The account is ${pct(b.yellow, 0)} or more below its highest value, so new trades are smaller (${pct(b.yellowSize, 0)} of the usual size).`,
    when: "It goes back to full size by itself once the account recovers.",
  };
}

export function firstBreakerCard(
  account: string,
  band: string,
  drawdown: number,
  b: BreakerLimits,
): DiscordMessage {
  const t = breakerText(band, b);
  return {
    embeds: [
      {
        title: `The safety breaker moved for the first time · ${account}`,
        color: band === "RED" ? COLORS.red : band === "ORANGE" ? COLORS.orange : COLORS.yellow,
        description: [
          `**What it means.** ${t.what} (Right now: ${pct(drawdown)} below the high.)`,
          `**What you need to do.** Nothing. This is the breaker doing its job: losing makes Savant smaller, losing more makes it stop.`,
          `**When it clears.** ${t.when}`,
        ].join("\n\n"),
        footer: { text: "Shown the first time. Later changes appear as short alarm lines." },
      },
    ],
    app: { kind: "first_breaker", hallmark: "BULWARK", subline: "The limits no model can change." },
  };
}

export function modelsOutCard(providers: string[]): DiscordMessage {
  return {
    embeds: [
      {
        title: "The free AI model allowance ran out for today",
        color: COLORS.yellow,
        description: [
          `**What happened.** ${providers.length ? `${providers.join(", ")} hit ${providers.length === 1 ? "its" : "their"} daily limit.` : "Every model in your list hit its daily limit."} Free tiers reset every day.`,
          "**What Savant does meanwhile.** It holds new trades until a model is available again, so it never trades with part of its checks missing. Open trades keep their stops and exits; nothing is closed because of this.",
          "**How to avoid it.** Add another free key or a second provider in Settings → AI models. Savant rotates through them.",
        ].join("\n\n"),
        footer: { text: "Shown the first time. Later it's a short line in the FEED." },
      },
    ],
    app: { kind: "models_out", subline: "Stops and exits never depend on a model." },
  };
}

export function licenceLapseCard(account: string, positions: number, reason: string): DiscordMessage {
  return {
    embeds: [
      {
        title: `Your licence needs attention · ${account} has ${positions} open position${positions === 1 ? "" : "s"}`,
        color: COLORS.orange,
        description: [
          `**What happened.** ${reason || "Savant couldn't confirm your licence."}`,
          `**Your open trades are safe.** Each keeps its stop and its exit plan, and Savant keeps managing them. Only new trades wait.`,
          "**How to fix it.** Settings → Licence, or sign in at getsavant.pro/account. If your plan ended, renewing restarts new trades at once.",
        ].join("\n\n"),
        footer: { text: "Shown once per lapse." },
      },
    ],
    app: { kind: "licence_lapse", subline: "Open positions keep their stops." },
  };
}

export function firstUpdateCard(from: string, to: string, notesUrl: string): DiscordMessage {
  return {
    embeds: [
      {
        title: `Savant updated: ${from} → ${to}`,
        color: COLORS.green,
        description: [
          "Your settings, keys, journal and open positions carried over unchanged.",
          `**What changed:** see the release notes at ${notesUrl}.`,
          "If an update changes the risk rules, a real-money account waits for you to accept the new rules before opening trades; paper keeps going.",
        ].join("\n\n"),
        footer: { text: "Updates never install without your click." },
      },
    ],
    app: { kind: "update" },
  };
}
