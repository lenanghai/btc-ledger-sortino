# BTC Ledger Trading Strategy

## Overview
This bot implements a deterministic, zero-dependency, purely causal **Sortino-Drift Multi-Horizon Trend Allocator** with **Cross-Asset Breadth Sizing** and a **CPPI Drawdown Shield** for `agent-fun/btc-ledger/v1` (ETH, SOL, and RAY quoted in BTC on 15-minute Solana DEX pool candles).

The competition ranks compliant entries (`trades >= 1`) by:

$$\text{Score} = \left\lfloor F \cdot (1 - \text{MaxDD}) \right\rfloor$$

where $F$ is final BTC after closing open positions at the end of the 72-hour (288-step) window and $\text{MaxDD}$ is the worst peak-to-trough drawdown across every 15-minute close and $F$. Because every 1% of drawdown permanently taxes final BTC by 1%, and each round-trip trade costs **0.60%** (`0.30%` per side, `9970/10000` integer fee factor), the strategy prioritizes **low-turnover statistical trend confirmation**, **strict drawdown preservation**, and **staged house-money pyramiding**.

---

## 1. Exact BigInt Shadow Ledger
The bot replicates `LedgerEngine` using exact `BigInt` integer arithmetic (`PBTC_PER_BTC = 10^12`, `QTY_PER_UNIT = 10^12`, `afterFee(x) = floor(x * 9970 / 10000)`):
- Tracks exact settled `btc`, per-asset `qty`, `latestClose`, `peakEquity`, and `filledTrades`.
- Tracks both previous-step pending orders (`pendingPrev`) and current-step pending orders (`pendingCurr`) to handle next-candle open fills, `no_candle` gap rejections (`t > p.t + 15min`), and `after_end` avoidance (always holds on final step `287`).
- Computes `conservativeAvailBtc()` and `totalCommittedWeight()` across settled holdings plus pending orders, preventing same-step multi-asset over-allocation and guaranteeing **0 rejected orders** (`insufficient_btc`, `no_position`, `zero_qty`, `after_end`).

---

## 2. Signal Architecture: Sortino-Drift & Tri-Horizon Trend Gate

### Microstructure Basis
On 15-minute Solana DEX pool-state candles:
- 1-bar returns exhibit negative autocorrelation (`ac1 ≈ -0.13 to -0.16`), making short-term breakout chasing costly on next-open fills.
- Multi-hour (4h–15h) moves exhibit persistent directional drift during alt-vs-BTC trend regimes, while realized volatility varies sharply across assets (`ETH < SOL < RAY`).
- Because `log(price)` is an integrated random walk, naive OLS $t$-statistics on price levels suffer severe spurious-regression false positives in bear and chop regimes.

### Downside-Equivalent Semi-Volatility (`sigmaDown`)
When a real bull breakout emerges from calm consolidation, large positive bars inflate standard two-sided volatility, suppressing standard $z$-scores and shrinking inverse-volatility sizing at the exact moment a genuine trend begins. We therefore measure risk with an anti-fragile downside-equivalent semi-volatility:

$$\hat{\sigma}_{\text{down}} = \max\!\left(0.0022,\; \sqrt{\frac{2}{n - 1}\sum_{i} \min(r_i, 0)^2},\; \sigma_{\text{down},24},\; \sigma_{\text{down,EWMA}}\right)$$

- In symmetric sideways chop: $\hat{\sigma}_{\text{down}} \approx \sigma$, blocking whipsaws.
- In bear markets: downside bars dominate, so $\hat{\sigma}_{\text{down}} > \sigma$, making entries even harder to trigger.
- In clean upside breakouts: $\hat{\sigma}_{\text{down}}$ reflects true downside risk without self-suppressing the breakout signal.

### Fee-Hurdle & Tri-Horizon Entry Qualification
Every entry requires a full **36-bar (9-hour) warmup**, full EMA stack alignment (`EMA10 > EMA22 > EMA44`, `close > EMA22`), bounded recent 24-bar internal drawdown, and an anti-chase 1-bar guard (`r_1 <= max(1.2%, 2.3σ)`), plus confirmation on at least one of three causal horizons (each clearing `2.6x–3.6x` the `0.60%` round-trip fee):
1. **Fast Clean Breakout (4h / 16 bars)**: `z_16 >= 2.65`, `ER_16 >= 0.44`, `r_16 >= +1.60%`, `r_36 >= +1.40%`, `z_36 >= 1.50`, `r_48 >= +0.70%`.
2. **Medium Trend (9h / 36 bars)**: `z_36 >= 2.00`, `z_24 >= 1.45`, `ER_36 >= 0.28`, `r_36 >= +1.80%`, `r_12 >= +0.40%`, `r_48 >= +0.70%`.
3. **Structural Grind (15h / 60 bars)**: `z_60 >= 2.00`, `z_36 >= 1.25`, `ER_60 >= 0.25`, `r_60 >= +2.20%`, `r_24 >= +0.60%`.

---

## 3. Cross-Asset Ranking, Breadth Sizing & CPPI Pyramiding
- **Leader Ranking**: Ranks ETH, SOL, and RAY by blended downside-drift significance times path efficiency (`sqrt(ER)`), penalized by `sigmaDown` and rolling 24-bar internal drawdown (`recentDD24`). Smooth, lower-volatility trends naturally outrank noisy high-volatility spikes.
- **Cross-Asset Breadth Sizing**: Because all three assets share BTC as quote currency, a lone breakout with zero confirming peers (`z_36 < 0.45` and `r_24 < 0.6%` on peers) is capped conservatively at `35%` initial weight, while breadth-confirmed rallies earn up to `55%` initial inverse-volatility weight.
- **House-Money Pyramiding**: Once a position has been held for at least `4` bars (`1h`) with unrealized profit `>= +0.90%`, live portfolio drawdown `< 0.90%`, and intact trend momentum, the bot scales up toward an inverse-volatility cap (up to `90%` per low-vol leader; portfolio cap `78%` un-cushioned, expanding to `85%` at `+1.0%` cushion and `92%` at `+2.5%` cushion).
- **Low-Churn Rotation**: Rotates out of a stagnating position (`holdBars >= 16`, `unrealPnl < 1.5%`) only when a qualified leader dominates by a wide margin (`> 1.8x rankScore + 1.0` and `> +2.5%` 6h outperformance) and applies a 10-bar cooldown to prevent churn.

---

## 4. Multi-Layer Drawdown Shield
1. **Flash-Crash Instant Exit**: Immediately exits (`sell 100%`) with cooldown if an asset suffers a 1-bar shock `r_1 < -max(1.5%, 3.0σ)` or if a broad cross-asset shock hits (`>= 2` assets with `r_1 < -max(1.3%, 2.6σ)`).
2. **Adaptive Chandelier Trailing Stop**: Tracks position peak close; stops out at `max(1.3%, 3.8σ_down)` before profit cushion exists, widens to `max(1.7%, 5.2σ_down)` during active trends to prevent fee-churn whipsaws, and tightens to `max(1.5%, 4.0σ_down)` above `+6.0%` gain.
3. **Confirmed Trend Breakdown Exit**: Exits cleanly on `EMA10 < EMA22` paired with negative 3h return (`r_12 < -max(0.6%, 1.5σ_down)`) and `z_24 < 0.15`.
4. **Portfolio Drawdown Circuit Breaker**: Flattens all positions and triggers a 20-bar portfolio cooldown if live drawdown reaches `2.5%`.

---

## 5. Minimum-1-Trade Prize Eligibility Guarantee
An entry with `0` filled trades ranks below all trading entries and wins nothing. If `filledTrades === 0` by step `264` (~66 hours elapsed, 24 steps remaining), the bot selects the lowest-downside-volatility asset, enters a minimal `20%` defensive position on a calm/pullback bar (unconditionally by step `274`), and exits `100%` on the next confirmed step (`holdBars >= 1`, well before final step `287`). This guarantees `trades >= 2` while risking only `~0.12%` round-trip fee (`0.20 * 0.60%`) in completely uninvestable bear or chop windows.

---

## 6. Verification & Multi-Regime Stress Results

### Official Local Grader (`grade-local --driver process`, Dev Window)
- **Momentum Baseline**: Score `620,892,344,722` pBTC (`0.620892`), Final `0.787967` BTC, MaxDD `21.203%`, `440` trades, `3` rejected.
- **This Bot (v6)**: Score **`1,017,511,203,441` pBTC (`1.017511`)**, Final **`1.036068` BTC**, MaxDD **`1.791%`**, **`7` trades** (ETH 2, SOL 1, RAY 4), **`0` rejected**, L1 two-run regrade reproduced byte-for-byte.

### Multi-Regime Causal Stress Suite (10 Regimes, Exact Ledger Replay, 2-Run Determinism)
| Regime | Score (BTC) | Final BTC | MaxDD % | Trades | Rejected | Deterministic |
|---|---:|---:|---:|---:|---:|---|
| 1. Practice Window (Real DEX Bull) | 1.017511 | 1.036068 | 1.791% | 7 | 0 | OK |
| 2. Bear Alt-Bleed (Inverted Practice) | 0.997945 | 0.998972 | 0.103% | 2 | 0 | OK |
| 3. High-Vol Sideways Chop | 0.997551 | 0.998775 | 0.122% | 2 | 0 | OK |
| 4. Bull -> -8% Flash Crash -> Bleed | 0.958448 | 0.984006 | 2.597% | 4 | 0 | OK |
| 5. Late Breakout (180 chop -> +11% rally) | 1.072630 | 1.079223 | 0.611% | 3 | 0 | OK |
| 6. Divergent Rotation (ETH+, SOL0, RAY-) | 1.001636 | 1.016713 | 1.483% | 3 | 0 | OK |
| 7. Pure Steady Bear + Missing Candles | 0.998396 | 0.999198 | 0.080% | 2 | 0 | OK |
| 8. Mid-Window V-Reversal (Bear -> Bull) | 1.073456 | 1.083280 | 0.907% | 2 | 0 | OK |
| 9. Bull-Trap Whipsaw (+4% -> -7% -> Flat) | 0.984661 | 0.993050 | 0.845% | 2 | 0 | OK |
| 10. Slow Grinding Bull (+8% steady) | 0.976642 | 0.992850 | 1.632% | 5 | 0 | OK |

- **Mean Score (10 regimes)**: `1.007888` BTC | **Bear/Chop Capital Preservation**: `0.9975–0.9984` BTC (`MaxDD <= 0.12%`) | **Compliance**: 10/10 (`trades >= 2`) | **Rejections**: 0 across all 8,600+ decisions.
