// fx-signal エントリポイント: USD/JPY を監視し、シグナルを検知したらコンソールに出力する。
// 使い方: npm start                       → 60秒ごとに監視、レートを1分ごとに表示 (Ctrl+C で終了)
//         npm start -- --interval 30      → 監視間隔(秒)を指定
//         npm start -- --price-interval 10 → レート表示の間隔(秒)を指定 (0 で非表示)
//         npm start -- --once             → 1回だけ判定して終了
//         ECON_EVENTS_FILE=data/xxx.json npm start → 経済指標ブラックアウトを有効化

import {
  buildRateBiasSeries,
  fetchQuote,
  fetchYahooCandles,
  htfIndexForTime,
  isBarClosed,
  isWarmedUp,
  loadEconomicEvents,
  rateBiasAt,
  resampleByTime,
} from "./src/data.ts";
import { scanHistory, SignalMonitor } from "./src/monitor.ts";
import { defaultConfig } from "./src/config.ts";
import type { Candle, StrategyConfig } from "./src/types.ts";

const SYMBOL = "JPY=X";
const LOWER_INTERVAL = "15m"; // 下位足: 15分足 (15分ごとに判定)
const H4_MS = 4 * 60 * 60 * 1000; // 上位足: JST 0/4/8…時で区切る4時間足
// Yahoo の15分足は直近60日分までしか取れない。60日分 ≒ H4で350本超のため EMA200 のウォームアップは足りる
const RANGE = "60d";
const BAR_MS = 15 * 60 * 1000;
// 確定直後は配信が追いついていないため、この分だけ待ってから判定する
const CLOSE_GRACE_MS = 3 * 60 * 1000;
const RATE_BIAS_TTL_MS = 6 * 60 * 60 * 1000; // 金利差の再判定間隔
const RATE_BIAS_RETRY_MS = 10 * 60 * 1000; // 取得失敗時の再試行間隔

const config: StrategyConfig = defaultConfig();

// 保有管理と通知の重複抑制 (クールダウン20本=5時間相当、保有48時間相当)。起動中は状態を保持する
const monitor = new SignalMonitor(config, { cooldownBars: 20, maxHoldBars: 192 });

// 経済指標ブラックアウト: ファイル指定があれば起動時に読み込む
const eventsFile = process.env.ECON_EVENTS_FILE;
if (eventsFile) {
  try {
    const events = await loadEconomicEvents(eventsFile);
    config.filter = { ...config.filter, economicEvents: events };
    console.log(`経済指標ブラックアウト: ${eventsFile} から ${events.length} 件読込`);
  } catch (err) {
    console.error(`経済指標ファイル読込失敗 (フィルターなしで継続): ${(err as Error).message}`);
  }
}

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const intervalSec = Number(argValue("--interval") ?? 60);
const priceIntervalSec = Number(argValue("--price-interval") ?? 60);
const once = process.argv.includes("--once");

function now(): string {
  return new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
}

function barTime(t: number): string {
  return new Date(t).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
}

function fmt(n: number, digits = 3): string {
  return Number.isNaN(n) ? "n/a" : n.toFixed(digits);
}

let lastEvaluatedBar = 0;
let rateBiasFetchedAt = 0;
// 起動時: 直近の足で保有・クールダウンの状態を復元してから監視を始める (240本=60時間相当)
const WARMUP_BARS = 240;
let warmedUp = false;
// 停止中に溜まった未判定足のうち、通知ありで遡る上限 (96本=24時間相当)。古い分は通知なしで流す
const CATCHUP_MAX = 96;

// 金利差フィルター: 確定済みの日足から方向を判定する (バックテストと同一基準)。
// 当日の形成中日足を使うと、同じ日でも時間によって判定が変わってしまう
async function refreshRateBias(): Promise<void> {
  if (Date.now() - rateBiasFetchedAt < RATE_BIAS_TTL_MS) return;
  try {
    const tnx = await fetchYahooCandles("^TNX", "1y", "1d");
    const bias = rateBiasAt(buildRateBiasSeries(tnx), Date.now());
    rateBiasFetchedAt = Date.now();
    if (bias) {
      config.filter = { ...config.filter, rateBias: bias };
      console.log(`[${now()}] 金利差フィルター: 米10年債は${bias === "up" ? "上昇傾向 (売りを抑制)" : "低下傾向 (買いを抑制)"}`);
    }
  } catch (err) {
    rateBiasFetchedAt = Date.now() - RATE_BIAS_TTL_MS + RATE_BIAS_RETRY_MS;
    console.error(`[${now()}] 金利データ取得失敗 (フィルターなしで継続): ${(err as Error).message}`);
  }
}

let lastPriceErrorLog = 0;
let priceInFlight = false;

// レート表示: 現在値だけを軽く取って出す。判定ループとは独立に回る
async function updatePrice(): Promise<void> {
  if (priceInFlight) return; // 取得が遅いときは重ねない
  priceInFlight = true;
  try {
    const q = await fetchQuote(SYMBOL);
    const ageMin = (Date.now() - q.time) / 60000;
    const stale = ageMin > 10 ? ` (約${Math.round(ageMin)}分前の値)` : "";
    console.log(`[${now()}] USD/JPY ${fmt(q.price)}${stale}`);
  } catch (err) {
    // 短間隔なのでエラー表示は間引く
    if (Date.now() - lastPriceErrorLog > 60000) {
      lastPriceErrorLog = Date.now();
      console.error(`[${now()}] レート取得エラー: ${(err as Error).message}`);
    }
  } finally {
    priceInFlight = false;
  }
}

async function tick(): Promise<void> {
  await refreshRateBias();
  const all = await fetchYahooCandles(SYMBOL, RANGE, LOWER_INTERVAL);
  // 形成中・確定直後 (配信遅延の猶予内) の足は除外し、確定足だけで判定する
  const nowMs = Date.now();
  const closed: Candle[] = all.filter((c) => isBarClosed(c.time, BAR_MS, nowMs, CLOSE_GRACE_MS));
  if (closed.length === 0) throw new Error("確定足がありません");
  const latest = closed[closed.length - 1];

  // 新しい確定足がなければ何もしない (生きていることはレート表示で分かる)
  if (latest.time === lastEvaluatedBar) return;

  // 時刻で区切るため取得範囲がずれても上位足は変わらない
  const htf = resampleByTime(closed, H4_MS);
  const emaPeriod = config.regime?.emaPeriod ?? 200;
  if (!isWarmedUp(htf.length, emaPeriod)) {
    console.log(`[${now()}] 注意: 上位足${htf.length}本では EMA${emaPeriod} が安定しない可能性 (目安${emaPeriod + 50}本)`);
  }

  // 1本分の判定と出力。成功したらその足まで済みにする
  const judge = (i: number): void => {
    const bar = closed[i];
    // 再現検証 (scanHistory) と揃えるため、形成中の4時間足は使わず確定足までで判定する
    const htfIndex = htfIndexForTime(htf, bar.time + BAR_MS, H4_MS);
    const { candidate, signal, suppressed, filter, regime } = monitor.update(closed, htf, i, htfIndex);
    // ADX は強さだけなので、方向 (H4 終値と EMA200 の位置) を添えて表示する
    const dir = regime.bias === "bull" ? "上昇" : regime.bias === "bear" ? "下降" : "方向不明";
    const trend = regime.isTrend ? `${dir}トレンド` : regime.isRange ? `レンジ(${dir}寄り)` : `中間(${dir}寄り)`;
    console.log(
      `[${now()}] 足確定 ${barTime(bar.time)} close=${fmt(bar.close)} ` +
        `bias=${regime.bias} ADX=${fmt(regime.adx, 1)} ${trend} ATR=${fmt(regime.atr)}` +
        (monitor.holding ? " 保有中" : ""),
    );

    if (signal) {
      const label = signal.direction === "long" ? "買い" : "売り";
      console.log(
        `\x07🔔 [シグナル] ${label} entry=${fmt(signal.entry)} stop=${fmt(signal.stop)} ` +
          `TP=${fmt(signal.takeProfit)} lot=${signal.lot} RR=1:${signal.rr}\n` +
          `   理由: ${signal.reasons.join(" / ")}`,
      );
      if (filter?.warnings.length) console.log(`   警告: ${filter.warnings.join(" / ")}`);
    } else if (candidate && filter && !filter.pass) {
      console.log(`   候補 ${candidate.direction} はフィルターで停止: ${filter.blockedBy.join(" / ")}`);
    } else if (suppressed) {
      console.log(`   通知抑制 (${suppressed.reason}): ${suppressed.candidate.direction}`);
    }
    // 判定が終わってから更新する。途中で例外が出たら次回 tick でこの足からやり直す
    lastEvaluatedBar = bar.time;
  };

  if (!warmedUp) {
    // 初回: 直近分を通知なしで流して状態を復元し、最新1本だけ通常判定する
    const from = Math.max(0, closed.length - 1 - WARMUP_BARS);
    scanHistory(monitor, closed, htf, { fromIndex: from, toIndexExclusive: closed.length - 1, htfIntervalMs: H4_MS });
    warmedUp = true;
    if (closed.length - 1 - from > 0) console.log(`[${now()}] 起動時復元: 直近${closed.length - 1 - from}本で状態を復元`);
    judge(closed.length - 1);
    return;
  }

  // 未判定の確定足を古い順にすべて判定する (スリープ復帰時の取りこぼし防止)
  let start = closed.findIndex((c) => c.time > lastEvaluatedBar);
  if (start < 0) start = closed.length - 1; // 念のため (通常ここには来ない)
  const missed = closed.length - start;
  if (missed > CATCHUP_MAX) {
    scanHistory(monitor, closed, htf, { fromIndex: start, toIndexExclusive: closed.length - CATCHUP_MAX, htfIntervalMs: H4_MS });
    console.log(`[${now()}] 取りこぼし${missed}本のうち古い${missed - CATCHUP_MAX}本は通知なしで復元`);
    start = closed.length - CATCHUP_MAX;
  }
  for (let i = start; i < closed.length; i++) judge(i);
}

async function safeTick(): Promise<void> {
  try {
    await tick();
  } catch (err) {
    console.error(`[${now()}] 取得/判定エラー: ${(err as Error).message}`);
  }
}

const showPrice = priceIntervalSec > 0;
console.log(
  `fx-signal: ${SYMBOL} を ${LOWER_INTERVAL} 足で監視します` +
    (once ? " (1回のみ)" : ` (${intervalSec}秒ごと, Ctrl+C で終了)`) +
    (showPrice ? `、レート表示${priceIntervalSec}秒ごと` : ""),
);
if (once) {
  if (showPrice) await updatePrice();
  await safeTick();
} else {
  if (showPrice) {
    void updatePrice();
    setInterval(updatePrice, priceIntervalSec * 1000);
  }
  await safeTick();
  setInterval(safeTick, intervalSec * 1000);
}
