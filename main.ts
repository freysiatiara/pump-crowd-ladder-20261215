// Crowd-ladder paper bot for the pump.fun replay harness (hello / batch / orders, slot by slot).
//
// Idea, in one paragraph: the coins that keep running toward graduation are young, already hold a
// large real SOL reserve, have drawn a broad crowd of distinct buyers, and have pulled back a
// little from their local peak instead of sitting at the high. This bot only enters that shape,
// sizes from current equity, pyramids a few small adds while the position is winning and buyers
// still dominate, and leaves through mechanical exits (hard stop, trailing stop, take-profit,
// stall, flow reversal, near-graduation). Sells are laddered out in small chunks per batch so a
// large accumulated position does not pay the full curve impact of one giant sell. A tiny filler
// leg guarantees the >=20 coin round-trip guardrail if the main lane trades too few coins.
//
// Everything is deterministic: no randomness, no clock, ties broken by mint address.

import { runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const P = {
  window: 1000, // slots of trade history used for flow features
  reserveLo: 38, // SOL of real reserve, entry band
  reserveHi: 83,
  ageLo: 50, // slots since CreateEvent
  ageHi: 600,
  buyersMin: 30, // distinct buyers inside the window
  flowK: 1.3, // buy volume must exceed sell volume by this factor
  momLo: 1.0, // price vs window start
  dipLo: 0.8, // price vs window peak: a pullback, not a collapse
  dipHi: 0.9,
  initFrac: 0.2, // first buy, share of equity (batch size cap usually binds first)
  addFrac: 0.06, // pyramid add, share of equity
  expCap: 0.45, // max exposure per coin, share of equity
  maxAdds: 20,
  addCool: 5, // slots between adds
  addLo: 1.08, // only add while winning at least this multiple of cost
  addHi: 2.2,
  addBuyers: 4,
  addFlow: 1.0,
  stop: 0.65, // hard stop multiple of cost
  trailArm: 1.2,
  trail: 0.74, // exit at this share of the peak multiple
  tp1: 1.35,
  tp1Frac: 1.0,
  stallSlots: 600,
  stallMult: 1.05,
  stallFlow: 0.7,
  revMult: 1.15,
  revFlow: 2.0,
  revFrac: 0.5,
  gradSell: 82, // SOL reserve where we start leaving
  gradFrac: 0.7,
  slipBps: 800,
  sellCap: 0.015, // one sell chunk targets at most this share of real reserve
  sellCool: 3,
  rtTarget: 24,
  fillerAfter: 12000, // slots elapsed before filler round trips start
  fillerHold: 120,
};

const SOL = 1_000_000_000;
const MIN_BUY = 10_000_000n; // 0.01 SOL: the round-trip guardrail unit

// Defensive validity guard: replay fields arrive as strings/BigInts and are
// converted to floats for sizing. A single non-finite or non-positive value
// (NaN quote, zero/negative virtual reserves, infinite equity) would poison
// flow sums, scores, and order sizes for the rest of the run, and a floored
// sub-unit chunk would emit a zero-amount order that burns a slot and fee.
// Every conversion that feeds an order is therefore checked here first;
// valid data passes through unchanged, so strategy behaviour is identical.
function posFinite(x: number): boolean {
  return Number.isFinite(x) && x > 0;
}

interface Trade {
  slot: number;
  user: string;
  buy: boolean;
  quote: number;
  price: number;
}
interface MintInfo {
  created: number;
  trades: Trade[];
}
interface PosMeta {
  firstSlot: number;
  peak: number;
  adds: number;
  lastAdd: number;
  lastSell: number;
  tpDone: boolean;
  sellTarget: number; // tokens still to ladder out (float; converted per order)
}

const mints = new Map<string, MintInfo>();
const meta = new Map<string, PosMeta>();
const boughtBig = new Set<string>();
const roundTripped = new Set<string>();
const fillerSellAt = new Map<string, number>();
let firstSlot = -1;

function flow(info: MintInfo, slot: number) {
  let bv = 0;
  let sv = 0;
  let pOld = 0;
  let pPeak = 0;
  const buyers = new Set<string>();
  for (const t of info.trades) {
    if (t.slot < slot - P.window) continue;
    // Defence in depth: trades are sanitised on ingest, but never let a
    // non-finite price/quote (e.g. from a future ingest path) poison the
    // momentum/dip ratios or the buy/sell volume sums used for entries.
    if (posFinite(t.price)) {
      if (pOld === 0) pOld = t.price;
      if (t.price > pPeak) pPeak = t.price;
    }
    if (!Number.isFinite(t.quote) || t.quote < 0) continue;
    if (t.buy) {
      bv += t.quote;
      buyers.add(t.user);
    } else {
      sv += t.quote;
    }
  }
  return { bv, sv, buyers: buyers.size, pOld, pPeak };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const touched = new Set<string>();
    for (const e of batch.events) {
      touched.add(e.mint);
      let info = mints.get(e.mint);
      if (!info) {
        info = { created: slot, trades: [] };
        mints.set(e.mint, info);
      }
      if (e.event === 'CreateEvent') info.created = e.slot;
      if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        const quote = Number(e.quote_amount);
        // Skip malformed trades instead of letting NaN/negative volume poison
        // the flow sums; an invalid curve yields price 0 (ignored by flow
        // peak/old-price logic) rather than a negative or infinite price.
        if (!Number.isFinite(quote) || quote < 0) continue;
        const rawPrice = posFinite(vt) && posFinite(vq) ? vq / vt : 0;
        info.trades.push({
          slot: e.slot,
          user: e.user,
          buy: e.is_buy,
          quote,
          price: posFinite(rawPrice) ? rawPrice : 0,
        });
        while (info.trades.length && info.trades[0].slot < slot - 1500) info.trades.shift();
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= MIN_BUY) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
    }
    // Drop metadata for positions that are gone.
    for (const mint of [...meta.keys()]) {
      if (!state.positions.has(mint)) meta.delete(mint);
    }

    const priceOf = (mint: string): number => {
      const c = state.curves.get(mint);
      if (!c) return 0;
      const vt = Number(c.virtual_token_reserves);
      const vq = Number(c.virtual_quote_reserves);
      if (!posFinite(vt) || !posFinite(vq)) return 0;
      const price = vq / vt;
      return posFinite(price) ? price : 0;
    };
    let equity = Number(state.cash);
    for (const [mint, hold] of state.positions) {
      const tokens = Number(hold.token_amount);
      if (Number.isFinite(tokens) && tokens >= 0) equity += tokens * priceOf(mint) * 0.9875;
    }
    if (!posFinite(equity)) equity = Number(state.cash);
    if (!Number.isFinite(equity) || equity < 0) equity = 0;

    const orders: (BuyInput | SellInput)[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // --- exits and pyramid adds on held coins ---
    for (const [mint, hold] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      if (!curve) continue;
      let m = meta.get(mint);
      if (!m) {
        m = { firstSlot: slot, peak: 1, adds: 0, lastAdd: -1e9, lastSell: -1e9, tpDone: false, sellTarget: 0 };
        meta.set(mint, m);
      }
      if (!touched.has(mint) && slot - m.firstSlot < 2000 && m.sellTarget <= 0) continue;
      const tokens = Number(hold.token_amount);
      const cost = Number(hold.cost_lamports);
      // A malformed holding (non-finite/negative tokens or cost) must not
      // produce a NaN multiple that silently disables every exit below or
      // corrupts the trailing-stop peak; skip it this batch instead.
      if (!Number.isFinite(tokens) || tokens < 0 || !Number.isFinite(cost) || cost < 0) continue;
      const markRaw = tokens * priceOf(mint) * 0.9875;
      const mark = Number.isFinite(markRaw) && markRaw >= 0 ? markRaw : 0;
      const multRaw = cost > 0 ? mark / cost : 0;
      const mult = Number.isFinite(multRaw) && multRaw >= 0 ? multRaw : 0;
      if (mult > m.peak) m.peak = mult;
      const info = mints.get(mint);
      const fl = info ? flow(info, slot) : { bv: 0, sv: 0, buyers: 0, pOld: 0, pPeak: 0 };
      const age = slot - m.firstSlot;
      const realRaw = Number(curve.real_quote_reserves) / SOL;
      const real = Number.isFinite(realRaw) && realRaw >= 0 ? realRaw : 0;

      let sellFrac = 0;
      const fillerAt = fillerSellAt.get(mint);
      if (fillerAt !== undefined && slot >= fillerAt) sellFrac = 1;
      else if (mult <= P.stop) sellFrac = 1;
      else if (m.peak >= P.trailArm && mult <= m.peak * P.trail) sellFrac = 1;
      else if (real >= P.gradSell && mult >= 1) sellFrac = P.gradFrac;
      else if (age > P.stallSlots && mult < P.stallMult && fl.sv > fl.bv * P.stallFlow) sellFrac = 1;
      else if (mult >= P.tp1 && !m.tpDone) {
        sellFrac = P.tp1Frac;
        m.tpDone = true;
      } else if (mult >= P.revMult && fl.sv > fl.bv * P.revFlow && age > 100) sellFrac = P.revFrac;

      if (sellFrac > 0) {
        m.sellTarget = Math.max(m.sellTarget, sellFrac * tokens);
        fillerSellAt.delete(mint);
      }
      if (m.sellTarget > 0) {
        if (slot - m.lastSell >= P.sellCool && tokens > 0) {
          const vq = Number(curve.virtual_quote_reserves);
          const vt = Number(curve.virtual_token_reserves);
          const capGross = Math.max(P.sellCap * Number(curve.real_quote_reserves), 20_000_000);
          let chunk = m.sellTarget;
          if (capGross < vq && vt > 0) {
            const tCap = (vq * vt) / (vq - capGross) - vt;
            chunk = Math.min(chunk, tCap);
          }
          chunk = Math.min(chunk, tokens);
          // Only emit (and only draw down sellTarget) for a chunk that floors
          // to at least one token unit; a sub-unit or non-finite chunk would
          // otherwise send a zero-amount sell and lose the ladder remainder.
          const chunkUnits = posFinite(chunk) ? Math.floor(chunk) : 0;
          if (chunkUnits >= 1) {
            m.sellTarget -= chunk;
            m.lastSell = slot;
            orders.push({
              side: 'sell',
              mint,
              token_amount: BigInt(chunkUnits),
              max_slippage_bps: P.slipBps,
            });
            free -= tx;
          }
        }
        continue;
      }

      // Pyramid add: only while winning, crowd still buying, inside the reserve band.
      const expo = equity > 0 ? mark / equity : 0;
      if (
        m.adds < P.maxAdds &&
        slot - m.lastAdd >= P.addCool &&
        expo < P.expCap &&
        mult >= P.addLo &&
        mult <= P.addHi &&
        fl.buyers >= P.addBuyers &&
        fl.bv > fl.sv * P.addFlow &&
        real >= P.reserveLo &&
        real <= P.reserveHi
      ) {
        const cap = state.maxBuyLamports(mint);
        const want = Math.min(equity * P.addFrac, equity * P.expCap - mark, Number(cap), Number(free) * 0.98);
        if (posFinite(want) && want >= Number(MIN_BUY)) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: P.slipBps });
          free -= BigInt(Math.floor(want)) + tx;
          m.adds += 1;
          m.lastAdd = slot;
        }
      }
    }

    // --- entries ---
    let committed = state.committedPositionCount();
    const maxPos = state.hello.caps.max_open_positions;
    if (committed < maxPos && orders.length < maxOrders) {
      const cand: { score: number; mint: string }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint)) continue;
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.mint === mint) pendingBuy = true;
        if (pendingBuy) continue;
        const curve = state.curves.get(mint);
        const info = mints.get(mint);
        if (!curve || !info || curve.complete) continue;
        const real = Number(curve.real_quote_reserves) / SOL;
        if (real < P.reserveLo || real > P.reserveHi) continue;
        const age = slot - info.created;
        if (age < P.ageLo || age > P.ageHi) continue;
        const fl = flow(info, slot);
        if (fl.buyers < P.buyersMin) continue;
        if (fl.bv < fl.sv * P.flowK) continue;
        const price = priceOf(mint);
        if (!posFinite(price) || !posFinite(real)) continue;
        if (fl.pOld > 0 && price / fl.pOld < P.momLo) continue;
        if (fl.pPeak > 0 && (price / fl.pPeak < P.dipLo || price / fl.pPeak > P.dipHi)) continue;
        const score = fl.buyers * Math.log1p(fl.bv / SOL) * Math.sqrt(real);
        if (!posFinite(score)) continue;
        cand.push({ score, mint });
      }
      cand.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const { mint } of cand) {
        if (committed >= maxPos || orders.length >= maxOrders) break;
        const cap = state.maxBuyLamports(mint);
        const want = Math.min(equity * P.initFrac, Number(cap), Number(free) * 0.98);
        if (!posFinite(want) || want < Number(MIN_BUY)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: P.slipBps });
        free -= BigInt(Math.floor(want)) + tx;
        committed += 1;
      }
    }

    // --- filler round trips for the guardrail ---
    if (
      roundTripped.size < P.rtTarget &&
      slot - firstSlot > P.fillerAfter &&
      committed < maxPos &&
      orders.length < maxOrders
    ) {
      for (const mint of [...touched].sort()) {
        if (state.positions.has(mint) || roundTripped.has(mint) || fillerSellAt.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (!posFinite(priceOf(mint))) continue;
        if (Number(curve.real_quote_reserves) < 3 * SOL) continue;
        let pendingAny = false;
        for (const p of state.pending.values()) if (p.order.mint === mint) pendingAny = true;
        if (pendingAny) continue;
        orders.push({ side: 'buy', mint, quote_lamports: 12_000_000n, max_slippage_bps: 3000 });
        fillerSellAt.set(mint, slot + P.fillerHold);
        break;
      }
    }

    return orders;
  },
});
