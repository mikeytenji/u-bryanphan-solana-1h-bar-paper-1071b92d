# Solana 1H Bar Paper — capitulation dip-rider with retracement exits

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/mikeytenji/u-bryanphan-solana-1h-bar-paper-1071b92d/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/mikeytenji/u-bryanphan-solana-1h-bar-paper-1071b92d/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(hourly bars, seven Solana-ecosystem assets, long-only, 25% weight cap,
fills one bar after the decision, ranked by net PnL over a 72-hour forward
window).

## Strategy

The bot sits in cash until a symbol capitulates, then rides the bounce
and recycles the capital:

- **Entry:** a symbol at least 7.5% below its 30-bar high with a 12-bar
  return of -3.5% or worse, and not still in free fall (3-bar return no
  worse than -2.5%), gets a 14%-of-equity tranche. A second tranche
  is added only on a deeper washout (another 2.5 points of drawdown),
  capped under the 25% weight limit; total exposure never exceeds 90%.
- **Exits:** once in profit and retraced to within 1.5% of the 30-bar
  high, sell — the bounce has done its work. Otherwise take profit at
  +9% over average cost, stop out at -8%, or force an exit after 72
  bars, with a 5-bar cooldown after a full exit so the same falling
  knife is not re-bought into fee churn.
- **Trade floor:** in a quiet or rising window where no capitulation
  triggers, a small 6% momentum sleeve from bar 36 and a half-position
  recycle from bar 52 keep the minimum-trades guardrail safe.
- **Orders:** sells first, buys on the following bar with settled cash;
  every order carries a 120 bps max-slippage cap. Positions are left open
  for the harness to flatten at the last close.

Parameters were chosen by grid search on the published dev window (five
overlapping 72-hour folds, a mirrored rising-market variant, a 2x-fee
check, and block-bootstrap 72-hour paths), keeping the family centre
whose neighbours also held up rather than a single lucky threshold.
Nothing is fitted to a schedule: the bot reads only closes it has
already been sent.

## Dev-window result (grade-local, kit arbiter)

Net PnL +627.23 USDC on 10,000 USDC paper capital (buy-and-hold baseline:
-869.34), max drawdown 2.01%, 12 trades, guardrails met; at 2x fees
+606.03 USDC. The final window is unseen, so this is a robustness check,
not a promise.

Deterministic: no clock, environment, randomness, or network access.
