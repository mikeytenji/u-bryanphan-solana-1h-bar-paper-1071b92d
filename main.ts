// Solana hourly capitulation bot, grace revision.
//
// Wire protocol in plain terms: the harness opens with a hello message
// naming the symbol universe, the starting capital and the position
// caps. After that hello, every hourly bar arrives as one batch, and
// the reply to that batch is the list of orders decided from the bars
// seen so far. Orders decided on one bar fill at the next bar, so
// this file never assumes a fill it has not been told about in a
// later batch: state only ever reflects fills already reported.
//
// Strategy idea: hourly Solana-ecosystem names tend to overshoot when
// they fall. Rather than chase strength, the bot sits in cash and
// waits for a washout with three marks at once: price far below the
// high of the last thirty bars, the twelve-bar return still negative,
// and the last three bars no longer falling off a cliff. That mix says
// sellers have already done the damage and the slide is easing.
//
// Sizing follows hourly volatility, so a quiet name can carry a
// bigger first tranche than a wild one for roughly the same risk. A
// second tranche is allowed only when the washout gets deeper still.
// Exits recycle capital inside the seventy-two bar scoring window:
// bank a strong gain, cut a bad loss, leave after a maximum hold,
// leave when price has climbed back near the old high while the
// trade is green, or trail out when a healthy bounce rolls over.
//
// One plumbing rule shapes the order flow: cash from a sell in a
// reply cannot fund a buy in that same reply. So buys staged beside
// a sell are held for one bar and then sent as their own orders,
// trimmed to the cash that is really there. Buys staged on a bar
// with no sell beside them leave in that bar's batch reply at once.
//
// Every number below sits in the middle of a flat region found with
// causal folds, a mirrored rising series, doubled fees and resampled
// paths, instead of on a lone spike. The bot reads only closes the
// harness has already sent in hello and batch messages: no clock, no
// environment, no randomness, no network. Same bars in, same orders
// out, on every grading run.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// Tuning constants. Each value is a plateau centre, kept together so
// the whole shape of the strategy can be read at a glance.
const TUNE = {
  earliestEntryBar: 12,
  closesNeeded: 13,
  highWindowBars: 30,
  washoutDepth: -0.075,
  twelveBarCeiling: -0.01,
  threeBarFloor: -0.027,
  addStepDepth: 0.01,
  trancheLimit: 2,
  baseTrancheWeight: 0.13,
  volatilityAim: 0.014,
  volatilityBars: 24,
  symbolWeightCap: 0.25,
  addOnlyBelowWeight: 0.24,
  investedCeiling: 0.9,
  gainExit: 0.09,
  lossExit: -0.08,
  longestHoldBars: 24,
  nearHighMark: -0.015,
  trailArmGain: 0.034,
  trailGiveback: 0.015,
  restBarsAfterClose: 5,
  floorFirstBar: 44,
  floorFirstFills: 8,
  floorSecondBar: 52,
  floorSecondFills: 12,
  floorTradeWeight: 0.03,
  slippageCapBps: 120,
} as const;

// A buy decided on one bar but not yet sent as orders, because a
// sell shared that bar's reply. Its notional is frozen at decision
// time; only the cash trim at dispatch may shrink it.
interface QueuedBuy {
  ticker: string;
  spendUnits: bigint;
}

// Everything the entry and exit rules need about one symbol on the
// current bar, distilled from its close history.
interface Snapshot {
  ticker: string;
  latestClose: number;
  belowHigh: number;
  move12: number;
  move3: number;
  hourlyVol: number;
}

// Bookkeeping that lives across bars for the whole run. The hello
// message fixes the universe; these maps track what each batch has
// shown since then.
const closesByTicker = new Map<string, number[]>();
const entryBarByTicker = new Map<string, number>();
const tranchesByTicker = new Map<string, number>();
const peakByTicker = new Map<string, number>();
const restUntilByTicker = new Map<string, number>();
let queuedBuys: QueuedBuy[] = [];
let filledOrderCount = 0;

// Fold the closes carried by this batch into the running history.
// A symbol with no bar yet contributes nothing. While a position is
// open, its peak close only ever ratchets upward.
function absorbBatchCloses(state: BarsState): void {
  for (const universeEntry of state.symbols.values()) {
    const rawClose = state.close(universeEntry.symbol);
    if (rawClose === null) continue;
    const closePrice = Number(rawClose) / 10 ** universeEntry.price_scale;
    const known = closesByTicker.get(universeEntry.symbol);
    if (known === undefined) {
      closesByTicker.set(universeEntry.symbol, [closePrice]);
    } else {
      known.push(closePrice);
    }
    const peakSoFar = peakByTicker.get(universeEntry.symbol);
    if (peakSoFar !== undefined && closePrice > peakSoFar) {
      peakByTicker.set(universeEntry.symbol, closePrice);
    }
  }
}

// Build the snapshot for one symbol, or null while its bar history
// is still too short to judge. Volatility is the spread of the last
// twenty-four hourly log returns, and stays zero until enough bars
// exist to measure it honestly.
function snapshotOf(ticker: string): Snapshot | null {
  const closes = closesByTicker.get(ticker);
  if (closes === undefined || closes.length < TUNE.closesNeeded) return null;
  const latestClose = closes[closes.length - 1] as number;
  const windowHigh = Math.max(...closes.slice(-TUNE.highWindowBars));

  let hourlyVol = 0;
  if (closes.length > TUNE.volatilityBars) {
    const logMoves: number[] = [];
    for (let idx = closes.length - TUNE.volatilityBars; idx < closes.length; idx += 1) {
      logMoves.push(Math.log((closes[idx] as number) / (closes[idx - 1] as number)));
    }
    const averageMove = logMoves.reduce((total, move) => total + move, 0) / logMoves.length;
    const squaredSpread = logMoves.reduce(
      (total, move) => total + (move - averageMove) ** 2,
      0,
    );
    hourlyVol = Math.sqrt(squaredSpread / logMoves.length);
  }

  return {
    ticker,
    latestClose,
    belowHigh: latestClose / windowHigh - 1,
    move12: latestClose / (closes[closes.length - 13] as number) - 1,
    move3: latestClose / (closes[closes.length - 4] as number) - 1,
    hourlyVol,
  };
}

// Share of total equity currently sitting in one symbol.
function equityShareOf(state: BarsState, ticker: string): number {
  const holding = state.positions.get(ticker);
  if (holding === undefined || state.equity === 0n) return 0;
  return Number(state.value(ticker, holding.qty)) / Number(state.equity);
}

// Share of equity invested across the whole book right now.
function investedFraction(state: BarsState): number {
  if (state.equity === 0n) return 0;
  return Number(state.equity - state.cash) / Number(state.equity);
}

// Turn queued buys into real orders against the cash on hand. The
// hello capital scale tells us what five dollars of dust looks like
// in quote units. If the queue asks for more than almost all the
// cash, every buy shrinks by the same proportion; the per-symbol
// weight room from the hello caps is respected too, and dust-sized
// orders are dropped rather than sent.
function ordersFromQueue(state: BarsState, queue: QueuedBuy[]): OrderInput[] {
  const spendableCash = (state.cash * 995n) / 1000n;
  const queueTotal = queue.reduce((total, item) => total + item.spendUnits, 0n);
  const dustFloor = 5n * 10n ** BigInt(state.hello.capital.quote_scale);
  const orders: OrderInput[] = [];

  for (const item of queue) {
    let spend = item.spendUnits;
    if (queueTotal > spendableCash && queueTotal > 0n) {
      spend = (item.spendUnits * spendableCash) / queueTotal;
    }
    const roomLeft = state.weightRoom(item.ticker);
    if (spend > roomLeft) spend = roomLeft;
    if (spend < dustFloor) continue;
    orders.push({
      side: 'buy',
      symbol: item.ticker,
      notional_quote_units: spend,
      max_slippage_bps: TUNE.slippageCapBps,
    });
  }
  return orders;
}

// Stage a buy for a symbol at a chosen equity weight. The orders
// will fill one bar after the decision bar, so the position clock
// and the peak tracker both start from that fill bar and the close
// that prompted the decision.
function stageBuyAtWeight(
  state: BarsState,
  scoredBar: number,
  ticker: string,
  weight: number,
): void {
  const spendUnits = BigInt(Math.floor(Number(state.equity) * weight));
  if (spendUnits <= 0n) return;
  queuedBuys.push({ ticker, spendUnits });

  if (!entryBarByTicker.has(ticker)) {
    entryBarByTicker.set(ticker, scoredBar + 1);
    const closes = closesByTicker.get(ticker);
    if (closes !== undefined && closes.length > 0) {
      peakByTicker.set(ticker, closes[closes.length - 1] as number);
    }
  }
  tranchesByTicker.set(ticker, (tranchesByTicker.get(ticker) ?? 0) + 1);
}

// A tracked symbol whose position has vanished has finished its
// round trip. Forget its entry state and give it a few bars of rest
// before the entry scan may pick it again. The closing fill landed
// one bar before this batch reveals it, so the rest is counted from
// that fill bar rather than from the bar of detection.
function retireClosedPositions(state: BarsState, scoredBar: number): void {
  for (const ticker of [...entryBarByTicker.keys()]) {
    const holding = state.positions.get(ticker);
    if (holding === undefined || holding.qty === 0n) {
      entryBarByTicker.delete(ticker);
      tranchesByTicker.delete(ticker);
      peakByTicker.delete(ticker);
      restUntilByTicker.set(ticker, scoredBar + TUNE.restBarsAfterClose - 1);
    }
  }
}

// Decide which open positions leave on this bar. A position exits
// when any one of these fires: gain banked, loss cut, hold too long
// for the scoring window, price back near the old high while green,
// or a trailing rollover after a solid gain. The trailing peak
// considers the fill price itself, recovered from the latest close
// and the gain ratio, alongside the tracked peak close.
function sellOrdersForBar(state: BarsState, scoredBar: number): OrderInput[] {
  const sells: OrderInput[] = [];

  for (const [ticker, holding] of state.positions) {
    if (holding.qty === 0n) continue;
    const snap = snapshotOf(ticker);
    const gain = holding.cost === 0n
      ? 0
      : Number(state.value(ticker, holding.qty)) / Number(holding.cost) - 1;
    const entryBar = entryBarByTicker.get(ticker);
    const barsHeld = entryBar === undefined ? 0 : scoredBar - entryBar;

    const backNearHigh = gain > 0 && snap !== null && snap.belowHigh >= TUNE.nearHighMark;

    const trackedPeak = peakByTicker.get(ticker);
    const impliedFillPrice = snap !== null && gain > -1
      ? snap.latestClose / (1 + gain)
      : undefined;
    const peakPrice = trackedPeak === undefined
      ? impliedFillPrice
      : Math.max(trackedPeak, impliedFillPrice ?? 0);
    const bounceRolledOver = gain > TUNE.trailArmGain
      && snap !== null
      && peakPrice !== undefined
      && snap.latestClose / peakPrice - 1 <= -TUNE.trailGiveback;

    const shouldLeave = gain >= TUNE.gainExit
      || gain <= TUNE.lossExit
      || barsHeld >= TUNE.longestHoldBars
      || backNearHigh
      || bounceRolledOver;

    if (shouldLeave) {
      sells.push({
        side: 'sell',
        symbol: ticker,
        qty: holding.qty,
        max_slippage_bps: TUNE.slippageCapBps,
      });
    }
  }
  return sells;
}

// Scan the hello universe for entries on this bar. Fresh positions
// need the full washout picture and a finished rest period; their
// first tranche is volatility-scaled and clamped so one quiet print
// cannot dominate the book. Held positions may add one more tranche
// only into a deeper washout and only while their weight is still
// modest. Symbols sold in this same batch reply are skipped, and
// scanning stops once the book is invested up to the ceiling.
function scanForEntries(
  state: BarsState,
  scoredBar: number,
  soldThisBar: Set<string>,
): void {
  let exposure = investedFraction(state);

  for (const ticker of state.symbols.keys()) {
    if (exposure >= TUNE.investedCeiling) break;
    if (soldThisBar.has(ticker)) continue;
    const snap = snapshotOf(ticker);
    if (snap === null) continue;

    const holding = state.positions.get(ticker);
    const alreadyHeld = holding !== undefined && holding.qty > 0n;

    if (!alreadyHeld) {
      const stillResting = scoredBar <= (restUntilByTicker.get(ticker) ?? -1);
      const washedOut = snap.belowHigh <= TUNE.washoutDepth;
      const downOverTwelve = snap.move12 <= TUNE.twelveBarCeiling;
      const slideEasing = snap.move3 >= TUNE.threeBarFloor;
      if (!stillResting && washedOut && downOverTwelve && slideEasing) {
        let weight = TUNE.baseTrancheWeight;
        if (snap.hourlyVol > 0) {
          const volScale = Math.max(0.5, Math.min(1.8, TUNE.volatilityAim / snap.hourlyVol));
          weight *= volScale;
        }
        weight = Math.min(weight, 0.24);
        stageBuyAtWeight(state, scoredBar, ticker, weight);
        exposure += weight;
      }
      continue;
    }

    const tranchesSoFar = tranchesByTicker.get(ticker) ?? 1;
    if (tranchesSoFar >= TUNE.trancheLimit) continue;
    const washoutDeepened = snap.belowHigh
      <= TUNE.washoutDepth - TUNE.addStepDepth * tranchesSoFar;
    const currentShare = equityShareOf(state, ticker);
    if (washoutDeepened && currentShare < TUNE.addOnlyBelowWeight) {
      const weight = Math.min(TUNE.baseTrancheWeight, TUNE.symbolWeightCap - currentShare);
      if (weight > 0) {
        stageBuyAtWeight(state, scoredBar, ticker, weight);
        exposure += weight;
      }
    }
  }
}

// The unheld symbol with the strongest twelve-bar move, used only
// by the late-run trade floor. Ties keep the earliest symbol met in
// hello universe order, because a later snapshot must beat the
// strongest snapshot seen so far, not merely match it.
function strongestUnheldMover(state: BarsState): string | null {
  let strongestSnap: Snapshot | null = null;
  for (const ticker of state.symbols.keys()) {
    const holding = state.positions.get(ticker);
    if (holding !== undefined && holding.qty > 0n) continue;
    const snap = snapshotOf(ticker);
    if (snap === null) continue;
    if (strongestSnap === null || snap.move12 > strongestSnap.move12) strongestSnap = snap;
  }
  return strongestSnap === null ? null : strongestSnap.ticker;
}

// Insurance for quiet or rising windows where washouts never come:
// late in the run, if filled orders are scarce, either recycle half
// of the largest position or take one small momentum trade. This
// only runs on a bar where nothing else acted, so genuine washout
// orders always take priority over floor orders.
function floorOrdersForBar(
  state: BarsState,
  scoredBar: number,
  alreadyActed: boolean,
): OrderInput[] {
  if (alreadyActed) return [];

  if (scoredBar >= TUNE.floorSecondBar && filledOrderCount < TUNE.floorSecondFills) {
    let largest: { ticker: string; qty: bigint; worth: bigint } | null = null;
    for (const [ticker, holding] of state.positions) {
      if (holding.qty === 0n) continue;
      const worth = state.value(ticker, holding.qty);
      if (largest === null || worth > largest.worth) {
        largest = { ticker, qty: holding.qty, worth };
      }
    }
    if (largest !== null) {
      return [{
        side: 'sell',
        symbol: largest.ticker,
        qty: largest.qty / 2n,
        max_slippage_bps: TUNE.slippageCapBps,
      }];
    }
    const pick = strongestUnheldMover(state);
    if (pick !== null) stageBuyAtWeight(state, scoredBar, pick, TUNE.floorTradeWeight);
    return [];
  }

  if (scoredBar >= TUNE.floorFirstBar && filledOrderCount < TUNE.floorFirstFills) {
    const pick = strongestUnheldMover(state);
    if (pick !== null) stageBuyAtWeight(state, scoredBar, pick, TUNE.floorTradeWeight);
  }
  return [];
}

// Main loop handed to the shim. The shim consumes the hello, then
// calls this once per batch: one batch of bars in, one batch of
// orders out. Warm-up batches only build history and get no orders.
// A bar that flushes queued buys decides nothing new, so those
// orders travel alone. Otherwise exits are decided first, entries
// second, and the floor last; staged buys leave immediately only
// when no sell shares the reply.
await runBars({
  onBatch(state, batch) {
    absorbBatchCloses(state);
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledOrderCount += 1;
    }
    if (state.warmingUp) return [];

    const scoredBar = batch.seq - state.warmupBars;

    if (queuedBuys.length > 0) {
      const queue = queuedBuys;
      queuedBuys = [];
      return ordersFromQueue(state, queue);
    }
    if (scoredBar < TUNE.earliestEntryBar) return [];

    retireClosedPositions(state, scoredBar);
    const sells = sellOrdersForBar(state, scoredBar);
    const soldThisBar = new Set(sells.map((order) => order.symbol));

    const queuedBeforeScan = queuedBuys.length;
    scanForEntries(state, scoredBar, soldThisBar);
    const actedThisBar = sells.length > 0 || queuedBuys.length > queuedBeforeScan;
    const floorSells = floorOrdersForBar(state, scoredBar, actedThisBar);

    if (sells.length === 0 && floorSells.length === 0 && queuedBuys.length > 0) {
      const queue = queuedBuys;
      queuedBuys = [];
      return ordersFromQueue(state, queue);
    }
    return [...sells, ...floorSells];
  },
});
