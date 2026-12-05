// BTC Ledger v6 — Sortino-Drift Multi-Horizon Allocator with Cross-Asset Breadth & CPPI Shield
// Protocol: agent-fun/btc-ledger/v1 (lockstep JSON lines on stdin/stdout, Node 22 erasable TS, stdlib-only).

const PBTC_PER_BTC = 1_000_000_000_000n;
const START_PBTC = PBTC_PER_BTC;
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;
const STEP_MS = 15 * 60_000;
const MIN_PCT = 20;
const MAX_PCT = 100;
const WINDOW_STEPS = 288;

const HOLD = { action: 'hold' } as const;

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  t: number;
  compliance: boolean;
}

interface AssetState {
  asset: string;
  closes: number[];
  logCloses: number[];
  logRets: number[];
  sumSqRet: number;
  sumSqNegRet: number;
  emaFast: number;
  emaMid: number;
  emaSlow: number;
  volEwma: number;
  downVolEwma: number;
  lastT: number;
  // Position metadata
  qty: bigint;
  latestClose: bigint;
  entryPrice: number;
  peakPrice: number;
  holdBars: number;
  cooldownUntilStep: number;
  isCompliancePos: boolean;
  // Cached causal metrics
  r1: number;
  r8: number;
  r12: number;
  r16: number;
  r24: number;
  r36: number;
  r48: number;
  r60: number;
  sigma: number;      // Total anti-fragile volatility (stops & crash detection)
  sigmaDown: number;  // Downside-equivalent volatility sqrt(2 * semiVar) (drift z-scores & sizing)
  z16: number;
  z24: number;
  z36: number;
  z60: number;
  er16: number;
  er36: number;
  er60: number;
  recentDD24: number;
  rankScore: number;
  trendQualified: boolean;
  pyramidQualified: boolean;
}

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

// Exact BigInt shadow ledger state
let btc: bigint = START_PBTC;
let peakEquity: bigint = START_PBTC;
let filledTrades = 0;
let currentStepT: number | null = null;
let firstStepT: number | null = null;
let stepCounter = 0;
let portfolioCooldownUntil = 0;
let complianceTriggered = false;

const assets = new Map<string, AssetState>();
const pendingPrev = new Map<string, PendingOrder>();
let pendingCurr: PendingOrder[] = [];

function getOrCreateAsset(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = {
      asset: name,
      closes: [],
      logCloses: [],
      logRets: [],
      sumSqRet: 0,
      sumSqNegRet: 0,
      emaFast: 0,
      emaMid: 0,
      emaSlow: 0,
      volEwma: 0.0035,
      downVolEwma: 0.0035,
      lastT: -1,
      qty: 0n,
      latestClose: 0n,
      entryPrice: 0,
      peakPrice: 0,
      holdBars: 0,
      cooldownUntilStep: 0,
      isCompliancePos: false,
      r1: 0,
      r8: 0,
      r12: 0,
      r16: 0,
      r24: 0,
      r36: 0,
      r48: 0,
      r60: 0,
      sigma: 0.0035,
      sigmaDown: 0.0035,
      z16: 0,
      z24: 0,
      z36: 0,
      z60: 0,
      er16: 0,
      er36: 0,
      er60: 0,
      recentDD24: 0,
      rankScore: -999,
      trendQualified: false,
      pyramidQualified: false,
    };
    assets.set(name, s);
  }
  return s;
}

function exactEquity(): bigint {
  let e = btc;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose > 0n) {
      e += value(s.qty, s.latestClose);
    }
  }
  return e;
}

function conservativeAvailBtc(): bigint {
  let avail = btc;
  for (const p of pendingPrev.values()) {
    if (p.side === 'buy') avail -= p.amount;
  }
  for (const p of pendingCurr) {
    if (p.side === 'buy') avail -= p.amount;
  }
  return avail > 0n ? avail : 0n;
}

function estimatedEngineEquity(): bigint {
  let e = exactEquity();
  for (const p of pendingPrev.values()) {
    if (p.side === 'sell') {
      const s = assets.get(p.asset);
      if (s && s.latestClose > 0n) {
        const gross = value(p.amount, s.latestClose);
        e -= gross - afterFee(gross);
      }
    }
  }
  return e > 0n ? e : 1n;
}

function liveDrawdown(): number {
  const e = estimatedEngineEquity();
  if (e >= peakEquity) return 0;
  return Number(peakEquity - e) / Number(peakEquity);
}

function profitCushion(): number {
  const e = estimatedEngineEquity();
  if (e <= START_PBTC) return 0;
  return Number(e - START_PBTC) / Number(START_PBTC);
}

function finishPreviousStep(): void {
  pendingPrev.clear();
  const e = exactEquity();
  if (e > peakEquity) peakEquity = e;
  for (const p of pendingCurr) {
    pendingPrev.set(p.asset, p);
  }
  pendingCurr = [];
}

function settlePendingForAsset(assetName: string, t: number, open: bigint): void {
  for (const [k, p] of pendingPrev) {
    if (t > p.t + STEP_MS) pendingPrev.delete(k);
  }
  const p = pendingPrev.get(assetName);
  if (p === undefined) return;
  pendingPrev.delete(assetName);
  if (t !== p.t + STEP_MS) return;

  const s = getOrCreateAsset(assetName);
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
    if (q <= 0n) return;
    const prevQty = s.qty;
    btc -= p.amount;
    s.qty += q;
    filledTrades += 1;
    const openNum = Number(open);
    if (prevQty === 0n) {
      s.entryPrice = openNum;
      s.peakPrice = openNum;
      s.holdBars = 0;
      s.isCompliancePos = p.compliance;
    } else {
      const prevVal = Number(prevQty) * s.entryPrice;
      const newVal = Number(q) * openNum;
      s.entryPrice = (prevVal + newVal) / Number(s.qty);
      if (openNum > s.peakPrice) s.peakPrice = openNum;
    }
  } else {
    const gross = value(p.amount, open);
    const proceeds = afterFee(gross);
    btc += proceeds;
    s.qty -= p.amount;
    filledTrades += 1;
    if (s.qty <= 0n) {
      s.qty = 0n;
      s.entryPrice = 0;
      s.peakPrice = 0;
      s.holdBars = 0;
      s.isCompliancePos = false;
    }
  }
}

function efficiencyRatio(logRets: number[], netRet: number, window: number): number {
  const n = logRets.length;
  if (n <= window) return 0;
  let sumAbs = 0;
  for (let i = n - window; i < n; i++) sumAbs += Math.abs(logRets[i]);
  return sumAbs > 1e-9 ? Math.abs(netRet) / sumAbs : 0;
}

function updateIndicators(s: AssetState, openNum: number, closeNum: number, t: number): void {
  const prevClose = s.closes.length > 0 ? s.closes[s.closes.length - 1] : openNum;
  const r1 = prevClose > 0 ? Math.log(closeNum / prevClose) : 0;

  s.closes.push(closeNum);
  s.logCloses.push(Math.log(closeNum));
  s.logRets.push(r1);
  s.lastT = t;

  const n = s.closes.length;
  if (n === 1) {
    s.emaFast = closeNum;
    s.emaMid = closeNum;
    s.emaSlow = closeNum;
    s.volEwma = 0.0035;
    s.downVolEwma = 0.0035;
  } else {
    s.sumSqRet += r1 * r1;
    const negR = r1 < 0 ? r1 : 0;
    s.sumSqNegRet += 2 * negR * negR;

    const aFast = 2 / (10 + 1);
    const aMid = 2 / (22 + 1);
    const aSlow = 2 / (44 + 1);
    s.emaFast = aFast * closeNum + (1 - aFast) * s.emaFast;
    s.emaMid = aMid * closeNum + (1 - aMid) * s.emaMid;
    s.emaSlow = aSlow * closeNum + (1 - aSlow) * s.emaSlow;

    const varAlpha = 2 / (24 + 1);
    s.volEwma = Math.sqrt(Math.max(varAlpha * (r1 * r1) + (1 - varAlpha) * (s.volEwma * s.volEwma), 1e-8));
    s.downVolEwma = Math.sqrt(Math.max(varAlpha * (2 * negR * negR) + (1 - varAlpha) * (s.downVolEwma * s.downVolEwma), 1e-8));
  }

  if (s.qty > 0n) {
    s.holdBars += 1;
    if (closeNum > s.peakPrice) s.peakPrice = closeNum;
  }

  const retN = (k: number): number => (n > k ? s.logCloses[n - 1] - s.logCloses[n - 1 - k] : 0);
  s.r1 = r1;
  s.r8 = retN(8);
  s.r12 = retN(12);
  s.r16 = retN(16);
  s.r24 = retN(24);
  s.r36 = retN(36);
  s.r48 = retN(48);
  s.r60 = retN(60);

  const sigAll = n > 6 ? Math.sqrt(s.sumSqRet / (n - 1)) : s.volEwma;
  const downAll = n > 6 ? Math.sqrt(s.sumSqNegRet / (n - 1)) : s.downVolEwma;
  let sig24 = s.volEwma;
  let down24 = s.downVolEwma;
  if (n > 12) {
    const wVol = Math.min(24, n - 1);
    let sq = 0;
    let sqNeg = 0;
    for (let i = n - wVol; i < n; i++) {
      const x = s.logRets[i];
      sq += x * x;
      if (x < 0) sqNeg += 2 * x * x;
    }
    sig24 = Math.sqrt(sq / wVol);
    down24 = Math.sqrt(sqNeg / wVol);
  }
  s.sigma = Math.max(0.0022, sigAll, sig24, s.volEwma);
  s.sigmaDown = Math.max(0.0022, downAll, down24, s.downVolEwma);

  s.z16 = n > 16 ? s.r16 / (s.sigmaDown * Math.sqrt(16)) : 0;
  s.z24 = n > 24 ? s.r24 / (s.sigmaDown * Math.sqrt(24)) : 0;
  s.z36 = n > 36 ? s.r36 / (s.sigmaDown * Math.sqrt(36)) : 0;
  s.z60 = n > 60 ? s.r60 / (s.sigmaDown * Math.sqrt(60)) : 0;

  s.er16 = n > 16 ? efficiencyRatio(s.logRets, s.r16, 16) : 0;
  s.er36 = n > 36 ? efficiencyRatio(s.logRets, s.r36, 36) : 0;
  s.er60 = n > 60 ? efficiencyRatio(s.logRets, s.r60, 60) : 0;

  if (n >= 24) {
    let pk = s.closes[n - 24];
    let maxDd = 0;
    for (let i = n - 24; i < n; i++) {
      const c = s.closes[i];
      if (c > pk) pk = c;
      const d = (pk - c) / pk;
      if (d > maxDd) maxDd = d;
    }
    s.recentDD24 = maxDd;
  } else {
    s.recentDD24 = 0;
  }

  const volPenalty = s.sigmaDown / 0.0030;
  const ddPenalty = 1 + s.recentDD24 * 30;
  const zBlend =
    n > 60
      ? 0.35 * s.z60 + 0.35 * s.z36 + 0.20 * s.z24 + 0.10 * s.z16
      : 0.50 * s.z36 + 0.30 * s.z24 + 0.20 * s.z16;
  const erBlend = Math.max(s.er36, s.er60, 0.75 * s.er16);
  s.rankScore = zBlend > 0 && s.z24 > 0 ? (zBlend * Math.sqrt(Math.max(0, erBlend))) / (volPenalty * ddPenalty) : -999;

  const emaFullStack = s.emaFast > s.emaMid && s.emaMid > s.emaSlow && closeNum > s.emaMid;
  const notChasing = s.r1 <= Math.max(0.012, 2.3 * s.sigma);
  const stablePath = s.recentDD24 <= Math.max(0.022, 5.5 * s.sigmaDown);
  const structuralNonBear = n < 49 || s.r48 >= 0.007;

  // Tri-Horizon Causal Entry Gate:
  //   A. Clean Fast Breakout (4h)
  const fastBreakout =
    n >= 37 &&
    emaFullStack &&
    structuralNonBear &&
    s.z16 >= 2.65 &&
    s.er16 >= 0.44 &&
    s.r16 >= 0.016 &&
    s.r36 >= 0.014 &&
    s.z36 >= 1.50;

  //   B. Medium Trend (9h)
  const medTrend =
    n >= 37 &&
    emaFullStack &&
    structuralNonBear &&
    s.z36 >= 2.00 &&
    s.z24 >= 1.45 &&
    s.er36 >= 0.28 &&
    s.r36 >= 0.018 &&
    s.r12 >= 0.004;

  //   C. Structural Grind (15h)
  const structGrind =
    n >= 61 &&
    emaFullStack &&
    s.z60 >= 2.00 &&
    s.z36 >= 1.25 &&
    s.er60 >= 0.25 &&
    s.r60 >= 0.022 &&
    s.r24 >= 0.006 &&
    s.recentDD24 <= Math.max(0.018, 4.8 * s.sigmaDown);

  s.trendQualified = (fastBreakout || medTrend || structGrind) && notChasing && stablePath;

  const pyramidMomentum =
    (n >= 37 && s.z36 >= 1.65 && s.z24 >= 1.05 && s.er36 >= 0.24) ||
    (n >= 61 && s.z60 >= 1.85 && s.z24 >= 0.90 && s.er60 >= 0.23) ||
    (n >= 37 && s.z16 >= 2.20 && s.er16 >= 0.38 && s.r36 >= 0.014);
  s.pyramidQualified = emaFullStack && pyramidMomentum && notChasing && stablePath;
}

function positionWeight(s: AssetState): number {
  if (s.qty <= 0n || s.latestClose <= 0n) return 0;
  const e = estimatedEngineEquity();
  return Number(value(s.qty, s.latestClose)) / Number(e);
}

/**
 * Total committed portfolio weight including settled holdings PLUS pending buys from this step
 * and the previous step (minus pending sells), preventing same-step multi-asset over-allocation.
 */
function totalCommittedWeight(): number {
  const e = Number(estimatedEngineEquity());
  if (e <= 0) return 0;
  let committed = 0;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose > 0n) {
      committed += Number(value(s.qty, s.latestClose));
    }
  }
  for (const p of pendingPrev.values()) {
    if (p.side === 'buy') committed += Number(p.amount);
    else {
      const s = assets.get(p.asset);
      if (s && s.latestClose > 0n) committed -= Number(value(p.amount, s.latestClose));
    }
  }
  for (const p of pendingCurr) {
    if (p.side === 'buy') committed += Number(p.amount);
    else {
      const s = assets.get(p.asset);
      if (s && s.latestClose > 0n) committed -= Number(value(p.amount, s.latestClose));
    }
  }
  return Math.max(0, committed / e);
}

function computeSafeBuyPct(desiredPct: number): number {
  const avail = conservativeAvailBtc();
  if (avail <= 0n) return 0;
  const hasPendingPrevSell = Array.from(pendingPrev.values()).some((p) => p.side === 'sell');
  const e = estimatedEngineEquity();
  const safetyE = hasPendingPrevSell ? (e * 101n) / 100n : e;
  const maxPct = Number((avail * 100n) / safetyE);
  const clamped = Math.min(Math.floor(desiredPct), maxPct, MAX_PCT);
  if (clamped < MIN_PCT) return 0;
  const spend = (safetyE * BigInt(clamped)) / 100n;
  if (spend > avail) return clamped - 1 >= MIN_PCT ? clamped - 1 : 0;
  return clamped;
}

function queueBuy(s: AssetState, pct: number, t: number, compliance = false): { action: 'buy'; pct: number } {
  const e = estimatedEngineEquity();
  const spend = (e * BigInt(pct)) / 100n;
  pendingCurr.push({ asset: s.asset, side: 'buy', amount: spend, t, compliance });
  return { action: 'buy', pct };
}

function queueSell(s: AssetState, pct: number, t: number): { action: 'sell'; pct: number } | typeof HOLD {
  if (s.qty <= 0n || s.latestClose <= 0n) return HOLD;
  const e = estimatedEngineEquity();
  const want = (e * BigInt(pct)) / 100n;
  const q = (want * QTY_PER_UNIT) / s.latestClose;
  if (q <= 0n) return HOLD;
  const sellQty = q >= s.qty ? s.qty : q;
  pendingCurr.push({ asset: s.asset, side: 'sell', amount: sellQty, t, compliance: false });
  return { action: 'sell', pct };
}

function isBroadShock(): boolean {
  let shockCount = 0;
  for (const a of assets.values()) {
    if (a.closes.length >= 2 && a.r1 < -Math.max(0.013, 2.6 * a.sigma)) {
      shockCount += 1;
    }
  }
  return shockCount >= 2;
}

function confirmingPeerCount(excludeAsset: string): number {
  let count = 0;
  for (const a of assets.values()) {
    if (a.asset === excludeAsset || a.closes.length < 24) continue;
    if (a.z36 >= 0.45 || a.r24 >= 0.006) count += 1;
  }
  return count;
}

function bestAssetByRank(): AssetState | null {
  let best: AssetState | null = null;
  for (const a of assets.values()) {
    if (a.closes.length < 37) continue;
    if (best === null || a.rankScore > best.rankScore) best = a;
  }
  return best;
}

function lowestVolAsset(): AssetState | null {
  let best: AssetState | null = null;
  for (const a of assets.values()) {
    if (a.closes.length < 2) continue;
    if (best === null || a.sigmaDown < best.sigmaDown) best = a;
  }
  return best;
}

function decideForCandle(assetName: string, t: number, open: bigint, _high: bigint, _low: bigint, close: bigint): object {
  if (currentStepT === null) {
    currentStepT = t;
    firstStepT = t;
    stepCounter = 0;
  } else if (t !== currentStepT) {
    finishPreviousStep();
    currentStepT = t;
    stepCounter = firstStepT !== null ? Math.round((t - firstStepT) / STEP_MS) : stepCounter + 1;
  }

  settlePendingForAsset(assetName, t, open);

  const s = getOrCreateAsset(assetName);
  s.latestClose = close;
  const openNum = Number(open);
  const closeNum = Number(close);

  updateIndicators(s, openNum, closeNum, t);

  if (stepCounter >= WINDOW_STEPS - 1) {
    return HOLD;
  }

  const dd = liveDrawdown();
  const cushion = profitCushion();
  const held = s.qty > 0n;

  // 1. COMPLIANCE EXIT: close defensive compliance trade cleanly
  if (held && s.isCompliancePos) {
    if (s.holdBars >= 1 && (s.r1 >= 0 || stepCounter >= WINDOW_STEPS - 4 || s.holdBars >= 2)) {
      return queueSell(s, 100, t);
    }
    return HOLD;
  }

  // 2. PORTFOLIO DRAWDOWN CIRCUIT BREAKER & BROAD SHOCK SHIELD
  if (dd >= 0.025 || isBroadShock()) {
    portfolioCooldownUntil = Math.max(portfolioCooldownUntil, stepCounter + 20);
    if (held) {
      s.cooldownUntilStep = Math.max(s.cooldownUntilStep, stepCounter + 20);
      return queueSell(s, 100, t);
    }
    return HOLD;
  }

  // 3. MANAGE EXISTING POSITION
  if (held) {
    const unrealPnl = s.entryPrice > 0 ? (closeNum - s.entryPrice) / s.entryPrice : 0;
    const fromPeak = s.peakPrice > 0 ? (s.peakPrice - closeNum) / s.peakPrice : 0;

    // 3a. Single-asset flash crash exit
    if (s.r1 < -Math.max(0.015, 3.0 * s.sigma)) {
      s.cooldownUntilStep = stepCounter + 18;
      return queueSell(s, 100, t);
    }

    // 3b. Volatility-calibrated Chandelier trailing stop
    let trailMult = 5.2;
    let minTrail = 0.017;
    if (unrealPnl < 0.006) {
      trailMult = 3.8;
      minTrail = 0.013;
    } else if (unrealPnl > 0.06) {
      trailMult = 4.0;
      minTrail = 0.015;
    }
    const trailDist = Math.max(minTrail, trailMult * s.sigmaDown);
    if (fromPeak >= trailDist) {
      s.cooldownUntilStep = stepCounter + 12;
      return queueSell(s, 100, t);
    }

    // 3c. Confirmed structural trend breakdown exit
    if (s.emaFast < s.emaMid && s.r12 < -Math.max(0.006, 1.5 * s.sigmaDown) && s.z24 < 0.15) {
      s.cooldownUntilStep = stepCounter + 12;
      return queueSell(s, 100, t);
    }

    // 3d. High-hurdle rotation out of stagnating laggard into clearly superior leader
    if (s.holdBars >= 16 && unrealPnl < 0.015) {
      const leader = bestAssetByRank();
      if (
        leader !== null &&
        leader.asset !== s.asset &&
        leader.trendQualified &&
        leader.rankScore > Math.max(0, s.rankScore) * 1.8 + 1.0 &&
        leader.r24 - s.r24 > 0.025
      ) {
        s.cooldownUntilStep = stepCounter + 10;
        return queueSell(s, 100, t);
      }
    }

    // 3e. House-money pyramid scale-up (uses totalCommittedWeight to respect exact portfolio cap)
    const curW = positionWeight(s);
    const totalW = totalCommittedWeight();
    const maxAssetCap = Math.min(0.90, Math.max(0.36, 0.0028 / s.sigmaDown));
    const maxPortW = cushion >= 0.025 && dd < 0.006 ? 0.92 : cushion >= 0.010 ? 0.85 : 0.78;
    if (
      s.holdBars >= 4 &&
      stepCounter < WINDOW_STEPS - 16 &&
      stepCounter >= portfolioCooldownUntil &&
      s.pyramidQualified &&
      unrealPnl >= 0.009 &&
      dd < 0.009 &&
      curW < maxAssetCap - 0.18 &&
      totalW < maxPortW - 0.18
    ) {
      const room = Math.min(maxAssetCap - curW, maxPortW - totalW);
      const addDesired = Math.min(45, Math.round(room * 100));
      const safePct = computeSafeBuyPct(addDesired);
      if (safePct >= MIN_PCT) {
        return queueBuy(s, safePct, t);
      }
    }

    return HOLD;
  }

  // 4. GUARANTEED PRIZE ELIGIBILITY (>= 1 FILLED TRADE)
  if (
    filledTrades === 0 &&
    !complianceTriggered &&
    stepCounter >= 264 &&
    stepCounter <= WINDOW_STEPS - 6 &&
    pendingCurr.length === 0 &&
    pendingPrev.size === 0
  ) {
    const lowVol = lowestVolAsset();
    const isTarget = lowVol !== null ? lowVol.asset === s.asset : s.asset === 'ETH';
    if (isTarget && (s.r1 <= 0.0005 || stepCounter >= 274)) {
      const safePct = computeSafeBuyPct(20);
      if (safePct >= MIN_PCT) {
        complianceTriggered = true;
        return queueBuy(s, 20, t, true);
      }
    }
  }

  // 5. NEW ENTRY LOGIC
  if (stepCounter >= WINDOW_STEPS - 16) return HOLD;
  if (stepCounter < portfolioCooldownUntil || stepCounter < s.cooldownUntilStep) return HOLD;
  if (!s.trendQualified) return HOLD;

  const leader = bestAssetByRank();
  const isLeader = leader !== null && leader.asset === s.asset;
  const totalW = totalCommittedWeight();

  // Focus on #1 risk-adjusted leader; allow #2 diversification only when total committed weight permits
  if (!isLeader) {
    const strongSecondary =
      (s.z36 >= 2.25 && s.er36 >= 0.30) ||
      (s.z60 >= 2.25 && s.er60 >= 0.27) ||
      (s.z16 >= 2.90 && s.er16 >= 0.46 && s.r36 >= 0.015);
    const secondaryCap = cushion >= 0.015 ? 0.60 : 0.45;
    if (totalW >= secondaryCap || !strongSecondary) return HOLD;
  }

  // Cross-asset breadth & CPPI downside-volatility initial sizing:
  // A lone unconfirmed breakout (0 peers positive) starts conservatively (cap 35%) and pyramids on house money;
  // a breadth-confirmed rally (>= 1 peer positive) earns full initial conviction (up to 55%).
  const peers = confirmingPeerCount(s.asset);
  const breadthCap = peers >= 1 ? 55 : 35;
  const baseInvVol = (0.00145 / s.sigmaDown) * 100;
  const strongZ = Math.max(s.z36, s.z60, 0.85 * s.z16);
  const convMult = strongZ >= 2.40 ? 1.15 : 1.0;
  const cushionMult = cushion >= 0.015 ? 1.15 : 1.0;
  const ddScale = dd < 0.005 ? 1.0 : dd < 0.012 ? 0.7 : 0.45;
  const maxPortW = cushion >= 0.025 && dd < 0.006 ? 0.92 : cushion >= 0.010 ? 0.85 : 0.78;
  const rawInit = Math.round(baseInvVol * convMult * cushionMult * ddScale);
  const maxRemaining = Math.round((maxPortW - totalW) * 100);
  const desiredPct = Math.min(breadthCap, maxRemaining, Math.max(MIN_PCT, rawInit));

  if (desiredPct < MIN_PCT) return HOLD;
  const safePct = computeSafeBuyPct(desiredPct);
  if (safePct < MIN_PCT) return HOLD;

  return queueBuy(s, safePct, t);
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

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, high, low, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const o = BigInt(open);
  const h = BigInt(high);
  const l = BigInt(low);
  const k = BigInt(close);
  if (o <= 0n || k <= 0n) return HOLD;
  return decideForCandle(asset, t as number, o, h, l, k);
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
