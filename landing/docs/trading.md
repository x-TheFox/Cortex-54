---
title: What Savant trades
---
# What Savant trades

Savant trades your own Alpaca account: crypto around the clock and US stocks while the US market is open. It only buys,
with cash. It never borrows, never sells short and never uses leveraged funds. Everything on this page is printed from
the same settings the app runs on.

## Crypto

**%%CRYPTO_COUNT%% pairs:** %%CRYPTO_LIST%% (each against the US dollar).

The crypto strategy buys a coin when it breaks above its recent high while Bitcoin's own trend is up, and waits in cash
when Bitcoin's trend is down. Every trade has a stop at the broker and a target; trades that don't work out in time are
closed.

### Why crypto needs at least %%CRYPTO_MIN%%

Alpaca's smallest crypto order is $10. On a small account, a $10 order can be much bigger than the risk rules allow for
one trade, so the robot would either break its own limits or never trade. Below %%CRYPTO_MIN%% Savant doesn't open
crypto trades and trades stocks only (stocks can be bought in fractions, from $1). Once the account reaches
%%CRYPTO_MIN%%, crypto switches on by itself.

## US stocks and index funds

**%%STOCK_COUNT%% shares and funds:** %%STOCK_LIST%%.

The stock strategy buys sharp dips in shares that are still in a long-term uptrend and sells into the bounce a few days
later. It never holds a single company's shares across its earnings report. When the whole market is below its
long-term trend, it waits.

**Market hours.** US stocks trade 9:30 a.m. to 4 p.m. New York time on weekdays, except US market holidays. Savant takes
the exact hours from Alpaca each day, so daylight-saving changes and holidays are handled for you. Outside those hours
open stock positions keep their stops at the broker; nothing new opens.

**Falling markets.** Savant can't sell short. When markets fall it mostly waits in cash, and open trades keep their
stops.

## Where it works

Savant trades through **Alpaca**. Alpaca decides who can open an account and which assets each country, or each US
state, may trade (crypto isn't available everywhere). Check on alpaca.markets that you can open the account you want
before you buy. A free Alpaca **paper** account (pretend money, real prices) works for practice, and the demo needs no
account at all. US stock hours are New York time, so in Europe they fall in the afternoon and evening, and in India
in the evening and night; Savant handles the times for you. Check that automated trading is legal and suitable for you
where you live.

## How big each trade is

Trade size comes from plain code, never from an AI model. It depends on the account's size tier: as the account grows,
each limit becomes a smaller share of it.

%%RUNG_TABLE%%

A larger account doesn't move up a tier by itself: the app shows when the account qualifies, and you approve the step
(Settings → Trading).

## When things go wrong

- **%%B_YELLOW%% below the account's high:** new trades are smaller (%%B_YELLOW_SIZE%% of the usual size).
- **%%B_ORANGE%% below the high:** no new trades until it recovers. Open trades keep their stops.
- **%%B_RED%% below the high, or a %%B_RED_DAILY%% loss in one day:** everything is closed and new trades are locked. A
  paper account unlocks itself after a cooling-off period; a real-money account stays locked until you unlock it.

## Risk profiles

**Standard** is the default. Two other profiles take more risk inside the same hard limits. You can switch in
Settings → Trading → Risk profile, and you have to type the profile's name to confirm. You can switch back any time.

%%PROFILES%%

Replays are simulations of the past with fees charged, not real trading and not a promise of future results.
