# Graduation Run + Confirmed Momentum, Fee-Disciplined

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/rendelsu/clean-pumpfun-6h-entry-20261225/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/rendelsu/clean-pumpfun-6h-entry-20261225/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the [make.fun](https://make.fun) Clean Pump.fun 6H Paper Trading Benchmark.

## Strategy

Round-trip curve fees near 1.25% plus two-slot fill latency punish churn, so this bot trades rarely and only where the move plausibly continues after the fill.

- **Lane A — graduation run.** Buy in the first 40 slots after a coin's real SOL reserve first crosses 50 SOL (the curve completes near 85), when buy flow dominates and the creator is not selling into it. Target exposure about 0.55 SOL, accumulated under the per-order cap while price holds near entry; never averaging down.
- **Lane B — confirmed momentum.** Mid-curve coins (12–50 SOL reserve) up over the last 300 slots without being extended, with broad buy flow: many unique buyers, no single whale dominating, buy volume at least 2.2x sell volume. Target about 0.3 SOL.
- **Mechanical exits.** Half the position is banked at +45%; the rest rides a trailing stop (16% give-back, 12% after a 2.5x run). Hard stop-loss at −13%, flow-reversal and creator-dump exits, time/stale stops recycle the five slots, and everything flattens near the end of the window.
- **Pace fillers.** Small 0.03 SOL positions in liquid coins keep the 20-coin round-trip guardrail on schedule, only when at least three slots are free so the lanes are never crowded out.
- **Risk ladder.** New targets shrink as equity drawdown from its peak grows; entries stop entirely past 30% drawdown.
- **Deterministic.** Decisions use only batch slots, events, fills and account state; no clock, environment or randomness is read.

## Layout

- `main.ts` — the bot, run by the grader as `node /bot/main.ts`.
- `vendor/makefun-bot.ts` — byte-identical copy of the kit SDK shim.

## License

MIT, see `LICENSE`.
