---
title: How to read the results
---
# How to read the results

The results table on the home page is **simulated**. Nobody's money traded in it. This page lists every assumption
behind it, so you can judge it yourself.

## What was simulated
- **The engine as it ships:** the same code, settings and risk limits as the app, on the **Standard** risk profile,
  trading crypto and US stocks in one cash account (no margin, no shorting, no leverage).
- **Start:** a simulated account of $1,000. Results at $10,000 were similar (2018–2022: about 20% a year; Feb 2023 – Jun
  2025: about 35% a year).
- **Prices:** hourly crypto prices and daily US stock prices (adjusted for splits and dividends), replayed hour by hour.
  For stocks, each trading day is replayed as open → low or high → close, so stop orders trigger on the day's real range.
- **Costs:** charged on every fill. Crypto pays Alpaca's fee (%%FEE_CRYPTO_MAKER%% for a resting order, %%FEE_CRYPTO_TAKER%%
  when it takes the price) plus %%SLIP_CRYPTO_BPS%% basis points of slippage; stocks pay no commission, the regulatory
  sell fee and %%SLIP_EQUITY_BPS%% basis points of slippage. Every trade also crosses the bid/ask spread. Limit orders fill
  only at their limit price.
- **Earnings:** stocks are not bought in the 72 hours before an earnings report, and are sold before one. In the replay,
  earnings days were estimated from each stock's largest overnight gap in a quarter beyond the whole market's move that
  day (so a market-wide crash day is never mistaken for an earnings day).
- **News and the AI court:** not included in these numbers. The court is selective; in our October 2026 test on real
  news it found no trade worth taking. The results come from the rule strategies and the risk engine alone.

## How the settings were chosen
The settings were tuned on **2018–2022** only. They were then checked once on **February 2023 – June 2025** and on
**July – November 2026**, data the tuning never saw. We tried over 500 variants in total and corrected for that (a
"deflated Sharpe ratio"), so the result is unlikely to be the lucky best of many tries. It is still hindsight: we
designed the engine knowing how markets behaved up to 2026.

## What flatters these numbers
- **The stock list** is today's large companies, which are by definition the ones that did well. With a list fixed in
  2018, the stock side earned about 17% a year in 2023–2025 instead of about 23%.
- **2023–2025** was an unusually strong period for large US tech stocks and for Bitcoin.
- **A simulated broker** fills orders more reliably than a real one. Exchange outages, halts and gaps beyond a day's range
  are not modelled.

## What the numbers don't say
- They are not a promise, a forecast or an expected return. Real results will differ, and you can lose money.
- Savant is built for return per unit of risk, not the single highest number: in 2023–2025 Bitcoin alone rose more,
  but fell up to 28% on the way (and 81% in 2018–2022), while Savant's worst drop was about 6% (8% in 2018–2022).
- The **Growth** and **Aggressive** profiles take more risk. Their simulated drops are shown in the app, next to their
  returns, before you can switch.

## Who we are, and what we are not
Savant is software you run on your own computer, connected to your own broker account. We never hold, see or manage
your money or your keys, and we don't give personal investment advice. You choose whether to connect an account and
which risk profile it uses.

## Check it yourself
Every number on the home page comes from [results.json](/results.json), which lists the run record behind each figure
and its SHA-256 fingerprint. The settings were chosen from over 500 variants; corrected for that many tries (a
"deflated Sharpe ratio"), the chance the result is just the luckiest of them is under 1%. The crypto list is 13 large
coins (Bitcoin, Ether, Solana and others); the stock list is 16 large US companies and index funds. Stops are placed
with the broker where it accepts them and checked every pulse otherwise; in the replay a stop fills at its price or, after
a gap, at the next price seen. Full run records: sam@getsavant.pro.
