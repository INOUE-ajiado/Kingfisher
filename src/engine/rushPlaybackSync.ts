/**
 * ラッシュの再生をひとつに揃えるための計算。
 *
 * 再生位置は「誰の <video> か」ではなく、Realtime Database の 1 ノード (rushPlayback) が持つ。
 * そのノードには「再生中か・位置・サーバー基準の更新時刻」が入り、見ている人は全員
 * (社外の視聴者も、社内の一般画面も、オペレーター自身も) そこに追従する。
 *
 * ⚠️ オペレーターだけ追従から外さないこと。外すと、オペレーターが 2 人いたときに
 * それぞれ別のところを再生してしまい、配信が揃わない。
 * オペレーターの操作は「自分の映像を動かす」のではなく「この状態を書き換える」。
 */

/**
 * ルーム全体で 1 つだけ持つ再生の状態。
 *
 * ⚠️ 「配信中 (LIVE)」をここへ足さないこと。ルームの文書 (rushRooms) が持っている。
 * 同じことを 2 か所で持つと、更新のどちらかが落ちたときに食い違う。
 */
export interface PlaybackState {
  playing: boolean;
  /** ホストが書いた時点の再生位置 (秒) */
  position: number;
  /** サーバー基準の更新時刻 (ミリ秒)。遅れて参加した視聴者の現在位置計算にも使う */
  updatedAt?: number;
}

/** 受け取ってから now までに進んだ分を足した、いるべき位置 */
export function expectedPosition(state: PlaybackState, receivedAt: number, now: number, duration: number): number {
  const elapsed = state.playing ? Math.max(0, now - receivedAt) / 1000 : 0;
  const pos = state.position + elapsed;
  return Number.isFinite(duration) && duration > 0 ? Math.min(Math.max(pos, 0), duration) : Math.max(pos, 0);
}

/**
 * 今の位置を直すべきか。
 * 再生中は多少の揺れを許す (シークし直すと映像が止まるため)。停止中はコマまで合わせる。
 */
export function shouldResync(actual: number, expected: number, playing: boolean, fps: number): boolean {
  const drift = Math.abs(actual - expected);
  if (playing) return drift > 0.5;
  return drift > 0.5 / fps;
}

/** 再生中に速度微調整で吸収し始めるズレの下限 (秒) */
export const PLAYBACK_RATE_ADJUST_THRESHOLD_SEC = 0.15;
/** 再生中に強制シークへ切り替えるズレの上限 (秒) */
export const PLAYBACK_HARD_SEEK_THRESHOLD_SEC = 1.2;
/** 強制シークの最短間隔 (ms)。読み込み遅れ時に 1 秒ごとのシーク無限ループを防ぐ */
export const PLAYBACK_SEEK_COOLDOWN_MS = 3000;
/** 速度微調整の振れ幅 (0.92x〜1.08x なら音声ピッチや見た目の違和感が少ない) */
export const MAX_PLAYBACK_RATE_DELTA = 0.08;

export interface PlaybackCorrectionInput {
  actual: number;
  expected: number;
  playing: boolean;
  fps: number;
  /** HTMLMediaElement.readyState (3 = HAVE_FUTURE_DATA 未満はバッファ不足) */
  readyState: number;
  seeking: boolean;
  now: number;
  lastSeekAt: number;
  /** オペレーターの明示的なシークや再生切替など、即時反映すべき更新か */
  forceSeek?: boolean;
}

export interface PlaybackCorrection {
  /** null でなければこの秒数へシークする */
  seekTo: number | null;
  /** 適用すべき再生速度 (通常は 1) */
  playbackRate: number;
  /** バッファ不足で待機中とみなすか */
  buffering: boolean;
}

/**
 * バッファリング中の強制シーク抑止と、微小ズレの再生速度補正を計算する。
 *
 * - 停止中: 半コマ以上のズレがあれば即座にシークし、速度は 1 に戻す。
 * - 再生中の明示操作 (forceSeek): オペレーターの操作なのでズレがあれば即座にシーク。
 * - 再生中の定期補正:
 *   - 読み込み待ち中 (readyState < 3 または seeking) は強制シークを控え、フリーズループを防ぐ。
 *   - 0.15〜1.2 秒のズレはシークせず playbackRate (0.92〜1.08) で滑らかに追いつかせる。
 *   - 1.2 秒を超えるズレは、前回シークからクールダウン経過後のみ強制シークする。
 */
export function computePlaybackCorrection(input: PlaybackCorrectionInput): PlaybackCorrection {
  const { actual, expected, playing, fps, readyState, seeking, now, lastSeekAt, forceSeek = false } = input;

  if (!playing) {
    return {
      seekTo: shouldResync(actual, expected, false, fps) ? expected : null,
      playbackRate: 1,
      buffering: false,
    };
  }

  const buffering = readyState < 3 || seeking;
  const delta = expected - actual;
  const drift = Math.abs(delta);

  if (forceSeek) {
    // 再生開始やシーク操作の直後は、現在位置が離れていれば即座に合わせる
    const shouldJump = drift > 0.5 / fps;
    return {
      seekTo: shouldJump ? expected : null,
      playbackRate: 1,
      buffering,
    };
  }

  // バッファリング中にシークし直すとバッファが破棄されフリーズ地獄になるため、読み込み完了を待つ
  if (buffering) {
    return {
      seekTo: null,
      playbackRate: 1,
      buffering: true,
    };
  }

  if (drift > PLAYBACK_HARD_SEEK_THRESHOLD_SEC) {
    if (now - lastSeekAt >= PLAYBACK_SEEK_COOLDOWN_MS) {
      return {
        seekTo: expected,
        playbackRate: 1,
        buffering: false,
      };
    }
    // クールダウン中はシークせず最大補正速度で近づける
    return {
      seekTo: null,
      playbackRate: 1 + (delta > 0 ? MAX_PLAYBACK_RATE_DELTA : -MAX_PLAYBACK_RATE_DELTA),
      buffering: false,
    };
  }

  if (drift > PLAYBACK_RATE_ADJUST_THRESHOLD_SEC) {
    const adjust = Math.max(-MAX_PLAYBACK_RATE_DELTA, Math.min(MAX_PLAYBACK_RATE_DELTA, delta * 0.15));
    return {
      seekTo: null,
      playbackRate: Number((1 + adjust).toFixed(3)),
      buffering: false,
    };
  }

  return {
    seekTo: null,
    playbackRate: 1,
    buffering: false,
  };
}

// ─── 操作 → 次の再生状態 (オペレーターが書き込む値) ──────────────────────────

export function clampPosition(position: number, duration: number): number {
  const max = Number.isFinite(duration) && duration > 0 ? duration : Number.POSITIVE_INFINITY;
  return Math.min(Math.max(position, 0), max);
}

/** 再生 / 一時停止の切り替え。終わりに着いていたら頭から再生する */
export function commandToggle(state: PlaybackState, position: number, duration: number): PlaybackState {
  if (state.playing) return { playing: false, position: clampPosition(position, duration) };
  const atEnd = Number.isFinite(duration) && duration > 0 && position >= duration - 0.05;
  return { playing: true, position: atEnd ? 0 : clampPosition(position, duration) };
}

/** 位置を動かす (再生中かどうかは変えない) */
export function commandSeek(state: PlaybackState, position: number, duration: number): PlaybackState {
  return { playing: state.playing, position: clampPosition(position, duration) };
}

/**
 * コマ送り。送ったら止める (1 コマずつ確かめるための操作なので)。
 *
 * ⚠️ コマの頭ちょうどにシークするとブラウザの微小丸めで 1 コマ前に戻ることがあるため、
 * rushTimeline.ts と同じくコマの中央 ((frame + 0.5) / fps) へスナップする。
 */
export function commandStep(
  _state: PlaybackState,
  position: number,
  frames: number,
  fps: number,
  duration: number
): PlaybackState {
  if (!(fps > 0)) return { playing: false, position: clampPosition(position, duration) };
  const safePos = Math.max(0, Number.isFinite(position) ? position : 0);
  const currentFrame = Math.floor(safePos * fps + 1e-6);
  const hasDuration = Number.isFinite(duration) && duration > 0;
  const maxFrame = hasDuration ? Math.max(0, Math.ceil(duration * fps - 1e-6) - 1) : Number.POSITIVE_INFINITY;
  const targetFrame = Math.min(Math.max(0, currentFrame + frames), maxFrame);
  // 0 コマ目より前へ戻そうとしたときは 0 秒に合わせる
  if (targetFrame === 0 && currentFrame + frames <= 0) {
    return { playing: false, position: 0 };
  }
  return { playing: false, position: clampPosition((targetFrame + 0.5) / fps, duration) };
}

// ─── 書き込みの間引き ─────────────────────────────────────────────────────────

/**
 * 再生状態を書き込む間隔の下限 (ms)。
 *
 * Realtime Database を使うことで毎秒 10 回まで滑らかに同期しつつ、
 * ドラッグ時の過剰な書き込み (毎秒 60 回など) は間引く。
 */
export const PLAYBACK_WRITE_INTERVAL_MS = 100;

export interface ThrottledWriter {
  /** 書きたい状態を渡す。間隔が空いていればすぐ、詰まっていれば最後の 1 つだけ後で書く */
  push: (state: PlaybackState) => void;
  /** 溜まっているものを今すぐ書く (画面を閉じるときなど) */
  flush: () => void;
  cancel: () => void;
}

/**
 * 最後の 1 つを必ず書く間引き。
 * 途中の値は捨ててよい (再生状態は「今こうなっている」だけを表すため)。
 */
export function createThrottledWriter(
  write: (state: PlaybackState) => void,
  intervalMs: number = PLAYBACK_WRITE_INTERVAL_MS,
  now: () => number = Date.now
): ThrottledWriter {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: PlaybackState | null = null;
  let lastWriteAt = -Infinity;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending) return;
    const state = pending;
    pending = null;
    lastWriteAt = now();
    write(state);
  };

  return {
    push: (state) => {
      pending = state;
      const wait = intervalMs - (now() - lastWriteAt);
      if (wait <= 0) {
        flush();
        return;
      }
      if (!timer) timer = setTimeout(flush, wait);
    },
    flush,
    cancel: () => {
      if (timer) clearTimeout(timer);
      timer = null;
      pending = null;
    },
  };
}
