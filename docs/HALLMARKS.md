# Hallmarks — the names of Savant's parts (ADR-120)

Savant is the product. Inside it, each core mechanism has a short proper name, so people can point at it and remember it.
A hallmark is a **badge**, never an explanation: on its first appearance on any screen or page it is always paired with
a plain-English subline, and every number, warning and rule underneath stays in plain words (ADR-104, `landing/CLAUDE.md`).

Coined names are working marks. None is registered; the lawyer clears them (`docs/TRADEMARK_DOCKET.md`). Don't use ® anywhere.
™ may follow a mark on its first prominent use on the site, never in the app's running text.

## The parent identity

**Corvane Labs** — the studio identity behind Savant.

- **What it is:** a brand identity, not a company. The terms keep naming the operator as the seller until a legal
  entity exists (an operator step; nothing here invents a registration number or an address).
- **Mission:** build trading software that tells you the truth about itself — every decision on a record, every limit
  written down, no promise it can't keep.
- **Voice:** plain, exact, a little dry. Short sentences. Say what happened and what it means for your money. Never hype,
  never urgency, never "AI magic". Numbers come from the code or a run record, never from a keyboard.
- **Type and colour:** inherits the site's record-on-paper system (Newsreader display, IBM Plex Sans text, IBM Plex
  Mono labels; paper `#efebe3`, ink `#15130f`). Hallmarks are set in the label face (Plex Mono, uppercase, tracked
  +0.08em) as badges, or in Newsreader as a heading; never in a logo lockup of their own.
- **Copyright line:** `© 2026 Corvane Labs. Savant is made by Corvane Labs.` (update the year each January; the
  legal pages still name the seller.)

## The hallmarks

| Hallmark | What it names (code) | Plain subline (first sight) |
|---|---|---|
| **Keel** | the execution and sizing engine: `PositionSizer`, `PreTradeValidator`, fees, order routing in `Brain` | The engine that sizes every trade and places it. |
| **Wake** | the replay simulator and lab harness (`scripts/lab/`, `test/sim/`) | Replays past markets through the same engine. |
| **Riffle** | the cognitive funnel, Tiers 0–2 (`src/clef/`, Tier 0 reflex) | Sorts the news and prices worth thinking about from the rest. |
| **Assize** | the court: bull, bear, rebuttal, panel, synthesis (`src/court/`) | Where AI models argue a trade before it can be placed. |
| **Writ** | the court's verdict record: the `DecisionContract` a hearing produces | The signed record of what the court decided and why. |
| **Ironbook** | the hash-chained, append-only journal plus the hot/cold state schema (`src/journal/`, `hot-schema.ts`, `migrations/`) | A tamper-evident record of everything the robot did. |
| **Bulwark** | the constitution, hard caps, breaker ladder and kill switch (`config/constitution.json`, `CircuitBreakerLadder`) | The limits no model can change. |
| **Scarline** | scar-tissue rules (`config/scar-tissue.yaml`) | Rules learned from past losses. They can only tighten. |
| **Vigil** | the independent sentinel worker (`workers/sentinel/`) | A separate watchdog that can close everything on its own. |
| **Ascender** | the size tiers R1–R4 and their promotion gate (`src/risk/rungs.ts`, ADR-119) | Trade size moves up one step at a time, and only when you approve. |
| **Whetstone** | the Governor's weekly review: calibration, report card, proposals (`research/cortex_research/governor/`) | The weekly review that checks how well the scores matched what happened. |

"Cortex" stays as the internal name of the trading agent in code and engineering docs. It is not shown to buyers as a
brand (heavy prior rights in software; see the docket). Customer surfaces say "Savant" or the hallmark.

The court's roles stay plain nouns, not marks: the **advocate** (bull), the **contrarian** (bear), the **panel**, and the
**arbiter** (the synthesis model that rules).

## Where they appear (restraint)

Use a hallmark as the header of these surfaces only, each with its subline on first sight:

| Surface | Hallmark header |
|---|---|
| Engine card (end of onboarding, first stop-out) | KEEL — The engine that sizes every trade and places it. |
| Court transcript (app, demo) | ASSIZE — Where AI models argue a trade before it can be placed. Verdict line: WRIT |
| Quiet-stretch view | RIFFLE — What it watched, why it passed, what it's waiting for. |
| First-loss card | BULWARK — The limits no model can change. |
| Size tiers (Settings, promotion box) | ASCENDER |
| Journal/record (chain head, Settings → Record) | IRONBOOK |
| Sentinel status (health page) | VIGIL |
| Landing page sections (Hearing, Constitution, Graduation, Record) | the matching hallmark as an eyebrow above the existing heading |
| CLI | `savant doctor` section titles; nothing renamed in commands |

Everywhere else (FEED lines, alerts, settings labels, errors) keep the plain words. A buyer must never need the
hallmark to understand a message.

## Grammar rules (so the marks don't become generic)

1. A hallmark is a proper adjective or a proper noun naming one thing: "the Keel engine", "the Assize", "an Assize
   hearing", "Ironbook record". Capitalised every time (badges may be all caps).
2. Never a verb ("we Assize it"), never a plural ("two Keels"), never a possessive on the mark itself ("Keel's" → "the
   Keel engine's"), never lower case, never merged with another word.
3. Follow it with the generic noun at least once per page: Keel engine, Assize court, Ironbook journal, Bulwark limits,
   Vigil watchdog, Ascender tiers, Riffle filter, Whetstone review, Wake replays, Writ record, Scarline rules.
4. Don't translate or abbreviate them. Don't put them in URLs, file names shown to buyers, or command names.
5. "Savant" follows the same rules; "Corvane Labs" is always the full two words.
