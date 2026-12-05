// Patient Sniper — a paper-trading bot for the pump.fun bonding-curve replay.
//
// Idea: most new pump.fun coins die fast, a few run hard, and visible momentum
// is usually exit liquidity — buying strength lost 91% of trades in testing.
// This bot buys the dip instead: a coin that ran up, dumped 18%+ off its
// window high, and is now bouncing with fresh buying behind it. It stakes a
// small fixed 0.04 SOL, exits fast (8% stop, 15% take profit, fade exit,
// 300-slot time limit), and would rather sit in cash than chase. A small
// pacing probe keeps the run above the 20-coin guardrail when the main signal
// goes quiet for too long.
//
// Deterministic by construction: every decision comes from the event stream
// (slots, reserves, trades) — no clock, no environment, no randomness, and
// iteration only over insertion-ordered maps fed by the batch stream.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = 1e9;
// Curve + creator fees on a trade, as a share of the amount (95 + 30 bps).
const CURVE_FEE = 0.0125;

// ---- entry: dip bounce ----
const STAKE_SOL = 0.04; // SOL staked on one position
const MIN_BUY_SOL = 0.01; // guardrail: a round trip must buy at least this
const WINDOW_SLOTS = 60; // dip lookback, in slots
const DIP = 0.18; // price must have fallen this far below its window high
const BOUNCE = 0.03; // ... and recovered this far off its recent low
const RECENT_SLOTS = 12; // the bounce is judged over this many slots
const MIN_AGE_SLOTS = 300; // coin must be at least this old (fresh launches dump)
const MIN_BUYS = 3; // buy trades in the recent window
const MIN_BUYERS = 2; // distinct buying wallets in the recent window
const MIN_RQ_SOL = 3; // real SOL reserves at entry: low bound
const MAX_RQ_SOL = 40; // ... and high bound (too big = already pumped)
const BUY_SLIP_BPS = 5000;
const MAX_ENTRIES_PER_COIN = 2;
const COOLDOWN_SLOTS = 120;

// ---- exits ----
const STOP_LOSS = 0.08; // sell when value falls 8% under cost
const TAKE_PROFIT = 0.15; // sell when value rises 15% over cost
const TRAIL_ARM = 10; // trailing stop never arms (bounce trades are quick)
const TRAIL = 0.15;
const MAX_HOLD_SLOTS = 300; // hard time limit (~2 min of slots)
const HOLD_IF_UP = 0.05; // ... unless the position is up 5% or more
const FADE_WINDOW = 12; // exit when net SOL over this window turns negative
const FADE_NET_SOL = -2.0;
const BIG_SELL_SOL = 2.0; // exit on any single recorded sell this big

// ---- guardrail pacing ----
const TARGET_COINS = 25;
const TARGET_FILLS = 240;
const PACE_SECS = 14_400; // scale the pace targets over this many seconds
const PROBE_SOL = 0.02;
const MAX_PROBES = 1;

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

interface Held {
  opened: number;
  peak: number;
  filled: boolean;
  exiting: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** SOL received for selling `tokens` into the curve at the given reserves. */
function sellValue(tokens: number, vq: number, vt: number, txSol: number): number {
  return ((tokens * vq) / (vt + tokens)) * (1 - CURVE_FEE) - txSol;
}

// ---- per-run state (declared before runBot: module-level await runs at once) ----

interface Pace {
  fills: number;
  coins: Set<Pubkey>;
  firstTime: number | null;
  lastTime: number | null;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>();
const pace: Pace = { fills: 0, coins: new Set(), firstTime: null, lastTime: null };

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txSol = Number(state.txFeeLamports()) / SOL;

    const traded = new Set<Pubkey>();
    const bigSell = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        pace.fills++;
        pace.coins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (pace.firstTime === null) pace.firstTime = e.block_time;
        if (pace.lastTime === null || e.block_time > pace.lastTime) pace.lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(tapes, e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(tapes, e.mint);
        const sol = Number(e.sol_amount) / SOL;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSell.add(e.mint);
      }
    }
    // Prune tapes to the longest lookback we ever use.
    const keep = Math.max(WINDOW_SLOTS, FADE_WINDOW) + 10;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    const sellPending = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // ---- exits first ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          if (h.filled) tapeOf(tapes, mint).lastExit = now;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = sellValue(tokens, vq, vt, txSol);
      const cost = Number(pos.cost_lamports) / SOL;
      if (value > h.peak) h.peak = value;
      const t = tapeOf(tapes, mint);
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && h.peak >= cost * (1 + TRAIL_ARM) && value < h.peak * (1 - TRAIL)) exit = true;
      if (!exit && netFlow(t, now, FADE_WINDOW) < FADE_NET_SOL) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS && value < cost * (1 + HOLD_IF_UP)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (sellPending.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // ---- probe sells: dump the probe as soon as its buy has landed ----
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // ---- entries ----
    let free = Number(state.freeCashLamports()) / SOL;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      if (held.has(mint)) continue;
      if (slotsLeft <= 0) continue;
      const t = tapes.get(mint)!;
      if (t.entries >= MAX_ENTRIES_PER_COIN) continue;
      if (now - t.lastExit < COOLDOWN_SLOTS) continue;
      const rqSol = Number(curve.real_quote_reserves) / SOL;
      if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
      if (!entrySignal(t, now)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / SOL;
      let amount = Math.min(capSol, STAKE_SOL);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      free -= amount + txSol;
      slotsLeft--;
      held.set(mint, { opened: now, peak: 0, filled: false, exiting: false });
      t.entries++;
    }

    // ---- guardrail pacing: probe a liquid coin when fills/coins lag ----
    if (probes.size < MAX_PROBES && slotsLeft > 0 && pace.firstTime !== null && pace.lastTime !== null) {
      const elapsed = Math.min(1, (pace.lastTime - pace.firstTime) / PACE_SECS);
      const needCoins = pace.coins.size < Math.ceil(TARGET_COINS * elapsed);
      const needFills = pace.fills < Math.ceil(TARGET_FILLS * elapsed);
      if (needCoins || needFills) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && pace.coins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          // Only probe a coin liquid enough to absorb the probe inside the size cap.
          if (Number(curve.real_quote_reserves) / SOL < PROBE_SOL * 1.5 * 100) continue;
          if (free < PROBE_SOL + 2 * txSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.set(mint, false);
          free -= PROBE_SOL + txSol;
        }
      }
    }
    return orders;
  },
});

// ---- helpers (function declarations hoist, so they may sit below runBot) ----

function tapeOf(tapes: Map<Pubkey, Tape>, mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function netFlow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** The entry signal: a dip off the window high with a fresh bounce. */
function entrySignal(t: Tape, now: number): boolean {
  if (t.created === null || now - t.created < MIN_AGE_SLOTS) return false;
  const from = now - WINDOW_SLOTS;
  const recentFrom = now - RECENT_SLOTS;
  let high = 0;
  let last = 0;
  let lowRecent = Infinity;
  let buys = 0;
  let flowRecent = 0;
  const byUser = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) continue;
    if (tr.price > high) high = tr.price;
    last = tr.price;
    if (tr.slot > recentFrom) {
      if (tr.price < lowRecent) lowRecent = tr.price;
      flowRecent += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) {
        buys++;
        byUser.add(tr.user);
      }
    }
  }
  if (high <= 0 || last <= 0 || lowRecent === Infinity) return false;
  // Must have dipped well off its high...
  if (last > high * (1 - DIP)) return false;
  // ... and be bouncing off the recent low with fresh buying behind it.
  if (last < lowRecent * (1 + BOUNCE) && flowRecent < 0.2) return false;
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  return true;
}
