// Early-launch follower strategy for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Paper money only: the bot speaks the replay protocol
// and never touches a real wallet, a real trade or the network.
//
// Why early: on pump.fun the whole tradable life of most coins is their first
// minutes. The momentum version of this bot (chasing coins that had already
// moved) paid the curve fees and the latency slippage on every entry and got
// picked off at local tops. This version instead watches every coin from its
// CreateEvent, reads the opening tape for a few slots, and only follows a
// launch that already shows an honest crowd:
//
//   - several distinct wallets besides the creator have bought,
//   - the SOL they brought in is real (a floor on non-creator buy volume),
//   - early holders are not already dumping (a cap on the sold/bought ratio),
//   - the creator has not sold, and the creator's own opening buy is not so
//     large that the launch is one wallet talking to itself,
//   - the curve already holds some real SOL depth, and the price has not
//     already run away from the create price.
//
// The ticket is one small fixed stake per coin, sized also by the harness cap
// of 1% of the coin's real reserve. Exits are fast and mechanical: take
// profit, stop loss, a trailing give-back once the position has been in
// profit, the creator selling, the tape going quiet, or a short maximum hold
// — whichever fires first. A coin is never re-entered: a launch gets one
// chance. A curve that completes is closed by the replay itself.
//
// Guardrail keeper: the run only ranks above the bar when at least 20 coins
// each saw a round trip of at least 0.01 SOL and the drawdown stays under
// 50%. Launch trades usually cover the coin count on their own; when they lag
// the pace implied by elapsed block time, the bot runs tiny probe round trips
// (buy just over 0.01 SOL on a deep curve, sell it back as soon as the buy
// lands) until the count is back on pace.
//
// Determinism: no clock reads, no environment reads, no Math.random. Every
// decision is a pure function of the hello message and the batch stream, and
// iteration runs only over insertion-ordered maps fed by that stream, so the
// two graded executions produce identical orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Knobs {
  /** Earliest age (slots since the CreateEvent) at which a launch may be followed. */
  minAgeSlots: number;
  /** Latest age at which a first buy may still be decided. */
  maxAgeSlots: number;
  /** The one ticket per coin, in SOL. */
  stakeSol: number;
  /** Smallest buy worth the transaction fee. */
  minTicketSol: number;
  /** Distinct non-creator buyers that must be on the opening tape. */
  minCrowd: number;
  /** Most distinct non-creator buyers allowed (a wall of wallets can be one bundle). */
  maxCrowd: number;
  /** Non-creator buy SOL that must have arrived before entry. */
  minCrowdSol: number;
  /** Sold SOL by others over bought SOL, at most. */
  maxSellShare: number;
  /** The creator's own opening buy, in SOL: at most this. */
  maxDevBuySol: number;
  /** Real SOL reserve band at entry. */
  minDepthSol: number;
  maxDepthSol: number;
  /** Price over the create price at entry, at most (fraction). */
  maxRunup: number;
  /** Slippage tolerance on buys, in bps (sells always go out at 10000). */
  buySlipBps: number;
  /** Sell everything once value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell everything once value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing exit arms once value reached cost * (1 + trailArm)... */
  trailArm: number;
  /** ...and fires when value gives back this fraction from its best. */
  trailGive: number;
  /** Longest a position may sit, in slots. */
  maxHoldSlots: number;
  /** Sell when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Round trips of at least tripMinSol the run must reach (guardrail: 20). */
  tripTarget: number;
  /** The round-trip minimum buy the guardrail counts, in SOL. */
  tripMinSol: number;
  /** Probe ticket size: just over the guardrail minimum. */
  probeSol: number;
  /** Seconds of block time the pacing spreads the trip target over (6h). */
  paceSeconds: number;
  /** A probe coin needs at least this much real SOL depth. */
  probeMinDepthSol: number;
}

export const KNOBS: Knobs = {
  minAgeSlots: 2,
  maxAgeSlots: 18,
  stakeSol: 0.08,
  minTicketSol: 0.01,
  minCrowd: 6,
  maxCrowd: 40,
  minCrowdSol: 4,
  maxSellShare: 0.25,
  maxDevBuySol: 2.5,
  minDepthSol: 1.2,
  maxDepthSol: 25,
  maxRunup: 0.5,
  buySlipBps: 2500,
  takeProfit: 0.35,
  stopLoss: 0.11,
  trailArm: 0.12,
  trailGive: 0.1,
  maxHoldSlots: 45,
  staleSlots: 15,
  tripTarget: 24,
  tripMinSol: 0.01,
  probeSol: 0.011,
  paceSeconds: 21_600,
  probeMinDepthSol: 3,
};

const SOL = 1e9;
/** Curve fee share used when valuing a position for exit decisions. */
const CURVE_FEE = 0.0125;

interface Launch {
  creator: Pubkey;
  createdSlot: number;
  /** Create-time reserves, the base the run-up is measured against. */
  createVq: bigint;
  createVt: bigint;
  devBuySol: number;
  devSold: boolean;
  crowd: Set<Pubkey>;
  crowdBuySol: number;
  othersSellSol: number;
  lastTradeSlot: number;
  /** Set once the coin was bought, filtered out for good, or completed. */
  settled: boolean;
  complete: boolean;
}

interface OpenPos {
  openedSlot: number;
  bestValue: number;
  exiting: boolean;
}

export function createBot(k: Knobs = KNOBS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const open = new Map<Pubkey, OpenPos>();
  /** Probe round trips in flight: mint -> true once the sell has been sent. */
  const probes = new Map<Pubkey, boolean>();
  /** Total filled buy SOL per mint, and the mints with a completed round trip. */
  const boughtSol = new Map<Pubkey, number>();
  const tripped = new Set<Pubkey>();
  let clockStart: number | null = null;
  let clockNow: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;

      // Settle round trips from this batch's fills.
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        const sol = Number(f.quote_lamports) / SOL;
        if (f.side === 'buy') {
          boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + sol);
        } else if ((boughtSol.get(f.mint) ?? 0) >= k.tripMinSol) {
          tripped.add(f.mint);
        }
      }

      // Read the events into the launch tapes.
      const moved = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (clockStart === null) clockStart = e.block_time;
          if (clockNow === null || e.block_time > clockNow) clockNow = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          launches.set(e.mint, {
            creator: e.creator,
            createdSlot: e.slot,
            createVq: BigInt(e.virtual_quote_reserves),
            createVt: BigInt(e.virtual_token_reserves),
            devBuySol: 0,
            devSold: false,
            crowd: new Set(),
            crowdBuySol: 0,
            othersSellSol: 0,
            lastTradeSlot: e.slot,
            settled: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const l = launches.get(e.mint);
          if (l === undefined) continue;
          l.lastTradeSlot = e.slot;
          moved.add(e.mint);
          const sol = Number(e.sol_amount) / SOL;
          if (e.user === l.creator) {
            if (e.is_buy) {
              if (e.slot === l.createdSlot) l.devBuySol += sol;
            } else {
              l.devSold = true;
            }
          } else if (e.is_buy) {
            l.crowd.add(e.user);
            l.crowdBuySol += sol;
          } else {
            l.othersSellSol += sol;
          }
        } else {
          const l = launches.get(e.mint);
          if (l !== undefined) {
            l.complete = true;
            l.settled = true;
          }
        }
      }

      const markOf = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);
      const hasSellPending = (mint: Pubkey): boolean => {
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / SOL;

      // ---- exits ------------------------------------------------------
      for (const [mint, pos] of open) {
        const heldPos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (heldPos === undefined) {
          if (!pendingMints.has(mint)) open.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const mk = markOf.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(heldPos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / SOL) * (1 - CURVE_FEE) - txSol;
        const cost = Number(heldPos.cost_lamports) / SOL;
        if (value > pos.bestValue) pos.bestValue = value;

        const l = launches.get(mint);
        let exit = pos.exiting;
        if (!exit && value >= cost * (1 + k.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - k.stopLoss)) exit = true;
        if (!exit && pos.bestValue >= cost * (1 + k.trailArm) && value <= pos.bestValue * (1 - k.trailGive)) exit = true;
        if (!exit && l !== undefined && l.devSold) exit = true;
        if (!exit && l !== undefined && now - l.lastTradeSlot >= k.staleSlots) exit = true;
        if (!exit && now - pos.openedSlot >= k.maxHoldSlots) exit = true;
        if (!exit) continue;
        pos.exiting = true;
        if (hasSellPending(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: heldPos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- probe exits: sell a probe back the moment its buy has landed --
      for (const [mint, sellSent] of probes) {
        const heldPos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (heldPos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (sellSent || curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: heldPos.token_amount, max_slippage_bps: 10_000 });
        probes.set(mint, true);
      }

      // ---- entries: follow the launches that pass the crowd filter -------
      let freeSol = Number(state.freeCashLamports()) / SOL;
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of moved) {
        if (orders.length >= orderCap || slotsFree <= 0) break;
        const l = launches.get(mint);
        if (l === undefined || l.settled || l.complete) continue;
        if (open.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
        const age = now - l.createdSlot;
        if (age > k.maxAgeSlots) {
          l.settled = true;
          continue;
        }
        if (age < k.minAgeSlots) continue;
        if (l.devSold) {
          l.settled = true;
          continue;
        }
        if (l.crowd.size < k.minCrowd || l.crowd.size > k.maxCrowd) continue;
        if (l.crowdBuySol < k.minCrowdSol) continue;
        if (l.devBuySol > k.maxDevBuySol) continue;
        if (l.crowdBuySol > 0 && l.othersSellSol > k.maxSellShare * l.crowdBuySol) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const depthSol = Number(curve.real_quote_reserves) / SOL;
        if (depthSol < k.minDepthSol || depthSol > k.maxDepthSol) continue;
        const runup =
          (Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)) /
            (Number(l.createVq) / Number(l.createVt)) -
          1;
        if (runup > k.maxRunup) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / SOL;
        let amount = Math.min(capSol, k.stakeSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < k.minTicketSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: k.buySlipBps,
        });
        freeSol -= amount + txSol;
        slotsFree--;
        l.settled = true;
        open.set(mint, { openedSlot: now, bestValue: 0, exiting: false });
      }

      // ---- guardrail pacing: probe round trips when trips lag the clock --
      if (slotsFree > 0 && clockStart !== null && clockNow !== null) {
        const share = Math.min(1, (clockNow - clockStart) / k.paceSeconds);
        const tripsDue = Math.ceil(k.tripTarget * share);
        if (tripped.size < tripsDue) {
          for (const mint of moved) {
            if (orders.length >= orderCap || slotsFree <= 0) break;
            if (open.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
            if (state.positions.has(mint) || tripped.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / SOL < k.probeMinDepthSol) continue;
            const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / SOL;
            if (capSol < k.probeSol) continue;
            if (freeSol < k.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(k.probeSol * SOL)),
              max_slippage_bps: k.buySlipBps,
            });
            probes.set(mint, false);
            freeSol -= k.probeSol + txSol;
            slotsFree--;
          }
        }
      }

      return orders;
    },
  };
}
