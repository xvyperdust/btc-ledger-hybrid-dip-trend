# Strategy — Hybrid Dip-Buy + Slow Trend + Trailing Exit

## Idea

Buy a dip inside a confirmed uptrend, exit fast when the trend breaks or the
price falls 3% from the peak since entry. The score is final BTC × (1 − worst
drawdown), so shallow drawdowns matter as much as the final BTC: the bot
trades rarely (fee 0.3% per trade) and in small size (30% of total holdings
per buy), and it never chases a move that has already run.

Every decision is causal: it uses only candles already seen. There is no
randomness, no fitted schedule, no step number from any practice window, and
the bot reads no dataset at run time.

## Rules (per asset: ETH, SOL, RAY — independent state)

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
- One JSON decision per input line, exactly; no output to stderr; exit when
  stdin ends. All price comparisons use BigInt — no float touches a price.

## Validation (independent simulator + kit grade-local)

Practice window (2026-12-01–2026-12-04, 288 steps, 864 lines), measured with
an independent simulator that replays the kit candles through `main.ts` and
scores with the rules engine (fills at next open, 0.3% fee):

| Window | Score | Final BTC | Worst DD | Trades |
|---|---|---|---|---|
| Full 0–288 | 1.0230 | 1.0404 | 1.67% | 11 |
| First half 0–144 | 0.9807 | 0.9929 | 1.22% | 3 |
| Second half 144–288 | 1.0286 | 1.0461 | 1.67% | 7 |
| Reversed (time flipped, downtrend stress) | 0.9679 | 0.9843 | 1.68% | 8 |
| Inverted (prices mirrored, downtrend stress) | 0.9611 | 0.9824 | 2.17% | 10 |

Worst case across the five windows: **0.9611**. Mean: 0.9923. The variant
without the circuit breaker had worst case 0.9425 and mean 0.9852, with
drawdowns up to 3.11% on the stress windows — the breaker buys the worst-case
improvement (+0.019) at a small cost on the full window (1.0262 → 1.0230).
For comparison, a buy-and-hold of 33% per asset scores 1.0544 on the full
window but falls to 0.8216 on the reversed (downtrend) window with a 10.06%
drawdown — the hybrid's advantage is robustness, not the best
single-window score.

Kit `grade-local` (process driver) reproduces the simulator exactly:
score **1,023,024,360,992 pBTC**, final **1,040,391,474,843 pBTC**, worst
drawdown **16,692 ppm (1.6692%)**, **11 trades** (ETH 1, SOL 1, RAY 9),
0 of 864 decisions rejected, bar met, two executions reproduced byte for
byte (deterministic).

## Honest limits

- The top-5 development entries all tie at **1.429529** on practice. That is
  the practice window's hindsight optimum (DP schedule / practice replay).
  No causal bot tested reaches it on practice, and this bot does not claim
  to: its practice score is 1.0230. Its case for the final (new data,
  11–14 Dec 2026, recorded after entries close) is generalisation: a
  hard-coded practice schedule is a blind guess on unseen candles, while
  this bot's worst case across five walk-forward / stress windows is 0.9611
  with drawdowns under 2.2%.
- If the final window is a strong, steady alt/BTC uptrend, a buy-and-hold
  would beat this bot by a few percent. If it is flat or down, this bot's
  drawdown brake is what keeps it in contention. The final regime is
  unknown; the design maximises the worst case, not the best case.
- Parameters (EMA 12/24, 30%, 99.5% dip, 97% trail, 4-step cooldown) were
  chosen for a stable plateau across the five windows, not for the maximum
  full-practice score — changing one parameter at a time did not improve the
  worst case.
