# Patient Sniper — Paper Bots, Thirty Minutes

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/yovmiar19/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b-entry/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/yovmiar19/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b-entry/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A paper-trading bot for the [Two Dollars, One Replay: Paper Bots, Thirty Minutes](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) bounty on make.fun. It trades 10 SOL of paper money on replayed pump.fun Solana chain data; the best net PnL takes the $2.

## Strategy

Most new pump.fun coins die fast and a few run hard, and visible momentum is
usually exit liquidity — buying strength lost ~91% of trades in local testing.
So the bot buys the dip instead: a coin that ran up, dumped 18%+ off its
window high, and is now bouncing with fresh buying behind it. It stakes a
small fixed 0.04 SOL per position and exits fast: an 8% stop loss, a 15%
take profit, a fade exit when the flow turns against it, and a 300-slot time
limit. It would rather sit in cash than chase. A small pacing probe keeps
the run above the 20-coin guardrail when the main signal goes quiet.

- Entry: coin age ≥ 300 slots, real reserves 3–40 SOL, price 18%+ below its
  60-slot high, bouncing off its recent low with ≥ 3 buys from ≥ 2 distinct
  buyers in the last 12 slots.
- Exits: −8% stop, +15% take profit, fade on negative flow, big-sell exit,
  300-slot time limit.
- Risk: max 5 open positions, 0.04 SOL per trade, deterministic (no clock,
  no randomness — the two grading executions must match byte for byte).

## Files

- `main.ts` — the whole strategy (entry point, run as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's protocol shim, copied unchanged from
  the competition kit (`sdk/ts/makefun-bot.ts`).

## License

MIT — see [LICENSE](LICENSE).
