# Engine stress results

Measured on commit `6cda7fdac4e1` (2026-11-11) with `scripts/lab/stress.sh`, checked by
`scripts/lab/floor.py` against the previous engine (doctrine at `5072edd`) under the same stress. Nothing was
tuned. Variants ever tried: **800**. Deflated Sharpe of the shipped profile on the held-out window, counting
all of them: **0.243** (annualised Sharpe 0.67).

**11 of 24 stress runs fail the floor.**

Most painful first (by worst drop). Simulated, not live trading.

| Scenario | Period | Start | CAGR | Worst drop | Longest under water | Worst day | Sharpe | Trades | Old engine CAGR / drop | Floor |
|---|---|---|---|---|---|---|---|---|---|---|
| All of the above at once (2018 list, raw prices, strict fills B, owner back in 7 days) | 2023-2025 | $1,000 | +5.2% | −12.6% | 284 days | −2.8% | 0.55 | 188 | -2.2% / −5.4% | FAIL (max drawdown <= 12%; Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| LIVE rules: no self-unlock after RED, owner back in 3 days | 2023-2025 | $1,000 | +6.4% | −11.8% | 267 days | −3.2% | 0.65 | 194 | +3.0% / −3.0% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| Strict fills A: limits fill only through the price, +5 bps slippage | 2023-2025 | $1,000 | +6.4% | −11.5% | 263 days | −2.8% | 0.65 | 196 | +1.8% / −3.2% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| As shipped (today's stock list, standard fills) | 2023-2025 | $1,000 | +6.7% | −11.3% | 263 days | −3.2% | 0.67 | 195 | +3.0% / −3.0% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| Stock list fixed in 2018 (no hindsight) | 2023-2025 | $1,000 | +6.7% | −11.3% | 263 days | −3.2% | 0.67 | 195 | +3.0% / −3.0% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| Unadjusted stock prices | 2023-2025 | $1,000 | +6.7% | −11.3% | 263 days | −3.2% | 0.67 | 195 | +2.9% / −3.0% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| Strict fills B: through by 0.1%, +20 bps slippage | 2023-2025 | $1,000 | +6.3% | −11.0% | 284 days | −2.8% | 0.64 | 191 | -2.2% / −5.5% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| LIVE rules: no self-unlock after RED, owner back in 7 days | 2023-2025 | $1,000 | +5.9% | −10.9% | 263 days | −3.2% | 0.62 | 192 | +3.0% / −3.0% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| All of the above at once (2018 list, raw prices, strict fills B, owner back in 7 days) | 2023-2025 | $10,000 | +6.0% | −10.7% | 262 days | −3.4% | 0.67 | 215 | -2.8% / −6.7% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| As shipped (today's stock list, standard fills) | 2023-2025 | $10,000 | +8.0% | −10.1% | 264 days | −3.1% | 0.89 | 227 | +1.3% / −3.5% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| Stock list fixed in 2018 (no hindsight) | 2023-2025 | $10,000 | +8.0% | −10.1% | 264 days | −3.1% | 0.89 | 227 | +1.3% / −3.5% | FAIL (Calmar >= 1.0; deflated Sharpe > 0.5 (800 trials)) |
| Strict fills B: through by 0.1%, +20 bps slippage | 2018-2022 | $1,000 | +11.7% | −6.8% | 480 days | −5.2% | 1.26 | 180 | -0.9% / −9.2% | PASS |
| As shipped (today's stock list, standard fills) | 2018-2022 | $1,000 | +11.8% | −6.7% | 480 days | −4.8% | 1.39 | 181 | +1.5% / −5.9% | PASS |
| Stock list fixed in 2018 (no hindsight) | 2018-2022 | $1,000 | +11.8% | −6.7% | 480 days | −4.8% | 1.39 | 181 | +1.5% / −5.9% | PASS |
| LIVE rules: no self-unlock after RED, owner back in 3 days | 2018-2022 | $1,000 | +11.8% | −6.7% | 480 days | −4.8% | 1.39 | 181 | +1.3% / −5.9% | PASS |
| LIVE rules: no self-unlock after RED, owner back in 7 days | 2018-2022 | $1,000 | +11.8% | −6.7% | 480 days | −4.8% | 1.39 | 181 | +0.8% / −5.9% | PASS |
| Unadjusted stock prices | 2018-2022 | $1,000 | +11.8% | −6.7% | 480 days | −4.8% | 1.39 | 181 | +1.4% / −5.9% | PASS |
| All of the above at once (2018 list, raw prices, strict fills B, owner back in 7 days) | 2018-2022 | $1,000 | +11.2% | −6.6% | 480 days | −5.3% | 1.22 | 169 | -1.6% / −9.4% | PASS |
| All of the above at once (2018 list, raw prices, strict fills B, owner back in 7 days) | 2018-2022 | $10,000 | +10.2% | −6.6% | 480 days | −5.4% | 1.23 | 201 | -0.1% / −6.0% | PASS |
| Strict fills A: limits fill only through the price, +5 bps slippage | 2018-2022 | $1,000 | +11.3% | −6.0% | 480 days | −3.2% | 1.33 | 181 | +1.2% / −6.0% | PASS |
| As shipped (today's stock list, standard fills) | 2018-2022 | $10,000 | +9.6% | −6.0% | 480 days | −4.4% | 1.25 | 204 | +1.6% / −4.5% | PASS |
| Stock list fixed in 2018 (no hindsight) | 2018-2022 | $10,000 | +9.6% | −6.0% | 480 days | −4.4% | 1.25 | 204 | +1.6% / −4.5% | PASS |
| As shipped (today's stock list, standard fills) | 2026 | $1,000 | +17.4% | −5.4% | 37 days | −1.8% | 1.14 | 20 | +7.4% / −2.0% | PASS |
| As shipped (today's stock list, standard fills) | 2026 | $10,000 | +11.2% | −4.6% | 28 days | −1.7% | 0.89 | 24 | +9.4% / −1.5% | PASS |

## Risk profiles (as shipped, $1,000)

| Profile | Period | CAGR | Worst drop | Longest under water | Worst day | RED locks a year | Trades |
|---|---|---|---|---|---|---|---|
| growth | 2018-2022 | +20.7% | −10.5% | 480 days | −7.1% | 0.8 | 186 |
| growth | 2023-2025 | +4.6% | −17.3% | 482 days | −6.1% | 0.8 | 192 |
| growth | 2026 | +33.5% | −6.7% | 27 days | −2.6% | 0.0 | 17 |
| standard | 2018-2022 | +11.8% | −6.7% | 480 days | −4.8% | 0.0 | 181 |
| standard | 2023-2025 | +6.7% | −11.3% | 263 days | −3.2% | 0.0 | 195 |
| standard | 2026 | +17.4% | −5.4% | 37 days | −1.8% | 0.0 | 20 |

Every row's run record is in `docs/results/runs/` with its SHA-256 in `engine-summary.json`.
