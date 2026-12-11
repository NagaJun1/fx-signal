// テクニカル指標: EMA / RSI / ATR / ADX / ボリンジャーバンド / ドンチャン
// 配列は入力と同じ長さを返し、ウォームアップ不足分は NaN。
// 呼び出し側は末尾の確定値を使うこと。

import type { Candle } from "./types.ts";

const nan = (n: number): number[] => new Array<number>(n).fill(Number.NaN);

export function sma(values: number[], period: number): number[] {
  const out = nan(values.length);
  if (period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values: number[], period: number): number[] {
  const out = nan(values.length);
  if (period <= 0 || values.length === 0) return out;
  const k = 2 / (period + 1);
  // シードは最初の period 本の SMA
  let prev = 0;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) continue;
    if (i === period - 1) {
      let sum = 0;
      for (let j = 0; j < period; j++) sum += values[j];
      prev = sum / period;
      out[i] = prev;
    } else {
      prev = values[i] * k + prev * (1 - k);
      out[i] = prev;
    }
  }
  return out;
}

function stddevSlice(values: number[], start: number, period: number, mean: number): number {
  let sumSq = 0;
  for (let j = start; j < start + period; j++) {
    const d = values[j] - mean;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / period);
}

export interface BollingerBand {
  middle: number;
  upper: number;
  lower: number;
}

export function bollinger(
  closes: number[],
  period = 20,
  mult = 2,
): BollingerBand[] {
  const mid = sma(closes, period);
  return closes.map((_, i) => {
    if (Number.isNaN(mid[i])) return { middle: NaN, upper: NaN, lower: NaN };
    const sd = stddevSlice(closes, i - period + 1, period, mid[i]);
    return { middle: mid[i], upper: mid[i] + mult * sd, lower: mid[i] - mult * sd };
  });
}

/** RSI(14) — Wilder 平滑 */
export function rsi(closes: number[], period = 14): number[] {
  const out = nan(closes.length);
  if (period <= 0 || closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const chg = closes[i] - closes[i - 1];
    if (chg >= 0) gain += chg;
    else loss -= chg;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const chg = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(chg, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-chg, 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function trueRange(cur: Candle, prevClose: number | null): number {
  const hl = cur.high - cur.low;
  if (prevClose === null) return hl;
  return Math.max(hl, Math.abs(cur.high - prevClose), Math.abs(cur.low - prevClose));
}

/** ATR(14) — Wilder 平滑 */
export function atr(candles: Candle[], period = 14): number[] {
  const out = nan(candles.length);
  if (period <= 0 || candles.length <= period) return out;
  const trs = candles.map((c, i) => trueRange(c, i === 0 ? null : candles[i - 1].close));
  let prev = 0;
  for (let i = 0; i < trs.length; i++) {
    if (i < period - 1) continue;
    if (i === period - 1) {
      let sum = 0;
      for (let j = 0; j < period; j++) sum += trs[j];
      prev = sum / period;
    } else {
      prev = (prev * (period - 1) + trs[i]) / period;
    }
    out[i] = prev;
  }
  return out;
}

export interface AdxResult {
  adx: number[];
  plusDI: number[];
  minusDI: number[];
}

/** ADX(14) — Wilder 平滑 */
export function adx(candles: Candle[], period = 14): AdxResult {
  const n = candles.length;
  const out: AdxResult = { adx: nan(n), plusDI: nan(n), minusDI: nan(n) };
  if (period <= 0 || n <= period * 2) return out;
  const trs: number[] = new Array<number>(n).fill(0);
  const plusDM: number[] = new Array<number>(n).fill(0);
  const minusDM: number[] = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    trs[i] = trueRange(candles[i], candles[i - 1].close);
    const up = candles[i].high - candles[i - 1].high;
    const down = candles[i - 1].low - candles[i].low;
    if (up > down && up > 0) plusDM[i] = up;
    if (down > up && down > 0) minusDM[i] = down;
  }
  let sTR = 0;
  let sPlus = 0;
  let sMinus = 0;
  for (let i = 1; i <= period; i++) {
    sTR += trs[i];
    sPlus += plusDM[i];
    sMinus += minusDM[i];
  }
  const dx: number[] = new Array<number>(n).fill(NaN);
  const setDI = (i: number): void => {
    const pdi = sTR === 0 ? 0 : (100 * sPlus) / sTR;
    const mdi = sTR === 0 ? 0 : (100 * sMinus) / sTR;
    out.plusDI[i] = pdi;
    out.minusDI[i] = mdi;
    const sum = pdi + mdi;
    dx[i] = sum === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / sum;
  };
  setDI(period);
  for (let i = period + 1; i < n; i++) {
    sTR = sTR - sTR / period + trs[i];
    sPlus = sPlus - sPlus / period + plusDM[i];
    sMinus = sMinus - sMinus / period + minusDM[i];
    setDI(i);
  }
  // ADX は DX の Wilder 平均。シードは最初の period 個の平均
  let sum = 0;
  for (let i = period + 1; i <= period * 2; i++) sum += dx[i];
  let prevAdx = sum / period;
  out.adx[period * 2] = prevAdx;
  for (let i = period * 2 + 1; i < n; i++) {
    prevAdx = (prevAdx * (period - 1) + dx[i]) / period;
    out.adx[i] = prevAdx;
  }
  return out;
}

export interface DonchianChannel {
  upper: number;
  lower: number;
  middle: number;
}

/**
 * ドンチャンチャネル。upper/lower は「当該バーを除く直近 period 本」の
 * 最高値・最安値 (ブレイク判定用)。
 */
export function donchian(candles: Candle[], period = 20): DonchianChannel[] {
  return candles.map((_, i) => {
    if (i < period) return { upper: NaN, lower: NaN, middle: NaN };
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - period; j < i; j++) {
      if (candles[j].high > hi) hi = candles[j].high;
      if (candles[j].low < lo) lo = candles[j].low;
    }
    return { upper: hi, lower: lo, middle: (hi + lo) / 2 };
  });
}

/** ゴールデンクロス: 直前は a<=b、当該バーで a>b */
export function crossover(a: number[], b: number[], i: number): boolean {
  if (i < 1 || i >= a.length || i >= b.length) return false;
  const [a0, a1, b0, b1] = [a[i - 1], a[i], b[i - 1], b[i]];
  if ([a0, a1, b0, b1].some(Number.isNaN)) return false;
  return a0 <= b0 && a1 > b1;
}

/** デッドクロス: 直前は a>=b、当該バーで a<b */
export function crossunder(a: number[], b: number[], i: number): boolean {
  if (i < 1 || i >= a.length || i >= b.length) return false;
  const [a0, a1, b0, b1] = [a[i - 1], a[i], b[i - 1], b[i]];
  if ([a0, a1, b0, b1].some(Number.isNaN)) return false;
  return a0 >= b0 && a1 < b1;
}

/** 終値配列の取り出し */
export function closesOf(candles: Candle[]): number[] {
  return candles.map((c) => c.close);
}
