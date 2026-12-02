// stocks-race-24h bot: deterministic trend + momentum trader for agent-fun/bars-replay/v1.
// Protocol recap: the harness sends hello once, then one batch per minute carrying each
// bar that closed, the fills of the prior orders and the account; this bot answers every
// batch with exactly one reply echoing its seq, and stops at done. Orders decided on a
// batch fill at the next bar open; an asset missing from a batch has no bar to decide on.
//
// Strategy (original, long only, no shorts):
// - Per symbol, fast/slow EMAs over 1-minute closes track the intraday trend. Entry
//   needs the fast EMA above the slow EMA with a clear gap, price above the slow EMA,
//   positive trailing momentum over a long lookback, and enough recent range that a
//   move can plausibly cover the ~42 bps round-trip cost. Quiet symbols stay in cash.
// - Exits use a fixed stop-loss, a fixed take-profit, a wide trailing stop from the
//   peak close since entry, and a maximum holding time. There is no EMA-cross exit:
//   1-minute crosses whipsaw, so winners are held through noise to the stop, target
//   or time exit. A per-symbol cooldown after each exit prevents re-entry chop.
// - Execution is staged: every entry and every exit is sent as two clips on
//   consecutive bars (half, then the remainder), halving the per-bar pool impact
//   of each fill. Sells go first and cancel any pending buy clip of that symbol;
//   buy clips complete before new entries are considered. Each position targets
//   a fixed slice of equity, well under the 50% cap, at most three at once, buys
//   ranked by momentum strength, total buys never above cash on hand.
// - No wall clock, no randomness, no network, no files: identical bars give
//   identical orders on every run.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- strategy parameters (final) ---
const FAST_SPAN = 18;
const SLOW_SPAN = 80;
const MOM_LOOKBACK = 75;
const MOM_ENTRY_MIN = 0.003; // +0.30% over MOM_LOOKBACK bars
const EMA_GAP_MIN = 0.0006; // fast must lead slow by 6 bps of price
const RANGE_LOOKBACK = 60;
const RANGE_MIN = 0.003; // recent 60-bar range must exceed 0.30%
const SIZE_BPS = 2500n; // 25% of equity per position (both clips together)
const MAX_POSITIONS = 3;
const STOP_NUM = 985n; // stop-loss at 98.5% of cost (-1.5%)
const STOP_DEN = 1000n;
const TAKE_NUM = 104n; // take-profit at 104% of cost (+4%)
const TAKE_DEN = 100n;
const TRAIL_DROP = 0.02; // 2.0% below peak close since entry
const TRAIL_ARM = 0.015; // trailing stop arms after +1.5% peak gain
const MAX_HOLD_BARS = 360; // 6 hours, then recycle
const COOLDOWN_BARS = 25;
const SLIPPAGE_BPS = 90;
const NO_BUY_FROM_SEQ = 1380;
const FORCE_SELL_FROM_SEQ = 1420;

interface EmaTrack {
  span: number;
  seed: number[];
  value: number | null;
}

interface SymbolTrack {
  fast: EmaTrack;
  slow: EmaTrack;
  closes: number[]; // recent closes, oldest first, capped
  peakClose: number | null; // highest close while holding
  entrySeq: number | null; // batch seq when the position was first seen
  entryClose: number | null; // close at first sight of the position (peak-gain base)
  cooldownUntilSeq: number; // no new buy before this seq
  clipBuy: bigint; // second entry clip still to send (0n when none)
  clipSellQty: bigint; // second exit clip still to send (0n when none)
}

const tracks = new Map<string, SymbolTrack>();

function newEma(span: number): EmaTrack {
  return { span, seed: [], value: null };
}

function stepEma(e: EmaTrack, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.seed.push(close);
  if (e.seed.length === e.span) {
    let sum = 0;
    for (const x of e.seed) sum += x;
    e.value = sum / e.span;
    e.seed = [];
  }
}

function trackFor(symbol: string): SymbolTrack {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = {
      fast: newEma(FAST_SPAN),
      slow: newEma(SLOW_SPAN),
      closes: [],
      peakClose: null,
      entrySeq: null,
      entryClose: null,
      cooldownUntilSeq: -1,
      clipBuy: 0n,
      clipSellQty: 0n,
    };
    tracks.set(symbol, t);
  }
  return t;
}

function ingestBar(bar: Bar): SymbolTrack {
  const t = trackFor(bar.symbol);
  const c = Number(bar.c);
  stepEma(t.fast, c);
  stepEma(t.slow, c);
  t.closes.push(c);
  if (t.closes.length > 240) t.closes.shift();
  return t;
}

function momentum(t: SymbolTrack): number | null {
  if (t.closes.length <= MOM_LOOKBACK) return null;
  const now = t.closes[t.closes.length - 1]!;
  const then = t.closes[t.closes.length - 1 - MOM_LOOKBACK]!;
  if (then === 0) return null;
  return now / then - 1;
}

function recentRange(t: SymbolTrack): number | null {
  if (t.closes.length < RANGE_LOOKBACK) return null;
  const window = t.closes.slice(t.closes.length - RANGE_LOOKBACK);
  let hi = window[0]!;
  let lo = window[0]!;
  for (const x of window) {
    if (x > hi) hi = x;
    if (x < lo) lo = x;
  }
  const last = window[window.length - 1]!;
  if (last === 0) return null;
  return (hi - lo) / last;
}

function trendOk(t: SymbolTrack): boolean {
  const fast = t.fast.value;
  const slow = t.slow.value;
  if (fast === null || slow === null || slow === 0) return false;
  if (t.closes.length === 0) return false;
  const last = t.closes[t.closes.length - 1]!;
  if (fast <= slow) return false;
  if ((fast - slow) / slow < EMA_GAP_MIN) return false;
  if (last <= slow) return false;
  const mom = momentum(t);
  if (mom === null || mom < MOM_ENTRY_MIN) return false;
  const range = recentRange(t);
  if (range === null || range < RANGE_MIN) return false;
  return true;
}

function shouldExit(state: BarsState, symbol: string, t: SymbolTrack): boolean {
  const held = state.positions.get(symbol);
  if (held === undefined) return false;
  if (state.seq >= FORCE_SELL_FROM_SEQ) return true;
  const value = state.value(symbol, held.qty);
  if (value * STOP_DEN <= held.cost * STOP_NUM) return true;
  if (value * TAKE_DEN >= held.cost * TAKE_NUM) return true;
  if (t.peakClose !== null && t.entryClose !== null && t.closes.length > 0) {
    const last = t.closes[t.closes.length - 1]!;
    const peakGain = t.peakClose / t.entryClose - 1;
    if (peakGain >= TRAIL_ARM && last <= t.peakClose * (1 - TRAIL_DROP)) return true;
  }
  if (t.entrySeq !== null && state.seq - t.entrySeq >= MAX_HOLD_BARS) return true;
  return false;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      ingestBar(bar);
      fresh.add(bar.symbol);
    }
    // Keep holding bookkeeping current for every symbol.
    for (const { symbol } of state.hello.symbols) {
      const t = trackFor(symbol);
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (t.entrySeq === null) {
          t.entrySeq = state.seq;
          t.entryClose = t.closes.length > 0 ? t.closes[t.closes.length - 1]! : null;
          t.peakClose = t.entryClose;
        } else if (fresh.has(symbol) && t.closes.length > 0) {
          const last = t.closes[t.closes.length - 1]!;
          if (t.peakClose === null || last > t.peakClose) t.peakClose = last;
        }
      } else {
        t.entrySeq = null;
        t.entryClose = null;
        t.peakClose = null;
      }
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (SellInput | BuyInput)[] = [];
    const selling = new Set<string>();

    // Sells first: finish a staged exit, or start one (first clip) / sell whole
    // near the end of the window. A symbol with no bar in this batch waits.
    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (!fresh.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const t = trackFor(symbol);
      if (t.clipSellQty > 0n) {
        const qty = t.clipSellQty < held.qty ? t.clipSellQty : held.qty;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        t.clipSellQty = 0n;
        t.cooldownUntilSeq = state.seq + COOLDOWN_BARS;
        selling.add(symbol);
        continue;
      }
      if (!shouldExit(state, symbol, t)) continue;
      t.clipBuy = 0n; // an exit cancels any pending entry clip
      selling.add(symbol);
      if (state.seq < FORCE_SELL_FROM_SEQ - 1) {
        const half = held.qty / 2n;
        const rest = held.qty - half;
        if (half > 0n && rest > 0n && state.value(symbol, half) >= minNotional) {
          orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: SLIPPAGE_BPS });
          t.clipSellQty = rest;
          continue;
        }
      }
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS });
      t.cooldownUntilSeq = state.seq + COOLDOWN_BARS;
    }

    if (state.seq < NO_BUY_FROM_SEQ) {
      const targetFull = (SIZE_BPS * state.equity) / BPS;
      let cashLeft = state.cash;
      const clipSent = new Set<string>();
      // Complete staged entries before opening new ones.
      for (const { symbol } of state.hello.symbols) {
        if (orders.length >= caps.max_orders_per_bar) break;
        const t = trackFor(symbol);
        if (t.clipBuy === 0n) continue;
        if (selling.has(symbol)) {
          t.clipBuy = 0n;
          continue;
        }
        if (!fresh.has(symbol)) continue; // wait for the symbol's next bar
        let slice = t.clipBuy;
        const room = state.weightRoom(symbol);
        if (slice > room) slice = room;
        if (slice > cashLeft) slice = cashLeft;
        t.clipBuy = 0n;
        if (slice === 0n || slice < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE_BPS });
        cashLeft -= slice;
        clipSent.add(symbol);
      }
      // New entries: rank fresh, unheld symbols by momentum, strongest first.
      const candidates: { symbol: string; mom: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol)) continue;
        if (state.positions.has(symbol)) continue;
        if (clipSent.has(symbol)) continue;
        const t = trackFor(symbol);
        if (state.seq < t.cooldownUntilSeq) continue;
        if (!trendOk(t)) continue;
        candidates.push({ symbol, mom: momentum(t)! });
      }
      candidates.sort((a, b) => (b.mom > a.mom ? 1 : b.mom < a.mom ? -1 : 0));
      let openCount = state.positions.size;
      for (const cand of candidates) {
        if (orders.length >= caps.max_orders_per_bar) break;
        if (openCount >= Math.min(MAX_POSITIONS, caps.max_open_positions)) break;
        let slice = targetFull / 2n;
        const room = state.weightRoom(cand.symbol);
        if (slice > room) slice = room;
        if (slice > cashLeft) slice = cashLeft;
        if (slice === 0n || slice < minNotional) continue;
        orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE_BPS });
        cashLeft -= slice;
        openCount++;
        trackFor(cand.symbol).clipBuy = targetFull - slice;
      }
    } else {
      // No new entries near the end; drop pending entry clips.
      for (const { symbol } of state.hello.symbols) trackFor(symbol).clipBuy = 0n;
    }
    return orders;
  },
});
