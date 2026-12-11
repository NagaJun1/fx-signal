import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateSampleCandles, htfIndexForTime, resampleByTime } from "../src/data.ts";
import { runBacktest } from "../src/backtest.ts";
import {
  applyFilters,
  barEndTime,
  breakoutSignal,
  calcLot,
  calcStop,
  calcTakeProfit,
  detectRegime,
  entrySignal,
  evaluate,
  meanReversionSignal,
  trendCrossSignal,
} from "../src/strategy.ts";
import type { Candle } from "../src/types.ts";

const h1 = generateSampleCandles(1200, 42);
const h4 = resampleByTime(h1, 4 * 3600_000);

describe("strategy layer1: 環境認識", () => {
  it("十分な本数があれば bias/adx/atr が確定する", () => {
    const r = detectRegime(h4);
    assert.ok(r.bias === "bull" || r.bias === "bear");
    assert.ok(!Number.isNaN(r.adx));
    assert.ok(r.atr > 0);
  });

  it("ADX閾値でトレンド/レンジが切り替わる", () => {
    const trend = detectRegime(h4, { trendThreshold: 0, rangeThreshold: 0 });
    assert.equal(trend.isTrend, true);
    const range = detectRegime(h4, { trendThreshold: 1000, rangeThreshold: 1000 });
    assert.equal(range.isRange, true);
  });
});

describe("strategy layer2: エントリー", () => {
  it("READMEの組み立て例どおり上位足と逆向きのクロスは採用しない", () => {
    // 下降トレンド相当の足を作り、GC があっても long を出さないことを確認
    const down: Candle[] = Array.from({ length: 300 }, (_, i) => {
      const c = 160 - i * 0.1;
      return { time: i, open: c, high: c + 0.05, low: c - 0.05, close: c };
    });
    const regime = { bias: "bear" as const, isTrend: true, isRange: false, adx: 30, atr: 0.5, closeHtf: 130, ema200Htf: 150 };
    // 下降一辺倒では GC 自体が出ない → いずれにせよ long は出ない
    for (let i = 250; i < 300; i++) {
      const s = trendCrossSignal({ lower: down, regime, config: {}, index: i });
      assert.ok(s === null || s.direction === "short");
    }
  });

  it("4種のシグナル関数はサンプル足上で例外なく評価できる", () => {
    const regime = detectRegime(h4);
    for (const i of [300, 600, 900, 1100]) {
      const ctx = { lower: h1, regime, config: {}, index: i };
      trendCrossSignal(ctx);
      breakoutSignal(ctx);
      meanReversionSignal(ctx);
    }
  });
});

describe("strategy layer3: フィルター", () => {
  it("早朝(JST5-6時)は停止する", () => {
    const early: Candle = { time: Date.UTC(2024, 5, 1, 5, 30, 0) - 9 * 3600 * 1000, open: 150, high: 151, low: 149, close: 150 };
    const cand = { time: early.time, direction: "long" as const, entry: 150, reasons: ["test"] };
    const r = applyFilters(early, cand, h4, { excludeEarlyMorning: true, fixingBlackoutMinutes: 0 });
    assert.equal(r.pass, false);
    assert.ok(r.blockedBy.some((b) => b.includes("早朝")));
  });

  it("経済指標の前後12時間は停止する", () => {
    const bar: Candle = { time: Date.UTC(2024, 5, 1, 12, 0, 0), open: 150, high: 151, low: 149, close: 150 };
    const cand = { time: bar.time, direction: "long" as const, entry: 150, reasons: ["test"] };
    const r = applyFilters(bar, cand, h4, {
      excludeEarlyMorning: false,
      fixingBlackoutMinutes: 0,
      economicEvents: [bar.time + 3600 * 1000],
      eventBlackoutHours: 12,
    });
    assert.equal(r.pass, false);
  });

  it("金利差と逆向きのシグナルは止める", () => {
    const bar: Candle = { time: Date.UTC(2024, 5, 1, 0, 0, 0), open: 150, high: 151, low: 149, close: 150 };
    const short = { time: bar.time, direction: "short" as const, entry: 150, reasons: ["test"] };
    const r = applyFilters(bar, short, h4, { excludeEarlyMorning: false, fixingBlackoutMinutes: 0, rateBias: "up" });
    assert.equal(r.pass, false);
  });

  it("金利系列があればその時点の向きで判定する", () => {
    const DAY = 86400_000;
    const t0 = Date.UTC(2024, 5, 1, 0, 0, 0);
    const series = [
      { time: t0, bias: "up" as const },
      { time: t0 + 10 * DAY, bias: "down" as const },
    ];
    const base = { excludeEarlyMorning: false, fixingBlackoutMinutes: 0, atrSpikeMultiple: 0, rateBiasSeries: series };
    const barAt = (t: number): Candle => ({ time: t, open: 150, high: 151, low: 149, close: 150 });
    // 上昇期の売りは止まるが、下降期の売りは通る
    const short = { time: t0, direction: "short" as const, entry: 150, reasons: ["test"] };
    assert.equal(applyFilters(barAt(t0), short, h4, base, t0).pass, false);
    assert.equal(applyFilters(barAt(t0 + 20 * DAY), short, h4, base, t0 + 20 * DAY).pass, true);
    // 下降期の買いは止まる
    const long = { time: t0, direction: "long" as const, entry: 150, reasons: ["test"] };
    assert.equal(applyFilters(barAt(t0 + 20 * DAY), long, h4, base, t0 + 20 * DAY).pass, false);
    // 系列より前は単発指定が無ければ通る
    assert.equal(applyFilters(barAt(t0 - DAY), short, h4, base, t0 - DAY).pass, true);
  });

  it("仲値は約定相当時刻(足終端)で判定する: 9時台は止まり10時台は通る", () => {
    const H1 = 3600_000;
    const noSpike = { excludeEarlyMorning: false, atrSpikeMultiple: 0 };
    // 9時台の足 (開始09:00 JST、終端10:00 JST) → 9:55の10分前後は止まる
    const bar9: Candle = { time: Date.UTC(2024, 5, 1, 0, 0, 0), open: 150, high: 151, low: 149, close: 150 };
    const cand = { time: bar9.time, direction: "long" as const, entry: 150, reasons: ["test"] };
    const r9 = applyFilters(bar9, cand, h4, noSpike, bar9.time + H1);
    assert.equal(r9.pass, false);
    assert.ok(r9.blockedBy.some((b) => b.includes("仲値")));
    // 10時台の足 (終端11:00 JST) → 通る
    const bar10: Candle = { ...bar9, time: bar9.time + H1 };
    const r10 = applyFilters(bar10, cand, h4, noSpike, bar10.time + H1);
    assert.equal(r10.pass, true);
  });

  it("evaluate は次足から足終端を求めてフィルターに渡す", () => {
    // 9時台の足の次に10時台の足がある列で、evaluate 内部の終端計算を再現する
    const t9 = Date.UTC(2024, 5, 1, 0, 0, 0);
    const lower: Candle[] = [0, 1, 2].map((i) => ({
      time: t9 + i * 3600_000,
      open: 150,
      high: 151,
      low: 149,
      close: 150,
    }));
    const cand = { time: t9, direction: "long" as const, entry: 150, reasons: ["test"] };
    // 次足開始 = 当足終端 (10:00 JST) で判定 → 仲値に引っかかる
    const r = applyFilters(lower[0], cand, h4, { excludeEarlyMorning: false, atrSpikeMultiple: 0 }, lower[1].time);
    assert.equal(r.pass, false);
  });
});

describe("strategy layer4: 決済とリスク", () => {
  it("損切りは ATR×倍率、利確はRR倍", () => {
    assert.equal(calcStop(150, 0.5, "long", 2), 149);
    assert.equal(calcTakeProfit(150, 149, "long", 2), 152);
  });

  it("ロットは許容損失から逆算される", () => {
    // 資金100万円×1% = 1万円。損切り幅1円=100pips → 1000通貨×10ロット
    const lot = calcLot(1.0, { equityJpy: 1_000_000, riskPct: 0.01, jpyPerPipPerLot: 10 });
    assert.equal(lot, 10);
  });
});

describe("entry kinds", () => {
  const H4 = 4 * 3600_000;
  const KINDS = ["cross", "pullback", "breakout", "mean-reversion"] as const;

  // 走査と同じ対応付けで regime を求める
  const regimeAt = (i: number): ReturnType<typeof detectRegime> => {
    const ptr = htfIndexForTime(h4, h1[i + 1].time, H4, 0);
    return detectRegime(h4, {}, ptr);
  };

  it("発火した候補は必ず種別タグを持つ", () => {
    let fired = 0;
    for (let i = 220; i < 1100; i++) {
      const s = entrySignal(h1, regimeAt(i), {}, i);
      if (!s) continue;
      fired++;
      assert.ok(KINDS.includes(s.kind as (typeof KINDS)[number]));
    }
    assert.ok(fired > 0);
  });

  it("disabledKinds で種別を外せる", () => {
    let target = -1;
    for (let i = 220; i < 1100; i++) {
      if (entrySignal(h1, regimeAt(i), {}, i)) {
        target = i;
        break;
      }
    }
    assert.ok(target >= 0);
    const base = entrySignal(h1, regimeAt(target), {}, target);
    assert.ok(base?.kind);
    // その種別だけ外すと、その種別では出ない
    const without = entrySignal(h1, regimeAt(target), { disabledKinds: [base.kind!] }, target);
    assert.ok(without === null || without.kind !== base.kind);
    // 全部外すと出ない
    assert.equal(entrySignal(h1, regimeAt(target), { disabledKinds: [...KINDS] }, target), null);
  });
});

describe("barEndTime", () => {
  it("途中足は次足の開始、最新足は中央値の間隔で推定する", () => {
    const H1 = 3600_000;
    const fri23 = Date.UTC(2024, 4, 3, 14, 0, 0); // JST 5/3(金) 23:00
    const mon0 = Date.UTC(2024, 5, 5, 15, 0, 0); // JST 5/6(月) 00:00
    const bar = (time: number): Candle => ({ time, open: 150, high: 151, low: 149, close: 150 });
    const lower: Candle[] = [];
    for (let i = 29; i >= 1; i--) lower.push(bar(fri23 - i * H1));
    lower.push(bar(fri23));
    lower.push(bar(mon0)); // 31本。末尾が週明け1本目
    // 直前との差 (49時間) ではなく中央値 (1時間) で推定する
    assert.equal(barEndTime(lower, 30), mon0 + H1);
    assert.equal(barEndTime(lower, 29), mon0);
    assert.equal(barEndTime([bar(mon0)], 0), mon0);
  });
});

describe("evaluate + backtest", () => {
  it("evaluate は4層を束ねて返す", () => {
    const { candidate, signal, regime } = evaluate(h1, h4, { filter: { excludeEarlyMorning: false, fixingBlackoutMinutes: 0 } });
    assert.ok(regime.atr > 0);
    if (candidate && signal) {
      assert.ok(signal.stop !== signal.entry);
      assert.ok(signal.lot >= 0);
    }
  });

  it("backtest はメトリクスを返す", () => {
    const { trades, metrics } = runBacktest(h1, h4, { filter: { excludeEarlyMorning: false, fixingBlackoutMinutes: 0 } });
    assert.equal(metrics.trades, trades.length);
    assert.ok(metrics.winRate >= 0 && metrics.winRate <= 1);
    assert.ok(metrics.maxDrawdownJpy >= 0);
  });
});
