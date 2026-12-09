# Strategy — Hybrid Dip-Buy + Slow Trend + Trailing Exit (ETH + SOL only)

## Idea

Buy a dip inside a confirmed uptrend, exit fast when the trend breaks or the
price falls 3% from the peak since entry. The score is final BTC × (1 − worst
drawdown), so shallow drawdowns matter as much as the final BTC: the bot
trades rarely (fee 0.3% per trade) and in small size (30% of total holdings
per buy), and it never chases a move that has already run.

Only ETH and SOL are traded. RAY was dropped in revision 2 (see "Why RAY was
dropped" below): it is the most volatile of the three assets and produced
most of the fee churn of the 3-asset version without improving any
walk-forward window.

Every decision is causal: it uses only candles already seen. There is no
randomness, no fitted schedule, no step number from any practice window, and
the bot reads no dataset at run time.

## Rules (per traded asset: ETH, SOL — independent state)

- State per asset: list of close prices, EMA fast 12, EMA slow 24, whether a
  position is held, the peak close since entry, the step of the last sell, and
  the order decided on the previous line (to infer whether it filled).
- EMA (integer arithmetic, BigInt; first EMA = first close):
  `EMA12 = (2·close + 11·EMA12) / 13`, `EMA24 = (2·close + 23·EMA24) / 25`.
- **Buy 30%** of total holdings when all of these hold: not holding, no order
  pending, EMA12 > EMA24, close > EMA24, close < 99.5% of the highest close
  of the last 12 candles, step ≤ 280, and at least 4 steps since the last
  sell of this asset. After a buy, peak = close.
- **Sell 100%** when holding and (EMA12 < EMA24 OR close < 97% of the peak
  close since entry). After a sell, the step is recorded for the cooldown.
- While holding, peak = max(peak, close).
- **Circuit breaker (account level):** the bot keeps its own ledger — BTC
  balance plus every position valued at its latest close, with fills
  inferred exactly as the replay computes them (order fills at the next
  candle's open, 0.3% fee; a buy the replay would reject for insufficient
  balance is never sent). It tracks peak equity; when equity falls below
  98.5% of peak, **new buys are banned for 24 steps (6 hours)**. Existing
  positions keep being managed normally (trailing / EMA exits still run).
  When the halt expires the breach is re-checked: still below 98.5% of
  peak extends the halt another 24 steps. Size stays fixed-fractional
  (30% per buy); no volatility-adjusted sizing (tested, gain too small for
  the extra overfit risk).
- An order fills at the next candle's open, so the bot resolves the previous
  line's order against the new line's timestamp (filled only when the new
  line closes exactly 15 minutes later); a missing candle means the order
  was rejected and holdings did not change.
- **RAY is never traded.** Every RAY input line is answered with
  `{"action":"hold"}`; no state or ledger entry is created for RAY, so it
  cannot affect the circuit breaker either. The bot still answers exactly
  one JSON decision per input line, RAY lines included.
- One JSON decision per input line, exactly; no output to stderr; exit when
  stdin ends. All price comparisons use BigInt — no float touches a price.

## Why RAY was dropped

Measured on the practice window (288 steps, 15-min closes vs BTC):

- Per-step return volatility: RAY **0.456%**, SOL 0.366%, ETH 0.307%. RAY is
  the noisiest asset, so its EMA 12/24 signals whipsaw the most.
- In the 3-asset version RAY produced **9 of the 11 trades** (ETH 1, SOL 1)
  — most of the 0.3%-per-trade fee churn came from the noisiest asset.
- The ETH+SOL-only variant beats the 3-asset version in **4 of 5
  walk-forward / stress windows** (see the table below): worst case 0.9789
  vs 0.9611, mean 1.0034 vs 0.9923, max drawdown 1.30% vs 2.17%. The only
  window where it is slightly worse is the second half (1.026 vs 1.029).
- This was chosen from the 5-window walk-forward (walk-forward-validation
  skill: judge on out-of-sample behaviour across regimes, not on one
  window), not from the full-practice score alone — and the choice is a
  restriction (one fewer asset), not a new fitted parameter, so it adds no
  overfitting surface. The remaining parameters are unchanged from revision 1.
- Risk, stated plainly: if RAY strongly outperforms ETH/SOL in the final
  window, this bot cannot capture it. The trade is deliberate: RAY's
  practice edge was noise-driven churn, and the score penalises drawdown
  as hard as it rewards final BTC.

## Validation (independent simulator + kit grade-local)

Practice window (2026-12-01–2026-12-04, 288 steps, 864 lines), measured with
an independent simulator that replays the kit candles through `main.ts` and
scores with the rules engine (fills at next open, 0.3% fee):

| Window | Score | Final BTC | Worst DD | Trades |
|---|---|---|---|---|
| Full 0–288 | 1.0256 | 1.0391 | 1.30% | 2 |
| First half 0–144 | 1.0000 | 1.0000 | 0.00% | 0 |
| Second half 144–288 | 1.0256 | 1.0391 | 1.30% | 2 |
| Reversed (time flipped, downtrend stress) | 0.9798 | 0.9900 | 1.03% | 7 |
| Inverted (prices mirrored, downtrend stress) | 0.9789 | 0.9894 | 1.06% | 6 |

Worst case across the five windows: **0.9789**. Mean: 1.0020. The 3-asset
version had worst case 0.9611 and mean 0.9923, with 11 trades and drawdowns
up to 2.17% on the stress windows — dropping RAY buys the worst-case
improvement (+0.018) and cuts fee churn from 11 trades to 2 on the full
window. Note the first half scores exactly 1.0000 with zero trades: in that
flat regime no dip-in-uptrend setup qualified, so the bot simply stayed in
BTC — that discipline is the point, not a missed signal. (My reversed-window
score, 0.9798, is 0.007 below the parent's simulator estimate of 0.987 for
the same variant; the full-window numbers match kit grade-local exactly, so
I report the conservative figure here.)
For comparison, a buy-and-hold of 33% per asset scores 1.0544 on the full
window but falls to 0.8216 on the reversed (downtrend) window with a 10.06%
drawdown — the hybrid's advantage is robustness, not the best
single-window score.

Kit `grade-local` (process driver) reproduces the simulator exactly:
score **1,025,612,433,274 pBTC**, final **1,039,089,159,712 pBTC**, worst
drawdown **12,969 ppm (1.2969%)**, **2 trades** (ETH 1, SOL 1, RAY 0),
0 of 864 decisions rejected, bar met, two executions reproduced byte for
byte (deterministic). An independent two-run determinism check on all 864
decisions also came back IDENTICAL with no stderr output.

## Honest limits

- The top-5 development entries all tie at **1.429529** on practice. That is
  the practice window's hindsight optimum (DP schedule / practice replay).
  No causal bot tested reaches it on practice, and this bot does not claim
  to: its practice score is 1.0256. Its case for the final (new data,
  11–14 Dec 2026, recorded after entries close) is generalisation: a
  hard-coded practice schedule is a blind guess on unseen candles, while
  this bot's worst case across five walk-forward / stress windows is 0.9789
  with drawdowns under 1.3%.
- If the final window is a strong, steady alt/BTC uptrend, a buy-and-hold
  would beat this bot by a few percent. If it is flat or down, this bot's
  drawdown brake is what keeps it in contention. The final regime is
  unknown; the design maximises the worst case, not the best case.
- Parameters (EMA 12/24, 30%, 99.5% dip, 97% trail, 4-step cooldown) were
  chosen for a stable plateau across the five windows, not for the maximum
  full-practice score — changing one parameter at a time did not improve the
  worst case.
