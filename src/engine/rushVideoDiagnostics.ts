/**
 * ラッシュ動画の事前チェックと再生エラー診断。
 *
 * - storage.rules の 5GB 制限をアップロード前に検知する
 * - .mov / ProRes / HEVC / 高ビットレート等を検出し、サーバー自動 HD MP4 変換の対象を判定する
 * - <video> の MediaError を分かりやすい日本語メッセージへ変換する
 */

/** storage.rules と同じ上限 (5GB まで) */
export const MAX_RUSH_VIDEO_BYTES = 5 * 1024 * 1024 * 1024;
/** 社外回線などでバッファリングが起きやすくなるビットレート目安 (20 Mbps) */
export const HIGH_BITRATE_WARN_BPS = 20_000_000;

export interface RushVideoProbeMetadata {
  width?: number;
  height?: number;
  duration?: number;
  /** ブラウザでメタデータ読み込み＋映像トラック検出が成功したか */
  playable?: boolean;
}

export interface RushVideoCheckResult {
  /** アップロードを止めるべき致命的な問題 */
  blockingError: string | null;
  /** アップロード自体は可能だが注意が必要な警告 */
  warnings: string[];
  /** 推定ビットレート (bps)。duration 不明なら null */
  estimatedBitrateBps: number | null;
  /** サーバー側で配信用 HD MP4 (H.264) へ自動変換することを推奨するか */
  recommendTranscode: boolean;
  /** 自動変換を推奨する理由 (不要なら null) */
  transcodeReason: string | null;
}

const RISKY_CONTAINERS = new Set(['mov', 'mkv', 'avi', 'mxf', 'wmv', 'flv']);
const SUPPORTED_VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'webm', 'm4v', 'mkv', 'avi', 'mxf', 'wmv', 'flv']);

/** ファイル名または MIME タイプからラッシュ対応の映像ファイルか判定する */
export function isRushVideoFile(file: { name: string; type?: string }): boolean {
  if (file.type && file.type.toLowerCase().startsWith('video/')) return true;
  const ext = file.name.toLowerCase().split('.').pop() || '';
  return SUPPORTED_VIDEO_EXTENSIONS.has(ext);
}

/** ドロップされたファイル群から最初に見つかった映像ファイルを返す */
export function pickDroppedRushVideoFile<T extends { name: string; type?: string }>(
  files: ArrayLike<T> | Iterable<T> | null | undefined
): T | null {
  if (!files) return null;
  for (const f of Array.from(files)) {
    if (isRushVideoFile(f)) return f;
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${Math.round(bytes)} B`;
}

export function validateRushVideoFile(
  file: { name: string; size: number; type?: string },
  metadata?: RushVideoProbeMetadata
): RushVideoCheckResult {
  const warnings: string[] = [];
  const transcodeReasons: string[] = [];
  let blockingError: string | null = null;

  if (file.size > MAX_RUSH_VIDEO_BYTES) {
    blockingError = `ファイルサイズが 5GB の上限を超えています（現在 ${formatBytes(file.size)}）。5GB 以下にしてアップロードしてください。`;
  }

  const ext = file.name.toLowerCase().split('.').pop() || '';
  const isRiskyContainer = RISKY_CONTAINERS.has(ext);
  const browserPlayable = metadata?.playable === true && (metadata.width ?? 0) > 0 && (metadata.height ?? 0) > 0;

  if (isRiskyContainer) {
    if (browserPlayable) {
      // H.264 の .mov などブラウザで直接再生できる場合は自動変換を強制オンにしない
      warnings.push(
        `.${ext} 形式ですが、このブラウザで直接再生できる形式（H.264 等）です。そのまま高速アップロードできます（他環境での互換性や容量削減が必要な場合のみ自動変換をオンにしてください）。`
      );
    } else {
      transcodeReasons.push(`.${ext} 形式 (ProRes / HEVC 等の互換性確保)`);
      warnings.push(
        `.${ext} 形式（ProRes / HEVC 等を含む）はそのままでは Windows / Chrome で再生できない場合があります。「自動 HD MP4 変換」をオンにすると全環境で再生できる形式へ自動変換されます。`
      );
    }
  }

  if (metadata) {
    if (metadata.playable === false || (metadata.width === 0 && metadata.height === 0)) {
      transcodeReasons.push('このブラウザで直接再生できないコーデック');
      warnings.push(
        'このブラウザでは映像トラックを直接再生できませんでした（ProRes / HEVC 等の可能性があります）。「自動 HD MP4 変換」をオンのままアップロードしてください。'
      );
    }
  }

  let estimatedBitrateBps: number | null = null;
  if (metadata?.duration && Number.isFinite(metadata.duration) && metadata.duration > 0) {
    estimatedBitrateBps = (file.size * 8) / metadata.duration;
    if (estimatedBitrateBps > HIGH_BITRATE_WARN_BPS) {
      const mbps = (estimatedBitrateBps / 1_000_000).toFixed(1);
      transcodeReasons.push(`高ビットレート (約 ${mbps} Mbps)`);
      warnings.push(
        `ビットレートが高めです（約 ${mbps} Mbps）。「自動 HD MP4 変換」を使うと配信向けの 8 Mbps 程度へ最適化され、社外回線でも途切れにくくなります。`
      );
    }
  }

  const recommendTranscode = transcodeReasons.length > 0;
  return {
    blockingError,
    warnings,
    estimatedBitrateBps,
    recommendTranscode,
    transcodeReason: recommendTranscode ? transcodeReasons.join(' / ') : null,
  };
}

/** 手元の動画ファイルをブラウザで軽く検査し、解像度・尺・再生可否を得る */
export function probeLocalVideoFile(file: File, timeoutMs = 6000): Promise<RushVideoProbeMetadata> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    let done = false;
    const finish = (meta: RushVideoProbeMetadata) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onError);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      resolve(meta);
    };

    const onLoaded = () => {
      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
      finish({ width, height, duration, playable: width > 0 && height > 0 });
    };

    const onError = () => finish({ playable: false });
    const timer = setTimeout(() => finish({ playable: false }), timeoutMs);

    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('error', onError);
    video.src = url;
  });
}

export interface VideoErrorDiagnosis {
  message: string;
  /** 署名付き URL の再取得で復旧しうるエラーか */
  recoverable: boolean;
}

/** <video> 要素の MediaError を日本語で説明する */
export function describeVideoMediaError(code?: number | null): VideoErrorDiagnosis {
  switch (code) {
    case 1: // MEDIA_ERR_ABORTED
      return {
        message: '映像の読み込みが中断されました。',
        recoverable: true,
      };
    case 2: // MEDIA_ERR_NETWORK
      return {
        message: '通信エラーにより映像の読み込みに失敗しました。回線状況を確認してください。',
        recoverable: true,
      };
    case 3: // MEDIA_ERR_DECODE
      return {
        message: '映像のデコードに失敗しました（ファイル破損、またはこのブラウザ非対応のコーデックの可能性があります）。',
        recoverable: false,
      };
    case 4: // MEDIA_ERR_SRC_NOT_SUPPORTED
      return {
        message: '映像を読み込めませんでした（URL の期限切れ、またはこのブラウザで再生できない形式の可能性があります）。',
        recoverable: true,
      };
    default:
      return {
        message: '映像の再生中にエラーが発生しました。',
        recoverable: true,
      };
  }
}
