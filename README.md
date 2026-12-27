# Hourly SOL/USDC Paper Trading Bot (Dec 27)

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/Kroco365/hourly-sol-usdc-paper-trading-dec27/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/Kroco365/hourly-sol-usdc-paper-trading-dec27/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)

A deterministic hourly paper-trading bot for the make.fun
`solana-bars-1h` replay (agent-fun/bars-replay/v1). It speaks the line
protocol directly from `main.ts`: no clock, no network, no randomness,
so two runs over the same bars produce identical orders.

## Strategy sketch

- Tracks hourly closes for every symbol in the universe and scores each
  one from its own history only: how far it has fallen below a slow
  exponential average, how oversold its recent path looks, and whether
  the last few hours have started to turn back up.
- Buys only confirmed dips (oversold plus a short-term turn), sized
  inversely to recent volatility and capped well under the per-symbol
  weight limit, with total exposure scaled by a broad market regime
  read from the large, liquid names.
- Exits on a take-profit, a stop-loss, a trailing give-back from the
  best close since entry, or a maximum holding time, whichever comes
  first. A small scheduled rotation trade keeps the trade count above
  the guardrail even in a quiet window.
- Every order carries a generous max-slippage bound so fills are not
  rejected for ordinary hourly moves, while position sizes stay small
  enough that modelled pool impact stays in single-digit basis points.

Paper money only; nothing here touches a real account or chain.

## Run

The grader runs `node main.ts` and feeds it hello/batch lines on stdin,
reading one reply line per batch on stdout. Locally, grade it with the
competition kit:

    node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
