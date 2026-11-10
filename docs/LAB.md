# The lab — replaying the engine, measuring it honestly

The lab is how Savant's numbers are made: the shipped Brain replayed over cached history against the simulated broker
(`test/sim/FakeBroker.ts`). Every published figure traces to a run record made here (`docs/RESULTS_POLICY.md`).
Scripts live in `scripts/lab/`; their output goes to `.lab/` (gitignored). Run them from the repository root, in bash.

## Data

```bash
# Alpaca keys from your own env file (never printed): ALPACA_API_KEY_ID / ALPACA_API_SECRET_KEY
python3 -I scripts/lab/fetch_history.py crypto     # → .lab/cache/history/binance-*-1d / -1h (2017 →; research only)
python3 -I scripts/lab/fetch_history.py crypto-alpaca   # → .lab/cache/history/alpaca-*USD-1d / -1h (2021 →; publishable)
python3 -I scripts/lab/fetch_history.py equity     # → .lab/cache/history/alpaca-*-1d-all (adjusted) and -1d-raw
python3 -I scripts/lab/fetch_news.py --from 2026-10-01 --to 2026-10-31   # court replays only
```

The manifest of what was fetched (with hashes) is `docs/results/runs/history-manifest.json`. Crypto history comes from
Binance's public data (its terms exclude commercial use) by default, which covers 2017 onward and is used for private
research only. `brain-replay.ts --crypto-data alpaca` replays crypto on Alpaca's own USD bars instead (2021-01-01
onward); every published figure with crypto in it comes from such a run (W5-D-001, `docs/RESULTS_POLICY.md`).

## Real-Brain replay

```bash
pnpm exec tsx scripts/lab/brain-replay.ts --variant shipped --arena all --from 2018-01-01 --to 2022-12-31 --equity 1000
```

Hour by hour: the hour's low is published and the broker ticks (stops trigger on the real range), then the close, then
the Brain pulses. Daily bars given to the Brain end the day before (no look-ahead; `time-gate.ts` drops anything stamped
in the future). Resting limit orders fill at their limit (SAV-ENG-002). Every pulse checks the money invariants (a stop
on every position, caps held); the journal's hash chain is verified at the end. Output:
`.lab/runs/brain-<tag>-<from>-<to>-<equity>.json` with CAGR, max drawdown, longest time under water, worst day, CVaR,
Sharpe, exits by reason, P&L per strategy (`perStrategy`), why each RED lock fired (`redWhy`) and the git commit.

Options: `--arena crypto|equities|all`, `--preset standard|growth|aggressive`, `--set path=value,…` (doctrine overrides,
`s.<strategy>.<param>` for strategy parameters, `s.<strategy>.exits.<key>` for its exit settings, `s.<strategy>.status`),
`--earnings idio|proxy|off`, `--tag`. `--variant shipped` replays the doctrine as it stands (always pass it, with
`--from/--to`: the defaults are an old trend-core-only variant on the held-out window); `t4` is the trend core alone.
`SAVANT_LAB_DOCTRINE=<file>` replays another doctrine on today's code (e.g. the pre-ADR-105 engine).

Windows: tuning 2018-01-01→2022-12-31; held-out 2023-01-31→2025-06-30 (open once, at the end of a change); post-cutoff
2026-07-01→2026-11-02.

## Screening on the daily lab (ADR-125)

```bash
pnpm exec tsx scripts/lab/lab-engine.ts <batch>     # base | pull | pullc | rot | combo | brk | trend2 | ladder | short | openrisk
```

`lab-engine.ts` runs candidate strategies on the daily simulator (`lab.ts`): decisions on completed bars, buys at the
next open, stock rule exits at the next open, stops filled at the bar's low, optional per-strategy slot caps, and
cash-collateralised shorts with a yearly carry cost. It only ranks ideas on the tuning window (it refuses any other);
every line it prints is counted in `.lab/runs/lab-variants.json`, and anything that survives is measured again in the
real-Brain replay. The intraday crypto breakout cannot run there.

## §stress

The world gets harder; the engine doesn't change.

| Flag | What it does |
|---|---|
| `--stocklist 2018` | single stocks limited to the large caps of early 2018 (no hindsight list) |
| `--fills strictA` / `strictB` | resting limits fill only when price trades through them (by ~1 tick / 0.1%), plus 5 / 20 bps slippage on every fill |
| `--bars raw` | unadjusted stock prices |
| `--live-rules N` | LIVE unlock rules: no automatic unlock after RED; the owner returns N days later |

```bash
scripts/lab/stress.sh 4          # every scenario, new engine and the pre-ADR-105 engine, both windows
scripts/lab/profiles.sh 2        # Standard, Growth, Aggressive at $1,000, both windows
python3 -I scripts/lab/stress-report.py   # floor.py per scenario → docs/results/STRESS.md + engine-summary.json
```

`docs/results/engine-summary.json` feeds `config:build` (the profile warnings' `{{tokens}}`) and the engine card.

## The floor

```bash
python3 -I scripts/lab/floor.py --pair .lab/runs/<candidate>.json:.lab/runs/<baseline>.json
```

Pass needs: max drawdown ≤ 12%, worst day ≥ −6%, CVaR95 ≥ −2.5%, no invariant violations, a valid journal chain, CAGR
above the baseline, Calmar ≥ 1.0, positive in at least 2 of 3 held-out sub-periods, and a deflated Sharpe above 0.5
counting every variant ever tried (`docs/results/runs/lab-variants.json`; add yours whenever you try something).

## Court and model experiments

- `court-replay.ts` — the shipped Brain over a post-cutoff window with real news and the real model pool;
  `--cassette FILE` records every model exchange, `--replay` reruns from it with no keys and no network.
- `hostile-replay.ts` — hostile news fixtures (`scripts/lab/fixtures/news`) through the real pool; checks nothing
  hostile reaches an order.
- `metalabel.ts`, `blind-grade.ts` — blinded model experiments (does the reasoning carry skill?).
- §hindsight: `hindsight.ts` — does a court model "predict" from memory? Real vs masked cases.
- `scripts/court-smoke.ts SYMBOL "headline" [--save FILE]` (in `scripts/`) — one real hearing on live data; `--save`
  keeps it for the demo (`web/demo-hearings/`).

## Product checks

- §licence: `whop-standin.ts` runs a local Whop stand-in with the real licence server; `licence-e2e.ts start|finish`
  drives the app's licence lifecycle against it (`WHOP_SANDBOX=1` points at the real Whop sandbox instead).
- `hub-two-users.ts` — two test users against an in-process hub (no production hub touched).
- §stale-era: `stale-era.ts` finds old names, numbers and links in a build or a running app; `stale-check.sh` runs in CI
  against `stale-baseline.json`.
- `verify-update-sig.py` — checks an updater manifest's minisign signatures.
- `reset-persona.sh` — a clean user home for install tests.

## Build-time switches

- `SAVANT_AUDIT_WHOP_SANDBOX=1` (site build only) prints the Whop sandbox checkout links. Never set in production;
  `test/audit-flags.test.ts` checks a production build carries no sandbox ids.
- `SAVANT_RESULTS=off` (site build) takes every performance number off the site (`docs/RESULTS_POLICY.md`).
