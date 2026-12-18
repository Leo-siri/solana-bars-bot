// Unit tests for Tidepool's pure helpers and first-bar behaviour.
// Run with: node --test tests/main.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CFG,
  Tidepool,
  horizonReturn,
  hourlyVol,
  median,
  regimeExposure,
  scoreSymbol,
  targetWeights,
} from '../main.ts';
import { BarsState } from '../vendor/makefun-bars.ts';
import type { Batch, Hello } from '../vendor/makefun-bars.ts';

test('median handles odd, even and empty inputs', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), 0);
});

test('horizonReturn needs enough history', () => {
  assert.equal(horizonReturn([100, 110], 6), null);
  assert.ok(Math.abs((horizonReturn([100, 90, 99], 2) ?? 0) - -0.01) < 1e-12);
});

test('hourlyVol is floored and rises with choppiness', () => {
  const calm = Array.from({ length: 30 }, (_, i) => 100 + i * 0.01);
  const wild = Array.from({ length: 30 }, (_, i) => 100 * (i % 2 === 0 ? 1 : 1.05));
  assert.ok(hourlyVol(calm) >= 0.002);
  assert.ok(hourlyVol(wild) > hourlyVol(calm) * 3);
});

test('score prefers a short-term laggard inside an intact long trend', () => {
  // Both series end at the same price after the same 24h climb; one dipped in the
  // last hours (dip to buy), the other ripped into the close (chase to avoid).
  const base = Array.from({ length: 25 }, (_, i) => 100 * Math.pow(1.004, i));
  const dipped = [...base, base[24] * 0.985, base[24] * 0.978, base[24] * 0.975];
  const ripped = [...base, base[24] * 1.015, base[24] * 1.022, base[24] * 1.025];
  assert.ok(scoreSymbol('AAA', dipped).score > scoreSymbol('BBB', ripped).score);
});

test('regimeExposure stays invested in a normal tape and cuts in a collapse', () => {
  const mk = (drift6: number, trend: number) => ({
    symbol: 'X', closes: [1], price: 1, vol: 0.008, score: 0, trend, drift6,
  });
  const normal = Array.from({ length: 7 }, () => mk(0.01, 0.01));
  const collapse = Array.from({ length: 7 }, () => mk(-0.18, -0.05));
  assert.ok(regimeExposure(normal, 30) > 0.75);
  assert.ok(regimeExposure(collapse, 30) < 0.35);
  assert.equal(regimeExposure(normal, 1), CFG.initialExposure);
});

test('targetWeights respects the per-symbol cap, exposure and cooldown', () => {
  const views = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((symbol, i) => ({
    symbol, closes: [1], price: 1, vol: 0.01, score: 1.2 - i * 0.3, trend: 0, drift6: 0,
  }));
  const w = targetWeights(views, 0.82, new Set(), new Set(['A']));
  assert.ok(!w.has('A'), 'cooldown symbol excluded');
  assert.ok(w.size <= CFG.topK);
  let sum = 0;
  for (const v of w.values()) {
    assert.ok(v <= CFG.maxWeight + 1e-9, `weight ${v} over cap`);
    sum += v;
  }
  assert.ok(Math.abs(sum - 0.82) < 1e-9, `weights sum to ${sum}`);
});

test('first tradable bar buys an equal-weight basket within cash', () => {
  const symbols = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
  const hello: Hello = {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '1',
    symbols: symbols.map((symbol) => ({ symbol, mint: 'x', price_scale: 6, qty_scale: 6 })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
    bar_interval: '1h',
    first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  };
  const state = new BarsState(hello);
  const batch: Batch = {
    type: 'batch',
    seq: 0,
    t: 3_600_000,
    bars: symbols.map((symbol) => ({
      symbol, t: 3_600_000, o: '100000000', h: '101000000', l: '99000000', c: '100000000',
      v: null, o_depth: ['5000000000000'], c_depth: ['5000000000000'],
    })),
    fills: [],
    account: { cash_quote_units: '10000000000', positions: [], equity_quote_units: '10000000000' },
  };
  state.applyBatch(batch);
  const orders = new Tidepool().onBatch(state);
  assert.equal(orders.length, symbols.length);
  let spent = 0n;
  for (const o of orders) {
    assert.equal(o.side, 'buy');
    if (o.side === 'buy') spent += BigInt(o.notional_quote_units);
  }
  assert.ok(spent <= 10_000_000_000n, 'basket fits in cash');
  assert.ok(spent > 8_000_000_000n, 'basket is materially invested');
  // The shim must accept the orders as wire-valid.
  assert.equal(state.toOrders(orders).length, symbols.length);
});

test('strategy is deterministic: same bars, same orders', () => {
  const run = (): string => {
    const symbols = ['SOL', 'WETH', 'RAY'];
    const hello: Hello = {
      type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '7',
      symbols: symbols.map((symbol) => ({ symbol, mint: 'x', price_scale: 6, qty_scale: 6 })),
      capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
      bar_interval: '1h', first_close_ms: 0,
      caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
      fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
      latency_bars: 1,
    };
    const state = new BarsState(hello);
    const bot = new Tidepool();
    const log: string[] = [];
    for (let seq = 0; seq < 30; seq++) {
      const t = (seq + 1) * 3_600_000;
      state.applyBatch({
        type: 'batch', seq, t,
        bars: symbols.map((symbol, i) => {
          const px = Math.round(100_000_000 * (1 + 0.01 * Math.sin(seq / 3 + i)));
          return {
            symbol, t, o: String(px), h: String(px), l: String(px), c: String(px),
            v: null, o_depth: ['5000000000000'], c_depth: ['5000000000000'],
          };
        }),
        fills: [],
        account: { cash_quote_units: '10000000000', positions: [], equity_quote_units: '10000000000' },
      });
      log.push(JSON.stringify(bot.onBatch(state), (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
    }
    return log.join('\n');
  };
  assert.equal(run(), run());
});
