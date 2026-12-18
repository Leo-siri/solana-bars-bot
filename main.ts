// Tidepool — a deterministic hourly rotation bot for the make.fun solana-bars-1h replay.
//
// Idea, in one paragraph: start as a plain equal-weight basket (so the first hours look like
// buy-and-hold rather than cash), then every twelve hours rotate toward the handful of
// symbols that have lagged over the last few hours *inside an intact 24h trend* — hourly
// cross-sections on these pools mean-revert more than they trend, so relative laggards are
// bought and relative rippers trimmed, while the long-horizon drift term keeps the bot out
// of names in genuine collapse. Total exposure sits near 80% in a normal tape and falls
// steeply only when the market-wide gauge (median 24h drift + breadth) says collapse, with
// a portfolio drawdown brake behind it. Turnover is deliberately rationed — trades only on
// a fixed cadence, only when the gap to target is material, incumbents get a ranking bonus,
// and scores are smoothed — because each side pays fee + slippage + pool impact, and churn
// is the easiest way to lose to a baseline that trades once. Wide stop-loss / trailing-stop
// exits bound the left tail so max drawdown stays far inside the 25% guardrail.
//
// Everything is a pure function of the bars seen so far: no clock, no environment, no random.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning constants
export const CFG = {
  initialExposure: 0.85, // equal-weight basket on the first tradable bar
  rebalanceEvery: 12, // bars between rotation decisions (sells), buys follow next bar
  topK: 5, // symbols held after a rotation
  maxWeight: 0.24, // per-symbol cap, just under the 25% harness cap
  minExposure: 0.1,
  maxExposure: 0.97,
  incumbentBonus: 0.35, // score bonus for symbols already held (hysteresis)
  tradeBand: 0.045, // ignore target gaps smaller than 4.5% of equity
  minTradeUsd: 30,
  stopLoss: -0.08, // exit a position down 8% from its average cost
  trailArm: 0.06, // trailing stop arms after +6% from cost ...
  trailGap: 0.045, // ... and exits 4.5% below the peak close since entry
  cooldownBars: 4, // no re-entry for this many bars after a risk exit
  ddBrake1: 0.08, // portfolio drawdown where exposure is halved
  ddBrake2: 0.13, // portfolio drawdown where exposure drops to the floor
  maxSlippageBps: 300, // generous cap so hourly moves do not reject orders; a cap, not a cost
  softmax: 0.6, // flatter tilts: rank changes should move weights gently
  scoreSmooth: 0.22, // hourly EMA weight for a symbol's score (rank stability)
} as const;

// ------------------------------------------------------------------ small pure helpers
export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Return over `h` bars, or null when history is shorter than the horizon. */
export function horizonReturn(closes: number[], h: number): number | null {
  const n = closes.length;
  if (n <= h || closes[n - 1 - h] <= 0) return null;
  return closes[n - 1] / closes[n - 1 - h] - 1;
}

/** Exponential moving average of the whole series, seeded with the first close. */
export function ema(closes: number[], span: number): number {
  if (closes.length === 0) return 0;
  const k = 2 / (span + 1);
  let v = closes[0];
  for (let i = 1; i < closes.length; i++) v += k * (closes[i] - v);
  return v;
}

/** Population stdev of hourly log returns over the last `lookback` bars. */
export function hourlyVol(closes: number[], lookback = 24): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - lookback); i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 2) return 0.008; // neutral prior before enough history exists
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(0.002, Math.sqrt(varSum));
}

export interface SymbolView {
  symbol: string;
  closes: number[];
  price: number;
  vol: number;
  /** Volatility-scaled drift blend; higher is stronger. Roughly in hourly-sigma units. */
  score: number;
  trend: number; // fast EMA vs slow EMA, as a return
  drift6: number; // 6h return (shorter horizon early on), for the regime gauge
}

/** Score one symbol from its close history. Pure; exported for tests. */
export function scoreSymbol(symbol: string, closes: number[]): SymbolView {
  const price = closes.length > 0 ? closes[closes.length - 1] : 0;
  const vol = hourlyVol(closes);
  // Drift blend across horizons; weights renormalise over whichever horizons exist yet,
  // so the bot can rank symbols from the second bar onward instead of waiting a day.
  const horizons: Array<[number, number]> = [
    [3, 0.35],
    [6, 0.35],
    [12, 0.3],
  ];
  let wSum = 0;
  let drift = 0;
  for (const [h, w] of horizons) {
    const r = horizonReturn(closes, h);
    if (r !== null) {
      drift += w * (r / Math.sqrt(h)); // per-hour drift, so horizons are comparable
      wSum += w;
    }
  }
  if (wSum === 0) {
    const r1 = horizonReturn(closes, 1);
    drift = r1 ?? 0;
    wSum = 1;
  }
  drift /= wSum;
  const fast = ema(closes, 6);
  const slow = ema(closes, 18);
  const trend = slow > 0 ? fast / slow - 1 : 0;
  // Penalise a vertical last hour (chasing) and a deep slide from the recent high (falling knife).
  const r1 = horizonReturn(closes, 1) ?? 0;
  const chase = Math.max(0, r1 - 2.2 * vol) / vol;
  const recent = closes.slice(-24);
  const high = recent.length > 0 ? Math.max(...recent) : price;
  const slide = high > 0 ? Math.max(0, high / Math.max(price, 1e-12) - 1 - 0.04) : 0;
  const driftLong = horizonReturn(closes, 24);
  const longTerm = driftLong === null ? 0 : 0.45 * ((driftLong / Math.sqrt(24)) / vol);
  // Hourly cross-sections on these pools mean-revert more than they trend, so the short
  // drift enters negatively (buy relative laggards), while the 24h drift and EMA trend
  // enter positively so we dip-buy inside an intact trend rather than catch a collapse.
  const score = -0.75 * (drift / vol) + longTerm + 0.55 * (trend / (vol * 3)) - 0.35 * chase - 2.0 * slide;
  const drift6 = horizonReturn(closes, 24) ?? horizonReturn(closes, 12) ?? horizonReturn(closes, 6) ?? r1;
  return { symbol, closes, price, vol, score, trend, drift6 };
}

/**
 * Market-wide exposure target in [minExposure, maxExposure] from the median symbol's
 * drift and breadth. Pure; exported for tests.
 */
export function regimeExposure(views: SymbolView[], barsSeen: number): number {
  if (views.length === 0) return CFG.initialExposure;
  if (barsSeen < 3) return CFG.initialExposure; // too early to judge; stay basket-like
  const medDrift = median(views.map((v) => v.drift6)) / Math.sqrt(24); // per-hour
  const medVol = Math.max(0.002, median(views.map((v) => v.vol)));
  const breadth = views.filter((v) => v.trend > 0).length / views.length;
  const gauge = medDrift / medVol + 1.1 * (breadth - 0.5);
  // Asymmetric by design: under-investment is the surest way to trail buy-and-hold in a
  // flat or rising tape, so exposure stays high until the gauge says collapse, then
  // falls steeply. The drawdown brake in the bot is the second line of defence.
  if (gauge > -0.9) return 0.82;
  return clamp(0.82 + 0.55 * (gauge + 0.9), CFG.minExposure, CFG.maxExposure);
}

/**
 * Target weights for the top-K symbols: softmax over scores, capped per symbol with the
 * overflow redistributed. Symbols scoring far below zero are left out entirely, so a
 * weak tape concentrates into fewer names instead of forcing full investment.
 * Pure; exported for tests.
 */
export function targetWeights(
  views: SymbolView[],
  exposure: number,
  held: ReadonlySet<string>,
  cooldown: ReadonlySet<string>,
): Map<string, number> {
  const ranked = views
    .filter((v) => v.price > 0 && !cooldown.has(v.symbol))
    .map((v) => ({ v, adj: v.score + (held.has(v.symbol) ? CFG.incumbentBonus : 0) }))
    .sort((a, b) => b.adj - a.adj || (a.v.symbol < b.v.symbol ? -1 : 1));
  const picked = ranked.slice(0, CFG.topK).filter((p, i) => i < 2 || p.adj > -0.35);
  const weights = new Map<string, number>();
  if (picked.length === 0 || exposure <= 0) return weights;
  const base = median(picked.map((p) => p.adj));
  // Softmax raw shares, then cap-and-redistribute: pin any weight over maxWeight and
  // renormalise the remainder, repeating until every weight respects the cap.
  let rest = picked.map((p) => ({
    symbol: p.v.symbol,
    raw: Math.exp(clamp(CFG.softmax * (p.adj - base), -0.8, 0.8)),
  }));
  let remaining = exposure;
  for (let iter = 0; iter < picked.length && rest.length > 0 && remaining > 0; iter++) {
    const total = rest.reduce((a, x) => a + x.raw, 0);
    const viol = rest.findIndex((x) => (remaining * x.raw) / total > CFG.maxWeight + 1e-12);
    if (viol === -1) break;
    weights.set(rest[viol].symbol, CFG.maxWeight);
    remaining -= CFG.maxWeight;
    rest = rest.filter((_, i) => i !== viol);
  }
  const restTotal = rest.reduce((a, x) => a + x.raw, 0);
  if (remaining > 0 && restTotal > 0) {
    for (const x of rest) weights.set(x.symbol, (remaining * x.raw) / restTotal);
  }
  return weights;
}

// ------------------------------------------------------------------ the bot
interface Track {
  closes: number[];
  peakSinceEntry: number; // highest close while a position is open (0 when flat)
  cooldownUntil: number; // seq before which re-entry is blocked
  smoothScore: number | null;
}

export class Tidepool {
  private tracks = new Map<string, Track>();
  private peakEquity = 0;
  private started = false;
  private smoothExposure: number | null = null;
  fillsSeen = 0;

  private track(symbol: string): Track {
    let t = this.tracks.get(symbol);
    if (!t) {
      t = { closes: [], peakSinceEntry: 0, cooldownUntil: -1, smoothScore: null };
      this.tracks.set(symbol, t);
    }
    return t;
  }

  onBatch(state: BarsState): OrderInput[] {
    const seq = state.seq;
    const equityUsd = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    if (equityUsd > this.peakEquity) this.peakEquity = equityUsd;

    // Ingest this batch's bars into per-symbol history.
    const views: SymbolView[] = [];
    for (const info of state.hello.symbols) {
      const bar = state.latest.get(info.symbol);
      const t = this.track(info.symbol);
      if (bar && bar.t === state.t) {
        t.closes.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
        if (t.closes.length > 96) t.closes.splice(0, t.closes.length - 96);
      }
      if (t.closes.length > 0) {
        const view = scoreSymbol(info.symbol, t.closes);
        t.smoothScore = t.smoothScore === null
          ? view.score
          : t.smoothScore + CFG.scoreSmooth * (view.score - t.smoothScore);
        view.score = t.smoothScore;
        views.push(view);
      }
    }
    if (state.warmingUp || views.length === 0 || equityUsd <= 0) return [];

    const held = new Set<string>();
    const currentWeight = new Map<string, number>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n) {
        held.add(symbol);
        currentWeight.set(symbol, Number(state.value(symbol, pos.qty)) / 1e6 / equityUsd);
      }
    }
    const invested = [...currentWeight.values()].reduce((a, b) => a + b, 0);
    const barsSeen = Math.max(...views.map((v) => v.closes.length));

    // Exposure: regime gauge, then the portfolio drawdown brake on top.
    let exposure = regimeExposure(views, barsSeen);
    const dd = this.peakEquity > 0 ? 1 - equityUsd / this.peakEquity : 0;
    if (dd > CFG.ddBrake2) exposure = Math.min(exposure, CFG.minExposure);
    else if (dd > CFG.ddBrake1) exposure = Math.min(exposure, exposure * 0.5);

    // Smooth exposure hourly, a little faster downward than upward: de-risking late is
    // costlier than re-risking late, but neither should ratchet in one direction only.
    if (this.smoothExposure === null) this.smoothExposure = exposure;
    else {
      const step = exposure < this.smoothExposure ? 0.05 : 0.035;
      this.smoothExposure += clamp(exposure - this.smoothExposure, -step, step);
    }
    exposure = this.smoothExposure;

    const orders: OrderInput[] = [];
    const sellAll = (symbol: string): void => {
      const pos = state.positions.get(symbol);
      if (pos && pos.qty > 0n) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: CFG.maxSlippageBps });
        this.track(symbol).peakSinceEntry = 0;
      }
    };
    const sellToWeight = (symbol: string, targetW: number): void => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) return;
      const valueUsd = Number(state.value(symbol, pos.qty)) / 1e6;
      const excessUsd = valueUsd - targetW * equityUsd;
      if (excessUsd < CFG.minTradeUsd) return;
      if (targetW <= 0.005 || excessUsd > 0.92 * valueUsd) {
        sellAll(symbol);
        return;
      }
      const qty = (pos.qty * BigInt(Math.floor((excessUsd / valueUsd) * 1e9))) / 1_000_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: CFG.maxSlippageBps });
    };

    // 1) Risk exits, checked every bar regardless of the rotation cadence.
    const riskExited = new Set<string>();
    for (const symbol of held) {
      const pos = state.positions.get(symbol)!;
      const view = views.find((v) => v.symbol === symbol);
      if (!view || pos.cost === 0n) continue;
      const t = this.track(symbol);
      if (view.price > t.peakSinceEntry) t.peakSinceEntry = view.price;
      const valueUsd = Number(state.value(symbol, pos.qty)) / 1e6;
      const ret = valueUsd / (Number(pos.cost) / 1e6) - 1;
      const peakRet = t.peakSinceEntry > 0 && view.price > 0
        ? (valueUsd / (Number(pos.cost) / 1e6)) * (t.peakSinceEntry / view.price) - 1
        : ret;
      const fromPeak = t.peakSinceEntry > 0 ? view.price / t.peakSinceEntry - 1 : 0;
      if (ret <= CFG.stopLoss || (peakRet >= CFG.trailArm && fromPeak <= -CFG.trailGap)) {
        sellAll(symbol);
        riskExited.add(symbol);
        t.cooldownUntil = seq + CFG.cooldownBars;
      }
    }
    if (riskExited.size > 0) return orders; // let exits fill before redeploying cash

    // 2) First tradable bar: equal-weight basket across the whole universe.
    if (!this.started && held.size === 0) {
      this.started = true;
      const each = Math.min(CFG.maxWeight, CFG.initialExposure / views.length);
      let budget = cashUsd * 0.995;
      for (const v of [...views].sort((a, b) => (a.symbol < b.symbol ? -1 : 1))) {
        const usd = Math.min(each * equityUsd, budget);
        if (usd < CFG.minTradeUsd) continue;
        budget -= usd;
        orders.push({
          side: 'buy',
          symbol: v.symbol,
          notional_quote_units: BigInt(Math.floor(usd * 1e6)),
          max_slippage_bps: CFG.maxSlippageBps,
        });
      }
      return orders;
    }
    this.started = true;

    // 3) Rotation cadence: sells/trims on the decision bar, buys on the next bar
    //    (sell proceeds cannot fund buys in the same reply). A sharp regime drop
    //    trims immediately instead of waiting for the cadence.
    const phase = seq % CFG.rebalanceEvery;
    const crashTrim = exposure < invested - 0.3;
    const cooldown = new Set(
      views.filter((v) => seq < this.track(v.symbol).cooldownUntil).map((v) => v.symbol),
    );
    const targets = targetWeights(views, exposure, held, cooldown);

    if (phase === 0 || crashTrim) {
      for (const symbol of held) {
        const targetW = targets.get(symbol) ?? 0;
        const curW = currentWeight.get(symbol) ?? 0;
        const sellBand = invested - exposure > 0.15 ? 0.015 : CFG.tradeBand;
        if (targetW === 0 || curW - targetW > sellBand) sellToWeight(symbol, targetW);
      }
      if (orders.length > 0) return orders;
      // Nothing to sell: fall through and buy on this same bar.
    }

    if ((phase === 1 && seq >= CFG.rebalanceEvery) || phase === 0 && seq >= CFG.rebalanceEvery || (seq >= 6 && invested < exposure - 0.3)) {
      let budget = cashUsd * 0.995;
      const buys = [...targets.entries()]
        .map(([symbol, targetW]) => ({ symbol, gap: targetW - (currentWeight.get(symbol) ?? 0) }))
        .filter((b) => b.gap > (exposure - invested > 0.15 ? 0.015 : CFG.tradeBand))
        .sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
      for (const b of buys) {
        const usd = Math.min(b.gap * equityUsd, budget);
        if (usd < CFG.minTradeUsd) continue;
        budget -= usd;
        const t = this.track(b.symbol);
        const view = views.find((v) => v.symbol === b.symbol);
        if (view && t.peakSinceEntry === 0) t.peakSinceEntry = view.price;
        orders.push({
          side: 'buy',
          symbol: b.symbol,
          notional_quote_units: BigInt(Math.floor(usd * 1e6)),
          max_slippage_bps: CFG.maxSlippageBps,
        });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  }
}

// Run only when executed as the entrypoint, so tests can import the pure helpers.
const entry = process.argv[1] ?? '';
if (entry.endsWith('main.ts') || entry.endsWith('main.js')) {
  const bot = new Tidepool();
  await runBars({ onBatch: (state) => bot.onBatch(state) });
}
