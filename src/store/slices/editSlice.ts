/**
 * セル全体への一括加工とレイヤー管理
 */

import { StateCreator } from 'zustand';
import { convertWhiteToAlphaMatting } from '../../engine/paintAlgorithm';
import {
  createDefaultTgaLayerFilter,
  getPresetFilterPatch,
  normalizeHex,
} from '../../engine/tgaLayers';
import { PaintStore, EditSlice } from '../types';

/**
 * レイヤー ID の採番。
 *
 * ⚠️ Date.now() を使わないこと。separateLineartLayersGlobal は addLayer を
 * 3 回続けて呼ぶので、同じミリ秒に入ると 3 枚とも同じ ID になり、
 * 表示切替や削除が 3 枚まとめて効いてしまう (React のキーも重複する)。
 */
let layerSeq = 0;

export const createEditSlice: StateCreator<PaintStore, [], [], EditSlice> = (set, get) => ({
  replaceColorGlobal: (targetHex: string, newHex: string) => {
    const { triggerRender, saveUndoState, getActiveImage } = get();
    const currentImage = getActiveImage();
    if (!currentImage) return;

    saveUndoState(`色置換 ${targetHex} → ${newHex}`);

    const tr = parseInt(targetHex.slice(1, 3), 16) || 0;
    const tg = parseInt(targetHex.slice(3, 5), 16) || 0;
    const tb = parseInt(targetHex.slice(5, 7), 16) || 0;

    const nr = parseInt(newHex.slice(1, 3), 16) || 0;
    const ng = parseInt(newHex.slice(3, 5), 16) || 0;
    const nb = parseInt(newHex.slice(5, 7), 16) || 0;

    for (let i = 0; i < currentImage.data.length; i += 4) {
      if (
        currentImage.data[i] === tr &&
        currentImage.data[i + 1] === tg &&
        currentImage.data[i + 2] === tb
      ) {
        currentImage.data[i] = nr;
        currentImage.data[i + 1] = ng;
        currentImage.data[i + 2] = nb;
      }
    }

    triggerRender();
  },

  smoothLineartGlobal: () => {
    const { triggerRender, saveUndoState, getActiveImage } = get();
    const currentImage = getActiveImage();
    if (!currentImage) return;

    saveUndoState('主線平滑化 (Smoothing)');

    const width = currentImage.width;
    const height = currentImage.height;
    const data = currentImage.data;
    const temp = new Uint8ClampedArray(data);

    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = (y * width + x) * 4;
        if (temp[idx + 3] > 0) {
          let sumR = 0, sumG = 0, sumB = 0, count = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nIdx = ((y + dy) * width + (x + dx)) * 4;
              if (temp[nIdx + 3] > 0) {
                sumR += temp[nIdx];
                sumG += temp[nIdx + 1];
                sumB += temp[nIdx + 2];
                count++;
              }
            }
          }
          if (count > 0) {
            data[idx] = Math.round(sumR / count);
            data[idx + 1] = Math.round(sumG / count);
            data[idx + 2] = Math.round(sumB / count);
          }
        }
      }
    }

    triggerRender();
  },

  separateLineartLayersGlobal: () => {
    const { applyTgaViewPreset, isRightSidebarOpen, toggleRightSidebarOpen } = get();
    applyTgaViewPreset('lineartOnly');
    if (!isRightSidebarOpen) toggleRightSidebarOpen();
  },

  convertWhiteToAlphaGlobal: () => {
    const { triggerRender, saveUndoState, getActiveImage } = get();
    const currentImage = getActiveImage();
    if (!currentImage) return;

    saveUndoState('線画の透過・アルファ抽出 (Unmultiply Matting)');
    convertWhiteToAlphaMatting(currentImage.data);
    triggerRender();
  },

  layers: [
    { id: 'lineart', name: 'LineArt (線画)', visible: true, opacity: 100, locked: false },
    { id: 'paint', name: 'Paint (彩色)', visible: true, opacity: 100, locked: false },
    { id: 'shadow', name: 'Shadow (影)', visible: true, opacity: 100, locked: false },
  ],

  activeLayerId: 'paint',

  setActiveLayerId: (id) => set({ activeLayerId: id }),

  toggleLayerVisible: (id) =>
    set((state) => ({
      layers: state.layers.map((l) => (l.id === id ? { ...l, visible: !l.visible } : l)),
    })),

  setLayerOpacity: (id, opacity) =>
    set((state) => ({
      layers: state.layers.map((l) => (l.id === id ? { ...l, opacity } : l)),
    })),

  addLayer: (name) =>
    set((state) => ({
      layers: [
        ...state.layers,
        { id: `layer-${(layerSeq += 1)}`, name, visible: true, opacity: 100, locked: false },
      ],
    })),

  deleteLayer: (id) =>
    set((state) => ({
      layers: state.layers.filter((l) => l.id !== id),
    })),

  // --- Paintman TGA 仮想レイヤー分離表示 ---
  tgaLayerFilter: createDefaultTgaLayerFilter(),

  toggleTgaLayerVisible: (category) => {
    set((state) => ({
      tgaLayerFilter: {
        ...state.tgaLayerFilter,
        soloColor: null,
        layerVisibility: {
          ...state.tgaLayerFilter.layerVisibility,
          [category]: !state.tgaLayerFilter.layerVisibility[category],
        },
      },
    }));
    get().triggerRender();
  },

  setTgaLayerOpacity: (category, opacity) => {
    const clamped = Math.max(0, Math.min(100, Math.round(opacity)));
    set((state) => ({
      tgaLayerFilter: {
        ...state.tgaLayerFilter,
        layerOpacity: {
          ...state.tgaLayerFilter.layerOpacity,
          [category]: clamped,
        },
      },
    }));
    get().triggerRender();
  },

  applyTgaViewPreset: (preset) => {
    set((state) => ({
      tgaLayerFilter: {
        ...state.tgaLayerFilter,
        ...getPresetFilterPatch(preset, state.tgaLayerFilter),
      },
    }));
    get().triggerRender();
  },

  toggleTgaHiddenColor: (hex) => {
    const norm = normalizeHex(hex);
    set((state) => {
      const exists = state.tgaLayerFilter.hiddenColors.includes(norm);
      return {
        tgaLayerFilter: {
          ...state.tgaLayerFilter,
          soloColor: null,
          hiddenColors: exists
            ? state.tgaLayerFilter.hiddenColors.filter((c) => c !== norm)
            : [...state.tgaLayerFilter.hiddenColors, norm],
        },
      };
    });
    get().triggerRender();
  },

  setTgaSoloColor: (hex) => {
    const norm = hex ? normalizeHex(hex) : null;
    set((state) => ({
      tgaLayerFilter: {
        ...state.tgaLayerFilter,
        soloColor: state.tgaLayerFilter.soloColor === norm ? null : norm,
        highlightColor: null,
      },
    }));
    get().triggerRender();
  },

  setTgaHighlightColor: (hex) => {
    const norm = hex ? normalizeHex(hex) : null;
    set((state) => ({
      tgaLayerFilter: {
        ...state.tgaLayerFilter,
        highlightColor: state.tgaLayerFilter.highlightColor === norm ? null : norm,
        soloColor: null,
      },
    }));
    get().triggerRender();
  },

  setTgaColorCategoryOverride: (hex, category) => {
    const norm = normalizeHex(hex);
    set((state) => {
      const nextOverrides = { ...state.tgaLayerFilter.colorOverrides };
      if (category === null) {
        delete nextOverrides[norm];
      } else {
        nextOverrides[norm] = category;
      }
      return {
        tgaLayerFilter: {
          ...state.tgaLayerFilter,
          colorOverrides: nextOverrides,
        },
      };
    });
    get().triggerRender();
  },

  setTgaFillHiddenLineGaps: (enabled) => {
    set((state) => ({
      tgaLayerFilter: {
        ...state.tgaLayerFilter,
        fillHiddenLineGaps: enabled,
      },
    }));
    get().triggerRender();
  },

  setTgaHighlightUnpaintedHoles: (enabled) => {
    set((state) => ({
      tgaLayerFilter: {
        ...state.tgaLayerFilter,
        highlightUnpaintedHoles: enabled,
      },
    }));
    get().triggerRender();
  },

  setTgaBackgroundPreviewMode: (mode) => {
    set((state) => ({
      tgaLayerFilter: {
        ...state.tgaLayerFilter,
        backgroundPreviewMode: mode,
      },
    }));
    get().triggerRender();
  },

  resetTgaLayerFilter: () => {
    set({ tgaLayerFilter: createDefaultTgaLayerFilter() });
    get().triggerRender();
  },
});
