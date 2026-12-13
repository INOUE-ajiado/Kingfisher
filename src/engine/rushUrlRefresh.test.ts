import { describe, it, expect } from 'vitest';
import {
  computeRetryDelayMs,
  computeUrlRefreshSchedule,
  MIN_REFRESH_DELAY_MS,
  URL_FORCE_SWAP_MARGIN_MS,
  URL_PREFETCH_MAX_MARGIN_MS,
  URL_PREFETCH_MIN_MARGIN_MS,
} from './rushUrlRefresh';

describe('署名付き URL 更新スケジュール', () => {
  const now = 1_000_000;
  const expiresAt = now + 30 * 60 * 1000;

  it('random=0 のときは期限 4 分前、random=1 のときは期限 7 分前に先行取得する', () => {
    const sMin = computeUrlRefreshSchedule(expiresAt, now, () => 0);
    expect(sMin.prefetchDelayMs).toBe(30 * 60 * 1000 - URL_PREFETCH_MIN_MARGIN_MS);
    expect(sMin.forceSwapDelayMs).toBe(30 * 60 * 1000 - URL_FORCE_SWAP_MARGIN_MS);

    const sMax = computeUrlRefreshSchedule(expiresAt, now, () => 1);
    expect(sMax.prefetchDelayMs).toBe(30 * 60 * 1000 - URL_PREFETCH_MAX_MARGIN_MS);
    expect(sMax.forceSwapDelayMs).toBe(30 * 60 * 1000 - URL_FORCE_SWAP_MARGIN_MS);
  });

  it('残り時間が短い場合でも最小待ち時間 (5秒) を下回らない', () => {
    const s = computeUrlRefreshSchedule(now + 1000, now, () => 0.5);
    expect(s.prefetchDelayMs).toBe(MIN_REFRESH_DELAY_MS);
    expect(s.forceSwapDelayMs).toBe(MIN_REFRESH_DELAY_MS);
  });

  it('リトライ待ち時間は指数バックオフで増え 60 秒で頭打ちになる', () => {
    expect(computeRetryDelayMs(0)).toBe(10_000);
    expect(computeRetryDelayMs(1)).toBe(20_000);
    expect(computeRetryDelayMs(2)).toBe(40_000);
    expect(computeRetryDelayMs(3)).toBe(60_000);
    expect(computeRetryDelayMs(10)).toBe(60_000);
  });
});
