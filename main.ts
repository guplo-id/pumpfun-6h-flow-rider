// Entry point for the Pump.fun 6H Paper Bot Sprint entry.
//
// The grader runs `node /bot/main.ts`: the vendored agent-fun/replay/v2 shim
// owns the wire (hello, then one batch per slot, then done), and the strategy
// in strategy.ts answers each batch with the orders it wants. Paper money
// only — the bot reads replayed chain events and replies with paper orders;
// it holds no key, signs nothing and never reaches the network.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot, KNOBS } from './strategy.ts';

await runBot(createBot(KNOBS));
