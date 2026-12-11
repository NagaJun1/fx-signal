// ライブ監視用: 保有管理と通知の重複抑制。
// evaluate() は1本ごとの純粋判定なので、条件が数本続くと毎回シグナルになる。
// SignalMonitor が保有状態と通知履歴を持ち、同じシグナルの連呼を抑える。
// 状態は時刻基準で管理するため、取得ウィンドウがずれてもずれない。

import { htfIndexForTime, medianInterval } from "./data.ts";
import { evaluate } from "./strategy.ts";
import type {
  Candle,
  Direction,
  FilterResult,
  Regime,
  Signal,
  SignalCandidate,
  StrategyConfig,
} from "./types.ts";

export interface MonitorOptions {
  /** 同方向の再通知を抑える本数。既定 5 */
  cooldownBars?: number;
  /** 保有状態のタイムアウト (本数)。既定 48 */
  maxHoldBars?: number;
  /** 下位足の間隔 (ms)。省略時は下位足の中央値から推定 */
  lowerIntervalMs?: number;
}

export interface SuppressedSignal {
  candidate: SignalCandidate;
  reason: string;
}

export interface MonitorUpdate {
  candidate: SignalCandidate | null;
  signal: Signal | null;
  suppressed: SuppressedSignal | null;
  filter: FilterResult | null;
  regime: Regime;
  holding: boolean;
}

/** 判定器。テストでは差し替え可 */
export type Evaluator = typeof evaluate;

export interface OpenPosition {
  direction: Direction;
  stop: number;
  takeProfit: number;
  entryTime: number;
}

export class SignalMonitor {
  private strategy: StrategyConfig;
  private cooldown: number;
  private maxHold: number;
  private intervalOpt: number | undefined;
  private evaluator: Evaluator;
  private open: OpenPosition | null = null;
  private lastEmit: Partial<Record<Direction, number>> = {};

  constructor(strategy: StrategyConfig = {}, opts: MonitorOptions = {}, evaluator: Evaluator = evaluate) {
    this.strategy = strategy;
    this.cooldown = opts.cooldownBars ?? 5;
    this.maxHold = opts.maxHoldBars ?? 48;
    this.intervalOpt = opts.lowerIntervalMs;
    this.evaluator = evaluator;
  }

  reset(): void {
    this.open = null;
    this.lastEmit = {};
  }

  get holding(): boolean {
    return this.open !== null;
  }

  get position(): OpenPosition | null {
    return this.open ? { ...this.open } : null;
  }

  /**
   * 下位足 index 本までで判定し、通知すべきシグナルだけ返す。
   * ライブ監視では新しい確定足ごとに末尾で呼ぶ。
   * htfIndex には確定済み上位足の位置 (htfIndexForTime の結果) を渡す。
   * 省略時は末尾 = 形成中の足を含むので、監視と再現検証で食い違う。
   */
  update(
    lower: Candle[],
    htf: Candle[],
    index = lower.length - 1,
    htfIndex: number = htf.length - 1,
  ): MonitorUpdate {
    const bar = lower[index];
    const interval = this.intervalOpt ?? medianInterval(lower);
    // from からの経過本数 (間隔不明時は同時刻=0、それ以外=無限大)
    const elapsedBars = (from: number): number => {
      if (!(interval > 0)) return bar.time === from ? 0 : Number.POSITIVE_INFINITY;
      return (bar.time - from) / interval;
    };

    // 保有管理: 損切り・利確・タイムアウトで手仕舞い扱い
    if (this.open) {
      const o = this.open;
      const stopped = o.direction === "long" ? bar.low <= o.stop : bar.high >= o.stop;
      const taken = o.direction === "long" ? bar.high >= o.takeProfit : bar.low <= o.takeProfit;
      if (stopped || taken || elapsedBars(o.entryTime) >= this.maxHold) this.open = null;
    }

    const r = this.evaluator(lower, htf, this.strategy, index, htfIndex);
    const holding = (): boolean => this.open !== null;
    if (!r.signal) {
      return { candidate: r.candidate, signal: null, suppressed: null, filter: r.filter, regime: r.regime, holding: holding() };
    }
    const s = r.signal;

    // 保有中と同じ方向は通知しない
    if (this.open && this.open.direction === s.direction) {
      return {
        candidate: r.candidate,
        signal: null,
        filter: r.filter,
        regime: r.regime,
        holding: true,
        suppressed: { candidate: s, reason: `保有中(${s.direction})` },
      };
    }
    // 同方向の前回通知からクールダウン中なら通知しない (方向ごとに管理)
    const last = this.lastEmit[s.direction];
    if (last !== undefined) {
      const bars = elapsedBars(last);
      if (bars < this.cooldown) {
        return {
          candidate: r.candidate,
          signal: null,
          filter: r.filter,
          regime: r.regime,
          holding: holding(),
          suppressed: { candidate: s, reason: `クールダウン中(前回から${Math.max(0, bars).toFixed(0)}本)` },
        };
      }
    }

    // 逆方向は乗り換えとして通知し、保有を置き換える
    this.open = { direction: s.direction, stop: s.stop, takeProfit: s.takeProfit, entryTime: bar.time };
    this.lastEmit[s.direction] = bar.time;
    return { candidate: r.candidate, signal: s, suppressed: null, filter: r.filter, regime: r.regime, holding: true };
  }
}

export interface ScanOptions {
  fromIndex?: number;
  /** ここまで (含まない)。省略時は末尾まで */
  toIndexExclusive?: number;
  /** 上位足の間隔 (ms)。省略時は中央値から推定 */
  htfIntervalMs?: number;
}

export interface ScanResult {
  emitted: Signal[];
  suppressed: SuppressedSignal[];
}

/** 過去範囲を1本ずつ進めて監視を再現する (検証用) */
export function scanHistory(
  monitor: SignalMonitor,
  lower: Candle[],
  htf: Candle[],
  opts: ScanOptions = {},
): ScanResult {
  const from = Math.max(0, Math.min(opts.fromIndex ?? 0, lower.length));
  const to = Math.max(from, Math.min(opts.toIndexExclusive ?? lower.length, lower.length));
  const interval = opts.htfIntervalMs ?? medianInterval(htf);
  const lowerGap = medianInterval(lower);
  const emitted: Signal[] = [];
  const suppressed: SuppressedSignal[] = [];
  let ptr = 0;
  for (let i = from; i < to; i++) {
    const barEnd = i + 1 < lower.length ? lower[i + 1].time : lower[i].time + lowerGap;
    ptr = htfIndexForTime(htf, barEnd, interval, ptr);
    const r = monitor.update(lower, htf, i, ptr);
    if (r.signal) emitted.push(r.signal);
    if (r.suppressed) suppressed.push(r.suppressed);
  }
  return { emitted, suppressed };
}
