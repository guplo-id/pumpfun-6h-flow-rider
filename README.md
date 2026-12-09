# Pump.fun 6H Flow Rider — a paper-trading bot for the 6-hour replay sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/guplo-id/pumpfun-6h-flow-rider/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/guplo-id/pumpfun-6h-flow-rider/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty ($2 USDC, top 3 net PnL). It trades 10 SOL of paper money on a six-hour replay of pump.fun bonding-curve events — no real funds, no wallet, no network.

## How it trades

- **Watch every launch.** Each coin is tracked from its CreateEvent, and its opening tape is read for a few slots before any money moves.
- **Follow only honest crowds.** A launch is bought only when several distinct wallets besides the creator have bought with real SOL behind them, early holders are not already dumping, the creator has not sold and did not stuff the launch with an oversized buy of their own, the curve holds real depth, and the price has not already run away from the create price.
- **One small ticket, fast exits.** One fixed stake per coin, never re-entered. The position leaves on the first of take-profit, stop-loss, a trailing give-back, the creator selling, the tape going quiet, or a short maximum hold. A completed curve is closed by the replay.
- **Guardrail keeper.** The run must clear at least 20 coins with a round trip of 0.01 SOL or more; when launch trades lag the pace implied by elapsed block time, the bot runs tiny probe round trips on deep curves until the count is back on pace.

Everything is a pure function of the hello message and the batch stream — no clock, no randomness — so the two graded executions agree byte for byte.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: it reads a hello line, one batch line per slot, and answers each batch with one reply line of orders. `strategy.ts` holds the strategy and its knobs; `vendor/makefun-bot.ts` is the kit's protocol shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=rpe8rzs9&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
