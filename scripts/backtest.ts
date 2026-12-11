// バックテスト用デモ: README の4層ロジックを過去データで検証する。
// 使い方: npm run backtest            → サンプル足でシグナル判定 + バックテスト
//         npm run backtest -- --live  → Yahoo Finance (JPY=X, 15分足) で試す

import { runBacktest, walkForward } from "../src/backtest.ts";
import {
  buildRateBiasSeries,
  fetchYahooCandles,
  generateSampleCandles,
  htfIndexForTime,
  isWarmedUp,
  medianInterval,
  resampleByTime,
} from "../src/data.ts";
import { scanHistory, SignalMonitor } from "../src/monitor.ts";
import { evaluate } from "../src/strategy.ts";
import { defaultConfig } from "../src/config.ts";
import type { Candle, StrategyConfig } from "../src/types.ts";

const H4_MS = 4 * 60 * 60 * 1000;
const M15_MS = 15 * 60 * 1000;
// 15分足での本数換算 (1時間足時代の 220 / 5 / 48 本と同等の時間)
const WARMUP_BARS = 880;
const COOLDOWN_BARS = 20;
const MAX_HOLD_BARS = 192;

const config: StrategyConfig = defaultConfig();

function fmt(n: number, digits = 3): string {
  return Number.isNaN(n) ? "n/a" : n.toFixed(digits);
}

function jst(t: number): string {
  return new Date(t).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
}

function report(lName: string, lower: Candle[], htf: Candle[]): void {
  console.log(`\n=== ${lName} (下位${lower.length}本 / 上位${htf.length}本) ===`);
  if (!isWarmedUp(htf.length, 200)) {
    console.log(`[注意] 上位足${htf.length}本では EMA200 が安定しない可能性 (目安250本)`);
  }

  // 最新足の4層評価 (監視・スキャンと同じく確定済みの上位足までで判定)
  const lastEnd = lower[lower.length - 1].time + medianInterval(lower);
  const htfIndex = htfIndexForTime(htf, lastEnd, H4_MS);
  const { candidate, signal, filter, regime } = evaluate(lower, htf, config, lower.length - 1, htfIndex);
  console.log(
    `[環境認識] bias=${regime.bias} ADX=${fmt(regime.adx, 1)} ` +
      `(${regime.isTrend ? "トレンド" : regime.isRange ? "レンジ" : "中間"}) ` +
      `ATR=${fmt(regime.atr)} H4close=${fmt(regime.closeHtf)} EMA200=${fmt(regime.ema200Htf)}`,
  );
  if (!candidate) {
    console.log("[シグナル] なし");
  } else {
    console.log(`[シグナル候補] ${candidate.direction} @ ${fmt(candidate.entry)} (${candidate.reasons.join(" / ")})`);
    if (filter && !filter.pass) console.log(`[フィルター] 停止: ${filter.blockedBy.join(" / ")}`);
    if (filter?.warnings.length) console.log(`[フィルター] 警告: ${filter.warnings.join(" / ")}`);
    if (signal) {
      console.log(
        `[確定] ${signal.direction} entry=${fmt(signal.entry)} stop=${fmt(signal.stop)} ` +
          `TP=${fmt(signal.takeProfit)} lot=${signal.lot} RR=1:${signal.rr}`,
      );
    }
  }

  // 監視スキャン (重複抑制つきで1本ずつ再現)
  const scan = scanHistory(new SignalMonitor(config, { cooldownBars: COOLDOWN_BARS, maxHoldBars: MAX_HOLD_BARS }), lower, htf, {
    fromIndex: WARMUP_BARS,
    htfIntervalMs: H4_MS,
  });
  const longs = scan.emitted.filter((s) => s.direction === "long").length;
  console.log(
    `[監視スキャン] 通知=${scan.emitted.length}回 (買い${longs}/売り${scan.emitted.length - longs}) ` +
      `重複抑制=${scan.suppressed.length}回`,
  );
  for (const s of scan.emitted.slice(-5)) {
    console.log(`  ${jst(s.time)} ${s.direction} @ ${fmt(s.entry)} (${s.reasons.join(" / ")})`);
  }

  // バックテスト
  const { metrics, byKind } = runBacktest(lower, htf, config, {
    htfIntervalMs: H4_MS,
    warmupBars: WARMUP_BARS,
    maxHoldBars: MAX_HOLD_BARS,
  });
  console.log(
    `[バックテスト] trades=${metrics.trades} 勝率=${(metrics.winRate * 100).toFixed(1)}% ` +
      `損益=${Math.round(metrics.totalPnlJpy)}円 最大DD=${Math.round(metrics.maxDrawdownJpy)}円 ` +
      `PF=${metrics.profitFactor === Infinity ? "∞" : metrics.profitFactor.toFixed(2)} 平均R=${metrics.avgRMultiple.toFixed(2)}`,
  );
  for (const k of byKind) {
    console.log(
      `  ${k.kind}: trades=${k.trades} 勝率=${k.trades > 0 ? ((k.wins / k.trades) * 100).toFixed(1) : "-"}% ` +
        `損益=${Math.round(k.pnlJpy)}円`,
    );
  }

  // ウォークフォワード
  const windows = walkForward(lower, htf, config, {
    windows: 3,
    htfIntervalMs: H4_MS,
    warmupBars: WARMUP_BARS,
    maxHoldBars: MAX_HOLD_BARS,
  });
  for (const [i, w] of windows.entries()) {
    console.log(
      `  WF${i + 1}: test区間[${w.testStart}-${w.testEnd}] trades=${w.trades} ` +
        `勝率=${(w.metrics.winRate * 100).toFixed(1)}% 損益=${Math.round(w.metrics.totalPnlJpy)}円`,
    );
  }
}

async function main(): Promise<void> {
  // オフラインでも動くサンプル足 (M15想定 → JST区切りのH4合成)
  const sampleM15 = generateSampleCandles(6000, 42, 150, M15_MS);
  report("サンプル足デモ", sampleM15, resampleByTime(sampleM15, H4_MS));

  // --live 指定時は Yahoo Finance の実データも試す (15分足・取れる上限の60日分)
  if (process.argv.includes("--live")) {
    try {
      const m15 = await fetchYahooCandles("JPY=X", "60d", "15m");
      try {
        const tnx = await fetchYahooCandles("^TNX", "1y", "1d");
        const series = buildRateBiasSeries(tnx);
        config.filter = { ...config.filter, rateBiasSeries: series };
        console.log(`[金利差] 日ごとに判定 (${series.length}日分)`);
      } catch (err) {
        console.error(`[金利差] 取得失敗: ${(err as Error).message}`);
      }
      report("Yahoo JPY=X 15分足", m15, resampleByTime(m15, H4_MS));
    } catch (err) {
      console.error(`[live] 取得失敗: ${(err as Error).message}`);
    }
  }
}

main();
