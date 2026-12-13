import { useCallback, useEffect, useRef, useState } from 'react';
import { SignedVideo } from '../engine/rushFunctions';
import { computeRetryDelayMs, computeUrlRefreshSchedule } from '../engine/rushUrlRefresh';
import { describeVideoMediaError } from '../engine/rushVideoDiagnostics';

const MAX_AUTO_MEDIA_RETRIES = 3;

export interface UseRushVideoUrlOptions {
  /** URL を取得する条件が揃っているか */
  enabled: boolean;
  /** 対象の動画が変わったことを表すキー (例: roomId:accessKey:videoPath や shareId) */
  resetKey: string;
  /** すでに取得済みの初期 URL (ゲスト画面の joinRushShare 結果など) */
  initial?: SignedVideo | null;
  /** 新しい署名付き URL をサーバーから取得する関数 */
  fetchUrl: () => Promise<SignedVideo>;
  /** 再生位置を引き継ぐための <video> ref */
  videoRef: React.RefObject<HTMLVideoElement | null>;
  /**
   * 再生位置同期 (useRushSharedPlayback) が有効かどうか。
   * true のときは差し替え後の位置復元を同期フック側へ任せ、古い resumeAt への巻き戻し競合を防ぐ。
   */
  managedBySync?: boolean;
  /** 取得失敗時のエラー文言生成 */
  formatError: (err: unknown) => string;
  /** 共有停止・期限切れなど回復不能なエラー時のコールバック (true を返したらリトライ停止) */
  onFatalError?: (err: unknown) => boolean;
}

export interface RushVideoUrlState {
  videoUrl: string | null;
  error: string | null;
  isRecovering: boolean;
  /** <video onError> に渡すハンドラ */
  handleVideoError: () => void;
  /** <video onCanPlay> / <video onLoadedData> で呼ぶとエラー表示をクリアする */
  handleVideoReady: () => void;
  /** ユーザー操作で強制的に署名付き URL を取り直して再読み込みする */
  reload: () => void;
}

/**
 * 署名付き URL の取得・事前更新・一時停止中のシームレス差し替え・再生エラー自動復旧を担うフック。
 *
 * - 期限の 4〜7 分前にランダム分散して裏で新しい URL を先行取得する
 * - 再生中ならすぐ <video src> を差し替えず、一時停止した瞬間か期限 60 秒前の最終期限で差し替える
 * - <video> が 403 や通信エラーで止まった場合、自動で新しい署名付き URL を取り直して最大 3 回まで復旧を試みる
 */
export function useRushVideoUrl(options: UseRushVideoUrlOptions): RushVideoUrlState {
  const { enabled, resetKey, initial, fetchUrl, videoRef, managedBySync = false, formatError, onFatalError } = options;

  const [videoUrl, setVideoUrl] = useState<string | null>(initial?.videoUrl ?? null);
  const [expiresAt, setExpiresAt] = useState<number | null>(initial?.expiresAt ?? null);
  const [error, setError] = useState<string | null>(null);
  const [isRecovering, setIsRecovering] = useState(false);

  const pendingRef = useRef<SignedVideo | null>(null);
  const fetchUrlRef = useRef(fetchUrl);
  fetchUrlRef.current = fetchUrl;
  const formatErrorRef = useRef(formatError);
  formatErrorRef.current = formatError;
  const onFatalErrorRef = useRef(onFatalError);
  onFatalErrorRef.current = onFatalError;

  const mediaRetryCountRef = useRef(0);
  const mediaRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoreCleanupRef = useRef<(() => void) | null>(null);
  const activeRunIdRef = useRef(0);

  const managedBySyncRef = useRef(managedBySync);
  managedBySyncRef.current = managedBySync;

  /** <video src> を差し替え、同期無効時のみ元の位置と再生状態をローカル復元する */
  const applySignedVideo = useCallback(
    (next: SignedVideo) => {
      const video = videoRef.current;
      const resumeAt = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const wasPlaying = video ? !video.paused : false;

      restoreCleanupRef.current?.();
      restoreCleanupRef.current = null;

      pendingRef.current = null;
      setVideoUrl(next.videoUrl);
      setExpiresAt(next.expiresAt);
      setError(null);
      setIsRecovering(false);

      // 再生同期 (useRushSharedPlayback) が有効な場合は、loadedmetadata で同期フックが
      // 最新のライブ位置へ合わせて再生再開するため、古い resumeAt で巻き戻さない。
      if (!managedBySyncRef.current && video && resumeAt > 0 && video.src !== next.videoUrl) {
        const restore = () => {
          video.removeEventListener('loadedmetadata', restore);
          restoreCleanupRef.current = null;
          video.currentTime = resumeAt;
          if (wasPlaying) void video.play().catch(() => undefined);
        };
        video.addEventListener('loadedmetadata', restore);
        restoreCleanupRef.current = () => video.removeEventListener('loadedmetadata', restore);
      }
    },
    [videoRef]
  );

  // 対象動画が切り替わったときの初期化・初回取得
  useEffect(() => {
    const runId = ++activeRunIdRef.current;
    pendingRef.current = null;
    mediaRetryCountRef.current = 0;
    if (mediaRetryTimerRef.current) {
      clearTimeout(mediaRetryTimerRef.current);
      mediaRetryTimerRef.current = null;
    }

    if (!enabled) {
      setVideoUrl(null);
      setExpiresAt(null);
      setError(null);
      setIsRecovering(false);
      return;
    }

    if (initial?.videoUrl && initial?.expiresAt) {
      setVideoUrl(initial.videoUrl);
      setExpiresAt(initial.expiresAt);
      setError(null);
      setIsRecovering(false);
      return;
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const loadInitial = async (attempt: number) => {
      try {
        const next = await fetchUrlRef.current();
        if (cancelled || activeRunIdRef.current !== runId) return;
        applySignedVideo(next);
      } catch (err) {
        console.error('Failed to fetch initial rush video url:', err);
        if (cancelled || activeRunIdRef.current !== runId) return;
        if (onFatalErrorRef.current?.(err)) return;
        setError(formatErrorRef.current(err));
        retryTimer = setTimeout(() => void loadInitial(attempt + 1), computeRetryDelayMs(attempt));
      }
    };

    void loadInitial(0);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [enabled, resetKey, initial?.videoUrl, initial?.expiresAt, applySignedVideo]);

  // 先行取得と「一時停止中または期限直前での差し替え」スケジュール
  useEffect(() => {
    if (!enabled || !expiresAt) return;
    const runId = activeRunIdRef.current;
    let cancelled = false;
    let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
    let forceSwapTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const swapIfReady = () => {
      if (cancelled || activeRunIdRef.current !== runId) return;
      if (pendingRef.current) {
        applySignedVideo(pendingRef.current);
      }
    };

    const onVideoPause = () => {
      if (pendingRef.current) swapIfReady();
    };

    const video = videoRef.current;
    video?.addEventListener('pause', onVideoPause);

    const schedule = computeUrlRefreshSchedule(expiresAt, Date.now());

    const prefetch = async (attempt: number) => {
      try {
        const next = await fetchUrlRef.current();
        if (cancelled || activeRunIdRef.current !== runId) return;
        pendingRef.current = next;

        const currentVideo = videoRef.current;
        // 一時停止中または未再生なら、その場で無音・無影響に差し替える
        if (!currentVideo || currentVideo.paused) {
          applySignedVideo(next);
        }
      } catch (err) {
        console.error('Failed to prefetch rush video url:', err);
        if (cancelled || activeRunIdRef.current !== runId) return;
        if (onFatalErrorRef.current?.(err)) return;
        retryTimer = setTimeout(() => void prefetch(attempt + 1), computeRetryDelayMs(attempt));
      }
    };

    prefetchTimer = setTimeout(() => void prefetch(0), schedule.prefetchDelayMs);

    // ずっと再生し続けても、期限切れ 60 秒前には必ず新しい URL へ切り替える
    forceSwapTimer = setTimeout(() => {
      if (pendingRef.current) {
        swapIfReady();
      } else {
        void fetchUrlRef
          .current()
          .then((next) => {
            if (!cancelled && activeRunIdRef.current === runId) applySignedVideo(next);
          })
          .catch((err) => {
            console.error('Failed to force-refresh rush video url:', err);
            if (!cancelled && activeRunIdRef.current === runId && !onFatalErrorRef.current?.(err)) {
              setError(formatErrorRef.current(err));
            }
          });
      }
    }, schedule.forceSwapDelayMs);

    return () => {
      cancelled = true;
      if (prefetchTimer) clearTimeout(prefetchTimer);
      if (forceSwapTimer) clearTimeout(forceSwapTimer);
      if (retryTimer) clearTimeout(retryTimer);
      video?.removeEventListener('pause', onVideoPause);
    };
  }, [enabled, expiresAt, videoUrl, applySignedVideo, videoRef]);

  const reload = useCallback(() => {
    if (!enabled) return;
    const runId = activeRunIdRef.current;
    mediaRetryCountRef.current = 0;
    if (mediaRetryTimerRef.current) {
      clearTimeout(mediaRetryTimerRef.current);
      mediaRetryTimerRef.current = null;
    }
    setIsRecovering(true);
    setError(null);
    void fetchUrlRef
      .current()
      .then((next) => {
        if (activeRunIdRef.current !== runId) return;
        applySignedVideo(next);
      })
      .catch((err) => {
        console.error('Manual reload of rush video url failed:', err);
        if (activeRunIdRef.current !== runId) return;
        setIsRecovering(false);
        if (!onFatalErrorRef.current?.(err)) {
          setError(formatErrorRef.current(err));
        }
      });
  }, [enabled, applySignedVideo]);

  const handleVideoError = useCallback(() => {
    const video = videoRef.current;
    if (!video || !video.src) return;
    const diagnosis = describeVideoMediaError(video.error?.code);
    console.warn('Rush <video> error:', video.error?.code, video.error?.message);

    if (!diagnosis.recoverable || mediaRetryCountRef.current >= MAX_AUTO_MEDIA_RETRIES) {
      setIsRecovering(false);
      setError(diagnosis.message);
      return;
    }

    const attempt = mediaRetryCountRef.current++;
    const runId = activeRunIdRef.current;
    setIsRecovering(true);
    setError(`${diagnosis.message} 自動再接続を試みています... (${attempt + 1}/${MAX_AUTO_MEDIA_RETRIES})`);

    if (mediaRetryTimerRef.current) clearTimeout(mediaRetryTimerRef.current);
    mediaRetryTimerRef.current = setTimeout(() => {
      void fetchUrlRef
        .current()
        .then((next) => {
          if (activeRunIdRef.current !== runId) return;
          applySignedVideo(next);
        })
        .catch((err) => {
          console.error('Auto-recovery fetch failed:', err);
          if (activeRunIdRef.current !== runId) return;
          setIsRecovering(false);
          if (!onFatalErrorRef.current?.(err)) {
            setError(formatErrorRef.current(err));
          }
        });
    }, attempt === 0 ? 1500 : computeRetryDelayMs(attempt - 1));
  }, [videoRef, applySignedVideo]);

  const handleVideoReady = useCallback(() => {
    mediaRetryCountRef.current = 0;
    setIsRecovering(false);
    setError(null);
  }, []);

  useEffect(() => {
    return () => {
      if (mediaRetryTimerRef.current) clearTimeout(mediaRetryTimerRef.current);
      restoreCleanupRef.current?.();
    };
  }, []);

  return {
    videoUrl,
    error,
    isRecovering,
    handleVideoError,
    handleVideoReady,
    reload,
  };
}
