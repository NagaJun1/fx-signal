import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runBacktest } from "../src/backtest.ts";
import { defaultConfig } from "../src/config.ts";
import { generateSampleCandles, isWarmedUp, resampleByTime } from "../src/data.ts";
import { scanHistory, SignalMonitor } from "../src/monitor.ts";

const M15 = 15 * 60_000;
const H4 = 4 * 3600_000;
// 監視・検証と同じ15分足換算 (1時間足時代の 220 / 5 / 48 本と同等の時間)
const WARMUP_BARS = 880;
const COOLDOWN_BARS = 20;
const MAX_HOLD_BARS = 192;

const m15 = generateSampleCandles(6000, 42, 150, M15);
const h4 = resampleByTime(m15, H4);

describe("15分足パイプライン", () => {
  it("15分足から合成した上位足は EMA200 のウォームアップが足りる", () => {
    assert.ok(isWarmedUp(h4.length, 200));
  });

  it("監視スキャンで通知と抑制が発生し、同方向の間隔が保たれる", () => {
    const scan = scanHistory(new SignalMonitor(defaultConfig(), { cooldownBars: COOLDOWN_BARS, maxHoldBars: MAX_HOLD_BARS }), m15, h4, {
      fromIndex: WARMUP_BARS,
      htfIntervalMs: H4,
    });
    assert.ok(scan.emitted.length > 0);
    assert.ok(scan.suppressed.length > 0);
    for (const dir of ["long", "short"] as const) {
      const ts = scan.emitted.filter((s) => s.direction === dir).map((s) => s.time);
      for (let i = 1; i < ts.length; i++) {
        assert.ok((ts[i] - ts[i - 1]) / M15 >= COOLDOWN_BARS);
      }
    }
  });

  it("バックテストが15分足換算の条件で回る", () => {
    const { trades, metrics } = runBacktest(m15, h4, defaultConfig(), {
      htfIntervalMs: H4,
      warmupBars: WARMUP_BARS,
      maxHoldBars: MAX_HOLD_BARS,
    });
    assert.ok(trades.length > 0);
    assert.equal(metrics.trades, trades.length);
  });
});
