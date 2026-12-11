// fx-signal 共通型定義
// README「シグナル検知ロジック」4層構造の入出力。

export interface Candle {
  /** 約定時刻 (Unix ms) */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export type Direction = "long" | "short";
export type Bias = "bull" | "bear" | "flat";

/** 第1層: 環境認識の結果 */
export interface Regime {
  /** 上位足 EMA200 に対する方向バイアス */
  bias: Bias;
  /** ADX >= trendThreshold のとき true */
  isTrend: boolean;
  /** ADX <= rangeThreshold のとき true */
  isRange: boolean;
  adx: number;
  atr: number;
  closeHtf: number;
  ema200Htf: number;
}

/** エントリーの種別。損益の切り分けと on/off に使う */
export type SignalKind = "cross" | "pullback" | "breakout" | "mean-reversion";

/** ある時点から有効な金利方向。バックテストでは日ごとに判定した列を渡す */
export interface RateBiasPoint {
  /** この時刻以降に有効 (日足確定の翌日開始を入れる) */
  time: number;
  bias: "up" | "down";
}

/** 第2層: エントリー候補 (フィルター前) */
export interface SignalCandidate {
  time: number;
  direction: Direction;
  entry: number;
  reasons: string[];
  kind?: SignalKind;
}

/** 第3層: フィルター判定結果 */
export interface FilterResult {
  pass: boolean;
  blockedBy: string[];
  warnings: string[];
}

/** 第4層まで通過した確定シグナル */
export interface Signal extends SignalCandidate {
  stop: number;
  takeProfit: number;
  /** 推奨ロット (通貨量)。資金・リスク率から逆算 */
  lot: number;
  regime: Regime;
  rr: number;
}

export interface RegimeConfig {
  emaPeriod?: number;
  adxPeriod?: number;
  atrPeriod?: number;
  /** この値を上回ったらトレンド (既定 25) */
  trendThreshold?: number;
  /** この値を下回ったらレンジ (既定 20) */
  rangeThreshold?: number;
}

export interface EntryConfig {
  emaFast?: number;
  emaSlow?: number;
  rsiPeriod?: number;
  /** 押し目買いの RSI 下限・上限 (既定 40/50) */
  pullbackRsiLow?: number;
  pullbackRsiHigh?: number;
  /** ドンチャンチャネルの期間 (既定 20) */
  donchianPeriod?: number;
  /** ボリンジャーバンドの期間・σ倍率 (既定 20/2) */
  bollingerPeriod?: number;
  bollingerStd?: number;
  /** 逆張りの RSI 閾値 (既定 30/70) */
  oversoldRsi?: number;
  overboughtRsi?: number;
  /** 使わない種別。検証で負けている種別を外すときに指定 */
  disabledKinds?: SignalKind[];
}

export interface FilterConfig {
  /**
   * 時刻系フィルター (早朝・仲値・経済指標) の判定基準はすべて
   * 足の終端 = 約定相当時刻。開始時刻基準だと1本ずれるため。
   */
  /** スプレッドが広がる早朝 (JST) を除外する。既定 true */
  excludeEarlyMorning?: boolean;
  /** 除外する早朝帯 (JST, 時)。足の終端がこの時間帯なら止める。既定 [5, 6] */
  earlyMorningHoursJst?: number[];
  /** 仲値 (9:55 JST) 前後の分を除外。既定 10 (0 で無効) */
  fixingBlackoutMinutes?: number;
  /** 経済指標ブラックアウト: イベント時刻 ms の配列。loadEconomicEvents でファイルから読める */
  economicEvents?: number[];
  /** イベント前後に止める時間。既定 12 */
  eventBlackoutHours?: number;
  /** ATR が過去平均の何倍で急変動とみなすか。既定 2.0 (0 で無効) */
  atrSpikeMultiple?: number;
  atrSpikeLookback?: number;
  /** 心理的節目 (円)。近傍では警告を出す。既定 [160] */
  psychologicalLevels?: number[];
  psychologicalTolerance?: number;
  /**
   * 米10年債利回り等の方向。単発判定用。指定時は逆向きシグナルを止める。
   * 期間検証では rateBiasSeries を使うこと (今日の向きを全期間に当てはめると未来情報になる)。
   */
  rateBias?: "up" | "down";
  /** 日ごとに判定した金利方向の列。buildRateBiasSeries で作る。系列に無い期間は rateBias に従う */
  rateBiasSeries?: RateBiasPoint[];
}

export interface RiskConfig {
  /** 損切り = ATR × 何倍か (既定 1.5) */
  atrStopMultiple?: number;
  /** 利確 = 損切り幅 × 何倍か (既定 1.5) */
  riskReward?: number;
  /** トレーリングストップを使うか (既定 false) */
  trailingStop?: boolean;
  trailingAtrMultiple?: number;
  /** 口座資金 (円)。既定 1_000_000 */
  equityJpy?: number;
  /** 1 回の許容損失率。既定 0.01 (1%) */
  riskPct?: number;
  /** 1 ロットあたり 1銭動いたときの損益 (円)。1000通貨なら 10円 */
  jpyPerPipPerLot?: number;
}

export interface BacktestConfig {
  /** スプレッド (銭→円: 2.0 = 0.02円)。既定 0.02 */
  spreadJpy?: number;
  /** スリッページ (円)。既定 0.005 */
  slippageJpy?: number;
}

export interface StrategyConfig {
  regime?: RegimeConfig;
  entry?: EntryConfig;
  filter?: FilterConfig;
  risk?: RiskConfig;
  backtest?: BacktestConfig;
}
