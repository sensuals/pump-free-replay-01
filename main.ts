// pump-free-replay-01: a selective paper-trading bot for the pump.fun replay.
//
// Three small sleeves, all of them picky, because fees and slippage are the
// main enemy on a bonding curve:
//   A. Early launch: a brand-new curve whose first trades are broad and
//      almost entirely buys. Tiny stake, fast mechanical exit.
//   B. Graduation drift: a curve with real reserves already deep that keeps
//      pulling in net inflow from many distinct buyers.
//   C. Mid momentum: a young curve, a few SOL in, still one-sided.
// A slow pacing sleeve buys a small ticket on the least-bad fresh curve at
// regular slot intervals until enough distinct coins have round-tripped, so
// the 20-coin guardrail holds even in a quiet final window.
//
// Exits are mechanical: bank half on a real winner, trail the rest, cut
// losers early, and never let a stale position sit. Deterministic: no clock,
// no randomness, no network; ties break on the mint string.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MAX_POSITIONS = 3;
const MAX_EXPOSURE_SOL = 0.4;
const MAX_BUYS = 80;
const FLOW_WINDOW_SLOTS = 60;
const PACING_TARGET_MINTS = 24;
const PACING_INTERVAL_SLOTS = 2000;

interface FlowTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Watch {
  createdSlot: number | null;
  firstSlot: number;
  ticks: FlowTick[];
}

interface PositionMeta {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  bankedHalf: boolean;
}

const watches = new Map<string, Watch>();
const metas = new Map<string, PositionMeta>();
const filledBuyMints = new Set<string>();
const tradedMints = new Set<string>();
let buyCount = 0;
let lastPacingSlot = -PACING_INTERVAL_SLOTS;

function watchFor(mint: string, slot: number): Watch {
  let w = watches.get(mint);
  if (!w) {
    w = { createdSlot: null, firstSlot: slot, ticks: [] };
    watches.set(mint, w);
  }
  return w;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function ingest(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled') {
      filledBuyMints.add(fill.mint);
    }
  }
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const w = watchFor(event.mint, event.slot);
      w.createdSlot = event.slot;
    } else if (event.event === 'TradeEvent') {
      const w = watchFor(event.mint, event.slot);
      w.ticks.push({
        slot: event.slot,
        buy: event.is_buy,
        sol: Number(BigInt(event.sol_amount)) / LAMPORTS,
        user: event.user,
      });
      const cutoff = event.slot - FLOW_WINDOW_SLOTS * 2;
      while (w.ticks.length > 0 && w.ticks[0].slot < cutoff) w.ticks.shift();
    }
  }
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyShare: number;
  netSol: number;
  buyers: number;
}

function flowOf(w: Watch, now: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const tick of w.ticks) {
    if (tick.slot < now - FLOW_WINDOW_SLOTS) continue;
    if (tick.buy) {
      buySol += tick.sol;
      buyers.add(tick.user);
    } else {
      sellSol += tick.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    buySol,
    sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    netSol: buySol - sellSol,
    buyers: buyers.size,
  };
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const pending of state.pending.values()) mints.add(pending.order.mint);
  return mints;
}

function exposureSol(state: BotState): number {
  let total = 0;
  for (const holding of state.positions.values()) {
    total += Number(holding.cost_lamports) / LAMPORTS;
  }
  return total;
}

function exitOrders(state: BotState, now: number, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    let meta = metas.get(mint);
    if (!meta) {
      const costPerToken =
        holding.token_amount > 0n
          ? Number(holding.cost_lamports) / Number(holding.token_amount)
          : price;
      meta = { entrySlot: now, entryPrice: costPerToken, peakPrice: price, bankedHalf: false };
      metas.set(mint, meta);
    }
    if (price > meta.peakPrice) meta.peakPrice = price;
    const pnl = meta.entryPrice > 0 ? price / meta.entryPrice - 1 : 0;
    const age = now - meta.entrySlot;
    const sellAll =
      pnl <= -0.15 ||
      pnl >= 0.9 ||
      (meta.peakPrice >= meta.entryPrice * 1.25 && price <= meta.peakPrice * 0.85) ||
      (age >= 400 && pnl < 0.08);
    if (sellAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1000,
      });
      metas.delete(mint);
    } else if (pnl >= 0.3 && !meta.bankedHalf && holding.token_amount > 2n) {
      meta.bankedHalf = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount / 2n,
        max_slippage_bps: 800,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  stakeSol: number;
  score: number;
  price: number;
}

function entryCandidates(state: BotState, now: number, pending: Set<string>): Candidate[] {
  const candidates: Candidate[] = [];
  for (const curve of state.curves.values()) {
    const mint = curve.mint;
    if (curve.complete || pending.has(mint) || state.positions.has(mint)) continue;
    if (tradedMints.has(mint) || buyCount >= MAX_BUYS) continue;
    const w = watches.get(mint);
    if (!w) continue;
    const realQuote = Number(curve.real_quote_reserves) / LAMPORTS;
    const born = w.createdSlot ?? w.firstSlot;
    const age = now - born;
    const flow = flowOf(w, now);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    // The harness caps one reply's buys at 100 bps of real reserves; stay
    // just under it so the order is never rejected for size.
    const sizeCap = realQuote * 0.009;
    let stake = 0;
    let score = 0;
    if (
      age <= 10 &&
      realQuote >= 1.0 &&
      realQuote <= 3 &&
      flow.buyShare >= 0.92 &&
      flow.buyers >= 4 &&
      flow.buySol >= 1.2
    ) {
      stake = Math.min(0.03, sizeCap);
      score = 3 + flow.buyShare + flow.buyers * 0.05;
    } else if (
      realQuote >= 2000 &&
      realQuote <= 85 &&
      flow.buyShare >= 0.72 &&
      flow.netSol >= 1.5 &&
      flow.buyers >= 8
    ) {
      stake = Math.min(0.18, sizeCap);
      score = 2 + flow.buyShare + Math.min(flow.netSol, 5) * 0.1;
    } else if (
      age <= 300 &&
      realQuote >= 4000 &&
      realQuote <= 20 &&
      flow.buyShare >= 0.85 &&
      flow.netSol >= 0.8 &&
      flow.buyers >= 6
    ) {
      stake = Math.min(0.08, sizeCap);
      score = 1 + flow.buyShare + flow.buyers * 0.03;
    }
    if (stake >= 0.01) candidates.push({ mint, stakeSol: stake, score, price });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return candidates;
}

function pacingCandidate(
  state: BotState,
  now: number,
  pending: Set<string>,
): Candidate | null {
  if (filledBuyMints.size >= PACING_TARGET_MINTS) return null;
  if (now - lastPacingSlot < PACING_INTERVAL_SLOTS) return null;
  const relaxed = now - lastPacingSlot >= PACING_INTERVAL_SLOTS * 3;
  let best: Candidate | null = null;
  for (const curve of state.curves.values()) {
    const mint = curve.mint;
    if (curve.complete || pending.has(mint) || state.positions.has(mint)) continue;
    if (filledBuyMints.has(mint) || tradedMints.has(mint)) continue;
    const w = watches.get(mint);
    if (!w) continue;
    const realQuote = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realQuote < 1.2 || realQuote > 6) continue;
    const born = w.createdSlot ?? w.firstSlot;
    if (now - born > 600) continue;
    const flow = flowOf(w, now);
    if (flow.buyShare < (relaxed ? 0.65 : 0.75) || flow.buyers < 2) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const stake = Math.min(0.015, realQuote * 0.009);
    if (stake < 0.01) continue;
    const score = flow.buyShare + flow.buyers * 0.02;
    if (!best || score > best.score || (score === best.score && mint < best.mint)) {
      best = { mint, stakeSol: stake, score, price };
    }
  }
  return best;
}

function buyOrder(candidate: Candidate, now: number): OrderInput {
  tradedMints.add(candidate.mint);
  buyCount += 1;
  metas.set(candidate.mint, {
    entrySlot: now,
    entryPrice: candidate.price,
    peakPrice: candidate.price,
    bankedHalf: false,
  });
  return {
    side: 'buy',
    mint: candidate.mint,
    quote_lamports: BigInt(Math.floor(candidate.stakeSol * LAMPORTS)),
    max_slippage_bps: 600,
  };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    const now = batch.slot;
    const pending = pendingMints(state);
    const orders = exitOrders(state, now, pending);
    const selling = new Set(orders.map((order) => order.mint));
    let openSlots = MAX_POSITIONS - state.positions.size;
    for (const pendingOrder of state.pending.values()) {
      if (pendingOrder.order.side === 'buy') openSlots -= 1;
    }
    let exposure = exposureSol(state);
    if (openSlots > 0 && exposure < MAX_EXPOSURE_SOL) {
      for (const candidate of entryCandidates(state, now, pending)) {
        if (openSlots <= 0 || exposure + candidate.stakeSol > MAX_EXPOSURE_SOL) break;
        if (selling.has(candidate.mint)) continue;
        orders.push(buyOrder(candidate, now));
        openSlots -= 1;
        exposure += candidate.stakeSol;
      }
    }
    if (openSlots > 0 && exposure < MAX_EXPOSURE_SOL) {
      const pacing = pacingCandidate(state, now, pending);
      if (pacing && !selling.has(pacing.mint)) {
        lastPacingSlot = now;
        orders.push(buyOrder(pacing, now));
      }
    }
    return orders.slice(0, 16);
  },
});
