import { describe, it, expect } from 'vitest';
import {
  describeVideoMediaError,
  formatBytes,
  isRushVideoFile,
  MAX_RUSH_VIDEO_BYTES,
  pickDroppedRushVideoFile,
  validateRushVideoFile,
} from './rushVideoDiagnostics';

describe('ラッシュ動画ファイルの事前チェック', () => {
  it('適正な HD MP4 ファイルではエラーも警告も出ず自動変換も不要', () => {
    const res = validateRushVideoFile(
      { name: 'ep01_rush.mp4', size: 200 * 1024 * 1024, type: 'video/mp4' },
      { width: 1920, height: 1080, duration: 240, playable: true }
    );
    expect(res.blockingError).toBeNull();
    expect(res.warnings).toHaveLength(0);
    expect(res.recommendTranscode).toBe(false);
    expect(res.transcodeReason).toBeNull();
    expect(res.estimatedBitrateBps).toBeCloseTo((200 * 1024 * 1024 * 8) / 240);
  });

  it('5GB ちょうどは許可され、5GB 超のファイルはブロックエラーを返す', () => {
    const ok = validateRushVideoFile({ name: 'five_gb.mov', size: MAX_RUSH_VIDEO_BYTES });
    expect(ok.blockingError).toBeNull();
    expect(ok.recommendTranscode).toBe(true);

    const ng = validateRushVideoFile({ name: 'huge.mov', size: MAX_RUSH_VIDEO_BYTES + 1 });
    expect(ng.blockingError).toContain('5GB');
  });

  it('ProRes 等の再生不可 .mov や 20Mbps 超では警告と自動変換推奨を返し、再生可能な H.264 .mov (15.5Mbps) は自動変換不要にする', () => {
    const prores = validateRushVideoFile(
      { name: 'prores.mov', size: 500 * 1024 * 1024 },
      { width: 0, height: 0, duration: 60, playable: false }
    );
    expect(prores.blockingError).toBeNull();
    expect(prores.warnings.length).toBe(3);
    expect(prores.recommendTranscode).toBe(true);
    expect(prores.transcodeReason).toContain('.mov');

    // 3.03GB / 28分 (約15.5Mbps) のブラウザ再生可能な H.264 .mov
    const h264Mov = validateRushVideoFile(
      { name: 'ZH03_ALL_261222.mov', size: Math.round(3.03 * 1024 ** 3) },
      { width: 1920, height: 1080, duration: 28 * 60, playable: true }
    );
    expect(h264Mov.blockingError).toBeNull();
    expect(h264Mov.recommendTranscode).toBe(false);
    expect(h264Mov.warnings.length).toBe(1);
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

  it('D&D されたファイル一覧から大文字 .MOV を含む映像ファイルを検出する', () => {
    expect(isRushVideoFile({ name: 'CUT001.MOV', type: '' })).toBe(true);
    expect(isRushVideoFile({ name: 'notes.txt', type: 'text/plain' })).toBe(false);

    const picked = pickDroppedRushVideoFile([
      { name: 'memo.txt', type: 'text/plain' },
      { name: 'EP01_RUSH.MOV', type: '' },
      { name: 'backup.mp4', type: 'video/mp4' },
    ]);
    expect(picked?.name).toBe('EP01_RUSH.MOV');
    expect(pickDroppedRushVideoFile([{ name: 'image.tga', type: '' }])).toBeNull();
  });
});
