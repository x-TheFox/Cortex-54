---
title: How to read the results
---
# How to read the results

The results table on the home page is **simulated**. Nobody's money traded in it. This page lists every assumption
behind it, so you can judge it yourself.

## What was simulated
- **The engine as it ships:** the same code, settings and risk limits as the app, on the **Standard** risk profile,
  in one cash account (no margin, no shorting, no leverage). Its rule-based trades follow trends in 13 large coins.
- **Start:** a simulated account of $1,000. At $10,000 the same engine made %%RES_HELD_10K%% a year from February 2023
  to June 2025 (%%RES_HELD_1K%% at $1,000) and %%RES_POST_10K_TOTAL%% over July – November 2026
  (%%RES_POST_1K_TOTAL%% at $1,000).
- **Prices:** Alpaca's own hourly crypto prices (the broker Savant trades through), replayed hour by hour.
- **Costs:** charged on every fill. Crypto pays Alpaca's fee (%%FEE_CRYPTO_MAKER%% for a resting order, %%FEE_CRYPTO_TAKER%%
  when it takes the price) plus %%SLIP_CRYPTO_BPS%% basis points of slippage; stocks pay no commission, the regulatory
  sell fee and %%SLIP_EQUITY_BPS%% basis points of slippage. Every trade also crosses the bid/ask spread. Limit orders fill
  only at their limit price.
- **News, stocks and the AI court:** not included in these numbers. The app trades stocks only when the court makes a
  case, and the court is selective; in our October 2026 test on real news it found no trade worth taking. The results
  come from the rule strategy and the risk engine alone.

## How the settings were chosen
The settings were tuned on **2018–2022** only, then checked on **February 2023 – June 2025** and **July – November
2026**. We looked at those later periods several times while choosing the engine, so they are not a clean test. Every one of those runs made money, including the harshest stress test (stricter
fills, extra slippage and a week-long wait after any lock). We tried %%VARIANTS%% variants along the way, so we also
publish a deflated Sharpe ratio (%%DSR%% for February 2023 – June 2025), which discounts a result for the number of
tries behind it. The engine was still designed knowing how markets behaved up to 2026.

## What flatters these numbers
- **The coin list** is 13 large coins that are still listed today; coins that failed along the way are not in it.
- **2023–2025** was an unusually strong period for Bitcoin.
- **A simulated broker** fills orders more reliably than a real one. Exchange outages, halts and gaps beyond a day's range
  are not modelled.

## What the numbers don't say
- They are not a promise, a forecast or an expected return. Real results will differ, and you can lose money.
- Savant is built to keep drawdowns small, not to chase the single highest number: from February 2023 to June 2025 its
  worst drop was %%RES_HELD_DROP%%, while holding Bitcoin meant sitting through a fall of %%RES_BTC_DROP%%. In a strong
  bull market, holding can earn more; Savant aims to still be standing, and compounding, after the bad years.
- The **Growth** plan sizes every trade larger, so gains and drops are both bigger. Its tested results, the good
  periods and the hard ones, are shown in the app before you switch.

## Who we are, and what we are not
Savant is software you run on your own computer, connected to your own broker account. We never hold, see or manage
your money or your keys, and we don't give personal investment advice. You choose whether to connect an account and
which risk profile it uses.

## Check it yourself
Every number on the home page comes from [results.json](/results.json), which lists the run record behind each figure
and its SHA-256 fingerprint. The settings were chosen from %%VARIANTS%% variants (see above for what that does to
the result). The crypto list is 13 large coins (Bitcoin, Ether, Solana and others); some were listed on Alpaca later,
and the replay trades each only from its Alpaca listing date, as the app could have. Stops are placed
with the broker where it accepts them and checked every pulse otherwise; in the replay a stop fills at its price or, after
a gap, at the next price seen. Full run records: sam@getsavant.pro.
