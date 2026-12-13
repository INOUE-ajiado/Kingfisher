import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRushPointerSender, RushPointerState, subscribeRushPointers } from '../../engine/rushPointer';
import { serverNow } from '../../engine/rushRealtime';
import { createRushStrokeSender, RushStroke, subscribeRushStrokes } from '../../engine/rushDrawing';
import {
  fromVideoPosition,
  isPointerFresh,
  MAX_STROKE_POINTS,
  PointerPosition,
  PointerSample,
  pointerGlow,
  predictPointer,
  smoothTowards,
  STROKE_LIFETIME_MS,
  strokeOpacity,
  strokeWidthPx,
  toVideoPosition,
  videoContentRect,
  withAlpha,
} from '../../engine/rushPointerMath';

/**
 * 配信中に共有するポインターと描き込み。
 *
 * オペレーターが映像の上にカーソルを乗せている間、その位置が全員に出る。
 * 描画を入にしているときは、ドラッグで線を引ける (3 秒で消える)。
 *
 * ⚠️ 映像の実際の表示領域 (レターボックスを除いた四角) を基準に位置を合わせること。
 * 枠を基準にすると、見ている人の窓の形によって指した場所がずれる。
 * ⚠️ オペレーターが複数いても分かるよう、人ごとに色を変える (自分の色は自分で選べる)。
 */

export interface RushPointerAppearance {
  name: string;
  color: string;
  size: number;
  /** 0 = くっきり、1 = ふんわり */
  blur: number;
  /** 描く線の太さ */
  strokeSize: number;
}

interface RushPointerLayerProps {
  /** 位置の置き場所 (再生状態と同じ ID)。無ければ共有しない */
  playbackId: string | null;
  /** 映像を載せている枠 */
  containerRef: React.RefObject<HTMLElement | null>;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  /** この画面のカーソルを配るか (オペレーター) */
  canBroadcast: boolean;
  appearance?: RushPointerAppearance;
  /** 自分のポインターの識別子 (同じ人が 2 画面開いても混ざらないように) */
  pointerId?: string;
  /** 描画の入 / 切 */
  drawing?: boolean;
  /** 「自分の線を消す」を押されたときに呼ばれる関数を親へ渡す */
  onClearRef?: React.MutableRefObject<(() => void) | null>;
}

export const RushPointerLayer: React.FC<RushPointerLayerProps> = ({
  playbackId,
  containerRef,
  videoRef,
  canBroadcast,
  appearance,
  pointerId,
  drawing = false,
  onClearRef,
}) => {
  const [remote, setRemote] = useState<RushPointerState[]>([]);
  const [strokes, setStrokes] = useState<RushStroke[]>([]);
  const [local, setLocal] = useState<PointerPosition | null>(null);
  /**
   * 自分が引いた線。
   * ⚠️ 送って戻ってくるのを待たないこと。待つと、描いている最中に線が付いてこない。
   * 自分の分は手元で描き、届いた分からは自分のものを除く。
   */
  const [ownStrokes, setOwnStrokes] = useState<RushStroke[]>([]);
  const [, setTick] = useState(0);
  const pointerSenderRef = useRef<ReturnType<typeof createRushPointerSender> | null>(null);
  const strokeSenderRef = useRef<ReturnType<typeof createRushStrokeSender> | null>(null);
  const drawingRef = useRef(drawing);
  drawingRef.current = drawing;
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const isDrawingNowRef = useRef(false);

  /**
   * 描く位置は React の再描画ではなく、毎フレーム直接動かす。
   * ⚠️ 届いた位置をそのまま置くとカクつく (届くのは 1 秒に十数回)。
   * 目標へ少しずつ近づけることで、間を埋めてなめらかに見せる。
   */
  const dotNodes = useRef(new Map<string, HTMLDivElement | null>());
  const shown = useRef(new Map<string, PointerPosition>());
  /** 直近 2 回ぶんの位置と時刻。速さを出して、通信の遅れを埋める */
  const samples = useRef(new Map<string, { previous: PointerSample | null; latest: PointerSample }>());
  /** 自分の分はその場の位置をそのまま使う */
  const selfTarget = useRef<PointerPosition | null>(null);

  /** 映像が実際に映っている四角 (枠の中での位置) */
  const contentRect = useCallback(() => {
    const container = containerRef.current;
    const video = videoRef.current;
    if (!container) return null;
    const box = container.getBoundingClientRect();
    return {
      box,
      content: videoContentRect(box.width, box.height, video?.videoWidth ?? 0, video?.videoHeight ?? 0),
    };
  }, [containerRef, videoRef]);

  // 送り手 (オペレーター)
  useEffect(() => {
    if (!canBroadcast || !playbackId || !pointerId || !appearance) return;
    const pointerSender = createRushPointerSender(playbackId, pointerId, appearance);
    const strokeSender = createRushStrokeSender(playbackId, pointerId, {
      name: appearance.name,
      color: appearance.color,
      size: appearance.strokeSize,
    });
    pointerSenderRef.current = pointerSender;
    strokeSenderRef.current = strokeSender;
    if (onClearRef)
      onClearRef.current = () => {
        strokeSender.clearMine();
        setOwnStrokes([]);
      };

    const container = containerRef.current;
    if (!container) return;

    const positionOf = (e: PointerEvent): PointerPosition | null => {
      const rect = contentRect();
      if (!rect) return null;
      return toVideoPosition(e.clientX - rect.box.left, e.clientY - rect.box.top, rect.content);
    };

    const onMove = (e: PointerEvent) => {
      const position = positionOf(e);
      setLocal(position);
      // 自分の分は追いつきを待たず、その場に置く
      if (position) {
        selfTarget.current = position;
        shown.current.set('self', position);
      }
      if (position) {
        pointerSender.move(position);
        if (isDrawingNowRef.current) {
          strokeSender.extend(position);
          const currentAppearance = appearanceRef.current;
          setOwnStrokes((prev) => {
            if (prev.length === 0) return prev;
            const last = prev[prev.length - 1];
            const tail = last.points[last.points.length - 1];
            if (tail && Math.hypot(position.x - tail.x, position.y - tail.y) < 0.002) return prev;
            const nextPoints = [...last.points, position];
            const nowServer = serverNow();
            // 送信側 (rushDrawing.ts) と同じく MAX_STROKE_POINTS で分割し、消え方を全員と揃える
            if (nextPoints.length >= MAX_STROKE_POINTS) {
              const splitId = `own_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
              return [
                ...prev.slice(0, -1),
                { ...last, points: nextPoints, updatedAt: nowServer },
                {
                  id: splitId,
                  by: pointerId,
                  name: currentAppearance?.name ?? last.name,
                  color: currentAppearance?.color ?? last.color,
                  size: currentAppearance?.strokeSize ?? last.size,
                  points: [position],
                  updatedAt: nowServer,
                },
              ];
            }
            return [
              ...prev.slice(0, -1),
              { ...last, points: nextPoints, updatedAt: nowServer },
            ];
          });
        }
      } else {
        pointerSender.hide();
      }
    };
    const onDown = (e: PointerEvent) => {
      if (!drawingRef.current || e.button !== 0) return;
      const currentAppearance = appearanceRef.current;
      if (!currentAppearance) return;
      const position = positionOf(e);
      if (!position) return;
      e.preventDefault();
      isDrawingNowRef.current = true;
      strokeSender.begin(position);
      const id = `own_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setOwnStrokes((prev) => [
        ...prev,
        {
          id,
          by: pointerId,
          name: currentAppearance.name,
          color: currentAppearance.color,
          size: currentAppearance.strokeSize,
          points: [position],
          updatedAt: serverNow(),
        },
      ]);
    };
    const onUp = () => {
      if (!isDrawingNowRef.current) return;
      isDrawingNowRef.current = false;
      strokeSender.end();
    };
    const onLeave = () => {
      setLocal(null);
      pointerSender.hide();
      onUp();
    };

    container.addEventListener('pointermove', onMove);
    container.addEventListener('pointerdown', onDown);
    container.addEventListener('pointerleave', onLeave);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('blur', onLeave);
    return () => {
      container.removeEventListener('pointermove', onMove);
      container.removeEventListener('pointerdown', onDown);
      container.removeEventListener('pointerleave', onLeave);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('blur', onLeave);
      pointerSender.dispose();
      strokeSender.dispose();
      pointerSenderRef.current = null;
      strokeSenderRef.current = null;
      if (onClearRef) onClearRef.current = null;
      setLocal(null);
      setOwnStrokes([]);
    };
    // 見た目が変わっても送り手は作り直さない (setProfile で伝える)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canBroadcast, playbackId, pointerId, containerRef, contentRect]);

  // 色・大きさ・ぼかしを変えたら、出ている最中でもすぐ反映する
  useEffect(() => {
    if (!appearance) return;
    pointerSenderRef.current?.setProfile(appearance);
    strokeSenderRef.current?.setProfile({
      name: appearance.name,
      color: appearance.color,
      size: appearance.strokeSize,
    });
  }, [appearance?.color, appearance?.size, appearance?.blur, appearance?.strokeSize, appearance?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  // 受け取り手。オペレーターも、他の人のポインターと線は受け取る
  useEffect(() => {
    if (!playbackId) {
      setRemote([]);
      setStrokes([]);
      return;
    }
    const stopPointers = subscribeRushPointers(playbackId, (list) => {
      for (const p of list) {
        if (typeof p.x !== 'number' || typeof p.y !== 'number' || p.id === pointerId) continue;
        const sample: PointerSample = { position: { x: p.x, y: p.y }, at: p.updatedAt };
        const held = samples.current.get(p.id);
        // ⚠️ 同じ時刻・古い時刻のものは捨てる。入れ直すと速さの計算が狂い、
        // ポインターが行ったり来たりする (通信の都合で前後して届くことがある)
        if (held && sample.at <= held.latest.at) continue;
        samples.current.set(p.id, { previous: held?.latest ?? null, latest: sample });
      }
      setRemote(list);
    });
    const stopStrokes = subscribeRushStrokes(playbackId, setStrokes);
    return () => {
      stopPointers();
      stopStrokes();
    };
  }, [playbackId]);

  /** 目標へ少しずつ近づけながら、DOM を直接動かす (React の再描画を挟まない) */
  useEffect(() => {
    let raf = 0;
    let previous = performance.now();
    const step = (now: number) => {
      const delta = now - previous;
      previous = now;
      const container = containerRef.current;
      const video = videoRef.current;
      if (container) {
        const box = container.getBoundingClientRect();
        const content = videoContentRect(box.width, box.height, video?.videoWidth ?? 0, video?.videoHeight ?? 0);
        const nowServer = serverNow();
        for (const [id, node] of dotNodes.current) {
          if (!node) continue;
          let next: PointerPosition | null = null;
          if (id === 'self') {
            next = selfTarget.current;
          } else {
            const sample = samples.current.get(id);
            if (sample) {
              // 届いた位置と速さから「今いるはずの場所」を出し、そこへ素早く寄せる
              const predicted = predictPointer(sample.previous, sample.latest, nowServer);
              const current = shown.current.get(id) ?? predicted;
              next = smoothTowards(current, predicted, delta);
            }
          }
          if (!next) continue;
          shown.current.set(id, next);
          const { left, top } = fromVideoPosition(next, content);
          node.style.transform = `translate(${left}px, ${top}px) translate(-50%, -50%)`;
        }
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [containerRef, videoRef]);

  // 消えかけの線を描き直し、寿命切れの ownStrokes を回収する。
  // また線が無いときでもリモートポインターの 5 秒タイムアウトが効くよう定期更新する。
  const hasStrokes = strokes.length > 0 || ownStrokes.length > 0;
  const hasRemotePointers = remote.some((p) => p.id !== pointerId);
  useEffect(() => {
    if (!hasStrokes && !hasRemotePointers) return;
    const intervalMs = hasStrokes ? 250 : 1000;
    const timer = setInterval(() => {
      const nowServer = serverNow();
      setOwnStrokes((prev) => {
        if (prev.length === 0) return prev;
        const alive = prev.filter((s) => nowServer - s.updatedAt < STROKE_LIFETIME_MS);
        return alive.length === prev.length ? prev : alive;
      });
      setTick((t) => t + 1);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [hasStrokes, hasRemotePointers]);

  // 窓の大きさが変わったら描き直す
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => setTick((t) => t + 1));
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef]);

  const rect = contentRect();
  if (!rect) return null;
  // ⚠️ 端末の時計ではなくサーバー基準で測ること (時計がずれた端末では、
  // 出ているポインターを消したり、描いた線を即座に消したりしてしまう)
  const now = serverNow();
  const content = rect.content;

  const dots = remote
    .filter((p) => p.id !== pointerId && isPointerFresh(p.updatedAt, now))
    .map((p) => ({
      key: p.id,
      position: { x: p.x as number, y: p.y as number },
      color: p.color,
      size: p.size,
      blur: typeof p.blur === 'number' ? p.blur : 0.5,
      name: p.name,
    }));
  // 自分の分は手元の動きをそのまま描く (通信を待たない)
  if (canBroadcast && local && appearance) {
    dots.push({
      key: 'self',
      position: local,
      color: appearance.color,
      size: appearance.size,
      blur: appearance.blur,
      name: appearance.name,
    });
  }

  // 自分の線は手元のものを使う (届いた分から自分のものは除く)
  // 出ていないポインターの控えは捨てる
  const liveKeys = new Set(dots.map((d) => d.key));
  for (const key of Array.from(samples.current.keys())) {
    if (!liveKeys.has(key)) {
      samples.current.delete(key);
      shown.current.delete(key);
    }
  }
  for (const key of Array.from(shown.current.keys())) {
    if (!liveKeys.has(key)) shown.current.delete(key);
  }

  const visibleStrokes = [...strokes.filter((stroke) => !pointerId || stroke.by !== pointerId), ...ownStrokes]
    .map((stroke) => ({ stroke, opacity: strokeOpacity(stroke.updatedAt, now) }))
    .filter(({ stroke, opacity }) => opacity > 0 && stroke.points.length > 0);

  const showNames = dots.length > 1;
  if (dots.length === 0 && visibleStrokes.length === 0) return null;

  return (
    <>
      {visibleStrokes.length > 0 && (
        <svg
          className="absolute pointer-events-none z-20"
          style={{ left: content.x, top: content.y, width: content.width, height: content.height }}
          viewBox={`0 0 ${content.width} ${content.height}`}
          aria-hidden
        >
          {visibleStrokes.map(({ stroke, opacity }) => (
            <polyline
              key={stroke.id}
              points={stroke.points.map((p) => `${p.x * content.width},${p.y * content.height}`).join(' ')}
              fill="none"
              stroke={stroke.color}
              strokeWidth={strokeWidthPx(stroke.size, content.width)}
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={opacity}
            />
          ))}
        </svg>
      )}

      {dots.map((dot) => {
        const start = fromVideoPosition(shown.current.get(dot.key) ?? dot.position, content);
        const glow = pointerGlow(dot.size, dot.blur);
        return (
          <div
            key={dot.key}
            ref={(node) => {
              if (node) dotNodes.current.set(dot.key, node);
              else dotNodes.current.delete(dot.key);
            }}
            className="absolute pointer-events-none z-30 will-change-transform"
            style={{
              left: 0,
              top: 0,
              transform: `translate(${start.left}px, ${start.top}px) translate(-50%, -50%)`,
            }}
            aria-hidden
          >
            <div
              className="rounded-full"
              style={{
                width: dot.size,
                height: dot.size,
                background: `radial-gradient(circle at 50% 50%, ${withAlpha(dot.color, 1)} 0%, ${withAlpha(
                  dot.color,
                  0.95
                )} ${glow.core}%, ${withAlpha(dot.color, 0.3)} ${Math.min(glow.core + 25, 95)}%, ${withAlpha(
                  dot.color,
                  0
                )} 100%)`,
                boxShadow: `0 0 ${glow.blurPx}px ${glow.spread}px ${withAlpha(dot.color, 0.55)}`,
              }}
            />
            {showNames && dot.name && (
              <span
                className="absolute left-1/2 -translate-x-1/2 mt-1 px-1.5 py-0.5 rounded text-[10px] font-bold whitespace-nowrap bg-black/60"
                style={{ top: '100%', color: dot.color }}
              >
                {dot.name}
              </span>
            )}
          </div>
        );
      })}
    </>
  );
};
