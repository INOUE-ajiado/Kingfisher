/**
 * ラッシュ動画の署名付き URL の更新タイミング計算。
 *
 * - 全視聴者が同時刻に Cloud Functions へ集中しないよう、期限の 4〜7 分前の間でランダムに先行取得する。
 * - 再生中にいきなり <video src> を差し替えると映像が止まるため、先行取得した URL は一時停止した瞬間に適用し、
 *   ずっと再生し続けた場合のみ期限 60 秒前の最終デッドラインで差し替える。
 */

/** 先行取得の最小余裕 (期限の 4 分前) */
export const URL_PREFETCH_MIN_MARGIN_MS = 4 * 60 * 1000;
/** 先行取得の最大余裕 (期限の 7 分前) */
export const URL_PREFETCH_MAX_MARGIN_MS = 7 * 60 * 1000;
/** 再生中でも強制差し替えする最終余裕 (期限の 60 秒前) */
export const URL_FORCE_SWAP_MARGIN_MS = 60 * 1000;
/** 最小タイマー待ち時間 */
export const MIN_REFRESH_DELAY_MS = 5 * 1000;
/** リトライの初期待ち時間 */
export const INITIAL_RETRY_DELAY_MS = 10 * 1000;
/** リトライの最大待ち時間 */
export const MAX_RETRY_DELAY_MS = 60 * 1000;

export interface UrlRefreshSchedule {
  /** 新しい署名付き URL をサーバーから先行取得するまでの待ち時間 (ms) */
  prefetchDelayMs: number;
  /** 再生中でも強制的に <video src> を差し替えるまでの待ち時間 (ms) */
  forceSwapDelayMs: number;
}

export function computeUrlRefreshSchedule(
  expiresAt: number,
  now: number,
  random: () => number = Math.random
): UrlRefreshSchedule {
  const r = Math.min(1, Math.max(0, random()));
  const margin =
    URL_PREFETCH_MIN_MARGIN_MS + r * (URL_PREFETCH_MAX_MARGIN_MS - URL_PREFETCH_MIN_MARGIN_MS);
  const prefetchDelayMs = Math.max(MIN_REFRESH_DELAY_MS, Math.round(expiresAt - now - margin));
  const forceSwapDelayMs = Math.max(MIN_REFRESH_DELAY_MS, Math.round(expiresAt - now - URL_FORCE_SWAP_MARGIN_MS));
  return { prefetchDelayMs, forceSwapDelayMs };
}

/** 失敗回数に応じた指数バックオフ待ち時間 (10s -> 20s -> 40s -> 60s) */
export function computeRetryDelayMs(attempt: number): number {
  const exp = Math.max(0, Math.floor(attempt));
  return Math.min(MAX_RETRY_DELAY_MS, INITIAL_RETRY_DELAY_MS * 2 ** exp);
}
