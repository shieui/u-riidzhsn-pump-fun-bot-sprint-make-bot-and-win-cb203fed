// Quiet-Runner: a paper-money pump.fun bot for the agent-fun/replay/v2 harness.
//
// Strategy (designed from first principles on the dev window, then verified
// with the kit's local grader):
//
//   The replay's coins mostly burst in the same slot they are created and then
//   retrace, and every order fills 2 slots after it is decided — so chasing a
//   burst means buying its top. This bot therefore never chases. It only buys
//   a coin once the coin's real SOL reserve has crossed 1.1 SOL *without*
//   having run up: the price must still be within 10% of its create price and
//   must not have risen more than 1% inside the current batch (slot). The buy
//   itself carries a tight 50 bps slippage cap, so it only fills when the
//   price has not run away in the 2 slots since the decision. Buys are small
//   (at most 0.05 SOL, and at most 0.95% of the coin's real reserve, so at
//   least 0.01 SOL — the round-trip size the guardrails ask for).
//
//   Exits are patient, because the dev window shows these quiet coins drift
//   back toward their create price over hours while bursts retrace fast:
//   take profit at +30% over average cost, stop loss at -15%, a trailing stop
//   once the peak is +30% (sell at 70% of the peak), and a market exit after
//   12,000 slots (~40 minutes) if nothing else fired. At most 5 open
//   positions, the harness cap. No pyramiding: adding to a runner kept buying
//   tops in backtests and blew up drawdown.
//
//   Everything is deterministic: no clock, no environment, no randomness —
//   every decision comes from the hello/batch/slot state the harness sends.
//   Diagnostics go to stderr; stdout carries replies only.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

// ---- parameters (all tuned on the dev window, kept off sharp peaks) ----
const ENTRY_RQ = 1_100_000_000n; // 1.1 SOL of real reserve before we look at a coin
const SIZE_CAP = 50_000_000n; // 0.05 SOL maximum per buy
const MIN_BUY = 10_000_000n; // 0.01 SOL minimum per buy (guardrail round-trip size)
const TAKE_PROFIT = 1.3; // sell at +30% over average cost
const STOP_LOSS = 0.85; // sell at -15% under average cost
const MAX_HOLD_SLOTS = 12_000; // market exit this many slots after the buy fill
const TRAIL = 0.7; // once armed, sell when the price falls to 70% of its peak
const TRAIL_ARM = 1.3; // arm the trailing stop at +30% over average cost
const BUY_SLIPPAGE_BPS = 50; // tight: only fill if the price held for 2 slots
const SELL_SLIPPAGE_BPS = 500; // loose: exits must actually fill
const MAX_SPIKE = 1.01; // skip a coin that rose >1% inside this batch
const MAX_CREATE_MULT = 1.1; // skip a coin already >10% above its create price
const MAX_OPEN = 5; // harness cap on open positions

interface Hist {
  createPrice: number;
  price: number;
  rq: bigint;
  trades: number;
  entered: boolean; // a buy fill has landed on this coin
  buySent: boolean; // a buy order is out (or was rejected) — do not send another
  entrySlot: number | null; // slot of the buy fill, for the max-hold clock
  complete: boolean;
}

const hist = new Map<string, Hist>();
const peak = new Map<string, number>(); // best mark price seen since entry, per mint

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;

    // Fills first (same order as the batch delivers them): a buy fill marks
    // the coin entered and starts its max-hold clock; a harness close
    // (_complete_ / _flatten_ / _writeoff_) drops its peak tracking.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const h = hist.get(f.mint);
        if (h !== undefined) {
          h.entered = true;
          h.entrySlot = slot;
        }
      }
      if (f.client_id.startsWith('_')) peak.delete(f.mint);
    }

    // Then this batch's events, tracking the first/last trade price per mint
    // inside the batch for the intra-slot spike filter.
    const batchFirst = new Map<string, number>();
    const batchLast = new Map<string, number>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        hist.set(e.mint, {
          createPrice: p, price: p, rq: 0n, trades: 0,
          entered: false, buySent: false, entrySlot: null, complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const p = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        const h = hist.get(e.mint);
        if (h === undefined) {
          hist.set(e.mint, {
            createPrice: p, price: p, rq: BigInt(e.real_quote_reserves), trades: 1,
            entered: false, buySent: false, entrySlot: null, complete: false,
          });
        } else {
          h.price = p;
          h.rq = BigInt(e.real_quote_reserves);
          h.trades += 1;
        }
        if (!batchFirst.has(e.mint)) batchFirst.set(e.mint, p);
        batchLast.set(e.mint, p);
      } else {
        const h = hist.get(e.mint);
        if (h !== undefined) h.complete = true;
      }
    }

    // Marks for held / pending mints (reserves with our own fills folded in).
    const marks = new Map<string, number>();
    for (const m of batch.marks) {
      marks.set(m.mint, Number(m.virtual_quote_reserves) / Number(m.virtual_token_reserves));
    }

    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      else pendingSells.add(p.order.mint);
    }

    const orders: {
      side: 'buy' | 'sell';
      mint: string;
      quote_lamports?: bigint;
      token_amount?: bigint;
      max_slippage_bps: number;
    }[] = [];

    // ---- exits ----
    for (const [mint, pos] of state.positions) {
      if (pendingSells.has(mint)) continue; // a sell is already in flight
      const h = hist.get(mint);
      const price = marks.get(mint) ?? h?.price;
      if (price === undefined) continue;
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      let pk = peak.get(mint) ?? price;
      if (price > pk) {
        pk = price;
        peak.set(mint, pk);
      }
      const age = h?.entrySlot !== null && h?.entrySlot !== undefined ? slot - h.entrySlot : 0;
      const exitNow =
        price >= avgCost * TAKE_PROFIT ||
        price <= avgCost * STOP_LOSS ||
        (pk >= avgCost * TRAIL_ARM && price <= pk * TRAIL) ||
        age >= MAX_HOLD_SLOTS;
      if (exitNow) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        peak.delete(mint);
      }
    }
    const sold = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.mint));

    // ---- entries: first reserve crossing only, never a spike ----
    let openN = 0;
    for (const m of state.positions.keys()) if (!sold.has(m)) openN++;
    openN += pendingBuys.size;
    for (const [mint, h] of hist) {
      if (openN >= MAX_OPEN) break;
      if (h.entered || h.buySent || h.complete) continue;
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      if (h.rq < ENTRY_RQ) continue;
      if (h.price > h.createPrice * MAX_CREATE_MULT) continue;
      const first = batchFirst.get(mint);
      const last = batchLast.get(mint);
      if (first !== undefined && last !== undefined && last > first * MAX_SPIKE) continue;
      // 0.95% of real reserve, capped — the same size rule the backtest used.
      const cap95 = BigInt(Math.floor(0.0095 * Number(h.rq)));
      const size = SIZE_CAP < cap95 ? SIZE_CAP : cap95;
      if (size < MIN_BUY) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
      h.buySent = true;
      openN++;
    }
    return orders;
  },
});
