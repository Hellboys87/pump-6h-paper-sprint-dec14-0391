// Pump.fun 6H Paper Sprint bot.
//
// Idea: on a pump.fun bonding curve the price has a hard floor. A fresh curve
// starts with ~30 SOL of virtual reserves and zero real SOL; if every real
// lamport is sold back out, the price returns to its launch level and no
// lower. So a coin bought while its real reserve is still small (a few SOL)
// can only fall a bounded amount (at 3 SOL real, the floor is about -17%),
// while a coin that keeps attracting buyers can multiply many times over.
// Chasing the first pump does not work: orders fill two slots late, by
// which time the price has usually run or dumped. What works is the first
// dip: a coin that rockets to a real reserve of several SOL within its
// first seconds, pulls back well off its peak, and starts bouncing. The
// floor bounds the loss, the bounce shows buyers are still there, and the
// rare coin that runs again pays for the bounded losers.
//
// The catch is the size cap: one reply may buy at most 1% of a coin's real
// reserve, so a single order is only a few hundredths of a SOL. The bot
// therefore stacks: after an initial entry it adds one capped order per
// slot while buy flow stays dominant and the price has not run away from
// the first entry, until the position reaches its target stake. Stacking
// stops the moment the coin stalls or dumps; it never averages down.
//
// Entries need a very young coin (created inside the window), a real
// reserve in a sweet band, buy-dominated flow, a real pullback from the
// peak, and a small rebound off the post-peak low. Exits
// are a take-profit, a stop-loss above the curve floor, a trailing stop once
// a position has run, a stale/no-trade exit, and a hard time stop so the
// five position slots keep turning over. A pace fallback relaxes the entry
// filter late in the window if the distinct-coin count is behind the pace
// needed for the 20-coin minimum bar, using smaller stakes.
//
// Everything is deterministic: decisions depend only on batch contents and
// slot numbers, never on the clock or randomness.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const SOL = Number(LAMPORTS_PER_SOL);

/** Target stake per position, in lamports, reached by stacking capped buys. */
const TARGET_STAKE = 2_000_000_000n; // 2.00 SOL
/** Smaller stake for pace-fallback entries. */
const FALLBACK_STAKE = 500_000_000n; // 0.50 SOL
/** Never open with a first order below this (the bar needs 0.01 SOL trips). */
const MIN_FIRST_BUY = 12_000_000n; // 0.012 SOL
/** Real-reserve band for a normal entry, in SOL. */
const ENTRY_R_MIN = 5.0;
const ENTRY_R_MAX = 20.0;
/** A normal entry must be this young (slots since its CreateEvent). */
const ENTRY_AGE_MAX = 20;
/** Buy share of traded SOL volume required for entry. */
const ENTRY_BUY_FRAC = 0.5;
/** Dip entry: price at most this fraction of peak, at least this fraction,
 *  and bounced at least this much off the post-peak low. */
const ENTRY_PEAK_FRAC = 0.84;
const ENTRY_PEAK_FLOOR = 0.65;
const ENTRY_REBOUND = 1.02;
/** Stop stacking once price is this far above the first entry price. */
const STACK_PRICE_MAX = 1.08;
/** Stop stacking once the real reserve passes this (SOL). */
const STACK_R_MAX = 25.0;
/** Slots between stacking adds on one coin. */
const STACK_GAP_SLOTS = 1;
/** Only stack during this many slots after the first entry decision. */
const STACK_WINDOW_SLOTS = 300;
/** Take profit: sell everything at this multiple of average entry price. */
const TAKE_PROFIT = 1.8;
/** Stop loss: sell everything at this fraction of average entry price. */
const STOP_LOSS = 0.92;
/** Trailing stop arms once peak/entry reaches this, exits on this give-back. */
const TRAIL_ARM = 1.35;
const TRAIL_GIVEBACK = 0.85;
/** Hard time stop, slots held. */
const TIME_STOP_SLOTS = 1_500;
/** Exit a losing position that has not traded for this many slots. */
const STALE_SLOTS = 350;
/** Exit a winning position with no buy for this many slots (momentum dead). */
const DEAD_MOMENTUM_SLOTS = 180;
const DEAD_MOMENTUM_MIN_GAIN = 1.12;
/** Slippage tolerance for buys / sells, bps. Sells are wide: getting out of
 *  a dumping coin matters more than the last percent of price. */
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 6_000;
/** Keep this much cash uncommitted. */
const CASH_RESERVE = 200_000_000n; // 0.20 SOL
/** Pace fallback: distinct coins wanted by the end of a ~6h window. */
const PACE_TARGET_DISTINCT = 30;
const PACE_WINDOW_SLOTS = 80_000;
/** Equity brake on NEW normal entries (fallback stake is never scaled, so
 *  the 20-coin pace bar is unaffected). The final window is unseen and the
 *  prize pays only on positive PnL, so size down both when the run is going
 *  badly (limit the bleed / drawdown) and when it is well ahead (protect a
 *  good result instead of giving it back at full size). Pairs are
 *  [equity ratio vs starting capital, stake scale], checked in order. */
const EQUITY_BRAKE: ReadonlyArray<readonly [number, number]> = [
  [0.65, 0.35],
  [0.8, 0.5],
  [0.9, 0.7],
];
const EQUITY_LOCK: ReadonlyArray<readonly [number, number]> = [
  [1.8, 0.5],
  [1.4, 0.7],
];

// ------------------------------------------------------------------- tracking

interface CoinTrack {
  createdSlot: number | null;
  firstPrice: number;
  peakPrice: number;
  lowSincePeak: number;
  lastPrice: number;
  lastTradeSlot: number;
  lastBuySlot: number;
  buyVol: number; // SOL
  sellVol: number; // SOL
  buyers: Set<string>;
  trades: number;
  complete: boolean;
}

interface PositionTrack {
  mint: string;
  firstDecisionSlot: number;
  firstPrice: number;
  peakPrice: number;
  targetStake: bigint;
  committed: bigint; // filled cost + pending buy amounts
  filledCost: bigint;
  filledTokens: bigint;
  lastAddSlot: number;
  sellPending: boolean;
  fallback: boolean;
}

const coins = new Map<string, CoinTrack>();
const positions = new Map<string, PositionTrack>();
const exited = new Set<string>();
let firstSlot = -1;
let distinctDone = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function trackFor(mint: string): CoinTrack {
  let t = coins.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      firstPrice: 0,
      peakPrice: 0,
      lowSincePeak: 0,
      lastPrice: 0,
      lastTradeSlot: -1,
      lastBuySlot: -1,
      buyVol: 0,
      sellVol: 0,
      buyers: new Set<string>(),
      trades: 0,
      complete: false,
    };
    coins.set(mint, t);
  }
  return t;
}

/** Fold this batch's events and fills into the local tracking maps. */
function ingest(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    const pos = positions.get(fill.mint);
    if (pos === undefined) continue;
    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        pos.filledCost += BigInt(fill.quote_lamports);
        pos.filledTokens += BigInt(fill.token_amount);
      } else {
        // Rejected/failed buys never spent: free the committed budget so a
        // later stacking add can replace them. The amount is not on the
        // fill, so approximate with the average order size we have sent;
        // the exact figure only steers how much more we stack.
        pos.committed -= MIN_FIRST_BUY;
        if (pos.committed < pos.filledCost) pos.committed = pos.filledCost;
      }
    } else {
      pos.sellPending = false;
      if (fill.status === 'filled' && !state.positions.has(fill.mint)) {
        if (pos.filledCost >= 10_000_000n) distinctDone += 1;
        exited.add(fill.mint);
        positions.delete(fill.mint);
      }
    }
  }
  for (const e of batch.events) {
    const t = trackFor(e.mint);
    if (e.event === 'CreateEvent') {
      t.createdSlot = e.slot;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.firstPrice = p;
      t.peakPrice = p;
      t.lowSincePeak = p;
      t.lastPrice = p;
      t.lastTradeSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (t.firstPrice === 0) t.firstPrice = p;
      t.lastPrice = p;
      if (p > t.peakPrice) {
        t.peakPrice = p;
        t.lowSincePeak = p;
      } else if (t.lowSincePeak === 0 || p < t.lowSincePeak) {
        t.lowSincePeak = p;
      }
      t.lastTradeSlot = e.slot;
      t.trades += 1;
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      if (e.is_buy) {
        t.buyVol += sol;
        t.lastBuySlot = e.slot;
        if (t.buyers.size < 64) t.buyers.add(e.user);
      } else {
        t.sellVol += sol;
      }
    } else {
      t.complete = true;
    }
  }
  // Drop tracking for old coins we neither hold nor could still enter, so a
  // long window does not grow the map without bound.
  if (batch.seq % 512 === 0) {
    for (const [mint, t] of coins) {
      if (positions.has(mint)) continue;
      const age = t.createdSlot === null ? batch.slot - t.lastTradeSlot : batch.slot - t.createdSlot;
      if (age > 6_000 && batch.slot - t.lastTradeSlot > 1_000) coins.delete(mint);
    }
  }
}

// -------------------------------------------------------------------- exits

function exitReason(state: BotState, pos: PositionTrack): string | null {
  const curve = state.curves.get(pos.mint);
  const track = coins.get(pos.mint);
  if (curve === undefined || track === undefined) return null;
  if (curve.complete) return null; // harness closes it for us
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  if (price > pos.peakPrice) pos.peakPrice = price;
  if (pos.filledTokens === 0n || pos.filledCost === 0n) return null;
  const avgEntry = Number(pos.filledCost) / Number(pos.filledTokens);
  const ratio = price / avgEntry;
  const held = state.slot - pos.firstDecisionSlot;
  if (ratio >= TAKE_PROFIT) return 'take-profit';
  if (ratio <= STOP_LOSS) return 'stop-loss';
  if (pos.peakPrice / avgEntry >= TRAIL_ARM && price <= pos.peakPrice * TRAIL_GIVEBACK) return 'trailing';
  if (held >= TIME_STOP_SLOTS) return 'time-stop';
  if (ratio < 1 && state.slot - track.lastTradeSlot >= STALE_SLOTS) return 'stale';
  if (ratio >= DEAD_MOMENTUM_MIN_GAIN && track.lastBuySlot > 0 && state.slot - track.lastBuySlot >= DEAD_MOMENTUM_SLOTS) {
    return 'momentum-dead';
  }
  return null;
}

// ------------------------------------------------------------------- entries

interface Candidate {
  mint: string;
  score: number;
  fallback: boolean;
}

function entryCandidate(state: BotState, mint: string, paceBehind: boolean): Candidate | null {
  if (positions.has(mint) || exited.has(mint)) return null;
  const curve = state.curves.get(mint);
  const track = coins.get(mint);
  if (curve === undefined || track === undefined || curve.complete || track.complete) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || track.peakPrice <= 0) return null;
  const cap = state.maxBuyLamports(mint);
  if (cap < MIN_FIRST_BUY) return null;
  const totalVol = track.buyVol + track.sellVol;
  const buyFrac = totalVol > 0 ? track.buyVol / totalVol : 0;
  const age = track.createdSlot === null ? null : state.slot - track.createdSlot;

  const normal =
    age !== null &&
    age <= ENTRY_AGE_MAX &&
    realSol >= ENTRY_R_MIN &&
    realSol <= ENTRY_R_MAX &&
    buyFrac >= ENTRY_BUY_FRAC &&
    price <= track.peakPrice * ENTRY_PEAK_FRAC &&
    price >= track.peakPrice * ENTRY_PEAK_FLOOR &&
    track.lowSincePeak > 0 &&
    price >= track.lowSincePeak * ENTRY_REBOUND &&
    track.trades >= 5;
  if (normal) {
    // Prefer deeper reserves (more liquidity, bigger cap) and a cleaner
    // rebound. Deterministic tie-break on mint string.
    const rebound = price / track.lowSincePeak;
    return { mint, score: Math.min(realSol, 15) * rebound, fallback: false };
  }
  if (!paceBehind) return null;
  const relaxed =
    realSol >= 2.0 &&
    realSol <= 30.0 &&
    buyFrac >= 0.45 &&
    price <= track.peakPrice * 0.92 &&
    price >= track.peakPrice * 0.55 &&
    track.lowSincePeak > 0 &&
    price >= track.lowSincePeak * 1.01 &&
    (age === null || age <= 2_000) &&
    track.trades >= 5;
  if (!relaxed) return null;
  return { mint, score: realSol / 100 + buyFrac, fallback: true };
}

/** Stake scale for a new normal entry from marked equity (cash + open
 *  positions at curve price) relative to starting capital. Deterministic:
 *  depends only on account/curve state in this batch. */
function equityStakeScale(state: BotState): number {
  const capital = Number(BigInt(state.hello.capital.lamports));
  if (!(capital > 0)) return 1;
  let equity = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || holding.token_amount === 0n) continue;
    equity += Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }
  const ratio = equity / capital;
  for (const [floor, scale] of EQUITY_BRAKE) if (ratio <= floor) return scale;
  for (const [ceiling, scale] of EQUITY_LOCK) if (ratio >= ceiling) return scale;
  return 1;
}

// ---------------------------------------------------------------------- bot

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(state, batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports() - CASH_RESERVE;

    // 1) Exits first: freeing a slot matters more than any new entry.
    for (const pos of [...positions.values()]) {
      if (orders.length >= maxOrders) break;
      if (pos.sellPending) continue;
      const holding = state.positions.get(pos.mint);
      if (holding === undefined || holding.token_amount === 0n) continue;
      if (exitReason(state, pos) === null) continue;
      orders.push({
        side: 'sell',
        mint: pos.mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pos.sellPending = true;
      free -= tx;
    }

    // 2) Stack adds on live positions whose signal is still alive.
    for (const pos of positions.values()) {
      if (orders.length >= maxOrders) break;
      if (pos.sellPending || pos.committed >= pos.targetStake) continue;
      if (state.slot - pos.lastAddSlot < STACK_GAP_SLOTS) continue;
      if (state.slot - pos.firstDecisionSlot > STACK_WINDOW_SLOTS) continue;
      const curve = state.curves.get(pos.mint);
      const track = coins.get(pos.mint);
      if (curve === undefined || track === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol > STACK_R_MAX) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || price > pos.firstPrice * STACK_PRICE_MAX) continue;
      if (pos.filledTokens > 0n) {
        const avgEntry = Number(pos.filledCost) / Number(pos.filledTokens);
        if (price < avgEntry * 0.97) continue; // do not average into a dump
      }
      const totalVol = track.buyVol + track.sellVol;
      if (totalVol > 0 && track.buyVol / totalVol < 0.6) continue;
      const cap = state.maxBuyLamports(pos.mint);
      if (cap < MIN_FIRST_BUY) continue;
      let amount = pos.targetStake - pos.committed;
      if (amount > cap) amount = cap;
      if (amount < MIN_FIRST_BUY) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: pos.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pos.committed += amount;
      pos.lastAddSlot = state.slot;
      free -= amount + tx;
    }

    // 3) New entries from coins that traded in this batch.
    const elapsed = state.slot - firstSlot;
    const distinctSoFar = distinctDone + positions.size;
    const paceWanted = Math.min(PACE_TARGET_DISTINCT, Math.floor((elapsed / PACE_WINDOW_SLOTS) * PACE_TARGET_DISTINCT));
    const paceBehind =
      distinctSoFar < PACE_TARGET_DISTINCT &&
      ((elapsed > 4_000 && distinctSoFar < paceWanted) || (elapsed > PACE_WINDOW_SLOTS && distinctSoFar < 24));
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Positions we just decided to sell still occupy their slot until the
    // sell fills, and committedPositionCount already counts them; entries
    // simply wait for the next batch.
    if (slotsFree > 0 && orders.length < maxOrders) {
      const seen = new Set<string>();
      const candidates: Candidate[] = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || !e.is_buy || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const c = entryCandidate(state, e.mint, paceBehind);
        if (c !== null) candidates.push(c);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        const cap = state.maxBuyLamports(c.mint);
        if (cap < MIN_FIRST_BUY) continue;
        const target = c.fallback
          ? FALLBACK_STAKE
          : BigInt(Math.round(Number(TARGET_STAKE) * equityStakeScale(state)));
        const amount = cap < target ? cap : target;
        if (free < amount + tx) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        positions.set(c.mint, {
          mint: c.mint,
          firstDecisionSlot: state.slot,
          firstPrice: price,
          peakPrice: price,
          targetStake: target,
          committed: amount,
          filledCost: 0n,
          filledTokens: 0n,
          lastAddSlot: state.slot,
          sellPending: false,
          fallback: c.fallback,
        });
        free -= amount + tx;
        slotsFree -= 1;
      }
    }
    return orders;
  },
});
