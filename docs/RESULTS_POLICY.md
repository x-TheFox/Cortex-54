# Results policy — performance numbers in public

**Default: off.** No return, drawdown, Sharpe or win-rate figure appears on getsavant.pro until counsel has answered
LEGAL_STRATEGY §5 (hypothetical-performance rules for marketing software that trades). The operator decided this on
2026-11-09; ADR-121 records the switch.

## The switch

One build switch controls every public performance number:

```bash
pnpm landing:build                       # off (default): no results exhibit, no /docs/results/, no /results.json
SAVANT_RESULTS=on pnpm landing:build     # on: the exhibit, the method page and results.json ship
pnpm deploy:site                         # always builds with the switch off
```

What it controls:

- the "Exhibit C · the replays" block in `landing/index.html` (between the `results:start` / `results:end` markers),
- the method page `landing/docs/results.md` → `/docs/results/`,
- `/results.json` (the machine-readable copy of `landing/results.json`).

`test/landing.test.ts` proves that with the switch off no result token and no "% a year" figure remains in the page.

## Where numbers come from (always, switch on or off)

1. A run record from the replay harness (`docs/LAB.md`), committed under `docs/results/runs/` with the git commit it
   ran on.
2. `scripts/build-results.py` reads those records and writes `landing/results.json`, with each record's SHA-256.
3. The site prints figures only through build tokens from `results.json`. Nobody types a performance number.
4. Every number shown sits next to its worst drop, buy-and-hold beside both, and the hypothetical-performance
   disclosure underneath.

## Before turning it on

All of these, on the commit that will be deployed:

1. Counsel has answered LEGAL_STRATEGY §5 in writing, including whether simulated results may be shown at all to
   EU/UK consumers, and the exact disclosure wording.
2. The engine stress results (`docs/results/STRESS.md`) are rerun on that commit and `floor.py` passes.
3. `landing/results.json` is rebuilt from run records on that commit (`python3 scripts/build-results.py`), and the
   method page's figures match it (the page states the stress results, not only the best case: 2018 stock list,
   strict fills, unadjusted bars, LIVE rules after a RED lock).
4. The variant count and deflated Sharpe on the method page use the reconciled count in `STRESS.md`.
5. Data licences allow it: crypto history from Binance Vision is CC BY-NC-SA (no commercial use). Numbers built on it
   must be regenerated from a source that allows commercial use (Alpaca, or a licensed dataset) or left off.

Then build with `SAVANT_RESULTS=on`, check the page, and deploy with `wrangler deploy -c workers/site/wrangler.jsonc`.
To turn it off again, run `pnpm deploy:site`.
