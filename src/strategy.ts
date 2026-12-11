// README「シグナル検知ロジック」4層構造の実装。
// 1. 環境認識 → 2. エントリーシグナル → 3. フィルター → 4. 決済とリスク管理

import { JST_OFFSET_MS, medianInterval, rateBiasAt } from "./data.ts";
import {
  adx,
  atr,
  bollinger,
  closesOf,
  crossover,
  crossunder,
  donchian,
  ema,
  rsi,
} from "./indicators.ts";
import type {
  Candle,
  Direction,
  EntryConfig,
  FilterConfig,
  FilterResult,
  Regime,
  RegimeConfig,
  RiskConfig,
  Signal,
  SignalCandidate,
  StrategyConfig,
} from "./types.ts";

// ---------- 第1層: 環境認識 ----------
//
// 指標の使い回し: 走査では同じ足列で evaluate を毎本呼ぶため、足列ごとに
// 指標を1回だけ計算して使い回す (WeakMap なので足列が捨てられれば消える)。
// 前提: 渡した足列を呼び出し側が後から書き換えないこと。

interface CachedHtf {
  key: string;
  closes: number[];
  emaArr: number[];
  adxArr: number[];
  atrArr: number[];
}

const htfCache = new WeakMap<Candle[], CachedHtf>();

function cachedHtfArrays(htfCandles: Candle[], config: RegimeConfig): CachedHtf {
  const emaPeriod = config.emaPeriod ?? 200;
  const adxPeriod = config.adxPeriod ?? 14;
  const atrPeriod = config.atrPeriod ?? 14;
  const key = `${emaPeriod},${adxPeriod},${atrPeriod}`;
  const hit = htfCache.get(htfCandles);
  if (hit && hit.key === key) return hit;
  const closes = closesOf(htfCandles);
  const fresh: CachedHtf = {
    key,
    closes,
    emaArr: ema(closes, emaPeriod),
    adxArr: adx(htfCandles, adxPeriod).adx,
    atrArr: atr(htfCandles, atrPeriod),
  };
  htfCache.set(htfCandles, fresh);
  return fresh;
}

export function detectRegime(
  htfCandles: Candle[],
  config: RegimeConfig = {},
  index = htfCandles.length - 1,
): Regime {
  const trendThreshold = config.trendThreshold ?? 25;
  const rangeThreshold = config.rangeThreshold ?? 20;

  const { closes, emaArr, adxArr, atrArr } = cachedHtfArrays(htfCandles, config);

  const close = closes[index] ?? NaN;
  const ema200 = emaArr[index] ?? NaN;
  const adxVal = adxArr[index] ?? NaN;
  const atrVal = atrArr[index] ?? NaN;

  return {
    bias: Number.isNaN(close) || Number.isNaN(ema200) ? "flat" : close > ema200 ? "bull" : "bear",
    isTrend: !Number.isNaN(adxVal) && adxVal > trendThreshold,
    isRange: !Number.isNaN(adxVal) && adxVal < rangeThreshold,
    adx: adxVal,
    atr: atrVal,
    closeHtf: close,
    ema200Htf: ema200,
  };
}

// ---------- 第2層: エントリーシグナル ----------

export interface EntryContext {
  lower: Candle[];
  regime: Regime;
  config: EntryConfig;
  index: number;
  /** entrySignal が4種評価で使い回すキャッシュ (外部から設定不要) */
  _ind?: EntryIndicators;
}

interface EntryIndicators {
  closes: number[];
  emaFast: number[];
  emaSlow: number[];
  rsiArr: number[];
  bb: ReturnType<typeof bollinger>;
  dc: ReturnType<typeof donchian>;
}

function entryIndicators(lower: Candle[], config: EntryConfig): EntryIndicators {
  const closes = closesOf(lower);
  return {
    closes,
    emaFast: ema(closes, config.emaFast ?? 20),
    emaSlow: ema(closes, config.emaSlow ?? 50),
    rsiArr: rsi(closes, config.rsiPeriod ?? 14),
    bb: bollinger(closes, config.bollingerPeriod ?? 20, config.bollingerStd ?? 2),
    dc: donchian(lower, config.donchianPeriod ?? 20),
  };
}

const lowerCache = new WeakMap<Candle[], { key: string; ind: EntryIndicators }>();

// 足列×指標パラメータで使い回す。disabledKinds は値に影響しないので鍵に含めない
function cachedEntryIndicators(lower: Candle[], config: EntryConfig): EntryIndicators {
  const key = [
    config.emaFast ?? 20,
    config.emaSlow ?? 50,
    config.rsiPeriod ?? 14,
    config.bollingerPeriod ?? 20,
    config.bollingerStd ?? 2,
    config.donchianPeriod ?? 20,
  ].join(",");
  const hit = lowerCache.get(lower);
  if (hit && hit.key === key) return hit.ind;
  const ind = entryIndicators(lower, config);
  lowerCache.set(lower, { key, ind });
  return ind;
}

/** ctx 内で指標を1回だけ計算して使い回す */
function indOf(ctx: EntryContext): EntryIndicators {
  if (!ctx._ind) ctx._ind = cachedEntryIndicators(ctx.lower, ctx.config);
  return ctx._ind;
}

/**
 * README の組み立て例そのまま:
 * long  = closeH4 > ema200H4 && adx > 25 && GC(ema20, ema50) && rsi < 70
 * short = closeH4 < ema200H4 && adx > 25 && DC(ema20, ema50) && rsi > 30
 */
export function trendCrossSignal(ctx: EntryContext): SignalCandidate | null {
  const { lower, regime, index } = ctx;
  const ind = indOf(ctx);
  const r = ind.rsiArr[index];
  if (Number.isNaN(r)) return null;
  const c = lower[index];
  if (regime.bias === "bull" && regime.isTrend && crossover(ind.emaFast, ind.emaSlow, index) && r < 70) {
    return { time: c.time, direction: "long", entry: c.close, kind: "cross", reasons: ["H4>EMA200", "ADX>25", "GC(20,50)", `RSI=${r.toFixed(1)}<70`] };
  }
  if (regime.bias === "bear" && regime.isTrend && crossunder(ind.emaFast, ind.emaSlow, index) && r > 30) {
    return { time: c.time, direction: "short", entry: c.close, kind: "cross", reasons: ["H4<EMA200", "ADX>25", "DC(20,50)", `RSI=${r.toFixed(1)}>30`] };
  }
  return null;
}

/**
 * 押し目買い/戻り売り: トレンド中に RSI が 40〜50 (売りは 50〜60) まで
 * 下がって/上がってから反発したら順方向に入る。
 */
export function pullbackSignal(ctx: EntryContext): SignalCandidate | null {
  const { lower, regime, index } = ctx;
  if (!regime.isTrend || index < 2) return null;
  const ind = indOf(ctx);
  const r0 = ind.rsiArr[index];
  const r1 = ind.rsiArr[index - 1];
  const r2 = ind.rsiArr[index - 2];
  if ([r0, r1, r2].some(Number.isNaN)) return null;
  const c = lower[index];
  const low = ctx.config.pullbackRsiLow ?? 40;
  const high = ctx.config.pullbackRsiHigh ?? 50;

  // 買い: 上昇トレンドで RSI が [low, high] に入ってから上向き反発
  if (regime.bias === "bull" && r1 >= low && r1 <= high && r0 > r1 && r0 < 70) {
    return { time: c.time, direction: "long", entry: c.close, kind: "pullback", reasons: ["押し目買い", `RSI ${r1.toFixed(1)}→${r0.toFixed(1)} 反発`] };
  }
  // 売り (対称): 下降トレンドで RSI が [100-high, 100-low] に入ってから下向き反転
  const sLow = 100 - high;
  const sHigh = 100 - low;
  if (regime.bias === "bear" && r1 >= sLow && r1 <= sHigh && r0 < r1 && r0 > 30) {
    return { time: c.time, direction: "short", entry: c.close, kind: "pullback", reasons: ["戻り売り", `RSI ${r1.toFixed(1)}→${r0.toFixed(1)} 反転`] };
  }
  return null;
}

/** ブレイクアウト: 直近 N 本の高値・安値を終値で抜けたら順方向に入る */
export function breakoutSignal(ctx: EntryContext): SignalCandidate | null {
  const { lower, regime, index } = ctx;
  if (!regime.isTrend) return null;
  const ind = indOf(ctx);
  const ch = ind.dc[index];
  if (!ch || Number.isNaN(ch.upper)) return null;
  const c = lower[index];
  if (regime.bias === "bull" && c.close > ch.upper) {
    return { time: c.time, direction: "long", entry: c.close, kind: "breakout", reasons: [`ドンチャン上抜け(${ch.upper.toFixed(3)})`] };
  }
  if (regime.bias === "bear" && c.close < ch.lower) {
    return { time: c.time, direction: "short", entry: c.close, kind: "breakout", reasons: [`ドンチャン下抜け(${ch.lower.toFixed(3)})`] };
  }
  return null;
}

/**
 * 逆張り (ADX 低下時): BB ±2σ タッチ + RSI が 30 未満/70 超えから
 * 戻ったら逆方向に入る。
 */
export function meanReversionSignal(ctx: EntryContext): SignalCandidate | null {
  const { lower, regime, index } = ctx;
  if (!regime.isRange || index < 1) return null;
  const ind = indOf(ctx);
  const r0 = ind.rsiArr[index];
  const r1 = ind.rsiArr[index - 1];
  const band = ind.bb[index];
  if ([r0, r1, band?.upper, band?.lower].some((v) => v === undefined || Number.isNaN(v))) return null;
  const c = lower[index];
  const oversold = ctx.config.oversoldRsi ?? 30;
  const overbought = ctx.config.overboughtRsi ?? 70;
  // 下限タッチ + RSI が oversold から戻り → 買い
  if (c.low <= band.lower && r1 < oversold && r0 >= oversold) {
    return { time: c.time, direction: "long", entry: c.close, kind: "mean-reversion", reasons: [`BB下限タッチ`, `RSI ${r1.toFixed(1)}→${r0.toFixed(1)} 戻り`] };
  }
  // 上限タッチ + RSI が overbought から戻り → 売り
  if (c.high >= band.upper && r1 > overbought && r0 <= overbought) {
    return { time: c.time, direction: "short", entry: c.close, kind: "mean-reversion", reasons: [`BB上限タッチ`, `RSI ${r1.toFixed(1)}→${r0.toFixed(1)} 戻り`] };
  }
  return null;
}

/** 第2層まとめ: トレンド系→逆張り系の順に評価し、最初の候補を返す */
export function entrySignal(
  lower: Candle[],
  regime: Regime,
  config: EntryConfig = {},
  index = lower.length - 1,
): SignalCandidate | null {
  const ctx: EntryContext = { lower, regime, config, index };
  const disabled = new Set(config.disabledKinds ?? []);
  if (!disabled.has("cross")) {
    const s = trendCrossSignal(ctx);
    if (s) return s;
  }
  if (!disabled.has("pullback")) {
    const s = pullbackSignal(ctx);
    if (s) return s;
  }
  if (!disabled.has("breakout")) {
    const s = breakoutSignal(ctx);
    if (s) return s;
  }
  if (!disabled.has("mean-reversion")) {
    const s = meanReversionSignal(ctx);
    if (s) return s;
  }
  return null;
}

// ---------- 第3層: フィルター ----------

function jstParts(timeMs: number): { hour: number; minute: number } {
  const jst = new Date(timeMs + JST_OFFSET_MS);
  return { hour: jst.getUTCHours(), minute: jst.getUTCMinutes() };
}

export function applyFilters(
  candle: Candle,
  candidate: SignalCandidate,
  htfCandles: Candle[],
  config: FilterConfig = {},
  /** 約定相当時刻 (足の終端)。省略時は足の開始時刻を使う */
  barEndTime: number = candle.time,
  /** 評価時点の上位足インデックス (先読み防止用)。省略時は末尾 */
  htfIndex: number = htfCandles.length - 1,
): FilterResult {
  const blockedBy: string[] = [];
  const warnings: string[] = [];
  // 時刻系は約定相当時刻で判定する。開始時刻基準だと
  // 9:55 を含む9時台の足が止まらず10時台が止まる、といった1本ずれが起きる
  const t = barEndTime;

  // 時間帯: 早朝 (スプレッド拡大) を除外
  if (config.excludeEarlyMorning ?? true) {
    const hours = config.earlyMorningHoursJst ?? [5, 6];
    const { hour } = jstParts(t);
    if (hours.includes(hour)) blockedBy.push(`早朝スプレッド除外(JST${hour}時)`);
  }

  // 時間帯: 仲値 9:55 前後
  const fixingBlackout = config.fixingBlackoutMinutes ?? 10;
  if (fixingBlackout > 0) {
    const { hour, minute } = jstParts(t);
    const nowMin = hour * 60 + minute;
    const fixingMin = 9 * 60 + 55;
    if (Math.abs(nowMin - fixingMin) <= fixingBlackout) blockedBy.push("仲値前後");
  }

  // 経済指標: イベント前後は停止
  const events = config.economicEvents ?? [];
  const blackoutMs = (config.eventBlackoutHours ?? 12) * 60 * 60 * 1000;
  for (const ev of events) {
    if (Math.abs(t - ev) <= blackoutMs) {
      blockedBy.push(`経済指標前後(${new Date(ev).toISOString()})`);
      break;
    }
  }

  // 為替介入・急変動: ATR の急拡大で停止
  const spikeMult = config.atrSpikeMultiple ?? 2.0;
  const lookback = config.atrSpikeLookback ?? 20;
  if (spikeMult > 0 && htfIndex > lookback + 15) {
    const atrArr = atr(htfCandles, 14);
    const cur = atrArr[htfIndex];
    let sum = 0;
    let n = 0;
    for (let i = htfIndex - lookback; i < htfIndex; i++) {
      if (i >= 0 && !Number.isNaN(atrArr[i])) {
        sum += atrArr[i];
        n++;
      }
    }
    const avg = n > 0 ? sum / n : NaN;
    if (!Number.isNaN(cur) && !Number.isNaN(avg) && avg > 0 && cur > avg * spikeMult) {
      blockedBy.push(`ATR急拡大(${(cur / avg).toFixed(1)}倍)`);
    }
  }

  // 心理的節目: 警告のみ (停止はしない)
  const levels = config.psychologicalLevels ?? [160];
  const tol = config.psychologicalTolerance ?? 0.5;
  for (const lv of levels) {
    if (Math.abs(candle.close - lv) <= tol) {
      warnings.push(`心理的節目 ${lv}円付近(介入注意)`);
      break;
    }
  }

  // 金利差: 中長期フィルター。米10年債上昇=円安ドル高→買いの追い風
  // 系列があればその時点の向きを使い、無ければ単発の指定に従う
  const rateBias = rateBiasAt(config.rateBiasSeries, t) ?? config.rateBias;
  if (rateBias === "up" && candidate.direction === "short") {
    blockedBy.push("金利差フィルター(米金利上昇中の売り)");
  }
  if (rateBias === "down" && candidate.direction === "long") {
    blockedBy.push("金利差フィルター(米金利低下中の買い)");
  }

  return { pass: blockedBy.length === 0, blockedBy, warnings };
}

// ---------- 第4層: 決済とリスク管理 ----------

export function calcStop(entry: number, atrVal: number, direction: Direction, mult = 1.5): number {
  return direction === "long" ? entry - atrVal * mult : entry + atrVal * mult;
}

export function calcTakeProfit(entry: number, stop: number, direction: Direction, rr = 1.5): number {
  const width = Math.abs(entry - stop);
  return direction === "long" ? entry + width * rr : entry - width * rr;
}

/** 1 回の損失が equity × riskPct に収まるロット数を ATR から逆算 */
export function calcLot(stopWidthJpy: number, config: RiskConfig = {}): number {
  const equity = config.equityJpy ?? 1_000_000;
  const riskPct = config.riskPct ?? 0.01;
  const perLot = config.jpyPerPipPerLot ?? 10; // 1000通貨で1銭=10円
  const stopPips = stopWidthJpy / 0.01;
  if (!(stopPips > 0)) return 0;
  const lots = (equity * riskPct) / (stopPips * perLot);
  return Math.floor(lots * 100) / 100; // 小数2桁に丸め
}

/**
 * 足の終端 (=約定相当時刻)。次足があればその開始時刻。
 * 最新足は中央値の足間隔から推定する (直前との差だと週明け1本目で約49時間と見積もるため)。
 */
export function barEndTime(lower: Candle[], index: number): number {
  const candle = lower[index];
  const next = index + 1 < lower.length ? lower[index + 1] : null;
  if (next) return next.time;
  if (index <= 0) return candle.time;
  return candle.time + medianInterval(lower);
}

/** 4層を束ねた評価: 環境→シグナル→フィルター→リスク計算 */
export function evaluate(
  lower: Candle[],
  htfCandles: Candle[],
  config: StrategyConfig = {},
  index = lower.length - 1,
  /** 評価時点の上位足インデックス (先読み防止用)。省略時は末尾 */
  htfIndex: number = htfCandles.length - 1,
): { candidate: SignalCandidate | null; signal: Signal | null; filter: FilterResult | null; regime: Regime } {
  const regime = detectRegime(htfCandles, config.regime, htfIndex);
  const candidate = entrySignal(lower, regime, config.entry, index);
  if (!candidate) return { candidate: null, signal: null, filter: null, regime };

  const candle = lower[index];
  const barEnd = barEndTime(lower, index);
  const filter = applyFilters(candle, candidate, htfCandles, config.filter, barEnd, htfIndex);
  if (!filter.pass) return { candidate, signal: null, filter, regime };

  const risk = config.risk ?? {};
  const atrVal = regime.atr;
  if (Number.isNaN(atrVal) || atrVal <= 0) return { candidate, signal: null, filter, regime };
  const stop = calcStop(candidate.entry, atrVal, candidate.direction, risk.atrStopMultiple ?? 1.5);
  const rr = risk.riskReward ?? 1.5;
  const takeProfit = calcTakeProfit(candidate.entry, stop, candidate.direction, rr);
  const lot = calcLot(Math.abs(candidate.entry - stop), risk);

  return {
    candidate,
    filter,
    regime,
    signal: { ...candidate, stop, takeProfit, lot, regime, rr },
  };
}
