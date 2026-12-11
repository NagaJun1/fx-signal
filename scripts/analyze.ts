// 実データ分析: 種別・パラメータ・フィルターの案を比べる。
// 使い方: npm run analyze             → M15 60日分で12案を比較
//         npm run analyze -- --bars 4000 → 直近N本に絞って速く回す
// 基準から1条件ずつ変えた案を、全期間 + ウォークフォワードで評価する。
// 全期間だけ良い案は過学習の疑い。WF でも安定して良い案だけ採用候補。
// 金利方向は日ごとに判定した系列を使う (今日の向きを全期間に使うと未来情報)。

import { compareVariants, type VariantDef } from "../src/backtest.ts";
import { defaultConfig } from "../src/config.ts";
import { buildRateBiasSeries, fetchYahooCandles, resampleByTime } from "../src/data.ts";
import type { StrategyConfig } from "../src/types.ts";

const H4_MS = 4 * 60 * 60 * 1000;

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function withOverrides(base: StrategyConfig, patch: StrategyConfig): StrategyConfig {
  return {
    regime: { ...base.regime, ...patch.regime },
    entry: { ...base.entry, ...patch.entry },
    filter: { ...base.filter, ...patch.filter },
    risk: { ...base.risk, ...patch.risk },
    backtest: { ...base.backtest, ...patch.backtest },
  };
}

function pad(s: string, n: number): string {
  return s.padEnd(n).slice(0, n);
}

async function main(): Promise<void> {
  const barsOpt = Number(argValue("--bars") ?? 0);
  const allM15 = await fetchYahooCandles("JPY=X", "60d", "15m");
  const m15 = barsOpt > 0 ? allM15.slice(-barsOpt) : allM15;
  const h4 = resampleByTime(m15, H4_MS);
  console.log(`実データ M15 ${m15.length}本 / H4 ${h4.length}本`);

  const base = defaultConfig();
  try {
    const tnx = await fetchYahooCandles("^TNX", "2y", "1d");
    const series = buildRateBiasSeries(tnx);
    base.filter = { ...base.filter, rateBiasSeries: series };
    console.log(`金利方向系列: ${series.length}日分 (日ごとに判定)`);
  } catch (err) {
    console.log(`金利データ取得失敗 (フィルターなしの基準で継続): ${(err as Error).message}`);
  }

  const noSeries = withOverrides(base, { filter: { ...base.filter, rateBiasSeries: undefined } });
  const variants: VariantDef[] = [
    { name: "baseline", config: base },
    { name: "rate-off", config: noSeries },
    { name: "stop1.0", config: withOverrides(base, { risk: { atrStopMultiple: 1.0 } }) },
    { name: "stop2.0", config: withOverrides(base, { risk: { atrStopMultiple: 2.0 } }) },
    { name: "rr1.0", config: withOverrides(base, { risk: { riskReward: 1.0 } }) },
    { name: "rr2.0", config: withOverrides(base, { risk: { riskReward: 2.0 } }) },
    { name: "adx20", config: withOverrides(base, { regime: { trendThreshold: 20 } }) },
    { name: "adx30", config: withOverrides(base, { regime: { trendThreshold: 30 } }) },
    { name: "no-pullback", config: withOverrides(base, { entry: { disabledKinds: ["pullback"] } }) },
    { name: "no-breakout", config: withOverrides(base, { entry: { disabledKinds: ["breakout"] } }) },
    { name: "no-meanrev", config: withOverrides(base, { entry: { disabledKinds: ["mean-reversion"] } }) },
    {
      name: "breakout-only",
      config: withOverrides(base, { entry: { disabledKinds: ["cross", "pullback", "mean-reversion"] } }),
    },
  ];

  const results = compareVariants(m15, h4, variants, {
    htfIntervalMs: H4_MS,
    windows: 3,
    warmupBars: 880, // 220時間相当
    maxHoldBars: 192, // 48時間相当
  });
  console.log(
    `\n${pad("案", 12)}${pad("取引", 6)}${pad("勝率", 7)}${pad("損益(円)", 10)}${pad("PF", 6)}` +
      `${pad("WF1", 9)}${pad("WF2", 9)}${pad("WF3", 9)}`,
  );
  for (const r of results) {
    const m = r.backtest;
    const pf = m.profitFactor === Infinity ? "∞" : m.profitFactor.toFixed(2);
    const wf = r.wf.map((w) => Math.round(w.metrics.totalPnlJpy).toString());
    console.log(
      `${pad(r.name, 12)}${pad(String(m.trades), 6)}${pad(`${(m.winRate * 100).toFixed(0)}%`, 7)}` +
        `${pad(String(Math.round(m.totalPnlJpy)), 10)}${pad(pf, 6)}` +
        `${pad(wf[0] ?? "-", 9)}${pad(wf[1] ?? "-", 9)}${pad(wf[2] ?? "-", 9)}`,
    );
  }

  const baseline = results[0];
  console.log("\n[基準の種別集計]");
  for (const k of baseline.byKind) {
    const win = k.trades > 0 ? `${((k.wins / k.trades) * 100).toFixed(0)}%` : "-";
    console.log(`  ${pad(k.kind, 14)}取引${pad(String(k.trades), 4)}勝率${pad(win, 5)}損益${Math.round(k.pnlJpy)}円`);
  }
}

main();
