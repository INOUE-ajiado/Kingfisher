import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants, createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError } from 'firebase-functions/v2/https';
import ffmpegStaticImport from 'ffmpeg-static';
import { db, TRANSCODE_JOBS } from './lib';

/**
 * ラッシュ用動画のサーバー側自動 HD MP4 (H.264 + AAC / faststart) 変換。
 *
 * - ⚠️ ffmpeg-static の Linux 静的バイナリは glibc 静的リンクのため、https:// URL を直接開くと
 *   getaddrinfo() / libnss_dns 経由で SIGSEGV (signal 11) クラッシュする。
 *   そのため Node.js の GCS SDK (createReadStream) で一度 /tmp へ安全にダウンロードしてから
 *   ローカルファイルとして FFmpeg へ渡す (16GiB インスタンスで最大 5GB 入力にも対応)。
 * - 出力は全ブラウザ互換の H.264 (yuv420p / Rec.709 / 最大1080p / 最大8Mbps / 2秒キーフレーム / faststart)
 * - 変換後の MP4 からタイムライン用サムネイル (最大14枚) も生成する
 * - 変換済み MP4 をトークンなし (封印済み) で保存後、元の巨大な生ファイルを削除する
 */

export interface TranscodeResult {
  path: string;
  name: string;
  thumbnails: string[];
  outputBytes: number;
}

const THUMB_COUNT = 14;
const THUMB_WIDTH = 120;
const THUMB_HEIGHT = 68;

/** 元のファイル名から安全なベース名と配信用 MP4 名を作る */
export function buildTranscodedFileNames(sourcePath: string, originalName?: string): {
  outputFileName: string;
  displayName: string;
} {
  const rawName = (originalName || path.basename(sourcePath)).trim() || 'rush_video.mov';
  const stripped = rawName.replace(/\.[^.]+$/, '') || 'rush_video';
  const safeBase = stripped.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80) || 'rush_video';
  const nonce = randomBytes(8).toString('hex');
  return {
    outputFileName: `${Date.now()}_${nonce}_${safeBase}_hd.mp4`,
    displayName: `${stripped}_HD.mp4`,
  };
}

/** FFmpeg の Duration 行 ("Duration: 00:12:34.56") から総秒数を抽出 */
export function parseDurationSeconds(stderrChunk: string): number | null {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderrChunk);
  if (!m) return null;
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

/** FFmpeg -progress pipe:1 出力から現在処理済み秒数を抽出 */
export function parseProgressSeconds(chunk: string): number | null {
  const usMatch = /out_time_us=(\d+)/.exec(chunk);
  if (usMatch) {
    const sec = Number(usMatch[1]) / 1_000_000;
    return Number.isFinite(sec) && sec >= 0 ? sec : null;
  }
  const msMatch = /out_time_ms=(\d+)/.exec(chunk);
  if (msMatch) {
    const sec = Number(msMatch[1]) / 1_000_000;
    return Number.isFinite(sec) && sec >= 0 ? sec : null;
  }
  return null;
}

async function writeJobProgress(
  jobId: string | null,
  patch: Record<string, unknown>
): Promise<void> {
  if (!jobId) return;
  await db
    .collection(TRANSCODE_JOBS)
    .doc(jobId)
    .set({ ...patch, updatedAt: Date.now() }, { merge: true })
    .catch((err) => console.warn('Failed to update transcode job status:', err));
}

function runFfmpegTranscode(params: {
  bin: string;
  inputPath: string;
  outputPath: string;
  onProgress: (pct: number) => void;
}): Promise<{ durationSec: number | null }> {
  return new Promise((resolve, reject) => {
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'info',
      '-i',
      params.inputPath,
      // ProRes のタイムコードトラック (tmcd) 等を除外し、映像1本＋音声(あれば1本)のみを採用
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-profile:v',
      'high',
      '-level',
      '4.1',
      '-crf',
      '22',
      '-maxrate',
      '8M',
      '-bufsize',
      '16M',
      '-vf',
      "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      '-pix_fmt',
      'yuv420p',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-g',
      '48',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ac',
      '2',
      '-ar',
      '48000',
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      params.outputPath,
    ];

    const proc = spawn(params.bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let durationSec: number | null = null;
    let lastPct = -1;
    const stderrTail: string[] = [];

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      if (durationSec === null) {
        const parsed = parseDurationSeconds(chunk);
        if (parsed !== null) durationSec = parsed;
      }
      stderrTail.push(chunk);
      if (stderrTail.length > 20) stderrTail.shift();
    });

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      const outSec = parseProgressSeconds(chunk);
      if (outSec !== null && durationSec && durationSec > 0) {
        const pct = Math.min(92, Math.max(10, 10 + Math.round((outSec / durationSec) * 82)));
        if (pct > lastPct) {
          lastPct = pct;
          params.onProgress(pct);
        }
      }
    });

    proc.on('error', (err) => reject(err));
    proc.on('close', (code, signal) => {
      if (code === 0) {
        resolve({ durationSec });
      } else {
        const detail = stderrTail.join('').slice(-600).trim();
        const sigPart = signal ? ` (signal ${signal})` : '';
        reject(new Error(`FFmpeg exited with code ${code}${sigPart}: ${detail}`));
      }
    });
  });
}

/** 変換済みローカル MP4 から等間隔のサムネイル (JPEG data URL) を最大 14 枚抽出する */
async function extractThumbnailsFromMp4(
  bin: string,
  mp4Path: string,
  durationSec: number | null,
  workDir: string
): Promise<string[]> {
  const safeDuration = durationSec && durationSec > 0 ? durationSec : 14;
  const interval = Math.max(0.2, safeDuration / THUMB_COUNT);
  const pattern = path.join(workDir, 'thumb_%02d.jpg');

  await new Promise<void>((resolve) => {
    const inputFlags = safeDuration >= 30 ? ['-skip_frame', 'nokey', '-i', mp4Path] : ['-i', mp4Path];
    const proc = spawn(
      bin,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        ...inputFlags,
        '-vf',
        `fps=1/${interval.toFixed(4)},scale=${THUMB_WIDTH}:${THUMB_HEIGHT}:force_original_aspect_ratio=increase,crop=${THUMB_WIDTH}:${THUMB_HEIGHT}`,
        '-frames:v',
        String(THUMB_COUNT),
        '-q:v',
        '8',
        pattern,
      ],
      { stdio: 'ignore' }
    );
    proc.on('error', () => resolve());
    proc.on('close', () => resolve());
  });

  try {
    const files = (await fs.readdir(workDir))
      .filter((f) => /^thumb_\d+\.jpg$/.test(f))
      .sort()
      .slice(0, THUMB_COUNT);
    const dataUrls: string[] = [];
    for (const f of files) {
      const buf = await fs.readFile(path.join(workDir, f));
      dataUrls.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
    }
    return dataUrls;
  } catch {
    return [];
  }
}

/**
 * ffmpeg-static は CommonJS で文字列を直接 module.exports する。
 * CJS / ESM どちらの読み込み形態でも確実に実行パスを取り出せるよう防御的に解決する。
 */
export function resolveFfmpegBinaryPath(): string | null {
  const raw: unknown = ffmpegStaticImport;
  if (typeof raw === 'string' && raw.trim()) return raw;
  if (raw && typeof raw === 'object' && 'default' in raw) {
    const def = (raw as { default?: unknown }).default;
    if (typeof def === 'string' && def.trim()) return def;
  }
  const envBin = process.env.FFMPEG_BIN?.trim();
  if (envBin) return envBin;
  return null;
}

export async function transcodeRushVideoFile(params: {
  roomId: string;
  sourcePath: string;
  originalName?: string;
  jobId: string | null;
}): Promise<TranscodeResult> {
  const ffmpegBin = resolveFfmpegBinaryPath();
  if (!ffmpegBin) {
    console.error('transcodeRushVideo: FFmpeg binary path could not be resolved', {
      importedType: typeof ffmpegStaticImport,
      platform: process.platform,
      arch: process.arch,
    });
    throw new HttpsError('internal', 'サーバー側の FFmpeg パスを解決できませんでした');
  }
  try {
    await fs.access(ffmpegBin, fsConstants.X_OK);
  } catch (err) {
    console.error('transcodeRushVideo: FFmpeg binary is not executable', {
      ffmpegBin,
      platform: process.platform,
      arch: process.arch,
      err,
    });
    throw new HttpsError('internal', `サーバー側の FFmpeg を実行できません (${path.basename(ffmpegBin)})`);
  }
  const { roomId, sourcePath, originalName, jobId } = params;
  if (!sourcePath.startsWith(`rushVideos/${roomId}/`)) {
    throw new HttpsError('invalid-argument', '対象動画のパスが不正です');
  }

  const bucket = getStorage().bucket();
  const sourceFile = bucket.file(sourcePath);
  const [exists] = await sourceFile.exists();
  if (!exists) {
    throw new HttpsError('not-found', '変換元の動画ファイルが見つかりません');
  }

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rush_tc_'));
  const extMatch = /\.([a-zA-Z0-9]{1,8})$/.exec(originalName || sourcePath);
  const safeExt = extMatch ? `.${extMatch[1].toLowerCase()}` : '.mov';
  const localIn = path.join(workDir, `input${safeExt}`);
  const localOut = path.join(workDir, 'output_hd.mp4');
  const startedAt = Date.now();
  let lastReportAt = 0;

  try {
    const [sourceMeta] = await sourceFile.getMetadata();
    const sourceBytes = Number(sourceMeta.size || 0);
    const sourceMB = Math.round((sourceBytes / (1024 * 1024)) * 10) / 10;
    console.log('transcodeRushVideo start:', { roomId, sourcePath, originalName, jobId, sourceMB });

    await writeJobProgress(jobId, {
      roomId,
      status: 'preparing',
      stage: '変換元ファイルをサーバーへ読み込み中...',
      progress: 1,
      createdAt: Date.now(),
    });

    let downloadedBytes = 0;
    let lastDlReportAt = 0;
    const readStream = sourceFile.createReadStream();
    readStream.on('data', (chunk: Buffer) => {
      downloadedBytes += chunk.length;
      if (sourceBytes > 0) {
        const now = Date.now();
        if (now - lastDlReportAt >= 1500) {
          lastDlReportAt = now;
          const dlPct = Math.min(100, Math.round((downloadedBytes / sourceBytes) * 100));
          const mappedPct = Math.min(9, Math.max(1, Math.round((dlPct / 100) * 9)));
          void writeJobProgress(jobId, {
            status: 'preparing',
            stage: `変換元ファイルをサーバーへ読み込み中... (${dlPct}%)`,
            progress: mappedPct,
          });
        }
      }
    });
    await pipeline(readStream, createWriteStream(localIn));
    console.log('transcodeRushVideo downloaded:', {
      roomId,
      jobId,
      sourceMB,
      elapsedSec: Math.round((Date.now() - startedAt) / 1000),
    });

    await writeJobProgress(jobId, {
      status: 'transcoding',
      stage: 'HD MP4 (H.264) へ変換中...',
      progress: 10,
    });

    const { durationSec } = await runFfmpegTranscode({
      bin: ffmpegBin,
      inputPath: localIn,
      outputPath: localOut,
      onProgress: (pct) => {
        const now = Date.now();
        if (now - lastReportAt >= 2000 || pct >= 92) {
          lastReportAt = now;
          void writeJobProgress(jobId, {
            status: 'transcoding',
            stage: `HD MP4 (H.264) へ変換中... (${pct}%)`,
            progress: pct,
          });
        }
      },
    });

    // 変換完了後すぐに入力ファイルを削除し、/tmp メモリを解放する
    await fs.rm(localIn, { force: true }).catch(() => undefined);

    const stat = await fs.stat(localOut);
    if (stat.size <= 0) {
      throw new HttpsError('internal', '変換後の動画ファイルが空でした');
    }
    console.log('transcodeRushVideo encoded:', {
      roomId,
      jobId,
      durationSec,
      outputMB: Math.round((stat.size / (1024 * 1024)) * 10) / 10,
      elapsedSec: Math.round((Date.now() - startedAt) / 1000),
    });

    await writeJobProgress(jobId, {
      status: 'uploading',
      stage: 'サムネイル生成とクラウド保存中...',
      progress: 94,
    });

    const thumbnails = await extractThumbnailsFromMp4(ffmpegBin, localOut, durationSec, workDir);
    const { outputFileName, displayName } = buildTranscodedFileNames(sourcePath, originalName);
    const outputPath = `rushVideos/${roomId}/${outputFileName}`;

    await bucket.upload(localOut, {
      destination: outputPath,
      metadata: {
        contentType: 'video/mp4',
        cacheControl: 'private, max-age=3600',
      },
    });
    const uploadedFile = bucket.file(outputPath);
    const [uploadedMeta] = await uploadedFile.getMetadata();
    if (uploadedMeta.metadata?.firebaseStorageDownloadTokens) {
      await uploadedFile.setMetadata({
        cacheControl: 'private, max-age=3600',
        metadata: { firebaseStorageDownloadTokens: null },
      });
    }

    // 変換済みファイルが安全に保存できたので、元の巨大な .mov 等を削除する
    await sourceFile.delete().catch((err) => {
      console.warn('Failed to delete original source video after transcode:', sourcePath, err);
    });

    await writeJobProgress(jobId, {
      status: 'done',
      stage: '変換完了',
      progress: 100,
      outputPath,
      outputName: displayName,
    });

    return {
      path: outputPath,
      name: displayName,
      thumbnails,
      outputBytes: stat.size,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('transcodeRushVideo failed:', { roomId, sourcePath, jobId, message, err });
    await writeJobProgress(jobId, {
      status: 'error',
      stage: '変換に失敗しました',
      error: message,
    });
    if (err instanceof HttpsError) throw err;
    throw new HttpsError('internal', `動画の自動変換に失敗しました: ${message}`);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
