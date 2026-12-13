import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeRushPlayback, writeRushPlaybackInDB } from '../engine/rushService';
import { serverNow } from '../engine/rushRealtime';
import {
  commandSeek,
  commandStep,
  commandToggle,
  computePlaybackCorrection,
  createThrottledWriter,
  expectedPosition,
  PlaybackState,
  ThrottledWriter,
} from '../engine/rushPlaybackSync';

export interface RushPlaybackControls {
  /** 再生 / 一時停止 */
  toggle: () => void;
  /** 位置を動かす (再生中かどうかは変えない) */
  seek: (position: number) => void;
  /** コマ送り (送ったら止まる) */
  step: (frames: number) => void;
}

export interface RushSharedPlayback {
  state: PlaybackState | null;
  needsGesture: boolean;
  /** 読み込み待ち (バッファ不足) かどうか */
  isBuffering: boolean;
  unlock: () => void;
  error: string | null;
  controls: RushPlaybackControls;
}

/**
 * ラッシュの再生を全員で揃える。
 *
 * 見ている人は全員 (社外の視聴者・社内の一般画面・オペレーター自身) この状態に追従する。
 * canControl が true の人 (オペレーター) だけが controls で状態を書き換えられる。
 *
 * - バッファ不足 (readyState < 3) 中の強制シークを抑止し、フリーズループを防ぐ
 * - 0.15〜1.2 秒のズレはシークではなく playbackRate 微調整で滑らかに吸収する
 * - サーバー基準時刻 (serverNow) を使うことで途中参加でも現在位置へ揃う
 *
 * ⚠️ オペレーターも追従側に含めること。自分の <video> を直接動かして済ませると、
 * オペレーターが 2 人いたときに別々のところを再生してしまう。
 * ⚠️ <video> に autoPlay を付けないこと。開いただけで再生が始まり、全員の再生に割り込む。
 */
export function useRushSharedPlayback(params: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  videoUrl: string | null;
  playbackId: string | null;
  fps: number;
  canControl: boolean;
}): RushSharedPlayback {
  const { videoRef, videoUrl, playbackId, fps, canControl } = params;
  const [state, setState] = useState<PlaybackState | null>(null);
  const [needsGesture, setNeedsGesture] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clientIdRef = useRef(`pb_${Math.random().toString(36).slice(2, 10)}`);
  const latestRef = useRef<{ state: PlaybackState; referenceAt: number } | null>(null);
  const writerRef = useRef<ThrottledWriter | null>(null);
  const lastSeekAtRef = useRef<number>(0);

  /**
   * 書き込みは間引く。手元への反映は間引かないので、操作の手応えは変わらない。
   */
  useEffect(() => {
    if (!playbackId) return;
    const writer = createThrottledWriter((next) => {
      void writeRushPlaybackInDB(playbackId, next, clientIdRef.current).catch((err) => {
        console.error('Failed to write rush playback:', err);
        setError('再生状態を配れませんでした。通信状態と権限を確認してください。');
      });
    });
    writerRef.current = writer;
    return () => {
      // 画面を離れるときは、溜まっている最後の 1 つを書いてから止める
      writer.flush();
      if (writerRef.current === writer) writerRef.current = null;
    };
  }, [playbackId]);

  /** 手元の <video> を、いるべき位置・再生状態へ合わせる */
  const apply = useCallback(
    (forceSeek = false) => {
      const video = videoRef.current;
      const latest = latestRef.current;
      if (!video || !latest || video.readyState < 1) return;

      const now = serverNow();
      const expected = expectedPosition(latest.state, latest.referenceAt, now, video.duration);
      const correction = computePlaybackCorrection({
        actual: video.currentTime,
        expected,
        playing: latest.state.playing,
        fps,
        readyState: video.readyState,
        seeking: video.seeking,
        now,
        lastSeekAt: lastSeekAtRef.current,
        forceSeek,
      });

      setIsBuffering(correction.buffering);

      if (correction.seekTo !== null) {
        video.currentTime = correction.seekTo;
        lastSeekAtRef.current = now;
      }

      if (Math.abs(video.playbackRate - correction.playbackRate) > 0.005) {
        video.playbackRate = correction.playbackRate;
      }

      if (latest.state.playing && video.paused && !(video.duration > 0 && expected >= video.duration)) {
        video.play().then(
          () => setNeedsGesture(false),
          (err: DOMException) => {
            if (err?.name === 'NotAllowedError') setNeedsGesture(true);
          }
        );
      } else if (!latest.state.playing && !video.paused) {
        video.pause();
      }
    },
    [videoRef, fps]
  );

  /** 手元に先に反映してから書く (押した感じを待たせない)。書けたら全員へ届く */
  const publish = useCallback(
    (next: PlaybackState) => {
      const now = serverNow();
      const stamped: PlaybackState = { ...next, updatedAt: now };
      latestRef.current = { state: stamped, referenceAt: now };
      setState(stamped);
      apply(true);
      writerRef.current?.push(stamped);
    },
    [apply]
  );

  useEffect(() => {
    if (!playbackId) return;
    setError(null);
    return subscribeRushPlayback(
      playbackId,
      (next, referenceAt) => {
        latestRef.current = { state: next, referenceAt };
        setState(next);
        apply(true);
      },
      () => setError('再生状態を受け取れません。通信状態を確認してください。'),
      clientIdRef.current
    );
  }, [playbackId, apply]);

  // 通信の揺れや読み込みの遅れで外れた分を、1 秒おきに滑らかに直す
  useEffect(() => {
    if (!playbackId) return;
    const timer = setInterval(() => apply(false), 1000);
    const video = videoRef.current;
    const onLoaded = () => apply(true);
    const onWaiting = () => setIsBuffering(true);
    const onPlaying = () => setIsBuffering(false);
    const onCanPlay = () => {
      setIsBuffering(false);
      apply(false);
    };
    // 動画が終端に達したらオペレーター側が playing: false を確定させ、次の Space / 再生 1 回で頭から再生できるようにする
    const onEnded = () => {
      setIsBuffering(false);
      if (canControl && latestRef.current?.state.playing) {
        const endPos =
          video && Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : latestRef.current.state.position;
        publish({ playing: false, position: endPos });
      }
    };

    video?.addEventListener('loadedmetadata', onLoaded);
    video?.addEventListener('waiting', onWaiting);
    video?.addEventListener('stalled', onWaiting);
    video?.addEventListener('playing', onPlaying);
    video?.addEventListener('canplay', onCanPlay);
    video?.addEventListener('ended', onEnded);

    return () => {
      clearInterval(timer);
      video?.removeEventListener('loadedmetadata', onLoaded);
      video?.removeEventListener('waiting', onWaiting);
      video?.removeEventListener('stalled', onWaiting);
      video?.removeEventListener('playing', onPlaying);
      video?.removeEventListener('canplay', onCanPlay);
      video?.removeEventListener('ended', onEnded);
      if (video && video.playbackRate !== 1) video.playbackRate = 1;
    };
  }, [playbackId, apply, videoRef, videoUrl, canControl, publish]);

  const currentFor = useCallback(
    (): { state: PlaybackState; position: number; duration: number } => {
      const video = videoRef.current;
      const base = latestRef.current?.state ?? { playing: false, position: 0 };
      const duration = video?.duration ?? Number.NaN;
      // 今の位置は手元の <video> を正とする (操作した人の画面が基準)
      const position = video ? video.currentTime : base.position;
      return { state: base, position, duration };
    },
    [videoRef]
  );

  const controls: RushPlaybackControls = {
    toggle: useCallback(() => {
      if (!canControl) return;
      const { state: s, position, duration } = currentFor();
      publish(commandToggle(s, position, duration));
    }, [canControl, currentFor, publish]),

    seek: useCallback(
      (position: number) => {
        if (!canControl) return;
        const { state: s, duration } = currentFor();
        publish(commandSeek(s, position, duration));
      },
      [canControl, currentFor, publish]
    ),

    step: useCallback(
      (frames: number) => {
        if (!canControl) return;
        const { state: s, position, duration } = currentFor();
        publish(commandStep(s, position, frames, fps, duration));
      },
      [canControl, currentFor, publish, fps]
    ),
  };

  const unlock = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    // クリックの中で一度再生して、音声付き再生の許可を得る
    video.play().then(
      () => {
        setNeedsGesture(false);
        apply(true);
      },
      () => setNeedsGesture(true)
    );
  }, [videoRef, apply]);

  return { state, needsGesture, isBuffering, unlock, error, controls };
}
