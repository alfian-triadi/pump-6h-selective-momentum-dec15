// Two-tier deterministic paper bot for the pump.fun bonding-curve replay.
//
// Fees (~1.25% per side) and the two-slot fill latency make indiscriminate
// momentum chasing a losing game: by the time a fill lands, the move that
// triggered it is mostly over. So this bot splits its risk:
//
//  - Conviction tier: a coin whose curve has already attracted 55+ SOL of
//    real reserves has demonstrated deep, sustained demand and is a real
//    candidate to complete. Those get a meaningful stake, a wide take
//    profit, a trailing stop, and time to work.
//  - Guardrail tier: the competition requires round trips on at least 20
//    coins. Those are done at near-minimum size (0.012 SOL) on coins that
//    freshly crossed 6 SOL of real reserves, with tight scalp exits, so the
//    requirement costs as little as possible. They may use at most three of
//    the five position slots, keeping room for conviction entries.
//
// Entries only happen on a fresh reserve crossing (within 250 slots), never
// on a stale signal that waited for a free slot, and a coin is traded at
// most once. If the 6-hour final window is running out and the round-trip
// count is behind pace, the guardrail tier's bar drops to 3 SOL.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const FRESH_SLOTS = 250;
const MAX_REAL_SOL = 72; // past this the curve is nearly complete; skip

interface Tier {
  crossSol: number;
  stakeSol: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
}

const CONVICTION: Tier = {
  crossSol: 55,
  stakeSol: 0.35,
  takeProfit: 0.30,
  stopLoss: -0.16,
  trailArm: 0.20,
  trailDrop: 0.13,
  maxHoldSlots: 7000,
};

const GUARDRAIL: Tier = {
  crossSol: 6,
  stakeSol: 0.012,
  takeProfit: 0.16,
  stopLoss: -0.12,
  trailArm: 0.10,
  trailDrop: 0.08,
  maxHoldSlots: 1800,
};

const GUARDRAIL_TARGET = 24; // round trips to aim for (bar is 20)
const GUARDRAIL_MAX_SLOTS = 3;

interface Tape {
  lastPrice: number;
  cross: Map<number, number>; // reserve level -> first slot it was reached
  traded: boolean;
}

interface Held {
  tier: Tier;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  sellSent: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
let firstBatchSlot = -1;
let entriesMade = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number((virtualQuote * 1_000_000n) / virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot < 0) firstBatchSlot = slot;
    const elapsed = slot - firstBatchSlot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      let t = tapes.get(e.mint);
      if (!t) {
        t = { lastPrice: 0, cross: new Map(), traded: false };
        tapes.set(e.mint, t);
      }
      if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) t.lastPrice = p;
        const realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        for (const level of [3, GUARDRAIL.crossSol, CONVICTION.crossSol]) {
          if (realSol >= level && !t.cross.has(level)) t.cross.set(level, slot);
        }
        touched.add(e.mint);
      }
    }

    // true entry price from fills (fees included), same scale as priceOf
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const tokens = Number(BigInt(f.token_amount));
        const fillPrice = tokens > 0 ? (Number(BigInt(f.quote_lamports)) * 1_000_000) / tokens : 0;
        const prev = held.get(f.mint);
        if (prev && fillPrice > 0) {
          prev.entryPrice = fillPrice;
          prev.peakPrice = Math.max(prev.peakPrice, fillPrice);
        }
      }
      if (f.side === 'sell' && f.status === 'filled') held.delete(f.mint);
    }

    const caps = state.hello.caps;

    // exits
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const t = tapes.get(mint);
      if (!h || !t || h.sellSent || t.lastPrice <= 0 || h.entryPrice <= 0) continue;
      if (t.lastPrice > h.peakPrice) h.peakPrice = t.lastPrice;
      const ret = t.lastPrice / h.entryPrice - 1;
      const fromPeak = h.peakPrice > 0 ? t.lastPrice / h.peakPrice - 1 : 0;
      const exit =
        ret >= h.tier.takeProfit ||
        ret <= h.tier.stopLoss ||
        (ret >= h.tier.trailArm && fromPeak <= -h.tier.trailDrop) ||
        slot - h.entrySlot >= h.tier.maxHoldSlots;
      if (exit && orders.length < caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
        h.sellSent = true;
      }
    }

    // entries: conviction first, then guardrail fillers
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let committed = state.committedPositionCount();
    const guardrailLevel = elapsed > 40_000 && entriesMade < 20 ? 3 : GUARDRAIL.crossSol;

    const tryEnter = (mint: string, tier: Tier, level: number): boolean => {
      const t = tapes.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || t.traded || held.has(mint)) return false;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < level || realSol > MAX_REAL_SOL) return false;
      const crossSlot = t.cross.get(level);
      if (crossSlot === undefined || slot - crossSlot > FRESH_SLOTS) return false;
      const cap = state.maxBuyLamports(mint);
      const stake = BigInt(Math.floor(tier.stakeSol * SOL));
      const amount = cap < stake ? cap : stake;
      if (amount < BigInt(Math.floor(0.011 * SOL))) return false;
      if (free < amount + tx || orders.length >= caps.max_orders_per_batch) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 });
      free -= amount + tx;
      committed += 1;
      entriesMade += 1;
      t.traded = true;
      held.set(mint, {
        tier,
        entryPrice: t.lastPrice,
        peakPrice: t.lastPrice,
        entrySlot: slot,
        sellSent: false,
      });
      return true;
    };

    for (const mint of touched) {
      if (committed >= caps.max_open_positions) break;
      tryEnter(mint, CONVICTION, CONVICTION.crossSol);
    }
    if (entriesMade < GUARDRAIL_TARGET) {
      for (const mint of touched) {
        if (committed >= GUARDRAIL_MAX_SLOTS || entriesMade >= GUARDRAIL_TARGET) break;
        tryEnter(mint, GUARDRAIL, guardrailLevel);
      }
    }

    return orders;
  },
});
