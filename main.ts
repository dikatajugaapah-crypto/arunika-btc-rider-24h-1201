// Arunika BTC Rider - slow-trend long-only bot for btc-race-24h-20261201-1800.
//
// Design (written fresh for this bounty; no baseline code reused):
// 1-minute bars of cbBTC are extremely choppy: a fast EMA crossover (8/21)
// whipsaws dozens of times in the 24h dev window and loses money after the
// ~26 bps full-size round-trip cost. This bot therefore trades only the slow
// trend, a few times per day at most:
//   - EMA(60) vs EMA(120), each seeded as the mean of its first span of closes.
//   - Entry when the fast-minus-slow gap crosses UP through +10 bps (not
//     merely through zero) while the close sits above the slow EMA: the trend
//     must be established, not just flickering across the line.
//   - Exit on any of: the gap crossing back below zero, a 3% trailing stop
//     off the position's peak value, or a 3% hard stop off its cost.
//   - A 30-bar cooldown after an exit, so one choppy turn cannot re-enter
//     immediately into the same noise.
//   - Full equity on entry (one symbol, one position, long only), because a
//     partial stake would dilute the few real moves the window offers.
// Deterministic: float64 EMAs on + - * / only, no clock, no randomness, no
// environment reads; the same bars always give the same orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 60;
const SLOW_BARS = 120;
/** Entry needs the EMA gap to cross up through this many bps. */
const ENTRY_GAP_BPS = 10;
/** Trailing stop: exit when the position is worth this far under its peak. */
const TRAIL_BPS = 300;
/** Hard stop: exit when the position is worth this far under its cost. */
const STOP_BPS = 300;
/** Bars to wait after an exit before a new entry. */
const COOLDOWN_BARS = 30;
const MAX_SLIPPAGE_BPS = 100;

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  /** fast - slow in bps of the close, after the previous bar (null until both set). */
  gapPrev: number | null;
  /** The same, after this bar. */
  gapNow: number | null;
}

const series = new Map<string, Series>();
/** Peak value (quote units) of the currently held position, 0n when flat. */
let peakValue = 0n;
/** Seq of the bar on which the last exit was decided, for the cooldown. */
let lastExitSeq = -1_000_000;

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_BARS, warm: [], value: null },
      slow: { span: SLOW_BARS, warm: [], value: null },
      gapPrev: null,
      gapNow: null,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  step(s.fast, c);
  step(s.slow, c);
  s.gapPrev = s.gapNow;
  s.gapNow =
    s.fast.value !== null && s.slow.value !== null
      ? ((s.fast.value - s.slow.value) / c) * 10_000
      : null;
  return s;
}

await runBars({
  onBatch(state, batch) {
    const enter = new Set<string>();
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const s = push(bar);
      fresh.add(bar.symbol);
      if (s.gapPrev === null || s.gapNow === null) continue;
      // Gap crossing up through the entry threshold, close above the slow EMA.
      if (s.gapNow > ENTRY_GAP_BPS && s.gapPrev <= ENTRY_GAP_BPS && Number(bar.c) > (s.slow.value ?? 0)) {
        enter.add(bar.symbol);
      }
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const held = state.positions.get(symbol);
      const s = series.get(symbol);
      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        if (value > peakValue) peakValue = value;
        const crossBack = s !== undefined && s.gapPrev !== null && s.gapNow !== null && s.gapNow < 0 && s.gapPrev >= 0;
        const trailHit = peakValue > 0n && value * 10_000n <= peakValue * BigInt(10_000 - TRAIL_BPS);
        const stopHit = value * 10_000n <= held.cost * BigInt(10_000 - STOP_BPS);
        if (crossBack || trailHit || stopHit) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          peakValue = 0n;
          lastExitSeq = state.seq;
        }
      } else if (enter.has(symbol) && state.seq - lastExitSeq >= COOLDOWN_BARS) {
        entries.push(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = slots - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }
    return orders;
  },
  onDone(state, _done) {
    // Nothing to persist: the run is fully determined by the bars it saw.
    void state;
  },
});
