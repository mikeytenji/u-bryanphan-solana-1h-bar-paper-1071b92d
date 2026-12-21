# Solana 1H Bar Paper — washout selection, momentum-escalation gate

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/mikeytenji/u-bryanphan-solana-1h-bar-paper-1071b92d/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/mikeytenji/u-bryanphan-solana-1h-bar-paper-1071b92d/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(hourly bars, seven Solana-ecosystem assets, long-only, 25% weight cap,
fills one bar after the decision, ranked by net PnL over a 72-hour forward
window).

## Strategy

Every 6 bars the bot rebalances toward target weights built from closes it
has already seen — nothing is fitted to the dev window's schedule:

- **Selection:** a washout score (deviation below the 24-bar EMA, drawdown
  from the 24-bar high, short-term dip) blended toward a momentum score
  (24-bar return, EMA8/24 trend, 6-bar return) as the regime gate opens.
  Scores go through a softmax mixed with a small equal-weight core.
- **Exposure:** rests near 20% of equity while the universe's median
  24-bar return is weak, so most capital sits in cash in a falling window
  (where buy-and-hold bleeds). When that median clears about +4.5%,
  exposure ramps toward 75% at most 4 points per rebalance — hysteresis
  that rides a broad rally without whipsawing on gate flips.
- **Turnover:** positions are resized only when the target differs by more
  than 4% of equity; a late-window trade floor collapses the band if too
  few fills have landed, keeping the minimum-trades guardrail safe.
- **Orders:** sells first, buys on the following bar with settled cash;
  every order carries a 120 bps max-slippage cap. Positions are left open
  for the harness to flatten at the last close.

Parameters were chosen by grid search on the published dev window (five
overlapping 72-hour folds, a mirrored rising-market variant, and a 2x-fee
check), keeping the family centre whose neighbours also held up rather
than a single lucky threshold.

## Dev-window result (grade-local, kit arbiter)

Net PnL -12.44 USDC on 10,000 USDC paper capital (buy-and-hold baseline:
-869.34), max drawdown 1.53%, 16 trades, guardrails met; at 2x fees
-20.41 USDC. The final window is unseen, so this is a robustness check,
not a promise.

Deterministic: no clock, environment, randomness, or network access.
