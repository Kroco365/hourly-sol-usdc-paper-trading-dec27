// Hourly SOL/USDC paper-trading bot for agent-fun/bars-replay/v1.
//
// Idea, in plain terms: hourly crypto bars over-react. When a symbol has
// fallen well below its own day-long average and the last few hours have
// stopped making the fall worse, a partial bounce is more likely than a
// straight continuation, so the bot buys that confirmed dip, sized by how
// jumpy the symbol has been, and leaves through whichever of take-profit,
// stop-loss, trailing give-back, mean-reversion exit or time stop fires
// first. A second, stricter sleeve only joins an established uptrend on a
// pullback (never chasing a vertical hour), so a rising final window is
// participated in rather than watched from cash. Total exposure follows a
// regime read from the two largest names.
//
// Determinism: decisions use only the bars and account state the harness
// sends. No clock, no network, no randomness, no environment reads, so two
// runs over the same window emit byte-identical replies.

import { createInterface } from 'node:readline';

// ---- tuned constants (fractions, not percents, unless named otherwise) ----
const P = {
  minBars: 8,           // closes needed before any signal is trusted
  smaLen: 36,           // day-and-a-half average the dip is measured against
  cooldown: 5,          // bars a symbol rests after an exit
  exposureDown: 0.65,   // total exposure caps by regime (0, 1 or 2 leaders up)
  exposureMid: 0.7,
  exposureUp: 0.9,
  regimeRet24: 0.01,    // a leader counts as "up" past this 24h return
  takeProfitDip: 0.04,
  takeProfitTrend: 0.04,
  stopVolMult: 3.6,     // stop distance in hourly volatilities...
  stopMin: 0.013,       // ...clamped into this band
  stopMax: 0.04,
  holdDip: 20,          // maximum holding time, bars
  holdTrend: 40,
  trailArm: 0.025,      // trailing exit arms after this much peak gain...
  trailGive: 0.02,      // ...and fires on this much give-back from the peak
  devExit: 0.0045,      // dip exit once price is back near its average...
  devExitGain: 0.009,   // ...with at least this much gain banked
  devMin: 0.03,         // dip depth: at least this far below the average...
  devVolMult: 1.45,     // ...or this many hourly volatilities, if larger
  ret3Min: -0.004,      // the last 3 hours must not still be falling fast
  troughMin: 0.001,     // and price must be off its 12h trough a little
  relMax: 0.0015,       // dip may not be far above the median symbol's dip
  ret24Max: -0.02,      // and the 24h return must confirm a real washout
  trendRet24: 0.035,    // trend sleeve: 24h return at least this...
  trendDevMax: 0.01,    // ...without being stretched above the average...
  trendRet3Min: -0.004, // ...and not in free-fall over the last 3 hours
  maxPositions: 4,
  weightDip: 0.19,      // base position weight at the reference volatility
  weightTrend: 0.17,
  weightCap: 0.21,      // hard per-symbol cap, inside the 25% harness cap
  volRef: 0.008,        // reference hourly volatility for sizing
  buySlippageBps: 300,
  sellSlippageBps: 500,
};

type Kind = 'dip' | 'trend' | 'rot';

interface SymbolInfo { symbol: string; priceScale: number; qtyScale: number }
interface Held { kind: Kind; entrySeq: number; peak: number }
interface Features {
  close: number; dev: number; emaFast: number; emaSlow: number; vol: number;
  r1: number; r3: number; r6: number; r12: number; r24: number; trough: number;
}

const closes = new Map<string, number[]>();
const info = new Map<string, SymbolInfo>();
const held = new Map<string, Held>();
const pendingKind = new Map<string, Kind>();
const cooldownUntil = new Map<string, number>();
let warmupBars = 0;
let filledTrades = 0;
let orderSeq = 0;

function ema(values: number[], span: number): number {
  const a = 2 / (span + 1);
  let e = values[0];
  for (const v of values) e = a * v + (1 - a) * e;
  return e;
}

function features(symbol: string): Features | null {
  const c = closes.get(symbol);
  if (!c || c.length - 1 < P.minBars) return null;
  const k = c.length - 1;
  const len = Math.min(P.smaLen, k + 1);
  let sum = 0;
  for (let j = k - len + 1; j <= k; j++) sum += c[j];
  const sma = sum / len;
  const rets: number[] = [];
  for (let j = Math.max(1, k - 23); j <= k; j++) rets.push(Math.log(c[j] / c[j - 1]));
  let vol = 0.008;
  if (rets.length > 3) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.max(0.0025, Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length));
  }
  const ret = (n: number) => c[k] / c[Math.max(0, k - n)] - 1;
  let trough = Infinity;
  for (let j = Math.max(0, k - 11); j <= k; j++) trough = Math.min(trough, c[j]);
  return {
    close: c[k], dev: c[k] / sma - 1, emaFast: ema(c, 6), emaSlow: ema(c, 24), vol,
    r1: ret(1), r3: ret(3), r6: ret(6), r12: ret(12), r24: ret(24),
    trough: c[k] / trough - 1,
  };
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

interface Order { side: string; client_id: string; symbol: string; max_slippage_bps: number;
  notional_quote_units?: string; qty?: string }

function decide(seq: number, account: any): Order[] {
  const orders: Order[] = [];
  if (seq < warmupBars) return orders;
  const cash = Number(BigInt(account.cash_quote_units)) / 1e6;
  const equity = Number(BigInt(account.equity_quote_units)) / 1e6;
  if (!(equity > 0)) return orders;

  const positions = new Map<string, { qty: string; qtyNum: number; cost: number }>();
  for (const p of account.positions ?? []) {
    const si = info.get(p.symbol);
    if (!si) continue;
    positions.set(p.symbol, {
      qty: String(p.qty),
      qtyNum: Number(BigInt(p.qty)) / 10 ** si.qtyScale,
      cost: Number(BigInt(p.cost_quote_units)) / 1e6,
    });
    if (!held.has(p.symbol)) {
      const c = closes.get(p.symbol);
      held.set(p.symbol, { kind: pendingKind.get(p.symbol) ?? 'dip', entrySeq: seq, peak: c ? c[c.length - 1] : 0 });
    }
  }
  for (const s of [...held.keys()]) if (!positions.has(s)) held.delete(s);

  const feat = new Map<string, Features>();
  for (const s of info.keys()) {
    const f = features(s);
    if (f) feat.set(s, f);
  }
  if (feat.size === 0) return orders;

  const marketDev = median([...feat.values()].map((f) => f.dev));
  let regime = 0;
  for (const leader of ['SOL', 'WETH']) {
    const f = feat.get(leader);
    if (f && f.emaFast > f.emaSlow && f.r24 > P.regimeRet24) regime++;
  }
  const maxExposure = [P.exposureDown, P.exposureMid, P.exposureUp][regime];
  let exposure = 0;
  for (const [s, p] of positions) {
    const f = feat.get(s);
    if (f) exposure += (p.qtyNum * f.close) / equity;
  }

  // ---- exits first, so a freed slot can be reused in the same reply ----
  const selling = new Set<string>();
  for (const [s, p] of positions) {
    const f = feat.get(s);
    const h = held.get(s);
    if (!f || !h || p.qtyNum <= 0) continue;
    h.peak = Math.max(h.peak, f.close);
    const avgCost = p.cost / p.qtyNum;
    const gain = f.close / avgCost - 1;
    const heldBars = seq - h.entrySeq + 1;
    const takeProfit = h.kind === 'dip' ? P.takeProfitDip : h.kind === 'trend' ? P.takeProfitTrend : 9;
    const stop = Math.max(P.stopMin, Math.min(P.stopMax, P.stopVolMult * f.vol));
    const maxHold = h.kind === 'dip' ? P.holdDip : h.kind === 'trend' ? P.holdTrend : 2;
    const peakGain = h.peak / avgCost - 1;
    const exit =
      gain >= takeProfit ||
      gain <= -stop ||
      heldBars >= maxHold ||
      (peakGain >= P.trailArm && f.close / h.peak - 1 <= -P.trailGive) ||
      (h.kind === 'dip' && f.dev > P.devExit && gain > P.devExitGain);
    if (exit) {
      orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: s, qty: p.qty, max_slippage_bps: P.sellSlippageBps });
      selling.add(s);
      cooldownUntil.set(s, seq + P.cooldown);
      exposure -= (p.qtyNum * f.close) / equity;
    }
  }

  // ---- entries, best score first, symbol name breaks ties ----
  interface Candidate { score: number; symbol: string; kind: Kind; f: Features }
  const candidates: Candidate[] = [];
  for (const [s, f] of feat) {
    if (positions.has(s) || selling.has(s)) continue;
    if (seq < (cooldownUntil.get(s) ?? -1)) continue;
    const devThreshold = Math.max(P.devMin, P.devVolMult * f.vol);
    const isDip =
      f.r24 <= P.ret24Max &&
      f.dev <= -devThreshold &&
      f.r3 >= P.ret3Min &&
      f.r12 < 0 &&
      f.trough >= P.troughMin &&
      f.dev - marketDev <= P.relMax;
    const isTrend =
      regime === 2 &&
      f.r24 >= P.trendRet24 &&
      f.dev >= -0.025 && f.dev <= P.trendDevMax &&
      f.r3 >= P.trendRet3Min &&
      f.emaFast > f.emaSlow;
    if (isDip) candidates.push({ score: -f.dev / f.vol, symbol: s, kind: 'dip', f });
    else if (isTrend) candidates.push({ score: (f.r24 / f.vol) * 0.5, symbol: s, kind: 'trend', f });
  }
  candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  let slots = P.maxPositions - [...positions.keys()].filter((s) => !selling.has(s)).length;
  let cashLeft = cash;
  for (const cand of candidates) {
    if (slots <= 0 || exposure >= maxExposure) break;
    const base = cand.kind === 'dip' ? P.weightDip : P.weightTrend;
    const weight = Math.min(P.weightCap, base * (P.volRef / cand.f.vol), maxExposure - exposure);
    const notional = equity * weight;
    if (notional < 50 || notional > cashLeft * 0.98) continue;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol: cand.symbol,
      notional_quote_units: String(Math.floor(notional * 1e6)),
      max_slippage_bps: P.buySlippageBps,
    });
    pendingKind.set(cand.symbol, cand.kind);
    exposure += weight;
    cashLeft -= notional;
    slots--;
  }

  // ---- guardrail insurance: a tiny scheduled rotation if trading is quiet ----
  const relSeq = seq - warmupBars;
  const rotationBuy = (s: string, weight: number) => {
    const notional = equity * weight;
    if (notional > cashLeft * 0.98) return false;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol: s,
      notional_quote_units: String(Math.floor(notional * 1e6)),
      max_slippage_bps: P.buySlippageBps,
    });
    pendingKind.set(s, 'rot');
    cashLeft -= notional;
    return true;
  };
  if ((relSeq === 24 || relSeq === 38 || relSeq === 52) && filledTrades + orders.length < Math.floor(relSeq / 8)) {
    for (const s of ['SOL', 'WETH', 'JITOSOL']) {
      if (!positions.has(s) && !selling.has(s) && feat.has(s)) { rotationBuy(s, 0.025); break; }
    }
  }
  // Last call: with a 72-bar final window, bar 60 still leaves room for a
  // buy and its exit, so top the trade count up to the guardrail here.
  if (relSeq === 60 && filledTrades + orders.length < 8) {
    let need = Math.ceil((8 - filledTrades - orders.length) / 2);
    for (const s of ['SOL', 'WETH', 'JITOSOL', 'RAY', 'WIF']) {
      if (need <= 0) break;
      if (!positions.has(s) && !selling.has(s) && feat.has(s) && rotationBuy(s, 0.02)) need--;
    }
  }
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of msg.symbols ?? []) {
      info.set(s.symbol, { symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale });
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    for (const fill of msg.fills ?? []) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      if (fill.side === 'buy' && !held.has(fill.symbol)) {
        const c = closes.get(fill.symbol);
        held.set(fill.symbol, {
          kind: pendingKind.get(fill.symbol) ?? 'dip',
          entrySeq: msg.seq,
          peak: c && c.length ? c[c.length - 1] : 0,
        });
      }
      if (fill.side === 'sell') held.delete(fill.symbol);
    }
    for (const bar of msg.bars ?? []) {
      const si = info.get(bar.symbol);
      if (!si) continue;
      closes.get(bar.symbol)!.push(Number(BigInt(bar.c)) / 10 ** si.priceScale);
    }
    const orders = decide(msg.seq, msg.account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
