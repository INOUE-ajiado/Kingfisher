import { describe, it, expect } from 'vitest';
import {
  analyzeTgaColors,
  applyTgaLayerFilter,
  classifyRgbCategory,
  createDefaultTgaLayerFilter,
  detectInteriorUnpaintedHoles,
  getPresetFilterPatch,
  isTgaFilterDefault,
} from './tgaLayers';

function makeImage(width: number, height: number, pixels: [number, number, number, number][]) {
  const data = new Uint8ClampedArray(width * height * 4);
  pixels.forEach(([r, g, b, a], idx) => {
    data[idx * 4] = r;
    data[idx * 4 + 1] = g;
    data[idx * 4 + 2] = b;
    data[idx * 4 + 3] = a;
  });
  return { width, height, data };
}

describe('Paintman TGA 仮想レイヤー分類', () => {
  it('黒主線・赤/青/緑トレス線・彩色・影・手動上書きを正しく判定する', () => {
    expect(classifyRgbCategory(0, 0, 0)).toBe('blackLine');
    expect(classifyRgbCategory(30, 30, 30)).toBe('blackLine');
    expect(classifyRgbCategory(255, 0, 0)).toBe('traceRed');
    expect(classifyRgbCategory(0, 0, 255)).toBe('traceBlue');
    expect(classifyRgbCategory(0, 220, 0)).toBe('traceGreen');
    expect(classifyRgbCategory(245, 210, 185)).toBe('paint');
    expect(classifyRgbCategory(254, 254, 254)).toBe('paint'); // 白目 (254) は彩色扱い

    const shadowSet = new Set(['#D29B7B']);
    expect(classifyRgbCategory(0xd2, 0x9b, 0x7b, shadowSet)).toBe('shadow');

    // 色トレス線 (茶色) を手動で黒主線カテゴリへ上書き
    expect(classifyRgbCategory(0x4a, 0x2b, 0x1d, shadowSet, { '#4A2B1D': 'blackLine' })).toBe('blackLine');
  });

  it('使用色一覧とカテゴリ別ピクセル数を正確に集計する', () => {
    const img = makeImage(3, 2, [
      [255, 255, 255, 255], // 背景(純白)
      [0, 0, 0, 255],       // 黒主線
      [255, 0, 0, 255],     // 赤トレス
      [240, 200, 160, 255], // 彩色
      [240, 200, 160, 255], // 彩色
      [0, 0, 255, 255],     // 青トレス
    ]);

    const res = analyzeTgaColors(img);
    expect(res.backgroundPixels).toBe(1);
    expect(res.totalOpaquePixels).toBe(5);
    expect(res.categoryCounts.blackLine).toBe(1);
    expect(res.categoryCounts.traceRed).toBe(1);
    expect(res.categoryCounts.traceBlue).toBe(1);
    expect(res.categoryCounts.paint).toBe(2);
    expect(res.colors[0].hex).toBe('#F0C8A0');
    expect(res.colors[0].count).toBe(2);
  });

  it('「線画のみ」「彩色のみ」「線下補間」「単色ソロ」を非破壊で切り替える', () => {
    // 3x1: [彩色, 黒線, 彩色]
    const img = makeImage(3, 1, [
      [240, 200, 160, 255],
      [0, 0, 0, 255],
      [240, 200, 160, 255],
    ]);

    const base = createDefaultTgaLayerFilter();
    expect(isTgaFilterDefault(base)).toBe(true);

    // 線画のみ: 中央の黒線のみ表示
    const lineOnly = { ...base, ...getPresetFilterPatch('lineartOnly', base) };
    const outLine = applyTgaLayerFilter(img, lineOnly);
    expect(outLine.data[3]).toBe(0);
    expect(outLine.data[7]).toBe(255);
    expect(outLine.data[11]).toBe(0);

    // 彩色のみ (線下補間なし): 中央の黒線は透過になる
    const paintOnly = { ...base, ...getPresetFilterPatch('paintOnly', base), fillHiddenLineGaps: false };
    const outPaint = applyTgaLayerFilter(img, paintOnly);
    expect(outPaint.data[3]).toBe(255);
    expect(outPaint.data[7]).toBe(0);
    expect(outPaint.data[11]).toBe(255);

    // 彩色のみ (線下補間あり): 中央の 1px 線隙間が隣接する肌色で仮埋めされる
    const paintFilled = { ...paintOnly, fillHiddenLineGaps: true };
    const outFilled = applyTgaLayerFilter(img, paintFilled);
    expect(outFilled.data[4]).toBe(240);
    expect(outFilled.data[5]).toBe(200);
    expect(outFilled.data[6]).toBe(160);
    expect(outFilled.data[7]).toBe(255);

    // 単色ソロ表示
    const soloState = { ...base, soloColor: '#000000' };
    const outSolo = applyTgaLayerFilter(img, soloState);
    expect(outSolo.data[3]).toBe(0);
    expect(outSolo.data[7]).toBe(255);
    expect(outSolo.data[11]).toBe(0);
  });

  it('外側の透過背景とキャラ内部の閉じた塗り残し (ピンホール) を区別して検出する', () => {
    // 5x5: 外周は白背景、内側に黒線の枠 (3x3)、中央 (2,2) が閉じた白抜け (塗り残し 1px)
    const W: [number, number, number, number] = [255, 255, 255, 0];
    const K: [number, number, number, number] = [0, 0, 0, 255];
    const pixels: [number, number, number, number][] = [
      W, W, W, W, W,
      W, K, K, K, W,
      W, K, W, K, W,
      W, K, K, K, W,
      W, W, W, W, W,
    ];
    const img = makeImage(5, 5, pixels);
    const detected = detectInteriorUnpaintedHoles(5, 5, img.data);

    expect(detected.holes).toHaveLength(1);
    expect(detected.holes[0].count).toBe(1);
    expect(detected.holes[0].cx).toBe(2);
    expect(detected.holes[0].cy).toBe(2);
    expect(detected.mask[2 * 5 + 2]).toBe(1);
    expect(detected.mask[0]).toBe(0); // 外側背景は塗り残し扱いしない

    // フィルタ適用で塗り残し箇所だけが蛍光赤マゼンタになる
    const checkState = {
      ...createDefaultTgaLayerFilter(),
      ...getPresetFilterPatch('unpaintedCheck', createDefaultTgaLayerFilter()),
    };
    const filtered = applyTgaLayerFilter(img, checkState);
    expect(filtered.holes).toHaveLength(1);
    const holeIdx = (2 * 5 + 2) * 4;
    expect(filtered.data[holeIdx]).toBe(255);
    expect(filtered.data[holeIdx + 1]).toBe(0);
    expect(filtered.data[holeIdx + 2]).toBe(96);
    expect(filtered.data[holeIdx + 3]).toBe(255);
  });
});
