// Pump-6h-Paper-Sniper: launch sniper with pyramiding into strength.
//
// Idea, tuned on the kit's dev window with a local simulator:
//  - Enter only very young curves (age <= 3 slots) that already hold some real
//    SOL, whose creator bought at most 2.5 SOL in the create slot, that no
//    more than 10 other wallets have bought yet, and whose creator has not
//    sold. The first ticket is tiny (0.005 SOL, and never more than the
//    harness cap of 1% of the curve's real reserve) and refuses to chase a
//    price that moved more than 2% during the fill latency.
//  - Pyramid only into strength: add a much larger tranche (again capped at
//    1% of real reserve) only once the price is at least 20% above the last
//    buy's decision price and at least 5 slots have passed, up to 5 adds.
//    False starts therefore cost the tiny first ticket; the rare runner gets
//    real size while it is still climbing.
//  - Exit whole on the first of: value at 3x cost, value down 30% from cost,
//    a 40% fall from the best value once it had reached +20%, 1000 slots
//    held, the creator selling, or 80 slots without a trade. The stop was
//    tightened from -70% after the kit's stress copies showed the dev score
//    leaning on a few coins while most rebuilt windows bled: cutting losers
//    earlier keeps most of the upside and shrinks the typical loss. A later
//    stress retest (10 rebuilt copies) favoured going further the same way:
//    quartering the first ticket, a -30% stop and at most 5 adds improved
//    9 of the 10 copies against the previous settings and cut the median
//    copy's loss by about a third, at some cost to the dev window's score.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over
// insertion-ordered maps fed by the batch stream, so the two graded
// executions produce identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const CURVE_FEE_BPS = 125n; // protocol + creator fee taken on a sell

const P = {
  maxAge: 3, // slots since CreateEvent for a first buy
  firstTicket: 5_000_000n, // 0.005 SOL
  minBuy: 5_000_000n, // smallest buy worth the tx fee
  minRealSol: 300_000_000n, // curve real SOL window at entry
  maxRealSol: 30_000_000_000n,
  maxDevBuy: 2_500_000_000n, // creator's create-slot buys, at most
  maxBuyers: 10, // distinct non-creator buyers before entry, at most
  buySlippageBps: 200, // refuse a buy whose price jumped >2% in latency
  maxAdds: 5,
  addStepBps: 2_000n, // add only >=20% above the last buy's price
  addDelay: 5, // slots between buys on one coin
  addTicket: 2_000_000_000n, // per add, capped by the 1%-of-reserve rule
  takeProfitBps: 20_000n, // exit at 3x cost
  stopLossBps: 3_000n, // exit at -30% of cost
  trailArmBps: 2_000n, // trailing stop arms at +20%
  trailBps: 4_000n, // ...and exits on a 40% fall from the best value
  maxHold: 1_000, // slots
  staleSlots: 80, // exit when no trade has hit the coin for this long
};

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  devSold: boolean;
  lastTradeSlot: number;
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

/** Lamports a sell of `tokens` would return against reserves (vq, vt), after curve fees. */
function liquidationValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();

function noteEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        devBuy: 0n,
        buyers: new Set(),
        devSold: false,
        lastTradeSlot: e.slot,
        buysSent: 0,
        lastBuyVq: 0n,
        lastBuyVt: 1n,
        lastBuySlot: 0,
        done: false,
        complete: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      c.lastTradeSlot = e.slot;
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        if (isDev && e.slot === c.createSlot) c.devBuy += BigInt(e.sol_amount);
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true;
        c.done = true;
      }
    }
  }
}

function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  noteEvents(batch);
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
  for (const m of batch.marks) {
    marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
  }

  // Track fills: cost basis includes every tx fee we actually paid.
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      selling.delete(f.mint);
      continue;
    }
    const h = held.get(f.mint);
    if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
    if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
      held.set(f.mint, {
        openedSlot: f.slot,
        txPaid: BigInt(f.tx_fee_lamports),
        best: 0n,
        devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
      });
    }
  }
  for (const mint of [...selling]) {
    if (!pendingSide(state, mint, 'sell')) selling.delete(mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint) && !pendingSide(state, mint, 'buy')) {
      held.delete(mint);
    }
  }

  // Exits first, so a reply never spends cash a sell is about to free.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (selling.has(mint)) continue;
    const c = coins.get(mint);
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
      held.set(mint, h);
    }
    let mk = marks.get(mint);
    if (mk === undefined) {
      const cv = state.curves.get(mint);
      if (cv === undefined) continue;
      mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
    }
    const value = liquidationValue(pos.token_amount, mk.vq, mk.vt) - tx;
    const basis = pos.cost_lamports + h.txPaid;
    if (value > h.best) h.best = value;
    let exit = false;
    if (basis > 0n) {
      if (value * BPS >= basis * (BPS + P.takeProfitBps)) exit = true;
      if (value * BPS <= basis * (BPS - P.stopLossBps)) exit = true;
      if (h.best * BPS >= basis * (BPS + P.trailArmBps) && value * BPS <= h.best * (BPS - P.trailBps)) {
        exit = true;
      }
    }
    if (state.slot - h.openedSlot >= P.maxHold) exit = true;
    if (c !== undefined) {
      if (c.devSold && !h.devSoldAtOpen) exit = true;
      if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
    }
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    selling.add(mint);
    if (c !== undefined) c.done = true;
  }

  // Entries and pyramid adds.
  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  let open = state.committedPositionCount();
  for (const c of coins.values()) {
    if (orders.length >= cap) break;
    if (c.done || c.complete) continue;
    const age = state.slot - c.createSlot;
    const isAdd = c.buysSent > 0;
    if (!isAdd && age > P.maxAge) {
      c.done = true;
      continue;
    }
    if (isAdd) {
      if (c.buysSent > P.maxAdds) continue;
      if (!state.positions.has(c.mint) || selling.has(c.mint) || pendingSide(state, c.mint, 'buy')) continue;
    } else if (open >= state.hello.caps.max_open_positions) {
      continue;
    }
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) continue;
    if (c.devSold) {
      if (!isAdd) c.done = true;
      continue;
    }
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;

    if (isAdd) {
      // Pyramid into strength only: price at least 20% over the last buy.
      if (state.slot - c.lastBuySlot < P.addDelay) continue;
      if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * (BPS + P.addStepBps)) continue;
      const capBuy = state.maxBuyLamports(c.mint);
      const amount = P.addTicket < capBuy ? P.addTicket : capBuy;
      if (amount < P.minBuy || free < amount + tx * 6n) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
      free -= amount + tx;
      c.buysSent += 1;
      c.lastBuyVq = vq;
      c.lastBuyVt = vt;
      c.lastBuySlot = state.slot;
      continue;
    }

    // First buy: the rug filter.
    const rq = curve.real_quote_reserves;
    if (rq < P.minRealSol || rq > P.maxRealSol) continue;
    if (c.devBuy > P.maxDevBuy) continue;
    if (c.buyers.size > P.maxBuyers) continue;
    const capBuy = state.maxBuyLamports(c.mint);
    const amount = P.firstTicket < capBuy ? P.firstTicket : capBuy;
    if (amount < P.minBuy) continue;
    if (free < amount + tx * 6n) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
    free -= amount + tx;
    c.buysSent += 1;
    c.lastBuyVq = vq;
    c.lastBuyVt = vt;
    c.lastBuySlot = state.slot;
    open += 1;
  }
  return orders;
}

await runBot({ onBatch });
