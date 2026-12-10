# BTC Ledger — Hybrid Dip-Buy + Slow Trend Bot

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/xvyperdust/btc-ledger-hybrid-dip-trend/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/xvyperdust/btc-ledger-hybrid-dip-trend/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A trading bot for the [BTC Ledger bounty on make.fun](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4): it starts with 1 BTC of paper money and trades ETH and SOL against BTC on 15-minute candles, judged on the BTC it finishes with times (1 − worst drawdown).

## Strategy

Hybrid dip-buy in a slow uptrend with a trailing exit — fully causal and deterministic:

- Per traded asset (ETH and SOL), EMA fast 12 and EMA slow 24 over close prices (integer arithmetic, BigInt). RAY lines are always answered with a hold (see STRATEGY.md for why).
- **Buy 30%** of total holdings when EMA12 > EMA24, close > EMA24, and close is below 99.5% of the highest close of the last 12 candles (a dip inside the uptrend).
- **Sell 100%** when EMA12 < EMA24 or close falls below 97% of the peak close since entry.
- 4-step cooldown after a sell of the same asset; no buys after step 280; at most one position per asset.

See [STRATEGY.md](STRATEGY.md) for the full description and the walk-forward / stress-test results.

## Run

```sh
node main.ts
```

`main.ts` runs on Node 22 with no dependencies. It reads one JSON candle per line on stdin and writes exactly one JSON decision per line on stdout, until stdin ends.
