import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildRateBiasSeries,
  generateSampleCandles,
  htfIndexForTime,
  isBarClosed,
  isWarmedUp,
  loadEconomicEvents,
  medianInterval,
  rateBiasAt,
  resampleByTime,
} from "../src/data.ts";
import type { Candle } from "../src/types.ts";

const H1 = 3600_000;
const H4 = 4 * H1;

const h1bars = (startMs: number, n: number, startPrice = 150): Candle[] =>
  Array.from({ length: n }, (_, i) => {
    const c = startPrice + i * 0.01;
    return { time: startMs + i * H1, open: c, high: c + 0.05, low: c - 0.05, close: c + 0.01 };
  });

describe("resampleByTime", () => {
  it("JST 0/4/8…時で区切り、OHLCを集約する", () => {
    // JST 2024-01-01 00:00 (= UTC 2023-12-31 15:00) から8時間分
    const start = Date.UTC(2023, 11, 31, 15, 0, 0);
    const h4 = resampleByTime(h1bars(start, 8), H4);
    assert.equal(h4.length, 2);
    assert.equal(h4[0].time, start);
    assert.equal(h4[1].time, start + H4);
    // 集約: 始値=先頭、終値=末尾、高値=最大、安値=最小
    assert.equal(h4[0].open, 150);
    assert.ok(Math.abs(h4[0].close - (150 + 3 * 0.01 + 0.01)) < 1e-9);
    assert.ok(Math.abs(h4[0].high - (150 + 3 * 0.01 + 0.05)) < 1e-9);
    assert.equal(h4[0].low, 150 - 0.05);
  });

  it("取得範囲をずらしても同じ期間の上位足は一致する", () => {
    const full = generateSampleCandles(500, 7);
    const base = resampleByTime(full, H4);
    // 先頭バケットは切断点を含む部分足 (本数が足りない) なので比較から外す
    const shifted = resampleByTime(full.slice(37), H4).slice(1);
    const byTime = new Map(shifted.map((c) => [c.time, c]));
    let common = 0;
    for (const bar of base) {
      const other = byTime.get(bar.time);
      if (!other) continue;
      common++;
      assert.deepEqual(other, bar);
    }
    assert.ok(common > 100);
  });

  it("データの無い区間 (土日など) は飛ばす", () => {
    const t0 = Date.UTC(2023, 11, 31, 15, 0, 0); // JST 1/1 00:00
    const bars = [...h1bars(t0, 24), ...h1bars(t0 + 72 * H1, 24)]; // 48時間の穴
    const h4 = resampleByTime(bars, H4);
    assert.equal(h4.length, 12);
    // 穴の前後で時刻が飛ぶ (直前足の開始 t0+20h → 直後足の開始 t0+72h)
    const jump = h4.findIndex((c, i) => i > 0 && c.time - h4[i - 1].time > H4);
    assert.ok(jump > 0);
    assert.equal(h4[jump].time - h4[jump - 1].time, 52 * H1);
  });
});

describe("medianInterval / htfIndexForTime", () => {
  it("穴があっても代表間隔を返す", () => {
    const t0 = Date.UTC(2023, 11, 31, 15, 0, 0);
    const bars = [...h1bars(t0, 24), ...h1bars(t0 + 72 * H1, 24)];
    assert.equal(medianInterval(bars), H1);
  });

  it("完成済みの上位足だけを指す (穴の途中の時刻でも進まない)", () => {
    const t0 = Date.UTC(2023, 11, 31, 15, 0, 0);
    const htf = resampleByTime([...h1bars(t0, 24), ...h1bars(t0 + 72 * H1, 24)], H4);
    // 穴の途中 (t0+25h) では穴直前の完成足 (index 5) を指す
    const idx = htfIndexForTime(htf, t0 + 25 * H1, H4, 0);
    assert.equal(idx, 5);
    assert.equal(htf[idx + 1].time, t0 + 72 * H1);
    // 上位足が空なら -1
    assert.equal(htfIndexForTime([], t0, H4), -1);
  });

  it("形成中の上位足は指さない", () => {
    const t0 = Date.UTC(2023, 11, 31, 15, 0, 0); // JST 1/1 00:00
    const htf = resampleByTime(h1bars(t0, 6), H4);
    assert.equal(htf.length, 2); // [00:00 完成, 04:00 形成中(2本分)]
    assert.equal(htfIndexForTime(htf, t0 + 6 * H1, H4, 0), 0);
    // 04:00 足が完成する 08:00 時点では 1 を指す
    assert.equal(htfIndexForTime(htf, t0 + 8 * H1, H4, 0), 1);
  });
});

describe("isWarmedUp", () => {
  it("EMA200には250本を目安にする", () => {
    assert.equal(isWarmedUp(249), false);
    assert.equal(isWarmedUp(250), true);
    assert.equal(isWarmedUp(353), true);
  });
});

describe("isBarClosed", () => {
  const t0 = Date.UTC(2024, 5, 1, 0, 0, 0);
  const MIN = 60_000;

  it("終端 + 猶予を過ぎたら確定", () => {
    // 1時間足。確定ちょうどでは猶予内なので未確定
    assert.equal(isBarClosed(t0, H1, t0 + 60 * MIN, 3 * MIN), false);
    assert.equal(isBarClosed(t0, H1, t0 + 63 * MIN, 3 * MIN), true);
    // 猶予なしなら確定ちょうどで確定
    assert.equal(isBarClosed(t0, H1, t0 + 60 * MIN), true);
    // 形成中は未確定
    assert.equal(isBarClosed(t0, H1, t0 + 59 * MIN, 3 * MIN), false);
  });
});

describe("loadEconomicEvents", () => {
  const here = dirname(fileURLToPath(import.meta.url));

  it("JSON (文字列と {time, name} の混在) を読む", async () => {
    const events = await loadEconomicEvents(join(here, "fixtures", "events.json"));
    assert.deepEqual(events, [Date.parse("2024-12-06T13:30:00Z"), Date.parse("2024-12-11T13:30:00Z")]);
  });

  it("CSV (先頭列が日時、ヘッダーあり) を読む", async () => {
    const events = await loadEconomicEvents(join(here, "fixtures", "events.csv"));
    assert.deepEqual(events, [Date.parse("2024-12-06T13:30:00Z"), Date.parse("2024-12-18T19:00:00Z")]);
  });
});

describe("rateBiasSeries", () => {
  const DAY = 86400_000;
  const daily = (closes: number[]): Candle[] =>
    closes.map((c, i) => ({ time: i * DAY, open: c, high: c, low: c, close: c }));

  it("日ごとに判定し、翌日から有効になる", () => {
    // 上昇→下降に転じる60日分
    const closes = Array.from({ length: 60 }, (_, i) => (i < 30 ? 4 + i * 0.02 : 4.6 - (i - 30) * 0.02));
    const series = buildRateBiasSeries(daily(closes), 10);
    assert.ok(series.length > 0);
    // 先頭は移動平均が無い分だけ欠ける
    assert.equal(series[0].time, 9 * DAY + DAY);
    // 上昇区間は up、下降が進んだ末尾は down
    assert.ok(series.every((p, i) => i === 0 || p.time > series[i - 1].time)); // 時刻順
    const lastBias = rateBiasAt(series, 59 * DAY + DAY);
    assert.equal(lastBias, "down");
    assert.equal(rateBiasAt(series, 15 * DAY), "up");
  });

  it("系列より前・空系列なら undefined", () => {
    const series = buildRateBiasSeries(daily(Array.from({ length: 60 }, (_, i) => 4 + i * 0.01)), 10);
    assert.equal(rateBiasAt(series, 0), undefined);
    assert.equal(rateBiasAt([], 100 * DAY), undefined);
    assert.equal(rateBiasAt(undefined, 100 * DAY), undefined);
  });

  it("本数不足なら空列", () => {
    assert.deepEqual(buildRateBiasSeries(daily([4, 4.1])), []);
  });
});
