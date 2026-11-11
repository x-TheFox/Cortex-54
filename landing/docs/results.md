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
The settings were tuned on **2018–2022** only. They were then checked on **February 2023 – June 2025** and on
**July – November 2026**, data the tuning never saw. That first check was not a pass: the engine made money but missed
our own bar for return per unit of drop, and we report it as it came out rather than tune again. We tried
%%VARIANTS%% variants in total; corrected for that many tries (a "deflated Sharpe ratio"), the February 2023 – June 2025
result scores %%DSR%% on a 0-to-1 scale, so it may still be partly luck. It is also hindsight: we designed the engine
knowing how markets behaved up to 2026.

## What flatters these numbers
- **The coin list** is 13 large coins that are still listed today; coins that failed along the way are not in it.
- **2023–2025** was an unusually strong period for Bitcoin.
- **A simulated broker** fills orders more reliably than a real one. Exchange outages, halts and gaps beyond a day's range
  are not modelled.

## What the numbers don't say
- They are not a promise, a forecast or an expected return. Real results will differ, and you can lose money.
- Savant is built for return per unit of risk, not the single highest number: from February 2023 to June 2025, holding
  Bitcoin made %%RES_BTC_HELD%% a year but fell %%RES_BTC_DROP%% at its worst, while Savant made %%RES_HELD_1K%% with a
  worst drop of %%RES_HELD_DROP%%.
- The **Growth** plan's risk profile takes more risk. Its simulated drops are shown in the app, next to its returns,
  before you can switch.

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
