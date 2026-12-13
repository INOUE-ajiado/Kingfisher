import { describe, it, expect } from 'vitest';
import {
  describeVideoMediaError,
  formatBytes,
  MAX_RUSH_VIDEO_BYTES,
  validateRushVideoFile,
} from './rushVideoDiagnostics';

describe('ラッシュ動画ファイルの事前チェック', () => {
  it('適正な HD MP4 ファイルではエラーも警告も出ない', () => {
    const res = validateRushVideoFile(
      { name: 'ep01_rush.mp4', size: 200 * 1024 * 1024, type: 'video/mp4' },
      { width: 1920, height: 1080, duration: 240, playable: true }
    );
    expect(res.blockingError).toBeNull();
    expect(res.warnings).toHaveLength(0);
    expect(res.estimatedBitrateBps).toBeCloseTo((200 * 1024 * 1024 * 8) / 240);
  });

  it('2GB 以上のファイルはブロックエラーを返す', () => {
    const res = validateRushVideoFile({ name: 'huge.mp4', size: MAX_RUSH_VIDEO_BYTES });
    expect(res.blockingError).toContain('2GB');
  });

  it('.mov 形式や再生不可・高ビットレートでは警告を返す', () => {
    const res = validateRushVideoFile(
      { name: 'prores.mov', size: 500 * 1024 * 1024 },
      { width: 0, height: 0, duration: 60, playable: false }
    );
    expect(res.blockingError).toBeNull();
    expect(res.warnings.length).toBe(3);
  });

  it('MediaError コードを適切なメッセージと復旧可否へ変換する', () => {
    expect(describeVideoMediaError(2).recoverable).toBe(true);
    expect(describeVideoMediaError(3).recoverable).toBe(false);
    expect(describeVideoMediaError(4).recoverable).toBe(true);
  });

  it('バイト数を読みやすく整形する', () => {
    expect(formatBytes(1024 * 1024 * 12.5)).toBe('12.5 MB');
    expect(formatBytes(2 * 1024 ** 3)).toBe('2.00 GB');
  });
});
