# First-Print Rider — 6-Hour Solana Memecoin Paper-Trading Bot

[![Competition](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Samot72/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-entry/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Samot72/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-entry/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) competition on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of Solana pump.fun bonding-curve data; places go by net PnL in SOL, best first, and only a net PnL above holding cash (above 0 after every fee) can take the $2 prize.

## Strategy

**Buy at birth, bank fast, let a half ride.** The kit's own dev window (1,222 coins / 24 h) shows the first trade *is* the pump: from the first-trade price the mean 50-slot return is +43%, but from the price you can actually buy at (first trade + 2 slots latency) it is −2% gross. So the bot only buys inside the first 3 slots after a coin is created, and only launches that pass a rug filter:

- real SOL reserve between 1 and 30 (so the 1%-of-reserve size cap still fits a ≥ 0.01 SOL buy),
- at most 2 distinct non-creator buyers yet (a launch bundled by many wallets dumps),
- the creator bought at most 1.5 SOL and has not sold,
- price no more than 2× the create price (do not chase a run-up).

Each position stakes 0.03 SOL. Exits, recomputed from live state every batch so a failed transaction never strands a slot:

- **Stop loss** −20% of cost → sell all (wide-open slippage, always executes).
- **Take profit** +25% → sell half; the rest rides behind a 20% trailing stop (max 600 slots).
- **Time exit** after 30 slots if the take-profit never hit.
- **Creator sell** → exit at once.

Buys use tight 300 bps slippage: a buy whose price jumps in the 2-slot latency is refused for free (rejected orders pay nothing), so fills only land when the price is flat or falling into the fill.

## Local backtest (kit dev window)

Measured with the kit's own local engine port (`tools/sim.ts`) and cross-checked against the real grader (`grade-local --driver process` reproduces the pilot sniper at −0.465 SOL vs −0.489 in the port):

| Config | Full 24 h | First half | Second half | Coins | Max drawdown |
|---|---|---|---|---|---|
| Shipped settings | −0.107 SOL | −0.079 | −0.026 | 136 | 0.012 |
| Pilot sniper (kit) | −0.489 SOL | — | — | 354 | 0.053 |
| Pilot momentum (kit) | −9.387 SOL | — | — | 48 | 0.950 |
| Pilot reversion (kit) | −4.016 SOL | — | — | 198 | 0.489 |

Honest note: no sniper-shaped setting is positive on the dev window — the shipped settings are the least-bad flat region found (tightening the filters further helps the number but drops the coin count below what the 20-coin guardrail needs in a 6-hour window). The final window is fresh coins; this entry is the best shape the data that exists supports.

## Layout

- `main.ts` — entrypoint: runs the strategy through the replay shim.
- `strategy.ts` — the strategy (params, entry filter, exits). No clock, no randomness, no environment reads: deterministic, so the grader's two executions match byte for byte.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte.
- `LICENSE` — MIT.

## Run it

Grade locally with the kit (from the unpacked kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```
