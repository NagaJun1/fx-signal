// バックテストとウォークフォワード検証。
// スプレッド + スリッページを必ず含め、勝率・最大DD・PF を集計する。

import { htfIndexForTime, medianInterval } from "./data.ts";
import { atr } from "./indicators.ts";
import { evaluate } from "./strategy.ts";
import type { BacktestConfig, Candle, Signal, SignalKind, StrategyConfig } from "./types.ts";

export interface Trade {
  entryTime: number;
  exitTime: number;
  direction: "long" | "short";
  entry: number;
  exit: number;
  lot: number;
  pnlJpy: number;
  exitReason: "take-profit" | "stop" | "timeout" | "trailing-stop";
  kind: SignalKind | "unknown";
}

export interface BacktestMetrics {
  trades: number;
  wins: number;
  winRate: number;
  totalPnlJpy: number;
  maxDrawdownJpy: number;
  profitFactor: number;
  avgRMultiple: number;
}

export interface KindMetrics {
  kind: SignalKind | "unknown";
  trades: number;
  wins: number;
  pnlJpy: number;
}

export interface BacktestResult {
  trades: Trade[];
  metrics: BacktestMetrics;
  /** 資産曲線 (トレードごとの累積損益) */
  equityCurve: number[];
  /** 種別ごとの集計 */
  byKind: KindMetrics[];
}

const DEFAULT_SPREAD = 0.02; // 2銭
const DEFAULT_SLIPPAGE = 0.005; // 0.5銭

function calcMetrics(trades: Trade[]): BacktestMetrics {
  const wins = trades.filter((t) => t.pnlJpy > 0);
  const grossProfit = wins.reduce((s, t) => s + t.pnlJpy, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnlJpy <= 0).reduce((s, t) => s + t.pnlJpy, 0));
  let peak = 0;
  let acc = 0;
  let maxDd = 0;
  for (const t of trades) {
    acc += t.pnlJpy;
    if (acc > peak) peak = acc;
    maxDd = Math.max(maxDd, peak - acc);
  }
  return {
    trades: trades.length,
    wins: wins.length,
    winRate: trades.length > 0 ? wins.length / trades.length : 0,
    totalPnlJpy: acc,
    maxDrawdownJpy: maxDd,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0,
    avgRMultiple: 0, // runBacktest 側で設定
  };
}

export interface BacktestOptions {
  /** 上位足の間隔 (ms)。省略時は中央値から推定 */
  htfIntervalMs?: number;
  /** 保有のタイムアウト (本数)。既定 48。足種別に応じた値を渡す (15分足なら 192=48時間相当) */
  maxHoldBars?: number;
  /** 評価開始までのウォームアップ (本数)。既定 220。15分足なら 880=220時間相当 */
  warmupBars?: number;
  evalStartBars?: number;
}

/**
 * 単一ポジションのバックテスト。
 * 下位足と上位足の対応付けは時刻ベース (土日の穴があってもずれない)。
 */
export function runBacktest(
  lower: Candle[],
  htf: Candle[],
  config: StrategyConfig = {},
  opts: BacktestOptions = {},
): BacktestResult {
  const bt: BacktestConfig = config.backtest ?? {};
  const spread = bt.spreadJpy ?? DEFAULT_SPREAD;
  const slippage = bt.slippageJpy ?? DEFAULT_SLIPPAGE;
  const risk = config.risk ?? {};
  const useTrailing = risk.trailingStop ?? false;
  const trailMult = risk.trailingAtrMultiple ?? 1.5;

  const htfInterval = opts.htfIntervalMs ?? medianInterval(htf);
  const lowerGap = medianInterval(lower);
  const maxHold = opts.maxHoldBars ?? 48;
  const warmup = opts.warmupBars ?? 220; // EMA200 + ADX ウォームアップ
  const evalStart = Math.max(warmup, opts.evalStartBars ?? 0); // WF用: ここより前は評価しない

  const lowerAtr = atr(lower, 14);
  const trades: Trade[] = [];
  const rMultiples: number[] = [];
  const perLot = risk.jpyPerPipPerLot ?? 10;

  let open: (Signal & { barsHeld: number; trailStop: number; riskWidth: number }) | null = null;

  const pnlOf = (direction: "long" | "short", entry: number, exit: number, lot: number): number => {
    const diffJpy = direction === "long" ? exit - entry : entry - exit;
    return (diffJpy / 0.01) * perLot * lot;
  };

  let htfPtr = 0;
  for (let i = evalStart; i < lower.length; i++) {
    // 先読み防止: 下位足 i の確定時点で完成している上位足だけ使う (時刻で対応付け)
    const barEnd = i + 1 < lower.length ? lower[i + 1].time : lower[i].time + lowerGap;
    htfPtr = htfIndexForTime(htf, barEnd, htfInterval, htfPtr);

    // --- ポジション管理 (次の足の値動きで判定) ---
    if (open) {
      open.barsHeld++;
      const bar = lower[i];
      // コスト込みの実効建値
      const halfSpread = spread / 2 + slippage;
      if (useTrailing && !Number.isNaN(lowerAtr[i])) {
        if (open.direction === "long") {
          open.trailStop = Math.max(open.trailStop, bar.high - lowerAtr[i] * trailMult);
        } else {
          open.trailStop = Math.min(open.trailStop, bar.low + lowerAtr[i] * trailMult);
        }
      }
      const stopLv = useTrailing ? open.trailStop : open.stop;
      let exit: number | null = null;
      let reason: Trade["exitReason"] | null = null;
      if (open.direction === "long") {
        if (bar.low <= stopLv) {
          exit = stopLv - halfSpread;
          reason = useTrailing ? "trailing-stop" : "stop";
        } else if (bar.high >= open.takeProfit) {
          exit = open.takeProfit - halfSpread;
          reason = "take-profit";
        }
      } else {
        if (bar.high >= stopLv) {
          exit = stopLv + halfSpread;
          reason = useTrailing ? "trailing-stop" : "stop";
        } else if (bar.low <= open.takeProfit) {
          exit = open.takeProfit + halfSpread;
          reason = "take-profit";
        }
      }
      if (exit === null && open.barsHeld >= maxHold) {
        exit = bar.close + (open.direction === "long" ? -halfSpread : halfSpread);
        reason = "timeout";
      }
      if (exit !== null && reason !== null) {
        const entryEff = open.entry + (open.direction === "long" ? halfSpread : -halfSpread);
        trades.push({
          entryTime: open.time,
          exitTime: bar.time,
          direction: open.direction,
          entry: entryEff,
          exit,
          lot: open.lot,
          pnlJpy: pnlOf(open.direction, entryEff, exit, open.lot),
          exitReason: reason,
          kind: open.kind ?? "unknown",
        });
        rMultiples.push(open.riskWidth > 0 ? (open.direction === "long" ? exit - entryEff : entryEff - exit) / open.riskWidth : 0);
        open = null;
      }
      continue; // 保有中は新規シグナルを取らない
    }

    // --- 新規シグナル評価 (確定足 i で判定し次足寄りで約定した扱い) ---
    // 指標はすべて因果的 (i 以前だけで決まる) なので配列全体を渡してよい
    const { signal } = evaluate(lower, htf, config, i, htfPtr);
    if (signal && i + 1 < lower.length) {
      const fill = lower[i + 1].open;
      const riskWidth = Math.abs(fill - signal.stop);
      open = {
        ...signal,
        entry: fill,
        stop: signal.direction === "long" ? fill - riskWidth : fill + riskWidth,
        takeProfit: signal.direction === "long" ? fill + riskWidth * signal.rr : fill - riskWidth * signal.rr,
        barsHeld: 0,
        trailStop: signal.stop,
        riskWidth,
      };
    }
  }

  const metrics = calcMetrics(trades);
  metrics.avgRMultiple = rMultiples.length > 0 ? rMultiples.reduce((s, v) => s + v, 0) / rMultiples.length : 0;
  let acc = 0;
  const equityCurve = trades.map((t) => (acc += t.pnlJpy));
  return { trades, metrics, equityCurve, byKind: summarizeByKind(trades) };
}

const KIND_ORDER: Array<SignalKind | "unknown"> = ["cross", "pullback", "breakout", "mean-reversion", "unknown"];

/** トレードを種別ごとに集計する */
export function summarizeByKind(trades: Trade[]): KindMetrics[] {
  const map = new Map<SignalKind | "unknown", KindMetrics>();
  for (const t of trades) {
    const m = map.get(t.kind) ?? { kind: t.kind, trades: 0, wins: 0, pnlJpy: 0 };
    m.trades++;
    if (t.pnlJpy > 0) m.wins++;
    m.pnlJpy += t.pnlJpy;
    map.set(t.kind, m);
  }
  return [...map.values()].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

export interface WalkForwardWindow {
  trainStart: number;
  trainEnd: number;
  testStart: number;
  testEnd: number;
  metrics: BacktestMetrics;
  trades: number;
}

/**
 * ウォークフォワード検証: 期間を train/test にずらしながら検証し、
 * 過学習 (train だけ良い) を検出する。ここではパラメータ固定で
 * 期間ごとの安定性を見る簡易版。
 */
export function walkForward(
  lower: Candle[],
  htf: Candle[],
  config: StrategyConfig = {},
  opts: { windows?: number; testRatio?: number; htfIntervalMs?: number; maxHoldBars?: number; warmupBars?: number } = {},
): WalkForwardWindow[] {
  const windows = opts.windows ?? 4;
  const testRatio = opts.testRatio ?? 0.25;
  const htfIntervalMs = opts.htfIntervalMs ?? medianInterval(htf);
  const total = lower.length;
  const windowSize = Math.floor(total / windows);
  const results: WalkForwardWindow[] = [];
  for (let w = 0; w < windows; w++) {
    const trainStart = w * windowSize;
    const trainEnd = trainStart + Math.floor(windowSize * (1 - testRatio));
    const testStart = trainEnd;
    const testEnd = w === windows - 1 ? total : (w + 1) * windowSize;
    if (testEnd - testStart < 50) continue;
    // 先頭からの履歴を渡して指標 (上位足 EMA200 等) を暖機し、評価だけ test 区間に絞る。
    // 上位足は testEnd 時点までに開始した足まで (時刻で切る)
    const lowerSlice = lower.slice(0, testEnd);
    const htfEnd = htfIndexForTime(htf, lower[testEnd - 1].time, 0) + 1;
    const htfSlice = htf.slice(0, Math.max(1, htfEnd));
    const { metrics } = runBacktest(lowerSlice, htfSlice, config, {
      htfIntervalMs,
      evalStartBars: testStart,
      maxHoldBars: opts.maxHoldBars,
      warmupBars: opts.warmupBars,
    });
    results.push({ trainStart, trainEnd, testStart, testEnd, metrics, trades: metrics.trades });
  }
  return results;
}

export interface VariantDef {
  name: string;
  config: StrategyConfig;
}

export interface VariantResult {
  name: string;
  backtest: BacktestMetrics;
  byKind: KindMetrics[];
  wf: WalkForwardWindow[];
  /** WF の test 区間の損益合計 */
  wfPnl: number;
}

export interface CompareOptions {
  htfIntervalMs?: number;
  warmupBars?: number;
  maxHoldBars?: number;
  windows?: number;
}

/**
 * 複数案 (パラメータ・フィルター・種別の on/off) を比べる。
 * 全期間のバックテスト + ウォークフォワードを各案で実行する。
 * 全期間だけ良くて WF がばらつく案は過学習の疑い。
 */
export function compareVariants(
  lower: Candle[],
  htf: Candle[],
  variants: VariantDef[],
  opts: CompareOptions = {},
): VariantResult[] {
  return variants.map(({ name, config }) => {
    const { metrics: backtest, byKind } = runBacktest(lower, htf, config, {
      htfIntervalMs: opts.htfIntervalMs,
      warmupBars: opts.warmupBars,
      maxHoldBars: opts.maxHoldBars,
    });
    const wf = walkForward(lower, htf, config, {
      windows: opts.windows ?? 3,
      htfIntervalMs: opts.htfIntervalMs,
      warmupBars: opts.warmupBars,
      maxHoldBars: opts.maxHoldBars,
    });
    return { name, backtest, byKind, wf, wfPnl: wf.reduce((s, w) => s + w.metrics.totalPnlJpy, 0) };
  });
}
