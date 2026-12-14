# Pump.fun 6H Paper Sprint bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Hellboys87/pump-6h-paper-sprint-dec14-0391/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Hellboys87/pump-6h-paper-sprint-dec14-0391/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper, ranked by net PnL on a live 6-hour pump.fun replay).

## Strategy

A pump.fun bonding curve has a price floor: a fresh curve holds ~30 SOL of
virtual reserves and no real SOL, so a coin bought while its real reserve is
still only a few SOL can fall only a bounded amount (about -17% at 3 SOL
real) even if it is sold back to zero, while a coin that keeps attracting
buyers can multiply many times. The bot trades that asymmetry:

- **Entry**: the first dip of a very young coin — real reserve already in a
  sweet band within seconds of creation, price pulled back well off its
  peak, and a small rebound off the post-peak low with buy-dominated flow.
  Chasing the initial pump loses to the two-slot fill latency; buying the
  bounce does not.
- **Sizing**: one reply may buy at most 1% of a coin's real reserve, so the
  bot stacks capped buys slot by slot while buy flow stays dominant and the
  price has not run away from the first entry, up to a target stake.
  Stacking stops on a stall or dump; it never averages into a falling coin.
- **Exits**: take-profit, a stop-loss above the curve floor, a trailing stop
  once a position has run, stale/dead-momentum exits, and a hard time stop
  so the five position slots keep turning over.
- **Minimum bar**: a pace fallback relaxes entries with smaller stakes if
  the distinct-coin count falls behind the pace needed for 20 round trips.

Decisions depend only on batch contents and slot numbers — no clock, no
randomness — so two executions produce identical action logs.

## Run

The grader runs the entrypoint directly (Node 22 strips the types):

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts`. To grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

<sub>Entered on [make.fun](https://make.fun/?ref=9xcq3bkm&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
