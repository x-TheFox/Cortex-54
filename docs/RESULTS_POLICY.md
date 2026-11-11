# Results policy — performance numbers in public

**Status: on.** The operator approved the simulated results table and the method page for the public site on
2026-11-09 (LEGAL_STRATEGY §5.1, ADR-121). Counsel review of the UK financial-promotion question and adviser status is
still recommended; the operator accepted that risk.

## The switch

One build switch controls every public performance number:

```bash
pnpm landing:build                        # default: the results exhibit, /docs/results/ and /results.json ship
SAVANT_RESULTS=off pnpm landing:build     # takes every performance number off the site
pnpm deploy:site                          # builds (default on) and deploys getsavant.pro
```

What it controls:

- the "Exhibit C · the replays" block in `landing/index.html` (between the `results:start` / `results:end` markers),
- the method page `landing/docs/results.md` → `/docs/results/`,
- `/results.json` (the machine-readable copy of `landing/results.json`).

`test/landing.test.ts` proves that with the switch off no result token and no "% a year" figure remains in the page.
To take results down fast: `SAVANT_RESULTS=off pnpm deploy:site`.

## Where numbers come from

1. A run record from the replay harness (`docs/LAB.md`), committed under `docs/results/runs/` with the git commit it
   ran on.
2. `scripts/build-results.py` reads those records and writes `landing/results.json`, with each record's SHA-256.
3. The site prints figures only through build tokens from `results.json`. Nobody types a performance number.
4. Every number sits next to its worst drop, buy-and-hold beside both, and the hypothetical-performance disclosure
   underneath. The method page also shows the stress results (`docs/results/STRESS.md`): the 2018 stock list, strict
   fills, unadjusted bars and LIVE unlock rules, so the best case never stands alone.

## Keeping it true

Rerun `scripts/lab/stress.sh` and the headline replays, then `python3 scripts/build-results.py`, whenever the engine's
defaults change (any ADR touching doctrine, sizing, strategies or breakers). `test/landing.test.ts` fails if a figure's
run record hash doesn't match.

**Data licence (W5-D-001).** Binance's public data excludes commercial use, so it never feeds a published number.
Published runs with crypto replay Alpaca's own USD bars (`--crypto-data alpaca`, available from 2021-01-01), and
`scripts/build-results.py` refuses any other run; the Bitcoin benchmark uses Alpaca bars too. A 2018–2022 figure can
therefore be published for stocks only. Binance data stays in private research (tuning on 2018–2022). Whether
Alpaca's market-data terms allow showing figures derived from its bars on a sales page is on the lawyer list
(LEGAL_STRATEGY).
