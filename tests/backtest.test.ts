import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compareVariants, runBacktest } from "../src/backtest.ts";
import { defaultConfig } from "../src/config.ts";
import { generateSampleCandles, resampleByTime } from "../src/data.ts";

const h1 = generateSampleCandles(1200, 7);
const h4 = resampleByTime(h1, 4 * 3600_000);

describe("byKind", () => {
  it("種別合計が全体と一致し、unknown が出ない", () => {
    const { trades, metrics, byKind } = runBacktest(h1, h4, defaultConfig());
    assert.ok(trades.length > 0);
    assert.equal(
      byKind.reduce((s, k) => s + k.trades, 0),
      metrics.trades,
    );
    assert.equal(
      byKind.reduce((s, k) => s + k.wins, 0),
      metrics.wins,
    );
    assert.ok(byKind.every((k) => k.kind !== "unknown"));
    assert.ok(Math.abs(byKind.reduce((s, k) => s + k.pnlJpy, 0) - metrics.totalPnlJpy) < 1e-6);
  });
});

describe("compareVariants", () => {
  it("複数案を全期間 + WF で比べられる", () => {
    const base = defaultConfig();
    const results = compareVariants(
      h1,
      h4,
      [
        { name: "base", config: base },
        { name: "no-pullback", config: { ...base, entry: { ...base.entry, disabledKinds: ["pullback"] } } },
      ],
      { windows: 2 },
    );
    assert.equal(results.length, 2);
    assert.equal(results[0].name, "base");
    assert.equal(results[1].wf.length, 2);
    for (const r of results) {
      assert.equal(
        r.wfPnl,
        r.wf.reduce((s, w) => s + w.metrics.totalPnlJpy, 0),
      );
    }
  });
});

describe("determinism", () => {
  it("同じ条件は何度回しても同じ結果 (指標キャッシュが混ざらない)", () => {
    const base = defaultConfig();
    const first = runBacktest(h1, h4, base);
    // 別条件を間に挟んでもキャッシュが混ざらないこと
    runBacktest(h1, h4, { ...base, entry: { ...base.entry, disabledKinds: ["pullback"] } });
    runBacktest(h1, h4, { ...base, regime: { ...base.regime, trendThreshold: 30 } });
    const second = runBacktest(h1, h4, base);
    assert.deepEqual(second.metrics, first.metrics);
    assert.deepEqual(second.byKind, first.byKind);
  });
});

describe("defaultConfig", () => {
  it("毎回新しいオブジェクトを返す", () => {
    const a = defaultConfig();
    a.filter!.rateBias = "up";
    a.entry!.disabledKinds = ["pullback"];
    const b = defaultConfig();
    assert.equal(b.filter!.rateBias, undefined);
    assert.equal(b.entry!.disabledKinds, undefined);
  });
});
