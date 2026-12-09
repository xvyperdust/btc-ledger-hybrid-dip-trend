// Hybrid dip-buy + slow trend + trailing exit, for BTC Ledger (agent-fun/btc-ledger/v1).
//
// Idea: buy a dip inside a confirmed uptrend, exit fast when the trend breaks
// or the price falls 3% from the peak since entry, and halt new buys for 24
// steps whenever the account's own equity drops 1.5% below its peak (circuit
// breaker; existing positions keep being managed). Only ETH and SOL are
// traded: RAY is excluded (highest 15-min volatility of the three assets,
// 0.456%/step vs 0.307% ETH and 0.366% SOL, and it produced 9 of the 11
// trades of the 3-asset version — fee churn with no walk-forward benefit),
// so every RAY line is answered with a hold. Everything is causal: every
// decision uses only candles already seen. No randomness, no step numbers from
// any practice window, no dataset read at run time, no network.
//
// Protocol (one JSON object per line each way, nothing else):
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//        Prices are decimal integer strings in pBTC per whole unit.
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        N is a whole number 20..100 (% of total holdings E).
//   Read lines until stdin ends, then exit. One answer per line, in lockstep.
//
// Rules the bot mirrors (fills happen at the next candle's open):
//   - A buy/sell decided on an asset's line fills at that asset's next candle
//     open, i.e. when the next line for the asset closes exactly 15 minutes
//     later. If the next line is later, the order was rejected and nothing
//     changed. An order on the last step never fills.
//   - So the bot tracks, per asset, the order decided on its previous line and
//     resolves it against the new line's timestamp before deciding.
//
// Decisions (per traded asset — ETH and SOL only, independently):
//   - EMA fast 12 and EMA slow 24 over close prices, integer arithmetic:
//     EMA starts at the first close; alpha = 2/(n+1), so
//     EMA12 = (2*close + 11*EMA12) / 13, EMA24 = (2*close + 23*EMA24) / 25.
//   - BUY 30% when: not holding, no order pending, EMA12 > EMA24,
//     close > EMA24, close < 99.5% of the highest close of the last 12
//     candles (a dip inside the uptrend), step <= 280, and at least 4 steps
//     since the last sell of this asset. After a buy, peak = close.
//   - SELL 100% when: holding and (EMA12 < EMA24 OR close < 97% of the peak
//     close since entry). After a sell, the step is recorded for the cooldown.
//   - While holding, peak = max(peak, close).
//   - All price comparisons are BigInt; no float touches a price.

const STEP_MS = 15 * 60_000;
const MAX_BUY_STEP = 280;
const BUY_PCT = 30;
const SELL_PCT = 100;
const COOLDOWN_STEPS = 4;
const LOOKBACK = 12;
const HOLD = { action: 'hold' } as const;

// Circuit breaker (account level, drawdown-circuit-breaker skill): halt new
// buys for 24 steps (6 hours) when equity falls below 98.5% of its peak.
// Existing positions keep being managed (trailing / EMA exits still run).
// When the halt expires, the breach is re-checked: still below 98.5% of the
// peak extends the halt another 24 steps.
const BREAKER_NUM = 985n;
const BREAKER_DEN = 1000n;
const BREAKER_HALT_STEPS = 24;
const START_PBTC = 1_000_000_000_000n;

// 99.5% of the 12-candle high, and 97% of the peak since entry, as integer
// ratios so the comparisons stay exact: close*1000 < high*995, close*100 < peak*97.
const DIP_NUM = 995n;
const DIP_DEN = 1000n;
const TRAIL_NUM = 97n;
const TRAIL_DEN = 100n;

interface AssetState {
  step: number; // lines seen for this asset so far (0-based, == global step)
  closes: bigint[]; // close prices, in order
  emaFast: bigint; // EMA 12, 0n until the first candle
  emaSlow: bigint; // EMA 24, 0n until the first candle
  held: boolean;
  peak: bigint; // highest close since entry, 0n when not holding
  lastSellStep: number; // step of the last sell, -1000 when never sold
  // Order decided on the previous line, with the exact amount it will fill
  // for (buy: pBTC to spend; sell: quantity in 10^-12 units), or null.
  pending: { side: 'buy' | 'sell'; t: number; amount: bigint } | null;
}

const states = new Map<string, AssetState>();

// Account ledger, inferred from fills exactly as the replay computes them:
// an order fills at the next candle's open with a 0.3% fee, and until it
// fills its BTC still counts in total holdings. Positions are valued at the
// latest close of each asset. This is what the circuit breaker watches.
let balance = START_PBTC;
const positions = new Map<string, bigint>();
const lastClose = new Map<string, bigint>();
let peakEquity = START_PBTC;
let haltUntilStep = -1; // buys are banned while the current step is below this

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = balance;
  for (const [asset, qty] of positions) {
    const c = lastClose.get(asset);
    if (c !== undefined && qty > 0n) e += (qty * c) / 1_000_000_000_000n;
  }
  return e;
}

/** pBTC already committed to buys still waiting to fill (other assets). */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const st of states.values()) {
    if (st.pending !== null && st.pending.side === 'buy') s += st.pending.amount;
  }
  return s;
}

function newState(): AssetState {
  return {
    step: 0,
    closes: [],
    emaFast: 0n,
    emaSlow: 0n,
    held: false,
    peak: 0n,
    lastSellStep: -1000,
    pending: null,
  };
}

/** Highest close of the last LOOKBACK candles, including the current one. */
function recentHigh(closes: bigint[]): bigint {
  let hi = 0n;
  const start = closes.length > LOOKBACK ? closes.length - LOOKBACK : 0;
  for (let i = start; i < closes.length; i++) {
    if (closes[i] > hi) hi = closes[i];
  }
  return hi;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const openBn = BigInt(open as string);
  const closeBn = BigInt(close as string);

  // RAY is not traded: its lines are always answered with a hold, and no
  // state or ledger entry is created for it (it never holds a position and
  // never has a pending order, so there is nothing to resolve).
  if (asset !== 'ETH' && asset !== 'SOL') return HOLD;

  let st = states.get(asset);
  if (st === undefined) states.set(asset, (st = newState()));

  // Resolve the order decided on this asset's previous line: it filled at
  // this candle's open only when this is the very next step. Apply the fill
  // to the account ledger (0.3% fee); a rejected order changes nothing.
  if (st.pending !== null) {
    const p = st.pending;
    if (tNum === p.t + STEP_MS) {
      const pos = positions.get(asset) ?? 0n;
      if (p.side === 'buy') {
        const qty = ((p.amount * 9970n) / 10000n) * 1_000_000_000_000n / openBn;
        if (qty > 0n && p.amount <= balance) {
          balance -= p.amount;
          positions.set(asset, pos + qty);
          st.held = true;
        }
        // qty 0 or insufficient balance: rejected, holdings unchanged.
      } else {
        if (p.amount > 0n && pos > 0n) {
          const q = p.amount < pos ? p.amount : pos;
          balance += ((q * openBn) / 1_000_000_000_000n) * 9970n / 10000n;
          positions.set(asset, pos - q);
          st.held = pos - q > 0n;
        }
      }
    }
    // Otherwise the order was rejected (missing candle) and nothing changed.
    st.pending = null;
  }

  const step = st.step;
  st.step += 1;

  // Update trend state with this candle's close.
  st.closes.push(closeBn);
  if (st.closes.length === 1) {
    st.emaFast = closeBn;
    st.emaSlow = closeBn;
  } else {
    st.emaFast = (2n * closeBn + 11n * st.emaFast) / 13n;
    st.emaSlow = (2n * closeBn + 23n * st.emaSlow) / 25n;
  }
  lastClose.set(asset, closeBn);

  // Circuit breaker on the account's own equity (peak-to-current, after this
  // candle's close). A breach halts new buys for 24 steps; an expired halt
  // is re-checked and extended while the breach persists.
  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  if (eq * BREAKER_DEN < peakEquity * BREAKER_NUM && step >= haltUntilStep) {
    haltUntilStep = step + BREAKER_HALT_STEPS;
  }

  // While holding, track the peak close since entry; a sell is decided below.
  if (st.held) {
    if (closeBn > st.peak) st.peak = closeBn;
    const trendBroken = st.emaFast < st.emaSlow;
    const trailingHit = closeBn * TRAIL_DEN < st.peak * TRAIL_NUM;
    if (trendBroken || trailingHit) {
      st.lastSellStep = step;
      const pos = positions.get(asset) ?? 0n;
      const amount = (eq * 1_000_000_000_000n) / closeBn;
      const qty = amount < pos ? amount : pos;
      st.pending = { side: 'sell', t: tNum, amount: qty };
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Not holding: any order from the previous line was already resolved
  // against this line's timestamp above, so there is nothing pending here.
  // Respect the post-sell cooldown, the circuit breaker, then the buy window.
  if (step > MAX_BUY_STEP) return HOLD;
  if (step - st.lastSellStep < COOLDOWN_STEPS) return HOLD;
  if (step < haltUntilStep) return HOLD;

  const uptrend = st.emaFast > st.emaSlow && closeBn > st.emaSlow;
  if (!uptrend) return HOLD;
  const high = recentHigh(st.closes);
  const dipped = closeBn * DIP_DEN < high * DIP_NUM;
  if (!dipped) return HOLD;

  // A buy the replay would reject (spend above the BTC balance less other
  // buys still waiting) is never sent: it would leave the bot's held state
  // out of step with the real ledger.
  const spend = (eq * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n || spend > balance - pendingBuySpend()) return HOLD;

  st.peak = closeBn;
  st.pending = { side: 'buy', t: tNum, amount: spend };
  return { action: 'buy', pct: BUY_PCT };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
