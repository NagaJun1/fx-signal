// 監視・バックテスト・分析で共有する基準設定。
// 比較がぶれないよう、基準はここ1か所で持つ。

import type { StrategyConfig } from "./types.ts";

/** 毎回新しいオブジェクトを返す (呼び出し側が rateBias 等を書き換えるため) */
export function defaultConfig(): StrategyConfig {
  return {
    regime: { emaPeriod: 200, adxPeriod: 14, atrPeriod: 14, trendThreshold: 25, rangeThreshold: 20 },
    entry: { emaFast: 20, emaSlow: 50, donchianPeriod: 20 },
    filter: { excludeEarlyMorning: true, fixingBlackoutMinutes: 10, atrSpikeMultiple: 2.0 },
    risk: { atrStopMultiple: 1.5, riskReward: 1.5, equityJpy: 1_000_000, riskPct: 0.01 },
    backtest: { spreadJpy: 0.02, slippageJpy: 0.005 },
  };
}
