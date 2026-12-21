// Solana 1H paper bot: washout selection with a momentum-escalation gate.
//
// The scored window is 72 hourly bars that do not exist yet when this is
// written, so nothing here is fitted to a schedule. The bot reads only the
// closes it has already been sent and rebalances toward target weights
// every 6 bars:
//
//   - Selection. Each symbol gets a washout score (how far it sits below
//     its 24-bar EMA and its 24-bar high, plus its short-term dip) blended
//     toward a momentum score (24-bar return, EMA8/24 trend, 6-bar return)
//     as the regime gate opens. Scores pass through a softmax and are
//     mixed with a small equal-weight core, so the book always holds some
//     of every name and tilts hard toward the relative washouts.
//   - Exposure. Total exposure rests near 20% of equity while the median
//     24-bar return of the universe is weak, which is where the bot gains
//     on buy-and-hold in a falling window: most capital sits in cash. When
//     that median clears roughly +4.5% the gate opens and exposure ramps
//     toward 75%, at most 4 points per rebalance, so a broad rally is
//     ridden rather than watched. The slow ramp is deliberate hysteresis:
//     it stops the gate whipsawing the book and paying the 10 bps fee,
//     5 bps slippage and pool impact on every flip.
//   - Turnover. A position is only resized when its target differs from
//     its current weight by more than 4% of equity. On the published dev
//     window that wide no-trade band was the single biggest saver: tighter
//     bands churned fees and finished far behind. A trade floor guards
//     the minimum-trades rule: late in the window, if too few fills have
//     landed, the band collapses so the guardrail is met with room.
//   - Orders. Sells go first and never fund buys in the same reply (the
//     harness settles them at the next open); the matching buys are sent
//     on the following bar with the proceeds in cash. Every order carries
//     a 120 bps max-slippage cap, so a fill that would land far from the
//     decision close is refused and simply retried at the next rebalance
//     if the target still wants it. Positions are left open at the end;
//     the harness flattens them at the last close.
//
// Deterministic: no clock, no environment, no randomness, no network.
// Same bars in, same orders out.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const EXPO_DOWN = 0.2;
const EXPO_UP = 0.75;
const EXPO_STEP = 0.04;
const GATE_SHIFT = 0.045;
const GATE_SCALE = 0.02;
const TEMP = 0.05;
const MIX = 0.8;
const BAND = 0.04;
const REBAL_EVERY = 6;
const MIN_HIST = 4;
const FLOOR_BAR_1 = 44;
const FLOOR_FILLS_1 = 16;
const FLOOR_BAR_2 = 60;
const FLOOR_FILLS_2 = 12;
const SLIP_CAP_BPS = 120;
const MAX_WEIGHT = 0.25;
const MIN_TRADE_USDC = 5;

// Close history per symbol in USDC, oldest first.
const history = new Map<string, number[]>();
let exposure = EXPO_DOWN;
let fillsSeen = 0;
// Buys chosen on a bar where sells went out; sent on the next bar.
let pendingBuys: { symbol: string; usdc: number }[] | null = null;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function trailingReturn(closes: number[], bars: number): number {
  const back = Math.min(bars, closes.length - 1);
  if (back <= 0) return 0;
  const then = closes[closes.length - 1 - back];
  return then > 0 ? closes[closes.length - 1] / then - 1 : 0;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function scoreSymbol(closes: number[], gate: number): number {
  const last = closes[closes.length - 1];
  const window24 = closes.slice(-24);
  const dev = last / ema(window24, 24) - 1;
  const drawdown = last / Math.max(...window24) - 1;
  const trend = ema(closes.slice(-8), 8) / ema(window24, 24) - 1;
  const r24 = trailingReturn(closes, 24);
  const r6 = trailingReturn(closes, 6);
  const washout = 1.2 * -dev + 1.0 * -drawdown + 0.25 * -r6 + 0.2 * r24;
  const momentum = 0.6 * r24 + 0.8 * trend + 0.3 * r6;
  return (1 - gate) * washout + gate * momentum;
}

function toMicro(usdc: number): bigint {
  return BigInt(Math.floor(usdc * 1000000));
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSeen++;
    }
    const scaleOf = new Map(state.hello.symbols.map((s) => [s.symbol, s.price_scale]));
    for (const { symbol } of state.hello.symbols) {
      const raw = state.close(symbol);
      if (raw === null) continue;
      const closes = history.get(symbol) ?? [];
      closes.push(Number(raw) / 10 ** (scaleOf.get(symbol) ?? 0));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1000000;
    const cash = Number(state.cash) / 1000000;
    if (equity <= 0) return [];

    // Buys queued behind last bar's sells: send them now, capped by cash.
    if (pendingBuys !== null) {
      const queued = pendingBuys;
      pendingBuys = null;
      const total = queued.reduce((sum, b) => sum + b.usdc, 0);
      if (total <= 0 || cash < MIN_TRADE_USDC) return [];
      const shrink = Math.min(1, (cash * 0.995) / total);
      const orders: OrderInput[] = [];
      for (const buy of queued) {
        const usdc = buy.usdc * shrink;
        if (usdc < MIN_TRADE_USDC) continue;
        const room = Number(state.weightRoom(buy.symbol)) / 1000000;
        const spend = Math.min(usdc, room);
        if (spend < MIN_TRADE_USDC) continue;
        orders.push({
          side: 'buy',
          symbol: buy.symbol,
          notional_quote_units: toMicro(spend),
          max_slippage_bps: SLIP_CAP_BPS,
        });
      }
      return orders;
    }

    const scoredSeq = batch.seq - state.warmupBars;
    if (scoredSeq < MIN_HIST || scoredSeq % REBAL_EVERY !== 0) return [];

    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => (history.get(symbol) ?? []).length >= 2);
    if (symbols.length === 0) return [];

    const medianR24 = median(symbols.map((s) => trailingReturn(history.get(s)!, 24)));
    const gate = 1 / (1 + Math.exp(-(medianR24 - GATE_SHIFT) / GATE_SCALE));
    const targetExposure = EXPO_DOWN + (EXPO_UP - EXPO_DOWN) * gate;
    exposure = Math.max(
      exposure - EXPO_STEP,
      Math.min(exposure + EXPO_STEP, targetExposure),
    );

    const scores = new Map(symbols.map((s) => [s, scoreSymbol(history.get(s)!, gate)]));
    const top = Math.max(...scores.values());
    let expTotal = 0;
    const expOf = new Map<string, number>();
    for (const symbol of symbols) {
      const value = Math.exp((scores.get(symbol)! - top) / TEMP);
      expOf.set(symbol, value);
      expTotal += value;
    }

    let band = BAND;
    if (scoredSeq >= FLOOR_BAR_1 && fillsSeen < FLOOR_FILLS_1) band = Math.min(band, 0.006);
    if (scoredSeq >= FLOOR_BAR_2 && fillsSeen < FLOOR_FILLS_2) band = 0.002;

    const sells: OrderInput[] = [];
    const buys: { symbol: string; usdc: number }[] = [];
    for (const symbol of symbols) {
      const weight = Math.min(
        MAX_WEIGHT,
        exposure * ((1 - MIX) / symbols.length + (MIX * expOf.get(symbol)!) / expTotal),
      );
      const targetUsdc = weight * equity;
      const position = state.positions.get(symbol);
      const currentUsdc = position
        ? Number(state.value(symbol, position.qty)) / 1000000
        : 0;
      const diff = targetUsdc - currentUsdc;
      if (diff < -band * equity && position && currentUsdc > MIN_TRADE_USDC) {
        const fraction = Math.min(1, -diff / currentUsdc);
        const qty = (position.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_CAP_BPS });
        }
      } else if (diff > band * equity) {
        buys.push({ symbol, usdc: diff });
      }
    }

    if (sells.length > 0) {
      if (buys.length > 0) pendingBuys = buys;
      return sells;
    }
    if (buys.length === 0) return [];
    const total = buys.reduce((sum, b) => sum + b.usdc, 0);
    const shrink = Math.min(1, (cash * 0.995) / total);
    const orders: OrderInput[] = [];
    for (const buy of buys) {
      const usdc = buy.usdc * shrink;
      if (usdc < MIN_TRADE_USDC) continue;
      const room = Number(state.weightRoom(buy.symbol)) / 1000000;
      const spend = Math.min(usdc, room);
      if (spend < MIN_TRADE_USDC) continue;
      orders.push({
        side: 'buy',
        symbol: buy.symbol,
        notional_quote_units: toMicro(spend),
        max_slippage_bps: SLIP_CAP_BPS,
      });
    }
    return orders;
  },
});
