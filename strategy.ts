// First-print rider: buy a fresh pump.fun coin at birth, bank fast, let a
// half ride behind a trailing stop.
//
// What the kit's own dev window (1222 coins / 24 h) actually supports:
//   - The first trade IS the pump: measured from the first-trade price the
//     mean 50-slot return is +43%, but from the price you can actually buy
//     at (first trade + 2 slots latency) it is -2% gross, -5% net of fees.
//     Only 18 of 1123 coins peak >= 2x within 50 slots of a tradeable entry.
//     So entry must be at the earliest possible moment (age <= 3 slots)
//     and exits must be fast: the money is in the first seconds, not in
//     holding. Anything bought later is buying somebody else's pump.
//   - The completion tail does not survive the latency either: completed
//     coins end at a median 14.6x their first-trade price but only 1.0x the
//     price 2 slots after it. So the ride is kept small (half a position
//     behind a trailing stop), never the plan.
//   - A buy whose price jumps in the 2-slot latency is refused for free
//     (rejected orders pay nothing), so tight buy slippage is a free
//     filter: it only lets fills through when the price is flat or falling
//     into the fill. Stop-loss sells stay wide open so they always execute.
//   - Failed transactions (2%) strand positions in a send-once design, so
//     every exit is recomputed from live state each batch: a failed or
//     rejected sell is simply re-sent next batch.
//   - The filters are what keep this alive: a launch bundled by many
//     wallets, or one where the creator bought big, dumps on the buyer.
//     Tightening them (maxBuyers 3 -> 2, maxDevBuy 2.5 -> 1.5 SOL) moved
//     the dev score from -0.45 to -0.11 SOL; loosening them again costs
//     -0.75 to -1.07. The shipped settings are the flat region, not the
//     sharpest cell: full dev -0.107 SOL, halves -0.079 / -0.026, 136 coins,
//     max drawdown 0.012. The dev window has no positive sniper setting;
//     the final window is fresh coins, and this is the least-bad shape on
//     the data that exists.
//
// Deterministic by construction: no clock, no randomness, no environment;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL staked on one coin (before the 1%-of-real-reserve cap). */
  stakeSol: number;
  /** Smallest buy worth sending (SOL). Guardrail round trips need >= 0.01. */
  minBuySol: number;
  /** Oldest age (slots since CreateEvent) at which a first buy may be decided. */
  entryMaxAge: number;
  /** Real SOL a curve must hold before we buy (so the 1% cap fits a stake). */
  minRealSol: number;
  /** Real SOL above which we do not buy (too late / too big already). */
  maxRealSol: number;
  /** Creator's own buys in the opening tape, at most this many SOL. */
  maxDevBuySol: number;
  /** Distinct non-creator buyers before entry, at most (bundled launches dump). */
  maxBuyers: number;
  /** Skip the coin when the creator has already sold. */
  skipDevSold: boolean;
  /** Price now over the create price, at most (do not chase a run-up). */
  maxRunup: number;
  /** Slippage on buys (bps). Sells: take-profit medium, stop-loss wide open. */
  buySlipBps: number;
  tpSlipBps: number;
  /** Sell half the tokens when value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Once riding, sell everything when value falls to peak * (1 - trail). */
  trail: number;
  /** Sell everything when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Sell everything after this many slots held (before any take-profit). */
  maxHold: number;
  /** Sell the riding remainder after this many slots held. */
  rideHold: number;
  /** Exit at once when the creator sells while we hold. */
  exitOnDevSell: boolean;
  /** Sell the whole position at the take-profit instead of half. */
  tpSellsAll: boolean;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.03,
  minBuySol: 0.01,
  entryMaxAge: 3,
  minRealSol: 1,
  maxRealSol: 30,
  maxDevBuySol: 1.5,
  maxBuyers: 2,
  skipDevSold: true,
  maxRunup: 2,
  buySlipBps: 300,
  tpSlipBps: 2000,
  takeProfit: 0.25,
  trail: 0.2,
  stopLoss: 0.2,
  maxHold: 30,
  rideHold: 600,
  exitOnDevSell: true,
  tpSellsAll: false,
};

const LAMPORTS = 1e9;
/** Curve fee: protocol 95 bps + creator 30 bps = 1.25%. */
const CURVE_FEE = 0.0125;

interface Tape {
  created: number | null;
  creator: string | null;
  /** Create-time price (vq/vt) for the run-up check. */
  createPrice: number;
  devBuySol: number;
  devSold: boolean;
  buyers: Set<string>;
  /** True once decided against for good (filtered out or already entered). */
  done: boolean;
}

interface Held {
  opened: number;
  /** Peak of value / cost for the tokens still held. A ratio, so a partial
   * sale (which scales value and cost together) leaves it untouched. */
  peakMult: number;
  boughtTokens: bigint;
  soldTokens: bigint;
  halfTaken: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, createPrice: 0, devBuySol: 0, devSold: false, buyers: new Set(), done: false };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;

      // Fold this batch's fills into the position books first.
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        const h = held.get(f.mint);
        if (h === undefined) continue;
        if (f.side === 'buy') {
          h.boughtTokens += BigInt(f.token_amount);
          // A filled buy closes the entry window for this coin for good.
          tapeOf(f.mint).done = true;
        } else {
          h.soldTokens += BigInt(f.token_amount);
          if (!h.halfTaken && h.boughtTokens > 0n && h.soldTokens * 2n >= h.boughtTokens) h.halfTaken = true;
        }
      }

      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          t.createPrice = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy) t.devBuySol += Number(e.sol_amount) / LAMPORTS;
            else t.devSold = true;
          } else if (e.is_buy) {
            t.buyers.add(e.user);
          }
          traded.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          tapeOf(e.mint).done = true;
        }
      }

      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: stop loss, half take-profit, trailing stop, time exits,
      // creator sell. Recomputed from live state every batch, so a failed or
      // rejected sell is re-sent next batch instead of stranding the slot.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const mult = cost > 0 ? value / cost : 0;
        if (mult > h.peakMult) h.peakMult = mult;
        const t = tapes.get(mint);
        const devSold = t !== undefined && t.devSold;
        let sellAll = false;
        let sellHalf = false;
        if (mult <= 1 - p.stopLoss) sellAll = true;
        else if (!h.halfTaken && mult >= 1 + p.takeProfit) sellHalf = true;
        else if (h.halfTaken && mult < h.peakMult * (1 - p.trail)) sellAll = true;
        else if (!h.halfTaken && now - h.opened > p.maxHold) sellAll = true;
        else if (h.halfTaken && now - h.opened > p.rideHold) sellAll = true;
        else if (p.exitOnDevSell && devSold) sellAll = true;
        if (!sellAll && !sellHalf) continue;
        if (orders.length >= cap) break;
        if (sellAll || (sellHalf && p.tpSellsAll)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        } else {
          const half = pos.token_amount / 2n;
          if (half <= 0n) continue;
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: p.tpSlipBps });
        }
      }

      // Entries: birth window only, in batch order, while slots and cash last.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        if (held.has(mint) || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.done || t.created === null || now - t.created > p.entryMaxAge) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
        if (t.devBuySol > p.maxDevBuySol) continue;
        if (t.buyers.size > p.maxBuyers) continue;
        if (p.skipDevSold && t.devSold) continue;
        if (t.createPrice > 0) {
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (price > t.createPrice * p.maxRunup) continue;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        slotsLeft--;
        held.set(mint, { opened: now, peakMult: 0, boughtTokens: 0n, soldTokens: 0n, halfTaken: false });
      }
      return orders;
    },
  };
}
