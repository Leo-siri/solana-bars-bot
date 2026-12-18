# Tidepool — Solana hourly bars rotation bot

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/competitions/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Leo-siri/solana-bars-bot/rank.svg)](https://make.fun/competitions/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Leo-siri/solana-bars-bot/reward.svg)](https://make.fun/competitions/u-tidy-panda-57-1115-free-solana-e325f39e)

A deterministic hourly trading bot for the make.fun `solana-bars-1h` replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; long-only, no leverage,
25% per-symbol cap, orders fill at the next bar's open).

## Strategy

1. **Start as the baseline.** The first tradable bar buys an equal-weight basket
   across the whole universe (~85% invested), so the opening hours track
   buy-and-hold instead of sitting in cash while history builds.
2. **Rotate into laggards inside a trend.** Every 12 hours the bot re-ranks the
   universe. Each symbol's score combines a *negative* short-horizon drift term
   (3–12h relative laggards are bought, rippers trimmed — hourly cross-sections
   on these pools mean-revert more than they trend) with *positive* 24h drift
   and EMA-trend terms, all scaled by the symbol's own volatility, minus
   penalties for a vertical last hour and for sliding far below the recent high.
   Scores are smoothed hourly so ranks do not churn on noise.
3. **Concentrate gently.** The top five names get softmax weights (capped at
   24% each, overflow redistributed). Incumbents receive a ranking bonus and
   trades only fire when the gap to target exceeds 4.5% of equity — turnover is
   rationed because every side pays fee + slippage + pool impact, and churn is
   the easiest way to lose to a baseline that trades once.
4. **Asymmetric exposure.** Total exposure sits near 82% in a normal tape and
   falls steeply only when a market-wide gauge (median 24h drift plus breadth)
   signals collapse; a portfolio drawdown brake (halve exposure past −8%,
   floor past −13%) sits behind it. Sells execute on the decision bar, buys the
   next bar, since sell proceeds cannot fund same-reply buys.
5. **Wide risk exits.** A position down 8% from average cost, or 4.5% below its
   peak after being up 6%, is sold outright and cooled down for four bars.
   These are tail guards, not signals, and are set wide enough not to whipsaw.

Everything is a pure function of the bars seen so far: no clock, no
environment, no randomness — two runs produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint; runs on Node ≥ 22.18 as-is)
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` protocol shim
- `tests/main.test.ts` — unit tests for the scoring, exposure, weighting and
  first-bar behaviour, plus a determinism check
- `.makefun/owner.json` — wallet claim file for the entry

## Run the tests

```sh
node --test tests/main.test.ts
```

## Grade locally

With the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
