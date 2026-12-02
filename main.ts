import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// b214 SCALP: a QQQX/SPYX core sleeve, one momentum scalp at a time, and a
// small SPYX pacer that keeps the filled-trade count moving. Long only.
const U = 1000000n;
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const SLEEVE_EACH = 335n * U;
const SLEEVE_START = 34;
const SLEEVE_END = 1308;
const SCALP_SIZE = 58n * U;
const MOM_BARS = 15;
const MOM_MIN_BPS = 32;
const TP_BPS = 101;
const SL_BPS = -71;
const SCALP_HOLD = 84;
const SCALP_COOLDOWN = 20;
const PACER_SIZE = 6n * U;
const PACER_START = 120;
const PACER_FLIP = 45;
const PACER_FILLED_TARGET = 26;
const RESERVE = 42n * U;
const BUY_SLIP = 60;
const SELL_SLIP = 120;

interface Lot {
  symbol: string;
  qty: bigint;
  price: bigint;
  bar: number;
}

interface Pending {
  kind: string;
  symbol: string;
}

const closes = new Map<string, bigint[]>();
const pending = new Map<string, Pending>();
const sleeve = new Map<string, Lot>();
const sleeveOrdered = new Set<string>();
let scalp: Lot | null = null;
let pacer: Lot | null = null;
let filled = 0;
let counter = 0;
let cooldownUntil = 0;
let nextPacer = PACER_START;

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function gainBps(state: BarsState, lot: Lot): number | null {
  const close = state.close(lot.symbol);
  if (close === null || lot.price <= 0n) return null;
  return Number((close * 10000n) / lot.price - 10000n);
}

function momentumBps(symbol: string): number | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length <= MOM_BARS) return null;
  const last = hist[hist.length - 1]!;
  const prev = hist[hist.length - 1 - MOM_BARS]!;
  if (prev <= 0n) return null;
  return Number((last * 10000n) / prev - 10000n);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = state.seq - state.warmupBars;

    for (const fill of batch.fills) {
      const pend = pending.get(fill.client_id);
      if (fill.status === 'filled') filled += 1;
      if (pend === undefined) continue;
      pending.delete(fill.client_id);
      if (fill.status !== 'filled') {
        if (pend.kind === 'sleeveBuy') sleeveOrdered.delete(pend.symbol);
        if (pend.kind === 'scalpBuy') cooldownUntil = Math.max(cooldownUntil, bar + 5);
        continue;
      }
      const lot: Lot = {
        symbol: fill.symbol,
        qty: BigInt(fill.qty),
        price: BigInt(fill.price),
        bar,
      };
      if (pend.kind === 'sleeveBuy') sleeve.set(fill.symbol, lot);
      if (pend.kind === 'sleeveSell') sleeve.delete(fill.symbol);
      if (pend.kind === 'scalpBuy') scalp = lot;
      if (pend.kind === 'scalpSell') {
        scalp = null;
        cooldownUntil = bar + SCALP_COOLDOWN;
      }
      if (pend.kind === 'pacerBuy') pacer = lot;
      if (pend.kind === 'pacerSell') pacer = null;
    }

    for (const b of batch.bars) {
      const hist = closes.get(b.symbol) ?? [];
      hist.push(BigInt(b.c));
      closes.set(b.symbol, hist);
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    let spent = 0n;
    const spentBySymbol = new Map<string, bigint>();

    const buy = (kind: string, symbol: string, notional: bigint): boolean => {
      if (bar > 1430) return false;
      const room = state.weightRoom(symbol) - (spentBySymbol.get(symbol) ?? 0n);
      const cashRoom = state.cash - RESERVE - spent;
      const amount = minBig(notional, minBig(room, cashRoom));
      if (amount < 1n * U) return false;
      counter += 1;
      const clientId = `b214-${bar}-${counter}`;
      pending.set(clientId, { kind, symbol });
      spent += amount;
      spentBySymbol.set(symbol, (spentBySymbol.get(symbol) ?? 0n) + amount);
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: BUY_SLIP,
        client_id: clientId,
      });
      return true;
    };

    const sell = (kind: string, lot: Lot): void => {
      counter += 1;
      const clientId = `b214-${bar}-${counter}`;
      pending.set(clientId, { kind, symbol: lot.symbol });
      orders.push({
        side: 'sell',
        symbol: lot.symbol,
        qty: lot.qty,
        max_slippage_bps: SELL_SLIP,
        client_id: clientId,
      });
    };

    const hasPending = (kind: string): boolean => {
      for (const p of pending.values()) if (p.kind === kind) return true;
      return false;
    };

    // Exits first: scalp take-profit / stop / time stop.
    if (scalp !== null && !hasPending('scalpSell')) {
      const gain = gainBps(state, scalp);
      const held = bar - scalp.bar;
      if (gain !== null && (gain >= TP_BPS || gain <= SL_BPS || held >= SCALP_HOLD)) {
        sell('scalpSell', scalp);
      }
    }

    // Sleeve exit at the planned bar, each lot sold in full.
    if (bar >= SLEEVE_END) {
      for (const lot of sleeve.values()) {
        const already = [...pending.values()].some(
          (p) => p.kind === 'sleeveSell' && p.symbol === lot.symbol,
        );
        if (!already) sell('sleeveSell', lot);
      }
    }

    // Pacer flip: sell the pacer lot when its turn comes.
    const pacerDue = bar >= nextPacer && !hasPending('pacerBuy') && !hasPending('pacerSell');
    if (pacerDue && pacer !== null) {
      sell('pacerSell', pacer);
      nextPacer = bar + PACER_FLIP;
    }

    // Core sleeve entry.
    if (bar >= SLEEVE_START && bar < SLEEVE_END) {
      for (const symbol of ['QQQX', 'SPYX']) {
        if (sleeve.has(symbol) || sleeveOrdered.has(symbol)) continue;
        if (buy('sleeveBuy', symbol, SLEEVE_EACH)) sleeveOrdered.add(symbol);
      }
    }

    // Momentum scalp: strongest 15-bar mover above the threshold.
    if (
      scalp === null &&
      !hasPending('scalpBuy') &&
      bar >= 50 &&
      bar <= 1320 &&
      bar >= cooldownUntil
    ) {
      let bestSymbol: string | null = null;
      let bestMom = MOM_MIN_BPS;
      for (const symbol of SYMBOLS) {
        const mom = momentumBps(symbol);
        if (mom !== null && mom > bestMom) {
          bestMom = mom;
          bestSymbol = symbol;
        }
      }
      if (bestSymbol !== null && !buy('scalpBuy', bestSymbol, SCALP_SIZE)) {
        cooldownUntil = bar + 5;
      }
    }

    // Pacer entry until enough orders have filled.
    if (pacerDue && pacer === null) {
      if (filled < PACER_FILLED_TARGET && bar < 1380) {
        buy('pacerBuy', 'SPYX', PACER_SIZE);
      }
      nextPacer = bar + PACER_FLIP;
    }

    return orders.slice(0, 16);
  },
});
