import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateSampleCandles, resampleByTime } from "../src/data.ts";
import { scanHistory, SignalMonitor, type Evaluator } from "../src/monitor.ts";
import type { Candle, Direction, Regime, Signal } from "../src/types.ts";

const H1 = 3600_000;
const H4 = 4 * H1;
const t0 = Date.UTC(2024, 0, 1, 0, 0, 0);

const flatBars = (n: number, price = 150): Candle[] =>
  Array.from({ length: n }, (_, i) => ({
    time: t0 + i * H1,
    open: price,
    high: price + 0.05,
    low: price - 0.05,
    close: price,
  }));

const stubRegime: Regime = {
  bias: "bull",
  isTrend: true,
  isRange: false,
  adx: 30,
  atr: 0.5,
  closeHtf: 150,
  ema200Htf: 140,
};

/** index 本の時刻→方向の台本どおりにシグナルを出す判定器 (損切り±10円の固定幅) */
function scripted(signals: Map<number, Direction>): Evaluator {
  const fn = (lower: Candle[], index: number) => {
    const bar = lower[index];
    const dir = signals.get(bar.time);
    if (!dir) return { candidate: null, signal: null, filter: null, regime: stubRegime };
    const signal: Signal = {
      time: bar.time,
      direction: dir,
      entry: bar.close,
      stop: dir === "long" ? bar.close - 10 : bar.close + 10,
      takeProfit: dir === "long" ? bar.close + 15 : bar.close - 15,
      lot: 1,
      reasons: ["scripted"],
      regime: stubRegime,
      rr: 1.5,
    };
    return {
      candidate: signal,
      signal,
      filter: { pass: true, blockedBy: [], warnings: [] },
      regime: stubRegime,
    };
  };
  return ((lower: Candle[], _htf: Candle[], _config = {}, index = lower.length - 1) =>
    fn(lower, index)) as Evaluator;
}

describe("SignalMonitor (台本判定)", () => {
  it("同方向はクールダウン中なら通知しない", () => {
    const bars = flatBars(30);
    bars[11] = { ...bars[11], low: 139 }; // 損切り (entry 150, stop 140) に当てる
    const m = new SignalMonitor({}, { cooldownBars: 5, maxHoldBars: 48 }, scripted(new Map([
      [t0 + 10 * H1, "long"],
      [t0 + 12 * H1, "long"],
      [t0 + 16 * H1, "long"],
    ])));
    assert.ok(m.update(bars, [], 10).signal);
    assert.equal(m.update(bars, [], 11).signal, null); // 手仕舞いのみ
    const s12 = m.update(bars, [], 12);
    assert.equal(s12.signal, null);
    assert.ok(s12.suppressed?.reason.includes("クールダウン"));
    assert.ok(m.update(bars, [], 16).signal); // 6本後 → 通知
  });

  it("保有中と同じ方向は通知しない", () => {
    const bars = flatBars(40);
    const m = new SignalMonitor({}, { cooldownBars: 5 }, scripted(new Map([
      [t0 + 10 * H1, "long"],
      [t0 + 20 * H1, "long"],
    ])));
    assert.ok(m.update(bars, [], 10).signal);
    assert.equal(m.holding, true);
    const s20 = m.update(bars, [], 20);
    assert.equal(s20.signal, null);
    assert.ok(s20.suppressed?.reason.includes("保有中"));
  });

  it("逆方向は乗り換えとして通知する", () => {
    const bars = flatBars(30);
    const m = new SignalMonitor({}, { cooldownBars: 5 }, scripted(new Map([
      [t0 + 10 * H1, "long"],
      [t0 + 12 * H1, "short"],
    ])));
    assert.ok(m.update(bars, [], 10).signal);
    const s12 = m.update(bars, [], 12);
    assert.equal(s12.signal?.direction, "short");
    assert.equal(m.position?.direction, "short");
  });

  it("保有はタイムアウトで手仕舞い扱いになる", () => {
    const bars = flatBars(30);
    const m = new SignalMonitor({}, { cooldownBars: 5, maxHoldBars: 3 }, scripted(new Map([
      [t0 + 10 * H1, "long"],
      [t0 + 20 * H1, "long"],
    ])));
    assert.ok(m.update(bars, [], 10).signal);
    for (const i of [11, 12, 13]) m.update(bars, [], i);
    assert.equal(m.holding, false);
    assert.ok(m.update(bars, [], 20).signal);
  });

  it("reset で状態を消せる", () => {
    const bars = flatBars(30);
    const m = new SignalMonitor({}, { cooldownBars: 5 }, scripted(new Map([[t0 + 10 * H1, "long"]])));
    assert.ok(m.update(bars, [], 10).signal);
    m.reset();
    assert.equal(m.holding, false);
    assert.ok(m.update(bars, [], 10).signal);
  });

  it("取得ウィンドウがずれても時刻基準で抑制する", () => {
    // ライブ監視では毎取得で配列が1本ずつずれる。インデックスではなく時刻で数える
    const a = flatBars(30);
    const b = [...a.slice(1), { ...a[29], time: t0 + 30 * H1 }];
    const m = new SignalMonitor({}, { cooldownBars: 5 }, scripted(new Map([
      [t0 + 10 * H1, "long"],
      [t0 + 12 * H1, "long"],
    ])));
    assert.ok(m.update(a, [], 10).signal); // 配列Aのindex 10 = t10
    m.update(b, [], 11); // 配列Bのindex 11 = t12。損切りには当たらない (保有中)
    const r = m.update(a, [], 12); // 同じt12を別配列で再評価しても抑制される
    assert.equal(r.signal, null);
    assert.ok(r.suppressed);
  });
});

describe("scanHistory range", () => {
  it("toIndexExclusive で末尾を区切れる", () => {
    const h1 = generateSampleCandles(1200, 42);
    const h4 = resampleByTime(h1, H4);
    const opts = { fromIndex: 220, htfIntervalMs: H4 };
    const full = scanHistory(new SignalMonitor({}, { cooldownBars: 5 }), h1, h4, opts);
    assert.ok(full.emitted.length > 0);
    const firstIdx = h1.findIndex((c) => c.time === full.emitted[0].time);
    const part = scanHistory(new SignalMonitor({}, { cooldownBars: 5 }), h1, h4, {
      ...opts,
      toIndexExclusive: firstIdx + 1,
    });
    assert.equal(part.emitted.length, 1);
    assert.equal(part.emitted[0].time, full.emitted[0].time);
    const empty = scanHistory(new SignalMonitor({}, { cooldownBars: 5 }), h1, h4, {
      ...opts,
      toIndexExclusive: 220,
    });
    assert.equal(empty.emitted.length, 0);
    assert.equal(empty.suppressed.length, 0);
  });
});

describe("SignalMonitor (実ロジック走査)", () => {
  it("サンプル足で通知と抑制が発生し、同方向の間隔が保たれる", () => {
    const h1 = generateSampleCandles(1200, 42);
    const h4 = resampleByTime(h1, H4);
    const scan = scanHistory(new SignalMonitor({}, { cooldownBars: 5 }), h1, h4, {
      fromIndex: 220,
      htfIntervalMs: H4,
    });
    assert.ok(scan.emitted.length > 0);
    assert.ok(scan.suppressed.length > 0);
    for (const dir of ["long", "short"] as const) {
      const ts = scan.emitted.filter((s) => s.direction === dir).map((s) => s.time);
      for (let i = 1; i < ts.length; i++) {
        assert.ok((ts[i] - ts[i - 1]) / H1 >= 5);
      }
    }
  });
});
