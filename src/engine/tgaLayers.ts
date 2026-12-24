/**
 * Paintman 完全再現 TGA 仮想レイヤー分離・検査エンジン。
 *
 * 1 枚の単層 TGA 画像を非破壊のまま以下のカテゴリに分離表示する:
 *   - blackLine  : 主線（黒線）
 *   - traceRed   : 赤トレス線（影・効果指定線）
 *   - traceBlue  : 青トレス線（1影・2影指定線）
 *   - traceGreen : 緑トレス線（ハイライト・特殊指定線）
 *   - paint      : 彩色（塗り領域）
 *   - shadow     : 影（パレット影色 or 手動指定色）
 *   - background : 背景（透過・純白 255,255,255 領域）
 *
 * さらに Paintman の仕上げチェック機能である:
 *   - 使用色一覧の自動抽出・単色ソロ表示・色別ON/OFF・ハイライト・カテゴリ再割当
 *   - 線画非表示時の線下補間プレビュー（1〜2pxの線を周囲の塗り色で仮埋め）
 *   - 閉領域の塗り残し（白抜けピンホール）自動検出＆マーカー位置算出
 * を高速な TypedArray 処理で提供する（DOM 非依存のため単体テスト可能）。
 */

export type TgaOpaqueCategory = 'blackLine' | 'traceRed' | 'traceBlue' | 'traceGreen' | 'paint' | 'shadow';
export type TgaLayerCategory = TgaOpaqueCategory | 'background';

export type TgaViewPreset =
  | 'all'
  | 'lineartOnly'
  | 'blackLineOnly'
  | 'traceOnly'
  | 'paintOnly'
  | 'unpaintedCheck';

export type TgaBackgroundPreviewMode = 'inherit' | 'checker' | 'white' | 'black' | 'pink' | 'green';

export interface TgaLayerFilterState {
  layerVisibility: Record<TgaLayerCategory, boolean>;
  layerOpacity: Record<TgaLayerCategory, number>; // 0..100
  /** 使用色 (#RRGGBB 大文字) ごとの手動カテゴリ上書き (色トレス線や影色の指定に使う) */
  colorOverrides: Record<string, TgaOpaqueCategory>;
  /** 個別に非表示へした色 (#RRGGBB 大文字) */
  hiddenColors: string[];
  /** 単色ソロ表示中の色 (#RRGGBB 大文字)。null なら解除 */
  soloColor: string | null;
  /** ハイライト強調中の色 (#RRGGBB 大文字)。他色を 15% 不透明度に落とす */
  highlightColor: string | null;
  /** 線画を非表示にしたとき、1〜2px の線幅隙間を周囲の塗り色で仮補間して見せる */
  fillHiddenLineGaps: boolean;
  /** キャラ内部の閉じた未彩色領域 (塗り残し/ピンホール) を自動検出して強調表示する */
  highlightUnpaintedHoles: boolean;
  /** 背景領域のプレビュー表示色 */
  backgroundPreviewMode: TgaBackgroundPreviewMode;
}

export interface TgaColorEntry {
  hex: string;
  r: number;
  g: number;
  b: number;
  count: number;
  /** 不透明ピクセル全体に対する割合 (0..1) */
  ratio: number;
  category: TgaOpaqueCategory;
  /** ユーザーが手動でカテゴリを変更した色か */
  overridden: boolean;
}

export interface TgaAnalysisResult {
  colors: TgaColorEntry[];
  categoryCounts: Record<TgaLayerCategory, number>;
  totalOpaquePixels: number;
  backgroundPixels: number;
}

export interface UnpaintedHole {
  id: number;
  count: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  cx: number;
  cy: number;
}

export interface UnpaintedHolesResult {
  /** width * height の 0/1 マスク (1 = 閉じた内部の塗り残しピクセル) */
  mask: Uint8Array;
  holes: UnpaintedHole[];
  totalHolePixels: number;
}

export interface FilteredTgaResult {
  data: Uint8ClampedArray;
  holes: UnpaintedHole[];
}

export const TGA_LAYER_META: {
  id: TgaLayerCategory;
  label: string;
  shortLabel: string;
  swatch: string;
}[] = [
  { id: 'blackLine', label: '主線 (黒線)', shortLabel: '黒線', swatch: '#111827' },
  { id: 'traceRed', label: '赤トレス線', shortLabel: '赤線', swatch: '#ef4444' },
  { id: 'traceBlue', label: '青トレス線', shortLabel: '青線', swatch: '#3b82f6' },
  { id: 'traceGreen', label: '緑トレス線', shortLabel: '緑線', swatch: '#22c55e' },
  { id: 'paint', label: '彩色 (塗り)', shortLabel: '彩色', swatch: '#f59e0b' },
  { id: 'shadow', label: '影 (シャドウ)', shortLabel: '影', swatch: '#6366f1' },
  { id: 'background', label: '背景 (透過/白)', shortLabel: '背景', swatch: '#e2e8f0' },
];

export function createDefaultTgaLayerFilter(): TgaLayerFilterState {
  return {
    layerVisibility: {
      blackLine: true,
      traceRed: true,
      traceBlue: true,
      traceGreen: true,
      paint: true,
      shadow: true,
      background: true,
    },
    layerOpacity: {
      blackLine: 100,
      traceRed: 100,
      traceBlue: 100,
      traceGreen: 100,
      paint: 100,
      shadow: 100,
      background: 100,
    },
    colorOverrides: {},
    hiddenColors: [],
    soloColor: null,
    highlightColor: null,
    fillHiddenLineGaps: false,
    highlightUnpaintedHoles: false,
    backgroundPreviewMode: 'inherit',
  };
}

export function packRgb(r: number, g: number, b: number): number {
  return ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
}

export function rgbToHex(r: number, g: number, b: number): string {
  return (
    '#' +
    (r & 0xff).toString(16).padStart(2, '0') +
    (g & 0xff).toString(16).padStart(2, '0') +
    (b & 0xff).toString(16).padStart(2, '0')
  ).toUpperCase();
}

export function normalizeHex(hex: string): string {
  const s = hex.trim().toUpperCase();
  return s.startsWith('#') ? s : `#${s}`;
}

export function isTransparentOrPureWhite(r: number, g: number, b: number, a: number): boolean {
  return a === 0 || (r === 255 && g === 255 && b === 255);
}

/**
 * 1 ピクセルの RGB から Paintman 基準のカテゴリを自動判定する。
 *
 * - 純白 / alpha=0 → background
 * - colorOverrides / shadowHexSet が一致すれば優先
 * - 黒主線: 低輝度かつ無彩色寄り (アンチエイリアス付きの黒線も含む)
 * - 赤/青/緑トレス線: Paintman 標準の純色トレス線 (スキャン由来の揺らぎも許容)
 * - それ以外: paint (彩色)
 */
export function classifyRgbCategory(
  r: number,
  g: number,
  b: number,
  shadowHexSet?: ReadonlySet<string>,
  colorOverrides?: Readonly<Record<string, TgaOpaqueCategory>>
): TgaOpaqueCategory {
  const hex = rgbToHex(r, g, b);
  if (colorOverrides && colorOverrides[hex]) {
    return colorOverrides[hex];
  }
  if (shadowHexSet && shadowHexSet.has(hex)) {
    return 'shadow';
  }

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;

  // 主線 (黒線): 暗い無彩色 (黒 #000000 および黒系アンチエイリアス芯)
  if (max <= 60 && chroma <= 24) {
    return 'blackLine';
  }

  // 赤トレス線 (#FF0000 および赤系トレス線)
  if (r >= 165 && r - g >= 80 && r - b >= 80) {
    return 'traceRed';
  }

  // 青トレス線 (#0000FF および青系トレス線)
  if (b >= 165 && b - r >= 80 && b - g >= 80) {
    return 'traceBlue';
  }

  // 緑トレス線 (#00FF00 および緑系トレス線)
  if (g >= 145 && g - r >= 65 && g - b >= 65) {
    return 'traceGreen';
  }

  return 'paint';
}

/** 現在のフィルタ設定が「完全デフォルト (加工不要)」か判定する */
export function isTgaFilterDefault(state: TgaLayerFilterState): boolean {
  const vis = state.layerVisibility;
  const op = state.layerOpacity;
  for (const { id } of TGA_LAYER_META) {
    if (!vis[id] || op[id] < 100) return false;
  }
  if (state.hiddenColors.length > 0) return false;
  if (state.soloColor !== null) return false;
  if (state.highlightColor !== null) return false;
  if (state.highlightUnpaintedHoles) return false;
  return true;
}

/** Paintman のワンクリック表示プリセットに対応する設定差分を返す */
export function getPresetFilterPatch(
  preset: TgaViewPreset,
  current: TgaLayerFilterState
): Partial<TgaLayerFilterState> {
  const fullOpacity: Record<TgaLayerCategory, number> = {
    blackLine: 100,
    traceRed: 100,
    traceBlue: 100,
    traceGreen: 100,
    paint: 100,
    shadow: 100,
    background: 100,
  };

  switch (preset) {
    case 'all':
      return {
        layerVisibility: {
          blackLine: true,
          traceRed: true,
          traceBlue: true,
          traceGreen: true,
          paint: true,
          shadow: true,
          background: true,
        },
        layerOpacity: fullOpacity,
        hiddenColors: [],
        soloColor: null,
        highlightColor: null,
        highlightUnpaintedHoles: false,
        backgroundPreviewMode: 'inherit',
      };
    case 'lineartOnly':
      return {
        layerVisibility: {
          blackLine: true,
          traceRed: true,
          traceBlue: true,
          traceGreen: true,
          paint: false,
          shadow: false,
          background: true,
        },
        layerOpacity: fullOpacity,
        soloColor: null,
        highlightColor: null,
        highlightUnpaintedHoles: false,
      };
    case 'blackLineOnly':
      return {
        layerVisibility: {
          blackLine: true,
          traceRed: false,
          traceBlue: false,
          traceGreen: false,
          paint: false,
          shadow: false,
          background: true,
        },
        layerOpacity: fullOpacity,
        soloColor: null,
        highlightColor: null,
        highlightUnpaintedHoles: false,
      };
    case 'traceOnly':
      return {
        layerVisibility: {
          blackLine: false,
          traceRed: true,
          traceBlue: true,
          traceGreen: true,
          paint: false,
          shadow: false,
          background: true,
        },
        layerOpacity: fullOpacity,
        soloColor: null,
        highlightColor: null,
        highlightUnpaintedHoles: false,
      };
    case 'paintOnly':
      return {
        layerVisibility: {
          blackLine: false,
          traceRed: false,
          traceBlue: false,
          traceGreen: false,
          paint: true,
          shadow: true,
          background: true,
        },
        layerOpacity: fullOpacity,
        soloColor: null,
        highlightColor: null,
        highlightUnpaintedHoles: false,
        fillHiddenLineGaps: current.fillHiddenLineGaps,
      };
    case 'unpaintedCheck':
      return {
        layerVisibility: {
          blackLine: true,
          traceRed: true,
          traceBlue: true,
          traceGreen: true,
          paint: true,
          shadow: true,
          background: true,
        },
        layerOpacity: fullOpacity,
        soloColor: null,
        highlightColor: null,
        highlightUnpaintedHoles: true,
        backgroundPreviewMode: 'pink',
      };
  }
}

/**
 * TGA 画像内の使用色と各カテゴリのピクセル数を高速解析する。
 */
export function analyzeTgaColors(
  image: { width: number; height: number; data: Uint8ClampedArray },
  options?: {
    shadowHexes?: string[];
    colorOverrides?: Record<string, TgaOpaqueCategory>;
    maxColors?: number;
  }
): TgaAnalysisResult {
  const maxColors = options?.maxColors ?? 64;
  const shadowHexSet = new Set((options?.shadowHexes ?? []).map(normalizeHex));
  const overrides = options?.colorOverrides ?? {};

  const countsByPacked = new Map<number, number>();
  let backgroundPixels = 0;
  let totalOpaquePixels = 0;

  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];
    if (isTransparentOrPureWhite(r, g, b, a)) {
      backgroundPixels += 1;
      continue;
    }
    totalOpaquePixels += 1;
    const key = packRgb(r, g, b);
    countsByPacked.set(key, (countsByPacked.get(key) ?? 0) + 1);
  }

  const categoryCounts: Record<TgaLayerCategory, number> = {
    blackLine: 0,
    traceRed: 0,
    traceBlue: 0,
    traceGreen: 0,
    paint: 0,
    shadow: 0,
    background: backgroundPixels,
  };

  const allEntries: TgaColorEntry[] = [];
  for (const [packed, count] of countsByPacked) {
    const r = (packed >> 16) & 0xff;
    const g = (packed >> 8) & 0xff;
    const b = packed & 0xff;
    const hex = rgbToHex(r, g, b);
    const category = classifyRgbCategory(r, g, b, shadowHexSet, overrides);
    categoryCounts[category] += count;
    allEntries.push({
      hex,
      r,
      g,
      b,
      count,
      ratio: totalOpaquePixels > 0 ? count / totalOpaquePixels : 0,
      category,
      overridden: Boolean(overrides[hex]),
    });
  }

  allEntries.sort((a, b) => b.count - a.count || a.hex.localeCompare(b.hex));

  return {
    colors: allEntries.slice(0, maxColors),
    categoryCounts,
    totalOpaquePixels,
    backgroundPixels,
  };
}

/**
 * キャンバス外周に繋がっていない「閉じた未彩色領域 (塗り残し / 白抜けピンホール)」を検出する。
 * Paintman の塗り残し検査と同じく、キャラ外側の背景透過と内部の塗り残しを厳密に区別する。
 */
export function detectInteriorUnpaintedHoles(
  width: number,
  height: number,
  data: Uint8ClampedArray,
  maxHoles = 200
): UnpaintedHolesResult {
  const total = width * height;
  const mask = new Uint8Array(total);
  if (total === 0) return { mask, holes: [], totalHolePixels: 0 };

  // 1. 透過 / 純白マップ (1 = 背景候補)
  const isBg = new Uint8Array(total);
  for (let p = 0; p < total; p++) {
    const idx = p * 4;
    if (isTransparentOrPureWhite(data[idx], data[idx + 1], data[idx + 2], data[idx + 3])) {
      isBg[p] = 1;
    }
  }

  // 2. キャンバス 4 辺から BFS で「外側の背景」をマーク (2)
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const enqueueOuter = (p: number) => {
    if (isBg[p] === 1) {
      isBg[p] = 2;
      queue[tail++] = p;
    }
  };

  for (let x = 0; x < width; x++) {
    enqueueOuter(x);
    enqueueOuter((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueueOuter(y * width);
    enqueueOuter(y * width + (width - 1));
  }

  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    const y = (p - x) / width;
    if (x > 0 && isBg[p - 1] === 1) {
      isBg[p - 1] = 2;
      queue[tail++] = p - 1;
    }
    if (x + 1 < width && isBg[p + 1] === 1) {
      isBg[p + 1] = 2;
      queue[tail++] = p + 1;
    }
    if (y > 0 && isBg[p - width] === 1) {
      isBg[p - width] = 2;
      queue[tail++] = p - width;
    }
    if (y + 1 < height && isBg[p + width] === 1) {
      isBg[p + width] = 2;
      queue[tail++] = p + width;
    }
  }

  // 3. 残った isBg === 1 がすべて「キャラ内部の塗り残し (閉領域)」
  const holes: UnpaintedHole[] = [];
  let totalHolePixels = 0;
  let nextHoleId = 1;

  for (let p = 0; p < total; p++) {
    if (isBg[p] !== 1) continue;

    // 連結成分を抽出
    let compHead = 0;
    let compTail = 0;
    isBg[p] = 3;
    mask[p] = 1;
    queue[compTail++] = p;

    let minX = p % width;
    let maxX = minX;
    let minY = (p - minX) / width;
    let maxY = minY;
    let sumX = 0;
    let sumY = 0;

    while (compHead < compTail) {
      const cur = queue[compHead++];
      const cx = cur % width;
      const cy = (cur - cx) / width;
      sumX += cx;
      sumY += cy;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      if (cx > 0 && isBg[cur - 1] === 1) {
        isBg[cur - 1] = 3;
        mask[cur - 1] = 1;
        queue[compTail++] = cur - 1;
      }
      if (cx + 1 < width && isBg[cur + 1] === 1) {
        isBg[cur + 1] = 3;
        mask[cur + 1] = 1;
        queue[compTail++] = cur + 1;
      }
      if (cy > 0 && isBg[cur - width] === 1) {
        isBg[cur - width] = 3;
        mask[cur - width] = 1;
        queue[compTail++] = cur - width;
      }
      if (cy + 1 < height && isBg[cur + width] === 1) {
        isBg[cur + width] = 3;
        mask[cur + width] = 1;
        queue[compTail++] = cur + width;
      }
    }

    totalHolePixels += compTail;
    if (holes.length < maxHoles) {
      holes.push({
        id: nextHoleId++,
        count: compTail,
        minX,
        minY,
        maxX,
        maxY,
        cx: sumX / compTail,
        cy: sumY / compTail,
      });
    }
  }

  // 見つけにくい極小ピンホールから優先的に把握しやすいよう面積昇順で並べる
  holes.sort((a, b) => a.count - b.count);

  return { mask, holes, totalHolePixels };
}

/**
 * Paintman 仮想レイヤーフィルタを TGA 画像へ非破壊適用し、表示用 RGBA バッファを返す。
 */
export function applyTgaLayerFilter(
  image: { width: number; height: number; data: Uint8ClampedArray },
  state: TgaLayerFilterState,
  options?: { shadowHexes?: string[] }
): FilteredTgaResult {
  const { width, height, data } = image;
  const totalPixels = width * height;
  const out = new Uint8ClampedArray(data.length);

  const shadowHexSet = new Set((options?.shadowHexes ?? []).map(normalizeHex));
  const hiddenSet = new Set(state.hiddenColors.map(normalizeHex));
  const solo = state.soloColor ? normalizeHex(state.soloColor) : null;
  const highlight = state.highlightColor ? normalizeHex(state.highlightColor) : null;

  // 色 (packed RGB) ごとの有効不透明度倍率 (0..1) とカテゴリをメモ化して 4K でも高速処理
  const alphaScaleCache = new Map<number, number>();
  const isHiddenLineCache = new Map<number, boolean>();

  const hasAnyLineHidden =
    !state.layerVisibility.blackLine ||
    !state.layerVisibility.traceRed ||
    !state.layerVisibility.traceBlue ||
    !state.layerVisibility.traceGreen;
  const needLineGapFill = state.fillHiddenLineGaps && hasAnyLineHidden && !solo;
  const hiddenLineMask = needLineGapFill ? new Uint8Array(totalPixels) : null;

  const resolveColor = (r: number, g: number, b: number): { scale: number; hiddenLine: boolean } => {
    const packed = packRgb(r, g, b);
    const cached = alphaScaleCache.get(packed);
    if (cached !== undefined) {
      return { scale: cached, hiddenLine: isHiddenLineCache.get(packed) ?? false };
    }

    const hex = rgbToHex(r, g, b);
    const cat = classifyRgbCategory(r, g, b, shadowHexSet, state.colorOverrides);
    const isLineCat =
      cat === 'blackLine' || cat === 'traceRed' || cat === 'traceBlue' || cat === 'traceGreen';

    let scale = 1;
    if (solo !== null) {
      scale = hex === solo ? 1 : 0;
    } else {
      if (!state.layerVisibility[cat] || hiddenSet.has(hex)) {
        scale = 0;
      } else {
        scale = Math.max(0, Math.min(100, state.layerOpacity[cat])) / 100;
        if (highlight !== null && hex !== highlight) {
          scale *= 0.15;
        }
      }
    }

    const hiddenLine = isLineCat && scale === 0;
    alphaScaleCache.set(packed, scale);
    isHiddenLineCache.set(packed, hiddenLine);
    return { scale, hiddenLine };
  };

  for (let p = 0; p < totalPixels; p++) {
    const idx = p * 4;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const a = data[idx + 3];

    if (isTransparentOrPureWhite(r, g, b, a)) {
      out[idx] = 0;
      out[idx + 1] = 0;
      out[idx + 2] = 0;
      out[idx + 3] = 0;
      continue;
    }

    const { scale, hiddenLine } = resolveColor(r, g, b);
    if (hiddenLine && hiddenLineMask) {
      hiddenLineMask[p] = 1;
    }
    if (scale <= 0) {
      out[idx + 3] = 0;
      continue;
    }

    out[idx] = r;
    out[idx + 1] = g;
    out[idx + 2] = b;
    out[idx + 3] = Math.round(a * scale);
  }

  // 線画非表示時の線下補間プレビュー (最大 2px の線幅隙間を隣接する塗り色で仮埋め)
  if (hiddenLineMask) {
    let working = out;
    for (let pass = 0; pass < 2; pass++) {
      const next = new Uint8ClampedArray(working);
      let filledAny = false;
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const p = row + x;
          if (hiddenLineMask[p] !== 1) continue;
          const idx = p * 4;
          if (working[idx + 3] > 0) continue;

          // 4 近傍から表示中の塗りピクセルを探す
          let foundIdx = -1;
          if (x > 0 && working[(p - 1) * 4 + 3] > 0) foundIdx = (p - 1) * 4;
          else if (x + 1 < width && working[(p + 1) * 4 + 3] > 0) foundIdx = (p + 1) * 4;
          else if (y > 0 && working[(p - width) * 4 + 3] > 0) foundIdx = (p - width) * 4;
          else if (y + 1 < height && working[(p + width) * 4 + 3] > 0) foundIdx = (p + width) * 4;

          if (foundIdx >= 0) {
            next[idx] = working[foundIdx];
            next[idx + 1] = working[foundIdx + 1];
            next[idx + 2] = working[foundIdx + 2];
            next[idx + 3] = working[foundIdx + 3];
            filledAny = true;
          }
        }
      }
      working = next;
      if (!filledAny) break;
    }
    out.set(working);
  }

  // 塗り残し (閉領域ピンホール) 強調表示
  let holes: UnpaintedHole[] = [];
  if (state.highlightUnpaintedHoles) {
    const detected = detectInteriorUnpaintedHoles(width, height, data);
    holes = detected.holes;
    for (let p = 0; p < totalPixels; p++) {
      if (detected.mask[p] === 1) {
        const idx = p * 4;
        // 視認性の高い蛍光レッドマゼンタで塗り残し箇所を塗る
        out[idx] = 255;
        out[idx + 1] = 0;
        out[idx + 2] = 96;
        out[idx + 3] = 255;
      }
    }
  }

  return { data: out, holes };
}
