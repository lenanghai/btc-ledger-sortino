# BTC Ledger: Causal Sortino Drift-Z & Drawdown Shield Bot

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/lenanghai/btc-ledger-sortino/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/lenanghai/btc-ledger-sortino/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Causal Node 22 TypeScript trading bot for the [BTC Ledger bounty on make.fun](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4).

## Overview
- **Assets**: `ETH`, `SOL`, `RAY` quoted in `BTC` on 15-minute candles (`agent-fun/btc-ledger/v1` lockstep stdin/stdout).
- **Strategy**: Exact `BigInt` shadow ledger, tri-horizon (4h/9h/15h) Sortino downside-semi-volatility drift z-scores, cross-asset breadth sizing, 60 bps round-trip fee hysteresis, asymmetric trailing stop + portfolio drawdown shield, and late-window compliance guarantee (`>= 1` filled trade). Full mathematical details in [STRATEGY.md](STRATEGY.md).

## Run
```bash
node main.ts < candles.ndjson
```
