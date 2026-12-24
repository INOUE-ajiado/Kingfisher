import React, { useMemo, useState, useSyncExternalStore } from 'react';
import { usePaintStore } from '../../store/usePaintStore';
import {
  Layers,
  Eye,
  EyeOff,
  Info,
  ArrowUp,
  ArrowDown,
  FileCode,
  RotateCcw,
  Sparkles,
  Palette,
  Crosshair,
} from 'lucide-react';
import {
  analyzeTgaColors,
  detectInteriorUnpaintedHoles,
  isTgaFilterDefault,
  TGA_LAYER_META,
  TgaBackgroundPreviewMode,
  TgaOpaqueCategory,
  TgaViewPreset,
} from '../../engine/tgaLayers';
import { getRenderSignal, subscribeRenderSignal } from '../../engine/renderSignal';

const PRESET_BUTTONS: { id: TgaViewPreset; label: string; title: string }[] = [
  { id: 'all', label: '全表示', title: 'すべての線画・彩色・背景を通常表示に戻す' },
  { id: 'lineartOnly', label: '線画のみ', title: '黒主線と赤・青・緑トレス線だけを表示 (彩色を隠す)' },
  { id: 'blackLineOnly', label: '主線のみ', title: '黒主線だけを表示' },
  { id: 'traceOnly', label: 'トレスのみ', title: '赤・青・緑の色トレス線だけを表示' },
  { id: 'paintOnly', label: '彩色のみ', title: '彩色と影だけを表示 (線画を隠す)' },
  { id: 'unpaintedCheck', label: '塗り残し', title: '閉じた未彩色箇所 (白抜けピンホール) を強調表示' },
];

const BG_MODES: { id: TgaBackgroundPreviewMode; label: string; dot: string }[] = [
  { id: 'inherit', label: '標準', dot: 'linear-gradient(45deg,#94a3b8 25%,#e2e8f0 25%,#e2e8f0 50%,#94a3b8 50%,#94a3b8 75%,#e2e8f0 75%)' },
  { id: 'white', label: '白', dot: '#ffffff' },
  { id: 'black', label: '黒', dot: '#000000' },
  { id: 'pink', label: 'ピンク', dot: '#ff007f' },
  { id: 'green', label: '緑', dot: '#00c853' },
];

const CATEGORY_OPTIONS: { value: TgaOpaqueCategory; label: string }[] = [
  { value: 'blackLine', label: '黒線' },
  { value: 'traceRed', label: '赤線' },
  { value: 'traceBlue', label: '青線' },
  { value: 'traceGreen', label: '緑線' },
  { value: 'paint', label: '彩色' },
  { value: 'shadow', label: '影' },
];

export const LayerPanel: React.FC = () => {
  const {
    psdLayers,
    activePsdLayerId,
    setActivePsdLayerId,
    togglePsdLayerVisibility,
    setPsdLayerOpacity,
    setPsdLayerBlendMode,
    reorderPsdLayers,
    currentImage,
    splitImage,
    activeViewIndex,
    palettes,
    setCurrentColor,
    tgaLayerFilter,
    toggleTgaLayerVisible,
    setTgaLayerOpacity,
    applyTgaViewPreset,
    toggleTgaHiddenColor,
    setTgaSoloColor,
    setTgaHighlightColor,
    setTgaColorCategoryOverride,
    setTgaFillHiddenLineGaps,
    setTgaHighlightUnpaintedHoles,
    setTgaBackgroundPreviewMode,
    resetTgaLayerFilter,
  } = usePaintStore();

  const [tgaTab, setTgaTab] = useState<'layers' | 'colors'>('layers');
  const renderTick = useSyncExternalStore(subscribeRenderSignal, getRenderSignal);

  const hasPsdLayers = psdLayers && psdLayers.length > 0;
  const activeTgaImage = !hasPsdLayers ? (activeViewIndex === 1 && splitImage ? splitImage : currentImage) : null;
  const shadowHexes = useMemo(() => palettes.shadow.map((p) => p.color.hex), [palettes.shadow]);

  const analysis = useMemo(() => {
    if (!activeTgaImage) return null;
    return analyzeTgaColors(activeTgaImage, {
      shadowHexes,
      colorOverrides: tgaLayerFilter.colorOverrides,
      maxColors: 64,
    });
    // renderTick は同一 Image バッファへの描画・塗りつぶし更新を反映するため依存に含める
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTgaImage, renderTick, shadowHexes, tgaLayerFilter.colorOverrides]);

  const holeCount = useMemo(() => {
    if (!activeTgaImage || !tgaLayerFilter.highlightUnpaintedHoles) return null;
    return detectInteriorUnpaintedHoles(activeTgaImage.width, activeTgaImage.height, activeTgaImage.data).holes.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTgaImage, renderTick, tgaLayerFilter.highlightUnpaintedHoles]);

  const isFiltered =
    !isTgaFilterDefault(tgaLayerFilter) ||
    tgaLayerFilter.backgroundPreviewMode !== 'inherit' ||
    tgaLayerFilter.fillHiddenLineGaps ||
    Object.keys(tgaLayerFilter.colorOverrides).length > 0;

  return (
    <div className="bg-white dark:bg-slate-900 border-b border-slate-300 dark:border-slate-800 flex flex-col select-none p-1.5 min-h-[180px]">
      {/* ヘッダー */}
      <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 pb-1 border-b border-slate-200 dark:border-slate-700 mb-1.5 flex items-center justify-between gap-1">
        <div
          className="flex items-center gap-1.5 cursor-help truncate"
          title={
            hasPsdLayers
              ? 'PSD / PDF ファイルから抽出された実体レイヤーです。可視性・不透明度・重ね順がリアルタイムにキャンバスへ反映されます。'
              : 'Paintman 方式の非破壊 TGA 分離表示です。1 枚の TGA から黒主線・赤/青/緑トレス線・彩色・影・背景や各使用色を個別に分けて確認できます (元データは変更されません)。'
          }
        >
          {hasPsdLayers ? (
            <>
              <FileCode className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 flex-shrink-0" />
              <span className="truncate">
                {psdLayers[0]?.id.startsWith('pdf-page-')
                  ? `PDF ページ (${psdLayers.length})`
                  : `PSD レイヤー (${psdLayers.length})`}
              </span>
            </>
          ) : (
            <>
              <Layers className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 flex-shrink-0" />
              <span className="truncate">Paintman 分離表示 (TGA)</span>
            </>
          )}
          <Info className="w-3 h-3 text-slate-400 flex-shrink-0" />
        </div>

        {!hasPsdLayers && (
          <button
            onClick={resetTgaLayerFilter}
            disabled={!isFiltered}
            title="分離表示をすべて標準へ戻す"
            className={`px-1.5 py-0.5 rounded text-[10px] font-bold flex items-center gap-0.5 transition-colors flex-shrink-0 ${
              isFiltered
                ? 'bg-blue-600 text-white hover:bg-blue-500'
                : 'text-slate-400 dark:text-slate-600 cursor-default'
            }`}
          >
            <RotateCcw className="w-2.5 h-2.5" />
            <span>戻す</span>
          </button>
        )}
      </div>

      {/* PSD / PDF レイヤー・ページの一覧表示 */}
      {hasPsdLayers ? (
        <div className="flex-1 overflow-y-auto space-y-1">
          {psdLayers.map((layer, index) => {
            const isActive = layer.id === activePsdLayerId;
            const isPdf = layer.id.startsWith('pdf-page-');
            return (
              <div
                key={layer.id}
                onClick={() => {
                  setActivePsdLayerId(layer.id);
                  if (isPdf && !layer.visible) {
                    togglePsdLayerVisibility(layer.id);
                  }
                }}
                className={`p-1.5 rounded flex items-center justify-between text-xs cursor-pointer border transition-colors ${
                  isActive
                    ? 'bg-indigo-50 dark:bg-indigo-900/40 border-indigo-500 font-semibold text-indigo-900 dark:text-indigo-200'
                    : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                <div className="flex items-center gap-2 truncate">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePsdLayerVisibility(layer.id);
                    }}
                    title={layer.visible ? '非表示にする' : '表示する'}
                    className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  >
                    {layer.visible ? (
                      <Eye className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                    ) : (
                      <EyeOff className="w-3.5 h-3.5 text-slate-400 dark:text-slate-600" />
                    )}
                  </button>
                  <span className="truncate font-semibold text-[11px]">{layer.name}</span>
                </div>

                <div className="flex items-center gap-1.5">
                  <select
                    value={layer.blendMode || 'normal'}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      e.stopPropagation();
                      setPsdLayerBlendMode(layer.id, e.target.value);
                    }}
                    className="text-[10px] bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded px-1 py-0.5 text-slate-700 dark:text-slate-200"
                    title="合成モード (Blend Mode)"
                  >
                    <option value="normal">通常</option>
                    <option value="multiply">乗算</option>
                    <option value="screen">スクリーン</option>
                    <option value="overlay">オーバーレイ</option>
                    <option value="darken">比較(暗)</option>
                    <option value="lighten">比較(明)</option>
                    <option value="color-dodge">覆い焼き</option>
                    <option value="color-burn">焼き込み</option>
                    <option value="hard-light">ハードライト</option>
                    <option value="soft-light">ソフトライト</option>
                  </select>
                  <span className="text-[10px] font-mono text-slate-400 font-bold">
                    {Math.round(layer.opacity * 100)}%
                  </span>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={layer.opacity}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setPsdLayerOpacity(layer.id, Number(e.target.value))}
                    className="w-12 accent-indigo-600 cursor-pointer"
                    title={`不透明度: ${Math.round(layer.opacity * 100)}%`}
                  />
                  <div className="flex items-center gap-0.5">
                    <button
                      disabled={index === 0}
                      onClick={(e) => {
                        e.stopPropagation();
                        reorderPsdLayers(index, index - 1);
                      }}
                      title="前面へ移動"
                      className="p-0.5 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-30 rounded"
                    >
                      <ArrowUp className="w-3 h-3 text-slate-500" />
                    </button>
                    <button
                      disabled={index === psdLayers.length - 1}
                      onClick={(e) => {
                        e.stopPropagation();
                        reorderPsdLayers(index, index + 1);
                      }}
                      title="背面へ移動"
                      className="p-0.5 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-30 rounded"
                    >
                      <ArrowDown className="w-3 h-3 text-slate-500" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        /* Paintman 完全再現 TGA 分離表示パネル */
        <div className="flex-1 flex flex-col gap-1.5 min-h-0">
          {/* 1. Paintman ワンクリック表示プリセット */}
          <div className="grid grid-cols-3 gap-1">
            {PRESET_BUTTONS.map((p) => {
              const active =
                (p.id === 'unpaintedCheck' && tgaLayerFilter.highlightUnpaintedHoles) ||
                (p.id === 'all' && isTgaFilterDefault(tgaLayerFilter) && tgaLayerFilter.backgroundPreviewMode === 'inherit') ||
                (p.id === 'lineartOnly' &&
                  tgaLayerFilter.layerVisibility.blackLine &&
                  tgaLayerFilter.layerVisibility.traceRed &&
                  !tgaLayerFilter.layerVisibility.paint &&
                  !tgaLayerFilter.layerVisibility.shadow) ||
                (p.id === 'blackLineOnly' &&
                  tgaLayerFilter.layerVisibility.blackLine &&
                  !tgaLayerFilter.layerVisibility.traceRed &&
                  !tgaLayerFilter.layerVisibility.paint) ||
                (p.id === 'traceOnly' &&
                  !tgaLayerFilter.layerVisibility.blackLine &&
                  tgaLayerFilter.layerVisibility.traceRed &&
                  !tgaLayerFilter.layerVisibility.paint) ||
                (p.id === 'paintOnly' &&
                  !tgaLayerFilter.layerVisibility.blackLine &&
                  !tgaLayerFilter.layerVisibility.traceRed &&
                  tgaLayerFilter.layerVisibility.paint);

              return (
                <button
                  key={p.id}
                  onClick={() => applyTgaViewPreset(p.id)}
                  title={p.title}
                  className={`py-1 px-1 rounded text-[10px] font-bold border transition-colors truncate ${
                    active
                      ? p.id === 'unpaintedCheck'
                        ? 'bg-pink-600 text-white border-pink-500'
                        : 'bg-blue-600 text-white border-blue-500'
                      : 'bg-slate-50 dark:bg-slate-800/70 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          {/* 2. タブ切替 (レイヤー分離 / 使用色一覧) */}
          <div className="flex gap-1 border-b border-slate-200 dark:border-slate-700 pb-1">
            <button
              onClick={() => setTgaTab('layers')}
              className={`flex-1 py-0.5 rounded text-[10px] font-bold flex items-center justify-center gap-1 transition-colors ${
                tgaTab === 'layers'
                  ? 'bg-blue-500/15 text-blue-700 dark:text-blue-300'
                  : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
              }`}
            >
              <Layers className="w-3 h-3" />
              <span>レイヤー分離</span>
            </button>
            <button
              onClick={() => setTgaTab('colors')}
              className={`flex-1 py-0.5 rounded text-[10px] font-bold flex items-center justify-center gap-1 transition-colors ${
                tgaTab === 'colors'
                  ? 'bg-blue-500/15 text-blue-700 dark:text-blue-300'
                  : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
              }`}
            >
              <Palette className="w-3 h-3" />
              <span>使用色 ({analysis?.colors.length ?? 0})</span>
            </button>
          </div>

          {tgaTab === 'layers' ? (
            <div className="flex-1 overflow-y-auto space-y-1 pr-0.5">
              {/* 7 カテゴリの仮想レイヤー一覧 */}
              {TGA_LAYER_META.map((meta) => {
                const visible = tgaLayerFilter.layerVisibility[meta.id];
                const opacity = tgaLayerFilter.layerOpacity[meta.id];
                const pxCount = analysis?.categoryCounts[meta.id] ?? 0;
                const hasPixels = pxCount > 0;

                return (
                  <div
                    key={meta.id}
                    className={`px-1.5 py-1 rounded flex items-center justify-between gap-1 text-[11px] border transition-colors ${
                      visible
                        ? 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'
                        : 'bg-slate-100/50 dark:bg-slate-900/50 border-slate-200/60 dark:border-slate-800 text-slate-400 dark:text-slate-500'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <button
                        onClick={() => toggleTgaLayerVisible(meta.id)}
                        title={visible ? `${meta.label} を非表示` : `${meta.label} を表示`}
                        className="flex-shrink-0 text-slate-400 hover:text-blue-500"
                      >
                        {visible ? (
                          <Eye className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                        ) : (
                          <EyeOff className="w-3.5 h-3.5 text-slate-400 dark:text-slate-600" />
                        )}
                      </button>
                      <span
                        className="w-2.5 h-2.5 rounded-sm border border-black/20 dark:border-white/20 flex-shrink-0"
                        style={{ backgroundColor: meta.swatch }}
                      />
                      <span className="truncate font-medium">{meta.label}</span>
                      {analysis && (
                        <span
                          className={`text-[9px] font-mono px-1 rounded flex-shrink-0 ${
                            hasPixels
                              ? 'bg-slate-200/80 dark:bg-slate-700 text-slate-600 dark:text-slate-300'
                              : 'text-slate-400 dark:text-slate-600'
                          }`}
                        >
                          {hasPixels
                            ? pxCount >= 1000
                              ? `${(pxCount / 1000).toFixed(1)}k`
                              : `${pxCount}`
                            : '0'}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1 flex-shrink-0">
                      <input
                        type="range"
                        min="0"
                        max="100"
                        step="5"
                        value={opacity}
                        onChange={(e) => setTgaLayerOpacity(meta.id, Number(e.target.value))}
                        className="w-12 accent-blue-600 cursor-pointer"
                        title={`${meta.label} の不透明度: ${opacity}%`}
                      />
                      <span className="text-[9px] font-mono text-slate-400 w-7 text-right">{opacity}%</span>
                    </div>
                  </div>
                );
              })}

              {/* Paintman 検査オプション */}
              <div className="pt-1.5 mt-1 border-t border-slate-200 dark:border-slate-700 space-y-1.5">
                {/* 背景色切替 */}
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">背景色:</span>
                  <div className="flex items-center gap-1">
                    {BG_MODES.map((m) => (
                      <button
                        key={m.id}
                        onClick={() => setTgaBackgroundPreviewMode(m.id)}
                        title={`背景プレビュー: ${m.label}`}
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold flex items-center gap-1 border transition-colors ${
                          tgaLayerFilter.backgroundPreviewMode === m.id
                            ? 'border-blue-500 bg-blue-500/15 text-blue-700 dark:text-blue-300'
                            : 'border-slate-200 dark:border-slate-700 text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                        }`}
                      >
                        <span
                          className="w-2 h-2 rounded-full border border-black/20"
                          style={{ background: m.dot }}
                        />
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 線消し補間 & 塗り残しピンホール強調 */}
                <label className="flex items-center justify-between gap-1 text-[10px] text-slate-600 dark:text-slate-300 cursor-pointer">
                  <span className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={tgaLayerFilter.fillHiddenLineGaps}
                      onChange={(e) => setTgaFillHiddenLineGaps(e.target.checked)}
                      className="accent-blue-600"
                    />
                    <span>線画非表示時に線下を塗り色で仮補間</span>
                  </span>
                </label>

                <label className="flex items-center justify-between gap-1 text-[10px] text-slate-600 dark:text-slate-300 cursor-pointer">
                  <span className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={tgaLayerFilter.highlightUnpaintedHoles}
                      onChange={(e) => setTgaHighlightUnpaintedHoles(e.target.checked)}
                      className="accent-pink-600"
                    />
                    <Crosshair className="w-3 h-3 text-pink-500" />
                    <span>塗り残しピンホール強調</span>
                  </span>
                  {holeCount !== null && (
                    <span
                      className={`px-1.5 py-0.5 rounded font-mono font-bold text-[9px] ${
                        holeCount > 0
                          ? 'bg-pink-600 text-white'
                          : 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                      }`}
                    >
                      {holeCount > 0 ? `${holeCount}か所` : 'なし'}
                    </span>
                  )}
                </label>
              </div>
            </div>
          ) : (
            /* 使用色一覧タブ (単色ソロ / ハイライト / 個別非表示 / カテゴリ手動変更) */
            <div className="flex-1 overflow-y-auto space-y-1 pr-0.5">
              {!analysis || analysis.colors.length === 0 ? (
                <p className="text-[10px] text-slate-400 text-center py-6">
                  TGA 画像を開くと使用色がここに自動一覧表示されます
                </p>
              ) : (
                <>
                  {(tgaLayerFilter.soloColor || tgaLayerFilter.highlightColor) && (
                    <div className="flex items-center justify-between px-1.5 py-1 rounded bg-blue-500/15 text-blue-700 dark:text-blue-300 text-[10px]">
                      <span>
                        {tgaLayerFilter.soloColor
                          ? `単色表示中: ${tgaLayerFilter.soloColor}`
                          : `強調表示中: ${tgaLayerFilter.highlightColor}`}
                      </span>
                      <button
                        onClick={() => {
                          if (tgaLayerFilter.soloColor) setTgaSoloColor(null);
                          if (tgaLayerFilter.highlightColor) setTgaHighlightColor(null);
                        }}
                        className="underline font-bold"
                      >
                        解除
                      </button>
                    </div>
                  )}

                  {analysis.colors.map((entry) => {
                    const isHidden = tgaLayerFilter.hiddenColors.includes(entry.hex);
                    const isSolo = tgaLayerFilter.soloColor === entry.hex;
                    const isHighlight = tgaLayerFilter.highlightColor === entry.hex;

                    return (
                      <div
                        key={entry.hex}
                        className={`px-1.5 py-1 rounded flex items-center justify-between gap-1 text-[10px] border transition-colors ${
                          isSolo || isHighlight
                            ? 'bg-blue-50 dark:bg-blue-900/40 border-blue-500'
                            : isHidden
                              ? 'bg-slate-100/50 dark:bg-slate-900/50 border-slate-200/50 dark:border-slate-800 opacity-50'
                              : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <button
                            onClick={() => toggleTgaHiddenColor(entry.hex)}
                            title={isHidden ? 'この色を表示' : 'この色を非表示'}
                            className="text-slate-400 hover:text-blue-500 flex-shrink-0"
                          >
                            {isHidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3 text-blue-500" />}
                          </button>
                          <button
                            onClick={() =>
                              setCurrentColor({ r: entry.r, g: entry.g, b: entry.b, a: 255, hex: entry.hex })
                            }
                            title={`${entry.hex} を描画色に設定`}
                            className="w-3.5 h-3.5 rounded-sm border border-black/30 dark:border-white/30 flex-shrink-0 hover:scale-110 transition-transform"
                            style={{ backgroundColor: entry.hex }}
                          />
                          <span className="font-mono text-slate-700 dark:text-slate-200 truncate">{entry.hex}</span>
                          <span className="font-mono text-[9px] text-slate-400 flex-shrink-0">
                            {entry.ratio >= 0.001 ? `${(entry.ratio * 100).toFixed(1)}%` : '<0.1%'}
                          </span>
                        </div>

                        <div className="flex items-center gap-1 flex-shrink-0">
                          <button
                            onClick={() => setTgaSoloColor(entry.hex)}
                            title="単色ソロ表示 (この色だけ表示)"
                            className={`px-1 py-0.5 rounded font-bold text-[9px] border ${
                              isSolo
                                ? 'bg-blue-600 text-white border-blue-500'
                                : 'bg-white dark:bg-slate-700 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-600 hover:border-blue-400'
                            }`}
                          >
                            S
                          </button>
                          <button
                            onClick={() => setTgaHighlightColor(entry.hex)}
                            title="この色を強調表示 (他色を15%に落とす)"
                            className={`p-0.5 rounded border ${
                              isHighlight
                                ? 'bg-amber-500 text-slate-950 border-amber-400'
                                : 'bg-white dark:bg-slate-700 text-slate-500 dark:text-slate-300 border-slate-300 dark:border-slate-600 hover:border-amber-400'
                            }`}
                          >
                            <Sparkles className="w-2.5 h-2.5" />
                          </button>
                          <select
                            value={entry.category}
                            onChange={(e) => setTgaColorCategoryOverride(entry.hex, e.target.value as TgaOpaqueCategory)}
                            title="この色の分離カテゴリを変更 (色トレス線や影色の手動割当)"
                            className="text-[9px] bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded px-1 py-0.5 text-slate-700 dark:text-slate-200"
                          >
                            {CATEGORY_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
