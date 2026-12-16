'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  Loader2,
  Maximize2,
  Scaling,
  Sparkles,
  X,
} from 'lucide-react';
import {
  AutoResizeSizeOption,
  CanvasDimensions,
  DocumentSettings,
  ProductAutoResizeConfig,
} from '@/types/designer';
import { CUSTOM_CANVAS_PROPERTIES, CanvasManager } from '../canvas/CanvasManager';
import {
  buildResizedDocumentSettings,
  ResizeAnalysis,
  ResizeMode,
  ResizeTargetSpec,
  transformCanvasJsonWithResize,
} from '../utils/resizeEngine';

import { enhancePrintImages, printPng, printSizes, rasterChecks } from '../utils/printResize';
import { mmToPx } from '../utils/dimensions';

interface ResizeDesignModalProps {
  isOpen: boolean;
  onClose: () => void;
  productName?: string;
  autoResizeConfig: ProductAutoResizeConfig | null;
  onCustomSize?: () => void;
  currentSettings: DocumentSettings;
  currentDimensions: CanvasDimensions;
  canvasManager: CanvasManager | null;
  onApplyResize: (params: {
    targetSpec: ResizeTargetSpec;
    mode: ResizeMode;
  }) => Promise<void>;
}

function getOrientation(width: number, height: number): 'Portrait' | 'Landscape' {
  return width >= height ? 'Landscape' : 'Portrait';
}

function sameDims(aW: number, aH: number, bW: number, bH: number): boolean {
  return Math.abs(aW - bW) < 0.25 && Math.abs(aH - bH) < 0.25;
}

export const ResizeDesignModal: React.FC<ResizeDesignModalProps> = ({
  isOpen,
  onClose,
  productName,
  autoResizeConfig,
  onCustomSize,
  currentSettings,
  currentDimensions,
  canvasManager,
  onApplyResize,
}) => {
  const sizes = useMemo(() => printSizes(autoResizeConfig?.sizes), [autoResizeConfig]);
  const dpi = Math.max(300, currentDimensions.dpi || 300);
  const [lowRes, setLowRes] = useState(0);
  const [enhance, setEnhance] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const job = React.useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  const allowCustom = Boolean(autoResizeConfig?.allow_custom_size);

  const [selectedPresetId, setSelectedPresetId] = useState<string>('custom');
  const [targetName, setTargetName] = useState<string>('');
  const [targetWidth, setTargetWidth] = useState<number>(currentDimensions.widthMm || 210);
  const [targetHeight, setTargetHeight] = useState<number>(currentDimensions.heightMm || 297);
  const [targetBleed, setTargetBleed] = useState<number | undefined>(undefined);
  const [targetSafeArea, setTargetSafeArea] = useState<number | undefined>(undefined);
  const [resizeMode, setResizeMode] = useState<ResizeMode>('normal');

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewAnalysis, setPreviewAnalysis] = useState<ResizeAnalysis | null>(null);
  const [isGeneratingPreview, setIsGeneratingPreview] = useState<boolean>(false);
  const [isApplying, setIsApplying] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Sync initial selection when modal opens
  useEffect(() => {
    if (!isOpen) return;
    setErrorMsg(null);
    setPreviewUrl(null);
    setPreviewAnalysis(null);

    const curW = Number(currentDimensions.widthMm) || 210;
    const curH = Number(currentDimensions.heightMm) || 297;

    const preset = sizes.find(s => sameDims(Math.min(s.width_mm, s.height_mm), Math.max(s.width_mm, s.height_mm),
      Math.min(curW, curH), Math.max(curW, curH))) ?? sizes.find(s => s.name.startsWith('A4')) ?? sizes[0];
    setSelectedPresetId(preset.id);
    setTargetName(preset.name);
    setTargetWidth(curW > curH ? Math.max(preset.width_mm, preset.height_mm) : Math.min(preset.width_mm, preset.height_mm));
    setTargetHeight(curW > curH ? Math.min(preset.width_mm, preset.height_mm) : Math.max(preset.width_mm, preset.height_mm));
    setTargetBleed(preset.bleed_mm ?? undefined);
    setTargetSafeArea(preset.safe_area_mm ?? undefined);
  }, [isOpen, sizes, currentDimensions.widthMm, currentDimensions.heightMm]);

  const validSize = Number.isFinite(targetWidth) && targetWidth > 0 && Number.isFinite(targetHeight) && targetHeight > 0;
  const currentBleed = Number(currentSettings.bleed ?? 3);
  const currentSafe = Number(currentSettings.safeArea ?? 3);

  const effectiveSpec: ResizeTargetSpec = useMemo(
    () => ({
      dpi,
      name: targetName || undefined,
      widthMm: Math.max(1, Number(targetWidth) || currentDimensions.widthMm),
      heightMm: Math.max(1, Number(targetHeight) || currentDimensions.heightMm),
      bleedMm: targetBleed !== undefined ? targetBleed : currentBleed,
      safeAreaMm: targetSafeArea !== undefined ? targetSafeArea : currentSafe,
      marginMm: currentSettings.margin,
    }),
    [dpi, targetName, targetWidth, targetHeight, targetBleed, targetSafeArea, currentDimensions.widthMm, currentDimensions.heightMm, currentBleed, currentSafe, currentSettings.margin]
  );

  const pixelWidth = mmToPx(effectiveSpec.widthMm, dpi);
  const pixelHeight = mmToPx(effectiveSpec.heightMm, dpi);
  const bleedPixels = 2 * mmToPx(effectiveSpec.bleedMm ?? 0, dpi);
  const tooLarge = (pixelWidth + bleedPixels) * (pixelHeight + bleedPixels) > 100_000_000 ||
    Math.max(pixelWidth, pixelHeight) + bleedPixels > 32767;
  const isTargetValid = validSize && !tooLarge;

  const isUnchangedSize = dpi === currentDimensions.dpi &&
    sameDims(effectiveSpec.widthMm, effectiveSpec.heightMm, currentDimensions.widthMm, currentDimensions.heightMm) &&
    Math.abs((effectiveSpec.bleedMm ?? currentBleed) - currentBleed) < 0.05 &&
    Math.abs((effectiveSpec.safeAreaMm ?? currentSafe) - currentSafe) < 0.05;

  // Render live offscreen preview of resized design whenever target size or mode changes
  useEffect(() => {
    if (!isOpen || !canvasManager || !isTargetValid) return;

    let cancelled = false;
    setIsGeneratingPreview(true);
    setEnhance(false);
    setPreviewAnalysis(null);
    setLowRes(0);

    const timer = window.setTimeout(async () => {
      try {
        const rawJson = canvasManager.getSerializableJson();
        const safeJson = await canvasManager.prepareBackendTemplateJson(rawJson);
        const { dimensions: nextDims } = buildResizedDocumentSettings(currentSettings, effectiveSpec);

        const result = await transformCanvasJsonWithResize(
          safeJson,
          currentDimensions,
          nextDims,
          resizeMode,
          CUSTOM_CANVAS_PROPERTIES,
          { renderPreview: true, previewMaxSidePx: 440, onResized: async canvas => {
            if (!cancelled) setLowRes(rasterChecks(canvas).length);
          } }
        );

        if (!cancelled) {
          setPreviewUrl(result.previewDataUrl ?? null);
          setPreviewAnalysis(result.analysis);
        }
      } catch (err) {
        if (!cancelled) {
          console.warn('Could not render resize preview:', err);
          setErrorMsg('Could not load the preview. Check the artwork images and try again.');
          setPreviewUrl(null);
        }
      } finally {
        if (!cancelled) {
          setIsGeneratingPreview(false);
        }
      }
    }, 90);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isOpen, canvasManager, isTargetValid, currentSettings, currentDimensions, effectiveSpec, resizeMode]);

  if (!isOpen) return null;

  const handleSelectPreset = (preset: AutoResizeSizeOption) => {
    setSelectedPresetId(preset.id);
    setTargetName(preset.name);
    const landscape = targetWidth > targetHeight;
    setTargetWidth(landscape ? Math.max(preset.width_mm, preset.height_mm) : Math.min(preset.width_mm, preset.height_mm));
    setTargetHeight(landscape ? Math.min(preset.width_mm, preset.height_mm) : Math.max(preset.width_mm, preset.height_mm));
    setTargetBleed(preset.bleed_mm ?? undefined);
    setTargetSafeArea(preset.safe_area_mm ?? undefined);
    setErrorMsg(null);
  };

  const handleSetOrientation = (orientation: 'Portrait' | 'Landscape') => {
    const w = Math.max(1, Number(targetWidth) || 1);
    const h = Math.max(1, Number(targetHeight) || 1);
    const shortSide = Math.min(w, h);
    const longSide = Math.max(w, h);
    if (orientation === 'Portrait') {
      setTargetWidth(shortSide);
      setTargetHeight(longSide);
    } else {
      setTargetWidth(longSide);
      setTargetHeight(shortSide);
    }
  };

  const handleApplyClick = async () => {
    if (!isTargetValid) {
      setErrorMsg('Please enter valid width and height dimensions.');
      return;
    }

    setErrorMsg(null);
    setIsApplying(true);
    try {
      await onApplyResize({
        targetSpec: effectiveSpec,
        mode: resizeMode,
      });
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to resize artwork.');
    } finally {
      setIsApplying(false);
    }
  };

  const downloadCopy = async () => {
    if (!canvasManager || downloading || isApplying) return;
    const controller = new AbortController();
    job.current = controller;
    setDownloading(true);
    setErrorMsg(null);
    try {
      const { dimensions } = buildResizedDocumentSettings(currentSettings, effectiveSpec);
      const json = await canvasManager.prepareBackendTemplateJson(canvasManager.getSerializableJson());
      await document.fonts.ready;
      await transformCanvasJsonWithResize(json, currentDimensions, dimensions, resizeMode, CUSTOM_CANVAS_PROPERTIES, {
        onResized: async canvas => {
          if (enhance && lowRes) await enhancePrintImages(canvas, dpi, controller.signal);
          const blob = await printPng(canvas, dimensions);
          controller.signal.throwIfAborted();
          const anchor = document.createElement('a');
          anchor.href = URL.createObjectURL(blob);
          anchor.download = [targetName || 'Artwork', dimensions.widthPx + 'x' + dimensions.heightPx, dpi + 'dpi'].join('-') + '.png';
          anchor.click();
          setTimeout(() => URL.revokeObjectURL(anchor.href), 30000);
        },
      });
    } catch (error) {
      if (!controller.signal.aborted) setErrorMsg(error instanceof Error ? error.message : 'Print export failed.');
    } finally {
      setDownloading(false);
    }
  };

  const origOrientation = getOrientation(currentDimensions.widthMm, currentDimensions.heightMm);
  const newOrientation = getOrientation(effectiveSpec.widthMm, effectiveSpec.heightMm);
  const scaleRatioX = effectiveSpec.widthMm / Math.max(1, currentDimensions.widthMm);
  const scaleRatioY = effectiveSpec.heightMm / Math.max(1, currentDimensions.heightMm);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isApplying) onClose();
      }}
    >
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 bg-gradient-to-r from-violet-50 via-white to-indigo-50 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-600 text-white shadow-sm">
              <Scaling className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">Resize &amp; Upscale</h2>
              <p className="text-xs text-slate-600">
                Product: <span className="font-semibold text-slate-800">{productName || currentSettings.name || 'Print Product'}</span>
                <span className="mx-1.5 text-slate-300">•</span>
                Current: {currentDimensions.widthMm} × {currentDimensions.heightMm} mm ({origOrientation})
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isApplying}
            onClick={onClose}
            aria-label="Close resize modal"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="grid flex-1 gap-6 overflow-y-auto p-6 lg:grid-cols-[1.15fr_0.85fr]" inert={downloading || isApplying}>
          {/* Left Column: Sizes, Orientation & Mode Selection */}
          <div className="space-y-5">
            {/* Paper &amp; product sizes */}
            {sizes.length > 0 && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                    Available Sizes
                  </span>
                  <span className="text-[11px] text-slate-400">Print sizes in mm</span>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {sizes.map((size) => {
                    const isSelected = selectedPresetId === size.id;
                    const isCurrentSize =
                      sameDims(size.width_mm, size.height_mm, currentDimensions.widthMm, currentDimensions.heightMm) ||
                      sameDims(size.height_mm, size.width_mm, currentDimensions.widthMm, currentDimensions.heightMm);

                    return (
                      <button
                        key={size.id}
                        type="button"
                        onClick={() => handleSelectPreset(size)}
                        className={`flex items-center justify-between rounded-xl border p-3 text-left transition ${
                          isSelected
                            ? 'border-violet-500 bg-violet-50/70 ring-1 ring-violet-300 shadow-2xs'
                            : 'border-slate-200 bg-white hover:border-violet-300 hover:bg-slate-50'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-bold text-slate-900">{size.name}</span>
                            {isCurrentSize && (
                              <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                                Current
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-[11px] text-slate-500">
                            {size.width_mm} × {size.height_mm} mm
                          </p>
                        </div>
                        <div
                          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                            isSelected
                              ? 'border-violet-600 bg-violet-600 text-white'
                              : 'border-slate-300 bg-white'
                          }`}
                        >
                          {isSelected && <Check className="h-3 w-3" />}
                        </div>
                      </button>
                    );
                  })}

                  {onCustomSize && (
                    <button type="button" onClick={onCustomSize} className="rounded-xl border border-dashed border-slate-300 p-3 text-left text-xs font-semibold text-violet-700 hover:bg-violet-50">
                      Custom size &amp; units
                    </button>
                  )}
                  {allowCustom && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedPresetId('custom');
                        setTargetName('Custom');
                        setTargetBleed(undefined);
                        setTargetSafeArea(undefined);
                      }}
                      className={`flex items-center justify-between rounded-xl border p-3 text-left transition ${
                        selectedPresetId === 'custom'
                          ? 'border-violet-500 bg-violet-50/70 ring-1 ring-violet-300 shadow-2xs'
                          : 'border-dashed border-slate-300 bg-white hover:border-violet-300 hover:bg-slate-50'
                      }`}
                    >
                      <div>
                        <span className="block text-xs font-bold text-slate-900">Custom Size</span>
                        <span className="mt-0.5 block text-[11px] text-slate-500">Enter width &amp; height</span>
                      </div>
                      <Maximize2 className="h-4 w-4 text-violet-600" />
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Custom Dimension Inputs (shown only when product permits custom sizes) */}
            {allowCustom && (selectedPresetId === 'custom' || sizes.length === 0) && (
              <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
                <label className="text-xs font-semibold text-slate-700">
                  Width (mm)
                  <input
                    type="number"
                    min={10}
                    max={20000}
                    step="any"
                    value={targetWidth}
                    onChange={(e) => {
                      setSelectedPresetId('custom');
                      setTargetName('Custom');
                      setTargetWidth(Number(e.target.value));
                    }}
                    className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-900 focus:border-violet-500 focus:outline-none"
                  />
                </label>
                <label className="text-xs font-semibold text-slate-700">
                  Height (mm)
                  <input
                    type="number"
                    min={10}
                    max={20000}
                    step="any"
                    value={targetHeight}
                    onChange={(e) => {
                      setSelectedPresetId('custom');
                      setTargetName('Custom');
                      setTargetHeight(Number(e.target.value));
                    }}
                    className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-900 focus:border-violet-500 focus:outline-none"
                  />
                </label>
              </div>
            )}

            {/* Portrait / Landscape Orientation */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
              <span className="text-xs font-semibold text-slate-700">Orientation</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleSetOrientation('Portrait')}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    newOrientation === 'Portrait'
                      ? 'bg-violet-600 text-white shadow-2xs'
                      : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  Portrait
                </button>
                <button
                  type="button"
                  onClick={() => handleSetOrientation('Landscape')}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    newOrientation === 'Landscape'
                      ? 'bg-violet-600 text-white shadow-2xs'
                      : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  Landscape
                </button>
                <button
                  type="button"
                  onClick={() =>
                    handleSetOrientation(newOrientation === 'Portrait' ? 'Landscape' : 'Portrait')
                  }
                  title="Swap width and height"
                  className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 transition hover:bg-slate-100"
                >
                  <ArrowLeftRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* Resize Method: Normal vs Smart Resize */}
            <div className="space-y-2.5">
              <span className="block text-xs font-bold uppercase tracking-wider text-slate-500">
                Choose Resize Method
              </span>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setResizeMode('normal')}
                  className={`flex flex-col justify-between rounded-xl border p-3.5 text-left transition ${
                    resizeMode === 'normal'
                      ? 'border-blue-500 bg-blue-50/60 ring-1 ring-blue-300'
                      : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-900">Fit design</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                      Proportional
                    </span>
                  </div>
                  <p className="mt-1.5 text-[11px] leading-relaxed text-slate-600">
                    Scales all elements, positions, fonts, images, and groups proportionally while keeping exact layout ratios.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setResizeMode('smart')}
                  className={`flex flex-col justify-between rounded-xl border p-3.5 text-left transition ${
                    resizeMode === 'smart'
                      ? 'border-violet-600 bg-violet-50/70 ring-1 ring-violet-300'
                      : 'border-slate-200 bg-white hover:border-violet-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1 text-xs font-bold text-slate-900">
                      <Sparkles className="h-3.5 w-3.5 text-violet-600" />
                      Smart Resize
                    </span>
                    <span className="rounded-full bg-violet-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                      Canva-Style
                    </span>
                  </div>
                  <p className="mt-1.5 text-[11px] leading-relaxed text-slate-600">
                    Reflows text, fits elements inside the safe margin, avoids new overlaps, and expands full-bleed backgrounds.
                  </p>
                </button>
              </div>
            </div>

            {(errorMsg || tooLarge) && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
                {tooLarge ? 'This size exceeds the designer’s canvas limit at the current DPI. Choose a smaller size.' : errorMsg}
              </div>
            )}
          </div>

          {/* Right Column: Dimensions Summary + Live Preview */}
          <div className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-slate-50/80 p-4">
            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <div className="rounded-xl border border-slate-200 bg-white p-2.5">
                <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  Original
                </span>
                <span className="mt-0.5 block font-bold text-slate-900">
                  {currentDimensions.widthMm} × {currentDimensions.heightMm} mm
                </span>
                <span className="text-[11px] text-slate-500">{origOrientation}</span>
              </div>
              <div className="rounded-xl border border-violet-200 bg-violet-50/50 p-2.5">
                <span className="block text-[10px] font-bold uppercase tracking-wider text-violet-600">
                  New Size
                </span>
                <span className="mt-0.5 block font-bold text-slate-900">
                  {effectiveSpec.widthMm} × {effectiveSpec.heightMm} mm
                </span>
                <span className="text-[11px] text-violet-700">
                  {newOrientation} ({Math.round(scaleRatioX * 100)}% × {Math.round(scaleRatioY * 100)}%)
                </span>
              </div>
            </div>

            {/* Live Preview Canvas */}
            <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-slate-200 bg-[#e8ecf2] p-4 min-h-[240px]">
              {isGeneratingPreview ? (
                <div className="flex flex-col items-center gap-2 text-slate-500">
                  <Loader2 className="h-6 w-6 animate-spin text-violet-600" />
                  <span className="text-xs font-medium">Generating resized preview...</span>
                </div>
              ) : previewUrl ? (
                <div className="relative flex items-center justify-center max-h-[240px] max-w-full">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={previewUrl}
                    alt="Resized design preview"
                    className="max-h-[225px] max-w-full rounded-xs bg-white object-contain shadow-lg ring-1 ring-red-400/70"
                  />
                </div>
              ) : (
                <div
                  className="flex flex-col items-center justify-center rounded-xs border border-dashed border-red-400 bg-white p-4 text-center shadow-sm"
                  style={{
                    aspectRatio: `${effectiveSpec.widthMm} / ${effectiveSpec.heightMm}`,
                    width: effectiveSpec.widthMm >= effectiveSpec.heightMm ? '180px' : '125px',
                  }}
                >
                  <span className="text-xs font-semibold text-slate-700">
                    {effectiveSpec.name || 'Target Layout'}
                  </span>
                  <span className="mt-1 text-[10px] text-slate-500">
                    {effectiveSpec.widthMm} × {effectiveSpec.heightMm} mm
                  </span>
                </div>
              )}

              <div className="mt-3 flex flex-wrap items-center justify-center gap-3 text-[10px] font-medium text-slate-500">
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-red-500" /> Bleed: {effectiveSpec.bleedMm ?? 3}mm
                </span>
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" /> Safe: {effectiveSpec.safeAreaMm ?? 3}mm
                </span>
                <span>{dpi} DPI</span>
              </div>
            </div>

            {/* Smart / Normal Resize Warnings (non-destructive) */}
            <div className="space-y-2 rounded-xl border border-violet-200 bg-white p-3 text-xs text-slate-700">
              <div className="flex items-center justify-between gap-2">
                <strong>Print PNG · Current page</strong>
                <span className="font-semibold text-violet-700">{pixelWidth} × {pixelHeight} px</span>
              </div>
              <p>Full resolution at {dpi} DPI, trimmed without bleed. Your original stays editable.</p>
              {lowRes > 0 && (
                <label className="flex items-start gap-2 rounded-lg bg-violet-50 p-2.5">
                  <input type="checkbox" className="mt-0.5 accent-violet-600" checked={enhance} onChange={event => setEnhance(event.target.checked)} />
                  <span><strong>AI upscale · {lowRes} low-resolution {lowRes === 1 ? 'image' : 'images'}</strong>
                    <span className="mt-1 block text-[11px]">Send these images to the server for 2× or 4× enhancement on this download. Fine details may change.</span>
                  </span>
                </label>
              )}
              <button type="button" disabled={downloading || isApplying || isGeneratingPreview || !isTargetValid || !canvasManager}
                onClick={() => void downloadCopy()}
                className="w-full rounded-lg bg-violet-100 py-2.5 font-bold text-violet-800 hover:bg-violet-200 disabled:opacity-50">
                {downloading ? 'Preparing print PNG…' : enhance && lowRes ? 'Upscale & download PNG' : 'Download resized PNG'}
              </button>
            </div>
            {previewAnalysis && previewAnalysis.warnings.length > 0 && (
              <div className="space-y-1.5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                <div className="flex items-center gap-1.5 font-bold">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0" />
                  <span>Review recommended after resize ({previewAnalysis.warnings.length})</span>
                </div>
                <ul className="space-y-1 pl-5 list-disc text-[11px] text-amber-800 max-h-24 overflow-y-auto">
                  {previewAnalysis.warnings.slice(0, 4).map((w, idx) => (
                    <li key={`${w.code}-${w.objectId || idx}`}>{w.message}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50 px-6 py-4">
          <p className="hidden text-xs text-slate-500 sm:block">
            Resize changes every page. Undo with <strong>Ctrl+Z</strong>.
          </p>
          <div className="ml-auto flex items-center gap-2.5">
            <button
              type="button"
              disabled={isApplying}
              onClick={onClose}
              className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={downloading || isApplying || !isTargetValid || isUnchangedSize}
              onClick={() => void handleApplyClick()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-5 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isApplying ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Resizing...</span>
                </>
              ) : (
                <>
                  <Scaling className="h-3.5 w-3.5" />
                  <span>Resize all pages</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ResizeDesignModal;
