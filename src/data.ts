// データ取得: Yahoo Finance (JPY=X)、CSV 読み込み、オフライン用サンプル生成。
// リサンプルや上下足の対応付けなど時間軸の処理もここに置く。
// 外部依存なし (組み込み fetch のみ)。

import { sma } from "./indicators.ts";
import type { Candle, RateBiasPoint } from "./types.ts";

export const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

interface YahooChartResponse {
  chart?: {
    result?: Array<{
      timestamp?: number[];
      meta?: {
        regularMarketPrice?: number;
        regularMarketTime?: number;
      };
      indicators?: {
        quote?: Array<{
          open?: (number | null)[];
          high?: (number | null)[];
          low?: (number | null)[];
          close?: (number | null)[];
          volume?: (number | null)[];
        }>;
      };
    }>;
    error?: unknown;
  };
}

export interface Quote {
  symbol: string;
  price: number;
  /** 価格の時刻 (Unix ms) */
  time: number;
}

/**
 * 現在値だけを軽く取得する。数秒ごとの表示用。
 * 6か月分の足を毎回取り直すより応答が速く、Yahoo への負荷も小さい。
 */
export async function fetchQuote(symbol = "JPY=X"): Promise<Quote> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=5m`;
  const res = await fetch(url, { headers: { "User-Agent": "fx-signal/1.0" } });
  if (!res.ok) throw new Error(`Yahoo Finance error: ${res.status} ${res.statusText}`);
  const json = (await res.json()) as YahooChartResponse;
  const result = json.chart?.result?.[0];
  const price = result?.meta?.regularMarketPrice;
  if (typeof price === "number" && !Number.isNaN(price)) {
    return { symbol, price, time: (result?.meta?.regularMarketTime ?? Date.now() / 1000) * 1000 };
  }
  // meta が無ければ直近の終値を代わりに使う
  const ts = result?.timestamp ?? [];
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  for (let i = closes.length - 1; i >= 0; i--) {
    const c = closes[i];
    if (c != null && ts[i] != null) return { symbol, price: c, time: ts[i] * 1000 };
  }
  throw new Error("Yahoo Finance: 価格が取れません");
}

/**
 * Yahoo Finance から USD/JPY (JPY=X) のローソク足を取得する。
 * 15分足は直近60日以内しか取れない (range "60d" が上限)。
 * 60日分 ≒ 4時間足350本超のため、上位足 EMA200 のウォームアップ (250本) はまかなえる。
 */
export async function fetchYahooCandles(
  symbol = "JPY=X",
  range = "1y",
  interval = "1d",
): Promise<Candle[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`;
  const res = await fetch(url, { headers: { "User-Agent": "fx-signal/1.0" } });
  if (!res.ok) throw new Error(`Yahoo Finance error: ${res.status} ${res.statusText}`);
  const json = (await res.json()) as YahooChartResponse;
  const result = json.chart?.result?.[0];
  const ts = result?.timestamp ?? [];
  const q = result?.indicators?.quote?.[0];
  if (!q) throw new Error("Yahoo Finance: quote が空です");
  const candles: Candle[] = [];
  for (let i = 0; i < ts.length; i++) {
    const open = q.open?.[i];
    const high = q.high?.[i];
    const low = q.low?.[i];
    const close = q.close?.[i];
    if (open == null || high == null || low == null || close == null) continue;
    candles.push({ time: ts[i] * 1000, open, high, low, close, volume: q.volume?.[i] ?? undefined });
  }
  return candles;
}

/** CSV (time,open,high,low,close[,volume]) を読み込む */
export async function loadCsvCandles(path: string): Promise<Candle[]> {
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(path, "utf-8");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const candles: Candle[] = [];
  for (const [idx, line] of lines.entries()) {
    if (idx === 0 && /time/i.test(line)) continue; // ヘッダー
    const [t, o, h, l, c, v] = line.split(",");
    const time = /^\d+$/.test(t.trim()) ? Number(t) : Date.parse(t);
    candles.push({
      time,
      open: Number(o),
      high: Number(h),
      low: Number(l),
      close: Number(c),
      volume: v !== undefined && v !== "" ? Number(v) : undefined,
    });
  }
  return candles.sort((a, b) => a.time - b.time);
}

// シード付き乱数 (mulberry32)。オフラインのデモ・テスト用に再現性を確保
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** サンプル足の生成 (トレンドとレンジを交互に含むランダムウォーク) */
export function generateSampleCandles(
  count = 600,
  seed = 42,
  startPrice = 150,
  stepMs = 60 * 60 * 1000, // 既定は1時間足。監視と同じ15分足にする場合は 15 * 60 * 1000 を渡す
): Candle[] {
  const rand = mulberry32(seed);
  const candles: Candle[] = [];
  let price = startPrice;
  let time = Date.UTC(2024, 0, 1, 0, 0, 0);
  for (let i = 0; i < count; i++) {
    // 150本ごとにトレンド/レンジを切り替え
    const phase = Math.floor(i / 150) % 2 === 0 ? 1 : 0;
    const drift = phase === 1 ? 0.03 : 0;
    const shock = (rand() - 0.5) * (phase === 1 ? 0.3 : 0.5);
    const open = price;
    const close = Math.max(50, open + drift + shock);
    const high = Math.max(open, close) + rand() * 0.15;
    const low = Math.min(open, close) - rand() * 0.15;
    candles.push({ time, open, high, low, close });
    price = close;
    time += stepMs;
  }
  return candles;
}

export interface ResampleOptions {
  /**
   * 区切りの基準時差 (ms)。既定は JST (+9h)。
   * 4時間足なら JST 0/4/8/12/16/20 時で区切られる。
   * UTC 基準にしたい場合は 0 を渡す。
   */
  timezoneOffsetMs?: number;
}

/**
 * リサンプル: 下位足から上位足を時刻で合成する。
 * 例: 15分足→4時間足は resampleByTime(m15, 4 * 3600_000)。
 *
 * 先頭バーからの本数束ねではなく時刻で区切るため、取得範囲を
 * ずらしても同じ期間の上位足は一致する。足の時刻は開始時刻。
 * データの無い区間 (土日の4時間足など) は飛ばされる。
 * 先頭・末尾の区間は足が揃わない場合がある (部分足)。
 */
export function resampleByTime(candles: Candle[], intervalMs: number, opts: ResampleOptions = {}): Candle[] {
  const tz = opts.timezoneOffsetMs ?? JST_OFFSET_MS;
  if (!(intervalMs > 0) || candles.length === 0) return [];
  const sorted = [...candles].sort((a, b) => a.time - b.time);
  const out: Candle[] = [];
  let key = 0;
  for (const c of sorted) {
    const k = Math.floor((c.time + tz) / intervalMs);
    const prev = out[out.length - 1];
    if (!prev || k !== key) {
      key = k;
      out.push({
        time: k * intervalMs - tz,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      });
    } else {
      prev.high = Math.max(prev.high, c.high);
      prev.low = Math.min(prev.low, c.low);
      prev.close = c.close;
      if (c.volume !== undefined) prev.volume = (prev.volume ?? 0) + c.volume;
    }
  }
  return out;
}

/** 足間隔の中央値 (ms)。土日の穴があっても代表値が取れる */
export function medianInterval(candles: Candle[]): number {
  if (candles.length < 2) return 0;
  const diffs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const d = candles[i].time - candles[i - 1].time;
    if (d > 0) diffs.push(d);
  }
  if (diffs.length === 0) return 0;
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)];
}

/**
 * 時刻 timeMs の時点で完成している最新の上位足インデックス。
 * startIndex 以降を単調に進める (バックテスト走査用)。
 * 上位足が空なら -1。
 */
export function htfIndexForTime(htf: Candle[], timeMs: number, intervalMs: number, startIndex = 0): number {
  if (htf.length === 0) return -1;
  let j = Math.max(0, Math.min(startIndex, htf.length - 1));
  while (j + 1 < htf.length && htf[j + 1].time + intervalMs <= timeMs) j++;
  return j;
}

/** 上位足の本数が EMA のウォームアップに足りているか */
export function isWarmedUp(htfBars: number, emaPeriod = 200, marginBars = 50): boolean {
  return htfBars >= emaPeriod + marginBars;
}

/**
 * 確定済みか。終端 + 猶予を過ぎた足だけ確定扱いにする。
 * 配信は数分遅れることがあり、確定した瞬間だと最後の数分が欠けたまま判定してしまうため。
 */
export function isBarClosed(barTime: number, intervalMs: number, nowMs: number, graceMs = 0): boolean {
  return barTime + intervalMs + graceMs <= nowMs;
}

/**
 * 経済指標イベントの読込。JSON (ISO日時文字列または {time, name} の配列)
 * または CSV (先頭列が日時) を受け付け、イベント時刻 ms の配列を返す。
 */
export async function loadEconomicEvents(path: string): Promise<number[]> {
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(path, "utf-8");
  const toMs = (v: string): number | null => {
    const t = v.trim().replace(/^"|"$/g, "");
    if (/^-?\d+$/.test(t)) return Number(t);
    const ms = Date.parse(t);
    return Number.isNaN(ms) ? null : ms;
  };
  if (path.toLowerCase().endsWith(".csv")) {
    const out: number[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const ms = toMs(line.split(",")[0] ?? "");
      if (ms !== null) out.push(ms); // ヘッダー等は読めないので飛ぶ
    }
    return out.sort((a, b) => a - b);
  }
  const json = JSON.parse(text) as Array<string | { time: string; name?: string }>;
  return json
    .map((e) => toMs(typeof e === "string" ? e : (e.time ?? "")))
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b);
}

const DAY_MS = 86400_000;

/**
 * 日ごとの金利方向の列を作る。各日の終値とその時点の移動平均で判定し、
 * 翌日開始から有効にする (当日の日足確定前に使うと先読みになるため)。
 * 移動平均が無い始めの period 日分は列に入らない。
 */
export function buildRateBiasSeries(dailyCandles: Candle[], period = 50): RateBiasPoint[] {
  if (dailyCandles.length < period) return [];
  const closes = dailyCandles.map((c) => c.close);
  const ma = sma(closes, period);
  const out: RateBiasPoint[] = [];
  for (let i = 0; i < dailyCandles.length; i++) {
    if (Number.isNaN(ma[i])) continue;
    out.push({ time: dailyCandles[i].time + DAY_MS, bias: closes[i] >= ma[i] ? "up" : "down" });
  }
  return out;
}

/** 時刻 timeMs に有効な金利方向。系列より前なら undefined */
export function rateBiasAt(series: RateBiasPoint[] | undefined, timeMs: number): "up" | "down" | undefined {
  if (!series || series.length === 0) return undefined;
  let lo = 0;
  let hi = series.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].time <= timeMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans < 0 ? undefined : series[ans].bias;
}
