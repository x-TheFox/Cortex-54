# Free-Tier Budget

Operating cost target: **$0.00/month.** All limits verified 2026-10-22 unless marked (3p) = third-party
source. Daily limits reset 00:00 UTC. Cloudflare free limits **hard-fail** when exceeded, so `FreeTierBudget`
puts the system in `REDUCE_ONLY` at 90% of any limit (constitution untouchable #6) and in `THRIFT` at 70%.

## Cloudflare

| Resource | Free limit | Planned use/day | Thrift (70%) | Hard stop (90%) | Notes |
|---|---|---|---|---|---|
| Worker requests | 100,000 | ~3,000 | 70,000 | 90,000 | Discord, ingest, health, cron; static assets are free |
| Worker CPU / HTTP or cron invocation | 10 ms | routing only | — | — | heavy work lives in the DO |
| Subrequests / invocation | 50 (1,000 to CF services) | ~14 per pulse | — | 45 | enforced per pulse |
| Cron triggers / account | 5 | 2 (`cortex` */5, `sentinel` */1) | — | — | 3 spare; GitHub `watchdog.yml` every 30 min as backup |
| DO requests | 100,000 | ~5,000 | 70,000 | 90,000 | alarms 1,440 max per brain (PRIMARY + LAB, ADR-045) + RPC + WS/20 |
| DO duration | 13,000 GB-s | ~800–1,600 | 9,100 | 11,700 | **no always-on outbound sockets** (would be 10,800); LAB adds a second, AI-free pulse |
| DO SQLite rows written | 100,000 | ~30,000 | 70,000 | 90,000 | batch writes; no per-tick churn; LAB roughly doubles it |
| DO SQLite rows read | 5,000,000 | ~200,000 | — | 4,500,000 | |
| DO storage | 5 GB total | <50 MB | — | — | hot state only |
| D1 rows written | 100,000 (3p for exact figure) | ~5,000 | 70,000 | 90,000 | journal + logs |
| D1 rows read | 5,000,000 (3p) | ~100,000 | — | 4,500,000 | Governor reads weekly |
| D1 storage | 500 MB/DB, 5 GB total | grows ~1–3 MB/day | — | 450 MB/DB | monthly roll-up job if needed |
| Workflows | 100k exec/day shared; 100 concurrent; 10 ms CPU/step | ≤20 sprints | — | — | I/O-only steps |
| Workers AI | **10,000 neurons** | see below | 7,000 | 9,000 | hard fail when exhausted |
| Workers KV (`FLAGS`) | 100k reads, 1k writes/day | ~1,440 reads, ~0 writes | — | — | kill flag (ADR-015) |
| Bundle size | 3 MB compressed (Workflows doc) | 152 KB gzip (Phase 1) | — | — | no satori/resvg/Agents SDK |

### Workers AI neuron allocation (per UTC day)

| Use | Model | Rate (neurons / 1M input tok) | Allocation | ≈ Capacity |
|---|---|---|---|---|
| Tier 1 triage | clef-flash | 3,455 | 3,000 | one item per call ≈ 350 tokens ≈ 1.2 neurons → ~2,500 items/day (ADR-027) |
| Tier 2 structure + court synth | clef | 21,818 | 4,000 | ≈ 1.2–1.5k tokens ≈ 25–30 neurons per call → ~130 calls/day; caps 40 tier-2 + 12 synth |
| Tier 3 fallback | gpt-oss-120b | 31,818 in / 68,182 out | 1,500 | ~9 calls at 3k in / 1k out |
| Catalyst facts (ADR-043) | clairic | 9,091 ($0.10/M) | 500 | ≈ 650 tokens ≈ 6 neurons per promoted catalyst, cached per candidate; capped at 60/day |
| Reserve | — | — | 1,000 | exits/postmortems never starve |

The meter estimates neurons from token counts *before* the call (chars/3.5 heuristic, then corrected with
`usage` from the response when provided). If an allocation is exhausted, that tier pauses until reset; Tier
0 and exits keep running.

## GitHub Actions

**Since ADR-124 the repository is private and nothing runs on a GitHub schedule**: the research, governor, watchdog and
canary workflows run only by hand, and the operator's cloud brain doesn't dispatch them (`BATCH_DISPATCH=off`).
Customers' apps run research on their own computers (ADR-065). What still uses minutes: PR CI (Linux only) and the
release workflow (macOS, Windows and Linux builds plus the Windows smoke job), counted against the private-repo
allowance with macOS and Windows minutes multiplied. The measured cost of one release is recorded in STATUS.md with
each release; if a month's releases don't fit, the macOS jobs move to a self-hosted runner on the operator's Mac.

| Resource | Limit | Use |
|---|---|---|
| Minutes (private repo, GitHub Free) | a monthly allowance; macOS ×10, Windows ×2 | PR CI ~3 min/push (Linux); one release ≈ 3 platform builds + the Windows smoke job; research/governor/canary only when run by hand |
| Schedule granularity | ≥5 min, UTC, may delay 15–30 min or skip | batch jobs carry `produced_at`; brain checks staleness |
| Inactivity | schedules auto-disable after 60 days of no repo activity | Governor PRs + a monthly keepalive commit; brain alarms on stale batch |
| Secrets | free | `CLOUDFLARE_API_TOKEN`, `INGEST_HMAC_SECRET`, `DISCORD_WEBHOOK_GOVERNOR`, data API keys |

The Governor reads the journal through `/governor/export` (≤200 rows per signed request): ~10–40 Worker
requests and a few thousand D1 rows read per daily run, well inside 100k requests / 5M rows per day. Alpaca bars:
one request per graded symbol per run (free data plan, 200/min). The options lab uses ~6 data requests per
underlying (≤9 underlyings) plus one snapshot request per 100 open legs, twice per weekday: ~120 requests/day,
spread over a minute, under the 200/min cap.

The web terminal (ADR-034) serves its page as static assets (free, uncounted). While a Command Deck tab is open
and visible it polls `/api/state` every 15 s: 240 Worker + 240 DO requests per hour, nothing when closed.

The batch dispatcher (ADR-032) adds ~35 GitHub API calls/day from the brain (one subrequest each, inside the pulse's
existing budget). GitHub allows 5,000 requests/hour per token.

Kronos (ADR-041) adds one ingest every 4 h (one Worker + one DO request, one KV row write) and no Workers AI neurons:
the model runs on the GitHub runner. Weights (~100 MB) are cached between runs with `actions/cache`.

The research desk (ADR-051) adds per dossier: one GitHub dispatch, one ingest (one Worker + one DO request, a few DO
rows), one Discord post, and ≈ 15–30 LLM calls / 100–300K tokens on the free chain (NIM first). Web reads are keyless
(DuckDuckGo, Google/Bing News RSS, Wikipedia, Jina reader at ≤ 20 req/min) plus a few Alpaca data calls on the LAB key.
At 16/day: ≤ ~500 NIM calls/day (40 RPM cap, no daily cap seen); Groq only takes prompts ≤ 6K tokens (8K TPM).

If the repo ever goes private: 2,000 min/month free would no longer cover this (~3,100 min/month projected with Kronos);
cut Kronos to every 8 h first.

## LLM providers (Tier 3) — all $0, all volatile (3p)

| Provider | Free limits | Role | Notes |
|---|---|---|---|
| Google Gemini (AI Studio) | console-only limits | Bull (primary) | free-tier prompts may be used for training → send market data only |
| Groq | ~30 RPM, 1K RPD, 200K TPD per model | Bear (primary, gpt-oss-120b) | different family from Gemini |
| NVIDIA NIM | ~40 RPM | Bear fallback (nemotron); research desk primary (nemotron-3-ultra) | requires NVIDIA Developer Program (free) |
| OpenRouter `:free` | 20 RPM, 50 RPD | research desk fallback (nemotron-3-ultra:free) | free hosts may log prompts |
| Mistral | ~$10/month credits | optional fallback | opt out of training |
| Workers AI gpt-oss-120b | neurons | emergency fallback | same family as Groq gpt-oss → only valid as bull fallback |

Court quota: doctrine caps Tier 3 sprints at 12/day. ADR-044 makes a hearing ~6 LLM calls (bull, bear, rebuttal,
3 panel seats; more on retries) → ≤ ~100 calls/day, still far below every provider's RPD. A live hearing took ~48 s of
wall time (≈ 6 GB-s of DO duration; ≤ 75 GB-s/day at 12 hearings).
Cross-family rule is enforced by `doctrine.llm_routing.families`; if no different-family bear is
available, the sprint is **rejected**, not run single-family.

## Market data

| Source | Limit | Use |
|---|---|---|
| Alpaca data (free) | 200 req/min; IEX only; options indicative; no last-15-min historical bars | quotes, bars, news, crypto |
| SEC EDGAR | 10 req/s, contact User-Agent | 8-K, Form 4 (batch) |
| CFTC COT (Socrata) | generous | weekly batch |
| CoinGecko Demo | ~10k credits/month (3p) | crypto breadth (4-hourly batch ≈ 6×30 days ≈ 180 calls × few) |
| OKX / Hyperliquid / Coinbase / Kraken / Deribit public | per-exchange public limits | funding, OI, IV |
| FRED | free key (stored) | macro series, VIX close |
| FMP | free key: 250 calls/day | equity job ~30–60 calls × 2/weekday ≈ 120 |
| OKX public | generous | 3 calls per crypto run |
| GDELT | free, ≤1 req / 5 s | Phase 3 |
| Alpaca news | free plan | 1 call per pulse (≤288/day) |
| Polymarket Gamma | public | macro odds (read-only, later phase) |
| QuickChart | public endpoint, rate-limited | Discord chart images |

## What a "budget breach" does

| Level | Trigger | Behavior |
|---|---|---|
| NORMAL | all < 70% | full funnel |
| THRIFT | any ≥ 70% | pulse 120 s when flat; Tier 1 batch size up; Tier 3 paused; HUD every 30 s |
| REDUCE_ONLY | any ≥ 90%, or any limit error observed | no new entries; exits + stops only; Discord alarm |
| BLACKOUT | DO itself erroring | sentinel takes over (broker stops already in place) |

### LAB brain (ADR-045)

A second Durable Object (`LabCortexDO`) pulses on the same cadence with no Workers AI, LLM or dispatch calls: each
pulse is Alpaca REST (LAB keys, their own 200/min data budget) plus hot-SQLite writes, and its journal goes to the
separate D1 `cortex-lab` (its own 500 MB; the D1 daily row limits are account-wide, so its writes count with
PRIMARY's). Measured cost is about the same as the PRIMARY brain without the funnel: it roughly doubles DO requests,
duration and rows written, all still under a third of the free allowance.


## Ideas round additions (ADR-057 … ADR-070, 2026-10-26)

| Feature | Extra use per day | Inside which limit |
|---|---|---|
| Whole-wire news intake (058) | same 1–2 Alpaca news calls per pulse; prefilter is code; ≤ 150 extra Tier 1 items ≈ 180 clef-flash neurons | Tier 1 allocation 3,000 |
| Scout screens (058) | ≤ 12 × 3 data calls | Alpaca 200/min |
| Lateness meter (060) | 1 hourly-bars call per Tier 2 / court evidence build (≤ 52) | Alpaca 200/min; ≤ 1 subrequest per evidence |
| Re-underwriting (059) | ≤ 20 Clef 27B calls ≈ 500–600 neurons | Tier 2 allocation 4,000 (shared with Tier 2 + judge) |
| Watch dossiers (059) | ≤ 1 per held position per day | research `max_per_day` 16 (shared) |
| Sanity vetoes (067) | Coinbase ticker ≤ 1/min per symbol, Nasdaq halts ≤ 1 / 5 min, only on entry attempts | subrequests per pulse |
| Earnings calendar, whole market (058) | ≤ 5,000 rows deleted + written twice per weekday (≈ 10–20K row writes) | DO rows written 100K |
| Universe / position_watch / resting / hub_outbox tables | a few hundred row writes | DO rows written |
| App feed inbox (071): one row per card the brain posts, pruned to 3,000 rows / 30 days | ~100–300 row writes/day | DO rows written |
| Model pool round robin (072): spreads the same court calls across more providers; no extra calls | 0 | — |
| Hub sync (068, off by default) | 1 POST + 1 GET per followed agent every 30 min | subrequests; Worker requests on the hub |
| Book review (061) | weekly: 2 bars calls | — |
| ntfy pushes (062, off by default) | 1 subrequest per alarm/fill/ruling | subrequests per pulse |
| Research desk deep ring (057) | GitHub minutes: fast ~15 min + deep ≤ 2 h per dossier | free on a public repo; **billed on a private repo** — use `RUNNER_MODE=queue` (065) |
| Chronos-2 companion (069) | +~2 min CPU per Kronos run (model load) | GitHub minutes (same caveat) |
| Drift canary (070) | 1 weekly run, ~6 model calls | provider RPD (well under caps) |

Local mode (064) has no Cloudflare limits: the same meter runs but nothing hard-fails; free LLM provider caps still
apply to the free chains.
