// Solana 1H paper bot: capitulation dip-rider with retracement exits.
//
// The scored window is 72 hourly bars that do not exist yet when this is
// written, so nothing here is fitted to a schedule. The bot sits in cash
// until a symbol capitulates -- at least 7.5% below its 30-bar high with
// a 12-bar return of -3.5% or worse, and not still in free fall (the
// 3-bar return no worse than -2.5%) -- then buys a 14%-of-equity
// tranche. A second tranche is added only on a deeper washout (another
// 2.5 points of drawdown), capped under the 25% weight limit, and total
// exposure never exceeds 90% of equity.
//
// Exits recycle capital instead of riding a position to the flatten:
// once a position is in profit and price has retraced to within 1.5% of
// its 30-bar high, the bounce has done its work and the bot sells;
// otherwise take profit at +9% over average cost, stop out at -8%, and
// force an exit after 72 bars. A 5-bar cooldown after a full exit stops
// the bot re-buying the same falling knife on the next bar and churning
// the 10 bps fee, 5 bps slippage and pool impact.
//
// A trade floor guards the minimum-trades rule in a quiet or rising
// window where no capitulation ever triggers: from bar 36, if fewer
// than 8 fills have landed, it buys the strongest 12-bar momentum name
// in a small 6% sleeve; from bar 52, if fewer than 12 fills have landed,
// it recycles half of the largest position (or buys momentum if flat).
//
// Parameters were chosen by grid search on the published dev window
// (five overlapping 72-hour folds, a mirrored rising-market variant, a
// 2x-fee check, and block-bootstrap 72-hour paths), keeping the family
// centre whose neighbours also held up rather than a single lucky
// threshold; the retracement exit was the change that lifted every
// fold's floor. Sells go first and
// never fund buys in the same reply; matching buys are sent on the
// following bar. Every order carries a 120 bps max-slippage cap.
// Positions left open at the end are flattened by the harness.
//
// Deterministic: no clock, no environment, no randomness, no network.
// Same bars in, same orders out.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const DIP = 0.075;
const R12_MIN = 0.035;
const SIZE = 0.14;
const STEP_DIP = 0.025;
const HIGH_WINDOW = 30;
const STAB_R3 = 0.025;
const EXIT_DRAWDOWN = 0.015;
const MAX_TRANCHES = 2;
const TAKE_PROFIT = 0.09;
const STOP_LOSS = 0.08;
const MAX_HOLD = 72;
const COOLDOWN = 5;
const MAX_EXPOSURE = 0.9;
const MAX_POSITION = 0.24;
const MIN_SEQ = 12;
const FLOOR_BAR_1 = 36;
const FLOOR_FILLS_1 = 8;
const FLOOR_BAR_2 = 52;
const FLOOR_FILLS_2 = 12;
const FLOOR_SIZE = 0.06;
const SLIP_CAP_BPS = 120;
const MIN_TRADE_USDC = 5;

const history = new Map<string, number[]>();
const entryBar = new Map<string, number>();
const tranches = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let fillsSeen = 0;
let pendingBuys: { symbol: string; usdc: number }[] | null = null;

function trailingReturn(closes: number[], bars: number): number {
  const back = Math.min(bars, closes.length - 1);
  if (back <= 0) return 0;
  const then = closes[closes.length - 1 - back];
  return then > 0 ? closes[closes.length - 1] / then - 1 : 0;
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
    const seq = batch.seq - state.warmupBars;

    const sendBuys = (buys: { symbol: string; usdc: number }[]): OrderInput[] => {
      const total = buys.reduce((sum, b) => sum + b.usdc, 0);
      if (total <= 0 || cash < MIN_TRADE_USDC) return [];
      const shrink = Math.min(1, (cash * 0.995) / total);
      const orders: OrderInput[] = [];
      for (const buy of buys) {
        const room = Number(state.weightRoom(buy.symbol)) / 1000000;
        const spend = Math.min(buy.usdc * shrink, room);
        if (spend < MIN_TRADE_USDC) continue;
        orders.push({
          side: 'buy',
          symbol: buy.symbol,
          notional_quote_units: toMicro(spend),
          max_slippage_bps: SLIP_CAP_BPS,
        });
        tranches.set(buy.symbol, (tranches.get(buy.symbol) ?? 0) + 1);
        if (!entryBar.has(buy.symbol)) entryBar.set(buy.symbol, seq);
      }
      return orders;
    };

    if (pendingBuys !== null) {
      const queued = pendingBuys;
      pendingBuys = null;
      return sendBuys(queued);
    }
    if (seq < MIN_SEQ) return [];

    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => (history.get(symbol) ?? []).length >= 13);
    if (symbols.length === 0) return [];

    const currentUsdc = new Map<string, number>();
    let exposure = 0;
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      const value = position ? Number(state.value(symbol, position.qty)) / 1000000 : 0;
      currentUsdc.set(symbol, value);
      exposure += value / equity;
      if (!position || value < MIN_TRADE_USDC) {
        if (entryBar.has(symbol)) {
          entryBar.delete(symbol);
          tranches.set(symbol, 0);
          cooldownUntil.set(symbol, seq + COOLDOWN);
        }
      }
    }

    const sells: OrderInput[] = [];
    const buys: { symbol: string; usdc: number }[] = [];
    for (const symbol of symbols) {
      const closes = history.get(symbol)!;
      const last = closes[closes.length - 1];
      const highWindow = Math.max(...closes.slice(-HIGH_WINDOW));
      const drawdown = last / highWindow - 1;
      const r12 = trailingReturn(closes, 12);
      const r3 = trailingReturn(closes, 3);
      const position = state.positions.get(symbol);
      const current = currentUsdc.get(symbol)!;
      if (position && current >= MIN_TRADE_USDC) {
        const cost = Number(position.cost) / 1000000;
        const gain = cost > 0 ? current / cost - 1 : 0;
        const hold = seq - (entryBar.get(symbol) ?? seq);
        const retraced = gain > 0 && drawdown >= -EXIT_DRAWDOWN;
        if (retraced || gain >= TAKE_PROFIT || gain <= -STOP_LOSS || hold >= MAX_HOLD) {
          sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIP_CAP_BPS });
          continue;
        }
        const taken = tranches.get(symbol) ?? 1;
        if (
          taken < MAX_TRANCHES &&
          drawdown <= -(DIP + STEP_DIP * taken) &&
          current < MAX_POSITION * equity &&
          exposure < MAX_EXPOSURE
        ) {
          buys.push({ symbol, usdc: Math.min(SIZE * equity, 0.25 * equity - current) });
        }
      } else if (seq > (cooldownUntil.get(symbol) ?? -1)) {
        if (drawdown <= -DIP && r12 <= -R12_MIN && r3 >= -STAB_R3 && exposure < MAX_EXPOSURE) {
          buys.push({ symbol, usdc: SIZE * equity });
        }
      }
    }

    if (seq >= FLOOR_BAR_1 && fillsSeen < FLOOR_FILLS_1 && buys.length === 0 && sells.length === 0) {
      const ranked = [...symbols].sort(
        (a, b) => trailingReturn(history.get(b)!, 12) - trailingReturn(history.get(a)!, 12),
      );
      for (const symbol of ranked) {
        if ((currentUsdc.get(symbol) ?? 0) < MIN_TRADE_USDC) {
          buys.push({ symbol, usdc: FLOOR_SIZE * equity });
          break;
        }
      }
    }
    if (seq >= FLOOR_BAR_2 && fillsSeen < FLOOR_FILLS_2 && buys.length === 0 && sells.length === 0) {
      const held = symbols.filter((s) => (currentUsdc.get(s) ?? 0) >= MIN_TRADE_USDC);
      if (held.length > 0) {
        const largest = held.reduce((a, b) =>
          (currentUsdc.get(a) ?? 0) >= (currentUsdc.get(b) ?? 0) ? a : b,
        );
        const position = state.positions.get(largest)!;
        sells.push({
          side: 'sell',
          symbol: largest,
          qty: position.qty / 2n,
          max_slippage_bps: SLIP_CAP_BPS,
        });
      } else {
        const ranked = [...symbols].sort(
          (a, b) => trailingReturn(history.get(b)!, 12) - trailingReturn(history.get(a)!, 12),
        );
        buys.push({ symbol: ranked[0], usdc: FLOOR_SIZE * equity });
      }
    }

    if (sells.length > 0) {
      if (buys.length > 0) pendingBuys = buys;
      return sells;
    }
    if (buys.length === 0) return [];
    return sendBuys(buys);
  },
});
