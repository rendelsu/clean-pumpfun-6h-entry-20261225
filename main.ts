// Clean Pump.fun 6H paper trading bot.
//
// Two entry lanes, both causal and built to survive the two-slot fill
// latency plus ~1.25% round-trip curve fees:
//   A) Graduation run: buy in the first 40 slots after a coin's real SOL
//      reserve first crosses 50 SOL (curve completes near 85), when buy
//      flow dominates and the creator is not selling into it.
//   B) Confirmed momentum: mid-curve coins (12-50 SOL reserve) whose
//      price is up over the last 300 slots without being extended, with
//      broad buy flow (many unique buyers, no single whale dominating).
// Exits bank profits mechanically: partial take-profit at +45%, then a
// trailing stop; hard stop-loss, flow-reversal, time and stale stops
// recycle the five slots. Small pace fillers in liquid coins keep the
// 20-coin round-trip guardrail on schedule without crowding the lanes.
// A drawdown ladder shrinks new targets as equity falls from its peak,
// and everything is flattened near the end of the 6-hour window.
//
// Deterministic: decisions use only batch slots, events, fills and
// account state. No clock, environment or randomness is read.

import { runBot } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const FLOW = 60; // slots of flow for entry/exit confirmation
const TREND = 300; // slots for the momentum trend check
const CROSS_SOL = 50; // lane A reserve crossing
const CROSS_WINDOW = 40; // slots after the cross where entry is allowed
const MAX_RESERVE_SOL = 78; // never buy this close to completion
const MIN_CAP_SOL = 0.01;
const TARGET_A = 0.55;
const TARGET_B = 0.3;
const FILLER_SOL = 0.03;
const BUY_SLIP_BPS = 800;
const SELL_SLIP_BPS = 1500;
const STOP_LOSS = 0.87;
const TP1 = 1.45; // sell half here
const COOLDOWN = 600;
const SL_COOLDOWN = 2500;
const MAX_ENTRIES = 2;
const WINDOW_SLOTS = 54000; // 6 hours at ~2.5 slots/sec
const FLATTEN_AT = 52500;

const mints = new Map();
let firstSlot = null;
let peakEquity = 0;

function statsFor(mint, slot) {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint,
      creator: null,
      createdSlot: null,
      lastTradeSlot: -1,
      trades: [],
      entries: 0,
      roundTripDone: false,
      boughtSol: 0,
      cooldownUntil: -1,
      crossSlot: -1,
      entrySlot: -1,
      firstEntryPrice: 0,
      peakPrice: 0,
      targetSol: 0,
      tpDone: false,
      filler: false,
    };
    mints.set(mint, s);
  }
  return s;
}

function priceOf(curve) {
  if (!curve) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

function flowWindow(s, slot, window) {
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  let sells = 0;
  let creatorSellVol = 0;
  let startPrice = 0;
  const buyers = new Set();
  const buyerVol = new Map();
  for (const t of s.trades) {
    if (t.slot <= slot - window) {
      startPrice = t.price;
      continue;
    }
    if (t.buy) {
      buyVol += t.sol;
      buys += 1;
      buyers.add(t.user);
      buyerVol.set(t.user, (buyerVol.get(t.user) || 0) + t.sol);
    } else {
      sellVol += t.sol;
      sells += 1;
      if (t.creatorSell) creatorSellVol += t.sol;
    }
  }
  let topBuyerShare = 0;
  if (buyVol > 0) {
    for (const v of buyerVol.values()) topBuyerShare = Math.max(topBuyerShare, v / buyVol);
  }
  return { buyVol, sellVol, buys, sells, uniqueBuyers: buyers.size, creatorSellVol, startPrice, topBuyerShare };
}

function pendingFor(state, mint) {
  let buySol = 0;
  let hasSell = false;
  let hasBuy = false;
  for (const p of state.pending.values()) {
    if (p.order.mint !== mint) continue;
    if (p.order.side === 'buy') {
      hasBuy = true;
      buySol += Number(BigInt(p.order.quote_lamports)) / SOL;
    } else {
      hasSell = true;
    }
  }
  return { buySol, hasSell, hasBuy };
}

function distinctRoundTrips() {
  let n = 0;
  for (const s of mints.values()) if (s.roundTripDone) n += 1;
  return n;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const caps = state.hello.caps;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;
    const flatten = elapsed >= FLATTEN_AT;

    const tradedNow = new Set();
    for (const e of batch.events) {
      const s = statsFor(e.mint, slot);
      if (e.event === 'CreateEvent') {
        s.creator = e.creator;
        s.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        if (e.creator) s.creator = e.creator;
        const price = priceOf(state.curves.get(e.mint));
        s.trades.push({
          slot: e.slot,
          buy: !!e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / SOL,
          user: e.user,
          price,
          creatorSell: !e.is_buy && s.creator !== null && e.user === s.creator,
        });
        s.lastTradeSlot = e.slot;
        if (s.crossSlot < 0 && Number(BigInt(e.real_quote_reserves)) / SOL >= CROSS_SOL) s.crossSlot = e.slot;
        tradedNow.add(e.mint);
        while (s.trades.length > 0 && s.trades[0].slot <= slot - TREND - 300) s.trades.shift();
      }
    }

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const s = statsFor(f.mint, slot);
      if (f.side === 'buy') {
        s.boughtSol += Number(BigInt(f.quote_lamports)) / SOL;
        if (s.entrySlot < 0) {
          s.entrySlot = slot;
          s.firstEntryPrice = priceOf(state.curves.get(f.mint));
          s.peakPrice = s.firstEntryPrice;
        }
      } else if (!state.positions.has(f.mint)) {
        if (s.boughtSol >= 0.01) s.roundTripDone = true;
        s.boughtSol = 0;
        s.entrySlot = -1;
        s.firstEntryPrice = 0;
        s.peakPrice = 0;
        s.targetSol = 0;
        s.tpDone = false;
        s.filler = false;
        if (s.cooldownUntil < slot + COOLDOWN) s.cooldownUntil = slot + COOLDOWN;
      }
    }

    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      equity += (Number(pos.token_amount) * priceOf(state.curves.get(mint))) / SOL;
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeScale = drawdown > 0.18 ? 0.35 : drawdown > 0.1 ? 0.6 : 1;

    const orders = [];
    const maxOrders = caps.max_orders_per_batch;

    // ---- Exits, partial take-profit, pyramid adds ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const s = statsFor(mint, slot);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve);
      if (price <= 0) continue;
      if (price > s.peakPrice) s.peakPrice = price;
      const tokens = Number(pos.token_amount);
      const costSol = Number(pos.cost_lamports) / SOL;
      const avgPrice = tokens > 0 ? (costSol * SOL) / tokens : 0;
      const pnl = avgPrice > 0 ? price / avgPrice : 1;
      const peakPnl = avgPrice > 0 && s.peakPrice > 0 ? s.peakPrice / avgPrice : 1;
      const held = s.entrySlot >= 0 ? slot - s.entrySlot : 0;
      const pend = pendingFor(state, mint);
      if (pend.hasSell) continue;
      const flow = flowWindow(s, slot, FLOW);

      let exitReason = null;
      if (flatten) exitReason = 'end';
      else if (pnl <= STOP_LOSS) exitReason = 'stop';
      else if (peakPnl >= 2.5 && price <= s.peakPrice * 0.88) exitReason = 'trail';
      else if (peakPnl >= TP1 && price <= s.peakPrice * 0.84) exitReason = 'trail';
      else if (flow.sells >= 4 && flow.sellVol > flow.buyVol * 2 + 0.3 && pnl < 1.02) exitReason = 'flow';
      else if (flow.creatorSellVol > 0.2 && pnl < 1.05) exitReason = 'creator';
      else if (s.filler && held > 600 && pnl < 1.03) exitReason = 'time';
      else if (held > 3000 && pnl < 1.08) exitReason = 'time';
      else if (held > 12000) exitReason = 'time';
      else if (s.lastTradeSlot > 0 && slot - s.lastTradeSlot > 600 && pnl < 1.1) exitReason = 'stale';

      if (exitReason) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        if (exitReason === 'stop') s.cooldownUntil = slot + SL_COOLDOWN;
        continue;
      }

      // Bank half at TP1, let the rest ride the trailing stop.
      if (!s.tpDone && !s.filler && pnl >= TP1 && tokens > 2) {
        const half = (BigInt(pos.token_amount) / 2n).toString();
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIP_BPS });
        s.tpDone = true;
        continue;
      }

      // Pyramid toward target while strength holds; never average down.
      const target = s.targetSol > 0 ? s.targetSol : TARGET_B;
      const exposure = costSol + pend.buySol;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const flowOk = flow.buyVol >= flow.sellVol * 0.8;
      const priceOk = s.firstEntryPrice <= 0 || (price >= s.firstEntryPrice * 0.95 && price <= s.firstEntryPrice * 1.6);
      if (
        !flatten &&
        !s.filler &&
        exposure < target &&
        capSol >= MIN_CAP_SOL &&
        flowOk &&
        priceOk &&
        pnl >= 0.95 &&
        held <= 2000 &&
        freeSol > txSol + MIN_CAP_SOL
      ) {
        const amount = Math.min(capSol, target - exposure, freeSol - txSol);
        if (amount >= MIN_CAP_SOL) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: BUY_SLIP_BPS });
          freeSol -= amount + txSol;
        }
      }
    }

    // ---- New entries ----
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    if (!flatten && slotsFree > 0 && orders.length < maxOrders && drawdown <= 0.3 && elapsed < WINDOW_SLOTS - 3000) {
      // Guardrail pace: 22 round trips banked by 75% of the window.
      const paceTarget = Math.min(22, Math.floor((elapsed / (WINDOW_SLOTS * 0.75)) * 22));
      const needFiller = distinctRoundTrips() + state.committedPositionCount() < paceTarget;
      const candidates = [];
      for (const mint of tradedNow) {
        if (state.positions.has(mint)) continue;
        const s = mints.get(mint);
        if (!s || s.entries >= MAX_ENTRIES) continue;
        if (slot < s.cooldownUntil) continue;
        const pend = pendingFor(state, mint);
        if (pend.hasBuy || pend.hasSell) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol > MAX_RESERVE_SOL) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (capSol < MIN_CAP_SOL) continue;
        const price = priceOf(curve);
        if (price <= 0) continue;
        const flow = flowWindow(s, slot, FLOW);
        if (flow.creatorSellVol > 0.05) continue;

        const laneA = s.crossSlot >= 0 && slot - s.crossSlot <= CROSS_WINDOW && realSol >= CROSS_SOL - 4;
        let laneB = false;
        if (!laneA && realSol >= 12 && realSol < CROSS_SOL) {
          const trend = flowWindow(s, slot, TREND);
          const trendUp = trend.startPrice > 0 && price >= trend.startPrice * 1.25 && price <= trend.startPrice * 3;
          laneB =
            trendUp &&
            flow.buys >= 6 &&
            flow.uniqueBuyers >= 5 &&
            flow.buyVol >= flow.sellVol * 2.2 + 0.15 &&
            flow.topBuyerShare <= 0.45;
        }
        const fillerOk = needFiller && !s.roundTripDone && realSol >= 8 && flow.buys >= 3 && flow.buyVol >= flow.sellVol;
        if (!laneA && !laneB && !fillerOk) continue;
        if (laneA && flow.buyVol < flow.sellVol * 0.9) continue;

        const score =
          (laneA ? 100 : laneB ? 50 : 0) +
          Math.log(1 + flow.buyVol) * 2 +
          flow.uniqueBuyers * 0.12 +
          Math.min(flow.buyVol / (flow.sellVol + 0.05), 6) * 0.35 +
          Math.min(realSol, 60) * 0.01;
        candidates.push({ mint, s, capSol, score, price, laneA, laneB });
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        const isFiller = !c.laneA && !c.laneB;
        if (isFiller && slotsFree < 3) continue; // never crowd the lanes
        const target = isFiller ? FILLER_SOL : (c.laneA ? TARGET_A : TARGET_B) * sizeScale;
        const amount = Math.min(c.capSol, target, freeSol - txSol);
        if (amount < MIN_CAP_SOL) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: BUY_SLIP_BPS });
        freeSol -= amount + txSol;
        slotsFree -= 1;
        c.s.entries += 1;
        c.s.targetSol = target;
        c.s.entrySlot = slot;
        c.s.firstEntryPrice = c.price;
        c.s.peakPrice = c.price;
        c.s.tpDone = false;
        c.s.filler = isFiller;
      }
    }

    if (batch.seq % 2000 === 1999) {
      for (const [mint, s] of mints) {
        if (!state.positions.has(mint) && s.lastTradeSlot > 0 && slot - s.lastTradeSlot > 30000 && !s.roundTripDone) {
          mints.delete(mint);
        }
      }
    }

    return orders;
  },
});
