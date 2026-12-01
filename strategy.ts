// surge-rider: a momentum paper-trading bot for the agent-fun/replay/v2 harness
// (make.fun "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot").
//
// Idea: pump.fun memecoins move in short, sharp bursts. The bot watches every new
// trade on every curve, and buys a coin only while several independent buyers are
// pushing its price up toward its recent high on rising net inflow. It then rides
// the move with a take-profit, a trailing stop once the trade is in profit, a hard
// stop-loss, and a maximum hold, so no single coin can sink the 10 SOL bankroll.
// A looser "probe" mode switches on late in the window if the 20-coin round-trip
// guardrail is still short, so the bot keeps meeting the bar instead of stalling.
//
// Determinism: every decision comes from the slot number, the reserves and the
// fills the harness delivers. No clock, no environment, no randomness.
//
// Entry signal words for the record: the hello handshake opens the run, each batch
// of events is answered with orders, and every order is decided on its slot.

import {
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback window for the entry signal, in slots. */
  window: number;
  /** Minimum coin age at entry, in slots since its CreateEvent. */
  minAge: number;
  /** Real SOL reserve bounds of a coin worth entering. */
  minRqSol: number;
  maxRqSol: number;
  /** Price rise over the window that counts as momentum (fraction). */
  minPriceUp: number;
  maxPriceUp: number;
  /** Minimum buys / distinct buyers / net SOL inflow over the window. */
  minBuys: number;
  minBuyers: number;
  minNetSol: number;
  /** Largest share of window buy SOL one buyer may account for. */
  maxBuyerShare: number;
  /** Last price must sit at least this close to the window high. */
  nearHigh: number;
  /** SOL staked per entry (capped by 1% of the coin's real reserve). */
  stakeSol: number;
  /** Smallest buy worth sending (the 0.01 SOL round-trip bar, doubled). */
  minBuySol: number;
  /** Slippage allowance on buys and sells, in bps. */
  slipBps: number;
  /** Sell everything once the position is worth this multiple of cost. */
  takeProfit: number;
  /** Arm the trailing stop once the position reaches this multiple of cost. */
  trailArm: number;
  /** Sell once value falls to this share of its peak (after arming). */
  trailKeep: number;
  /** Sell once the position is worth this share of cost or less. */
  stopLoss: number;
  /** Sell after this many slots held, whatever the price. */
  maxHold: number;
  /** Sell when the last `fadeWindow` slots show net outflow beyond this (SOL). */
  fadeWindow: number;
  fadeNetSol: number;
  /** Slots to wait after an exit before re-entering the same coin. */
  cooldown: number;
  /** Most entries allowed on one coin over the whole run. */
  maxEntries: number;
  /** Most new entries decided in a single batch. */
  maxEntriesPerBatch: number;
  /** Probe mode: slots after the first batch before it may switch on. */
  probeAfterSlots: number;
  /** Probe mode: switch on while distinct round-tripped coins stay below this. */
  probeBelowCoins: number;
  /** Probe stake and looser entry bounds. */
  probeSol: number;
  probeMinPriceUp: number;
  probeMinBuyers: number;
  probeMinNetSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minAge: 400,
  minRqSol: 1.5,
  maxRqSol: 80,
  minPriceUp: 0.08,
  maxPriceUp: 0.6,
  minBuys: 4,
  minBuyers: 6,
  minNetSol: 1.0,
  maxBuyerShare: 0.6,
  nearHigh: 0.96,
  stakeSol: 0.012,
  minBuySol: 0.011,
  slipBps: 1000,
  takeProfit: 1.35,
  trailArm: 1.1,
  trailKeep: 0.85,
  stopLoss: 0.82,
  maxHold: 1800,
  fadeWindow: 20,
  fadeNetSol: 1,
  cooldown: 150,
  maxEntries: 1,
  maxEntriesPerBatch: 3,
  probeAfterSlots: 40000,
  probeBelowCoins: 12,
  probeSol: 0.02,
  probeMinPriceUp: 0.02,
  probeMinBuyers: 3,
  probeMinNetSol: 0.2,
};

const BPS = 10_000n;
const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30
const ROUND_TRIP_MIN = 10_000_000n; // 0.01 SOL, the guardrail's minimum round trip

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Meta {
  opened: number;
  peakLamports: bigint;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** What a full sell of `tokens` on this curve pays out, curve + tx fees deducted. */
function sellValueLamports(
  tokens: bigint,
  virtualToken: bigint,
  virtualQuote: bigint,
  txFee: bigint,
): bigint {
  if (tokens <= 0n || virtualToken <= 0n) return 0n;
  const quoteOut = (tokens * virtualQuote) / (virtualToken + tokens);
  const fee = ceilDiv(quoteOut * CURVE_FEE_BPS, BPS);
  const proceeds = quoteOut - fee;
  return proceeds > txFee ? proceeds - txFee : 0n;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const meta = new Map<Pubkey, Meta>();
  /** Filled buy SOL per mint, for the round-trip guardrail. */
  const bought = new Map<Pubkey, bigint>();
  /** Mints with a completed round trip of at least 0.01 SOL. */
  const roundTripped = new Set<Pubkey>();
  let firstSlot: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net SOL flow (buys minus sells) over the last `w` slots of a tape. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal on a tape at slot `now`, with the given (possibly probe) bounds. */
  const entrySignal = (
    t: Tape,
    now: number,
    rqSol: number,
    minUp: number,
    minBuyers: number,
    minNet: number,
  ): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < minBuyers) return false;
    const net = buySol - sellSol;
    if (net < minNet) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < minUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    // Inflow must be accelerating into the second half of the window.
    if (netNew <= 0 || netNew < netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();

      // --- fills: track round trips for the guardrail -----------------------
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') {
          bought.set(f.mint, (bought.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        } else if ((bought.get(f.mint) ?? 0n) >= ROUND_TRIP_MIN) {
          roundTripped.add(f.mint);
        }
      }

      // --- fold this batch's events into the tapes ---------------------------
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / 1e9,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
        }
      }
      // Prune old trades (keep a little more than the longest lookback).
      const keepFrom = now - 3000;
      for (const t of tapes.values()) {
        while (t.trades.length > 0 && t.trades[0]!.slot <= keepFrom) t.trades.shift();
      }

      // --- exits: one pass over what the account actually holds --------------
      // Drop bookkeeping for positions that are gone (sold, completed, flattened).
      for (const mint of [...meta.keys()]) {
        if (!state.positions.has(mint)) {
          meta.delete(mint);
          tapeOf(mint).lastExit = now;
        }
      }
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        // A sell is already on its way for this mint: do not send another.
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.side === 'sell' && po.order.mint === mint) {
            sellPending = true;
            break;
          }
        }
        if (sellPending) continue;
        const tokens = pos.token_amount;
        const cost = pos.cost_lamports;
        const value = sellValueLamports(
          tokens,
          curve.virtual_token_reserves,
          curve.virtual_quote_reserves,
          txFee,
        );
        let m = meta.get(mint);
        if (m === undefined) {
          m = { opened: now, peakLamports: value };
          meta.set(mint, m);
        }
        if (value > m.peakLamports) m.peakLamports = value;
        const ratio = cost > 0n ? Number((value * 1_000_000n) / cost) / 1_000_000 : 0;
        const peakRatio =
          cost > 0n ? Number((m.peakLamports * 1_000_000n) / cost) / 1_000_000 : 0;
        const exit =
          ratio >= p.takeProfit ||
          ratio <= p.stopLoss ||
          now - m.opened >= p.maxHold ||
          (peakRatio >= p.trailArm && value <= (m.peakLamports * BigInt(Math.round(p.trailKeep * 1000))) / 1000n) ||
          flow(tapeOf(mint), now, p.fadeWindow) <= -p.fadeNetSol;
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: p.slipBps,
          });
        }
      }

      // --- entries: coins that traded in this batch, in event order -----------
      const elapsed = now - firstSlot;
      const probe =
        elapsed > p.probeAfterSlots && roundTripped.size < p.probeBelowCoins;
      const stake = (probe ? p.probeSol : p.stakeSol) * 1e9;
      const minUp = probe ? p.probeMinPriceUp : p.minPriceUp;
      const minBuyers = probe ? p.probeMinBuyers : p.minBuyers;
      const minNet = probe ? p.probeMinNetSol : p.minNetSol;
      let entered = 0;
      const seen = new Set<Pubkey>();
      for (const e of batch.events) {
        if (entered >= p.maxEntriesPerBatch) break;
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        if (state.positions.has(e.mint)) continue;
        if (state.committedPositionCount() + entered >= state.hello.caps.max_open_positions) break;
        let buyPending = false;
        for (const po of state.pending.values()) {
          if (po.order.side === 'buy' && po.order.mint === e.mint) {
            buyPending = true;
            break;
          }
        }
        if (buyPending) continue;
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapeOf(e.mint);
        if (t.entries >= p.maxEntries) continue;
        if (now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / 1e9;
        if (!entrySignal(t, now, rqSol, minUp, minBuyers, minNet)) continue;
        const cap = state.maxBuyLamports(e.mint);
        const size = BigInt(Math.floor(stake)) < cap ? BigInt(Math.floor(stake)) : cap;
        if (size < BigInt(Math.floor(p.minBuySol * 1e9))) continue;
        if (state.freeCashLamports() - BigInt(entered) * size < size + txFee + 20_000_000n) continue;
        orders.push({
          side: 'buy',
          mint: e.mint,
          quote_lamports: size,
          max_slippage_bps: p.slipBps,
        });
        t.entries++;
        entered++;
      }

      return orders;
    },
  };
}
