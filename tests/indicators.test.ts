import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { adx, atr, bollinger, crossover, crossunder, donchian, ema, rsi, sma } from "../src/indicators.ts";
import { generateSampleCandles } from "../src/data.ts";
import type { Candle } from "../src/types.ts";

const flat = (n: number, v: number): number[] => new Array<number>(n).fill(v);
const candlesFrom = (closes: number[]): Candle[] =>
  closes.map((c, i) => ({ time: i, open: c, high: c + 0.1, low: c - 0.1, close: c }));

describe("indicators", () => {
  it("sma/ema: フラット系列では定数に収束する", () => {
    const s = sma(flat(30, 100), 20);
    assert.equal(s[29], 100);
    assert.ok(Number.isNaN(s[0]));
    const e = ema(flat(300, 150), 200);
    assert.ok(Math.abs(e[299] - 150) < 1e-9);
    assert.ok(Number.isNaN(e[0]));
  });

  it("rsi: 連騰なら100、連落なら0に近づく", () => {
    const up = Array.from({ length: 30 }, (_, i) => 100 + i);
    const down = Array.from({ length: 30 }, (_, i) => 100 - i);
    assert.ok(rsi(up)[29] > 99);
    assert.ok(rsi(down)[29] < 1);
  });

  it("atr/adx: 正の値を返し、ADXは0〜100に収まる", () => {
    const candles = generateSampleCandles(300, 1);
    const a = atr(candles, 14);
    assert.ok(a[299] > 0);
    const { adx: ax, plusDI, minusDI } = adx(candles, 14);
    assert.ok(ax[299] >= 0 && ax[299] <= 100);
    assert.ok(plusDI[299] >= 0 && minusDI[299] >= 0);
  });

  it("bollinger: middle は SMA と一致する", () => {
    const closes = flat(30, 100);
    const bb = bollinger(closes, 20, 2);
    assert.equal(bb[29].middle, 100);
    assert.equal(bb[29].upper, 100); // 分散0ならバンド幅0
    assert.ok(Number.isNaN(bb[0].middle));
  });

  it("donchian: 当該バーを除く直近N本の高安を使う", () => {
    const candles = candlesFrom([1, 2, 3, 4, 5, 6]);
    const dc = donchian(candles, 3);
    assert.equal(dc[3].upper, 3.1); // [1,2,3] の最高値 (+0.1 の高値)
    assert.equal(dc[3].lower, 0.9);
    assert.ok(Number.isNaN(dc[2].upper)); // ウォームアップ不足
  });

  it("crossover/crossunder: 交差バーのみ true", () => {
    assert.equal(crossover([1, 3], [2, 2], 1), true);
    assert.equal(crossover([1, 2], [2, 2], 1), false); // 同値は交差でない
    assert.equal(crossunder([3, 1], [2, 2], 1), true);
    assert.equal(crossunder([3, 2], [2, 2], 1), false);
  });
});
