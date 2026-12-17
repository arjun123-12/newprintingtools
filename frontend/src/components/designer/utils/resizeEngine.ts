import { loadVerified } from '../canvas/templateRestore';
import {
  Canvas,
  FabricImage,
  FabricObject,
  Gradient,
  Group,
  IText,
  Point,
  StaticCanvas,
  Textbox,
} from 'fabric';
import {
  CanvasDimensions,
  DocumentSettings,
} from '@/types/designer';
import { PrintLayoutConfig } from '@/types/folding';
import { calculateCanvasDimensions, mmToPx } from './dimensions';

export type ResizeMode = 'normal' | 'smart';

export interface ResizeTargetSpec {
  dpi?: number;
  name?: string;
  widthMm: number;
  heightMm: number;
  bleedMm?: number;
  safeAreaMm?: number;
  marginMm?: number;
}

export interface ResizeWarning {
  code: 'text-overflow' | 'overlap' | 'safe-area' | 'min-font-floor';
  objectId?: string;
  objectName?: string;
  message: string;
}

export interface ResizeAnalysis {
  warnings: ResizeWarning[];
  adjustedCount: number;
  totalObjects: number;
}

interface BBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface SmartObjectMeta {
  obj: FabricObject;
  id: string;
  name: string;
  isText: boolean;
  isTextbox: boolean;
  isFullBleedBg: boolean;
  isBackdropBand: 'horizontal' | 'vertical' | null;
  wasInsideSafe: boolean;
  oldBounds: BBox;
  oldCenter: Point;
  nx: number;
  ny: number;
  origFontSize: number;
  origBoxWidth: number;
}

function getBBox(obj: FabricObject): BBox {
  obj.setCoords();
  const rect = obj.getBoundingRect();
  return {
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
  };
}

function boxesOverlap(a: BBox, b: BBox, pad = 0): boolean {
  return (
    a.left < b.right - pad &&
    a.right > b.left + pad &&
    a.top < b.bottom - pad &&
    a.bottom > b.top + pad
  );
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

export function isPrintGuideObject(obj: FabricObject): boolean {
  return Boolean(
    obj.get('isGuide' as any) ||
      obj.get('isPrintGuide' as any) ||
      obj.get('isRulerGuide' as any) ||
      obj.get('excludeFromExport' as any) ||
      (obj as any).excludeFromExport
  );
}

function isTextObj(obj: FabricObject): boolean {
  const t = String(obj.type || '').toLowerCase();
  return obj instanceof Textbox || obj instanceof IText || t === 'textbox' || t === 'i-text' || t === 'text';
}

function isTextboxObj(obj: FabricObject): obj is Textbox {
  const t = String(obj.type || '').toLowerCase();
  return obj instanceof Textbox || t === 'textbox';
}

function getReadableObjectName(obj: FabricObject, index: number): string {
  const name = (obj.get('name' as any) as string) || '';
  if (name && !name.startsWith('obj_')) return name;
  if (isTextObj(obj)) {
    const raw = String((obj as any).text || '').trim().replace(/\s+/g, ' ');
    if (raw) return raw.length > 22 ? `"${raw.slice(0, 22)}..."` : `"${raw}"`;
    return `Text ${index + 1}`;
  }
  const type = String(obj.type || 'element');
  return `${type.charAt(0).toUpperCase() + type.slice(1)} ${index + 1}`;
}

/**
 * Produces updated DocumentSettings and CanvasDimensions for a target print size,
 * recalculating physical bleed, safe area, margin, orientation, and folding spans
 * without scaling physical tolerances down.
 */
export function buildResizedDocumentSettings(
  currentDoc: DocumentSettings,
  target: ResizeTargetSpec
): { documentSettings: DocumentSettings; dimensions: CanvasDimensions } {
  const safeWidthMm = Math.max(1, Number(target.widthMm) || currentDoc.width || 210);
  const safeHeightMm = Math.max(1, Number(target.heightMm) || currentDoc.height || 297);
  const bleedMm =
    target.bleedMm !== undefined && Number.isFinite(target.bleedMm)
      ? Math.max(0, target.bleedMm)
      : Math.max(0, Number(currentDoc.bleed ?? 3));
  const safeAreaMm =
    target.safeAreaMm !== undefined && Number.isFinite(target.safeAreaMm)
      ? Math.max(0, target.safeAreaMm)
      : Math.max(0, Number(currentDoc.safeArea ?? 3));
  const marginMm =
    target.marginMm !== undefined && Number.isFinite(target.marginMm)
      ? Math.max(0, target.marginMm)
      : safeAreaMm;
  const orientation: 'landscape' | 'portrait' =
    safeWidthMm >= safeHeightMm ? 'landscape' : 'portrait';

  let nextPrintLayout: PrintLayoutConfig | null | undefined = currentDoc.printLayout ?? null;
  if (nextPrintLayout) {
    const oldW = Math.max(1, Number(nextPrintLayout.width) || Number(currentDoc.width) || 1);
    const oldH = Math.max(1, Number(nextPrintLayout.height) || Number(currentDoc.height) || 1);
    const isHorizontalFold = nextPrintLayout.folding?.panelOrientation === 'horizontal';
    const foldAxisRatio = isHorizontalFold ? safeHeightMm / oldH : safeWidthMm / oldW;

    const scaleFoldingSide = (
      panels: Array<{ id: string; index: number; label: string; width: number }> | undefined,
      folds: Array<any> | undefined
    ) => ({
      panels: (panels || []).map((p) => ({
        ...p,
        width: Number((Math.max(1, Number(p.width) || 1) * foldAxisRatio).toFixed(2)),
      })),
      folds: (folds || []).map((f) => ({
        ...f,
        position: Number((Math.max(1, Number(f.position) || 1) * foldAxisRatio).toFixed(2)),
      })),
    });

    const frontScaled = nextPrintLayout.folding?.enabled
      ? scaleFoldingSide(nextPrintLayout.folding.panels, nextPrintLayout.folding.folds)
      : null;

    nextPrintLayout = {
      ...nextPrintLayout,
      width: safeWidthMm,
      height: safeHeightMm,
      orientation,
      outerBleed: {
        top: bleedMm,
        right: bleedMm,
        bottom: bleedMm,
        left: bleedMm,
      },
      safeMargin: {
        top: safeAreaMm,
        right: safeAreaMm,
        bottom: safeAreaMm,
        left: safeAreaMm,
      },
      folding: nextPrintLayout.folding
        ? {
            ...nextPrintLayout.folding,
            ...(frontScaled
              ? {
                  panels: frontScaled.panels,
                  folds: frontScaled.folds,
                  sides: nextPrintLayout.folding.sides
                    ? {
                        front: nextPrintLayout.folding.sides.front
                          ? scaleFoldingSide(
                              nextPrintLayout.folding.sides.front.panels,
                              nextPrintLayout.folding.sides.front.folds
                            )
                          : undefined,
                        back: nextPrintLayout.folding.sides.back
                          ? scaleFoldingSide(
                              nextPrintLayout.folding.sides.back.panels,
                              nextPrintLayout.folding.sides.back.folds
                            )
                          : undefined,
                      }
                    : undefined,
                }
              : {}),
          }
        : nextPrintLayout.folding,
    };
  }

  const nextDoc: DocumentSettings = {
    ...currentDoc,
    width: Number(safeWidthMm.toFixed(2)),
    height: Number(safeHeightMm.toFixed(2)),
    unit: 'mm',
    dpi: target.dpi ?? (Number(currentDoc.dpi) || 300),
    bleed: bleedMm,
    safeArea: safeAreaMm,
    margin: marginMm,
    orientation,
    selectedSizeName: target.name || undefined,
    printLayout: nextPrintLayout,
  };

  const nextDims = calculateCanvasDimensions(nextDoc);
  if (nextPrintLayout) {
    nextDims.printLayout = nextPrintLayout;
  }

  return { documentSettings: nextDoc, dimensions: nextDims };
}

function scaleStrokeIfNeeded(obj: FabricObject, scale: number): void {
  const sw = Number(obj.strokeWidth || 0);
  if (sw > 0 && obj.strokeUniform) {
    obj.set('strokeWidth', Math.max(0.25, Number((sw * scale).toFixed(3))));
  }
  const baseSw = Number(obj.get('baseStrokeWidth' as any) || 0);
  if (baseSw > 0) {
    obj.set('baseStrokeWidth' as any, Math.max(0.25, Number((baseSw * scale).toFixed(3))));
  }
}

function scaleAbsoluteClipPath(
  clipPath: FabricObject,
  scaleX: number,
  scaleY: number,
  oldOriginX: number,
  oldOriginY: number,
  newOriginX: number,
  newOriginY: number,
  uniformScale: number
): void {
  const center = clipPath.getCenterPoint();
  const nextX = newOriginX + (center.x - oldOriginX) * scaleX;
  const nextY = newOriginY + (center.y - oldOriginY) * scaleY;
  clipPath.set({
    scaleX: (clipPath.scaleX || 1) * uniformScale,
    scaleY: (clipPath.scaleY || 1) * uniformScale,
  });
  clipPath.setPositionByOrigin(new Point(nextX, nextY), 'center', 'center');
  clipPath.setCoords();
}

function resizeCanvasBackground(
  canvas: Canvas | StaticCanvas,
  oldDims: CanvasDimensions,
  newDims: CanvasDimensions,
  mode: ResizeMode
): void {
  const newBleedPx = Math.max(0, Number(newDims.bleedPx) || 0);
  const newTotalW = Math.max(1, newDims.widthPx + newBleedPx * 2);
  const newTotalH = Math.max(1, newDims.heightPx + newBleedPx * 2);

  // Rescale pixel-unit Fabric gradient backgrounds to fill the new bleed canvas
  const bgColor = canvas.backgroundColor;
  if (bgColor && typeof bgColor === 'object' && 'colorStops' in (bgColor as any)) {
    const grad = bgColor as Gradient<'linear' | 'radial'>;
    if (grad.gradientUnits === 'pixels' && grad.coords) {
      const oldBleedPx = Math.max(0, Number(oldDims.bleedPx) || 0);
      const oldTotalW = Math.max(1, oldDims.widthPx + oldBleedPx * 2);
      const oldTotalH = Math.max(1, oldDims.heightPx + oldBleedPx * 2);
      const gx = newTotalW / oldTotalW;
      const gy = newTotalH / oldTotalH;
      const gScale = Math.max(gx, gy);
      const coords = { ...grad.coords } as Record<string, number>;
      if (typeof coords.x1 === 'number') coords.x1 *= gx;
      if (typeof coords.x2 === 'number') coords.x2 *= gx;
      if (typeof coords.y1 === 'number') coords.y1 *= gy;
      if (typeof coords.y2 === 'number') coords.y2 *= gy;
      if (typeof coords.r1 === 'number') coords.r1 *= gScale;
      if (typeof coords.r2 === 'number') coords.r2 *= gScale;
      canvas.backgroundColor = new Gradient({
        type: grad.type,
        gradientUnits: 'pixels',
        coords,
        colorStops: grad.colorStops,
      }) as any;
    }
  }

  // Fit the full artwork inside trim in proportional mode. Smart mode fills bleed.
  const bgImg = canvas.backgroundImage as FabricImage | undefined;
  if (bgImg) {
    const nativeW = Math.max(1, bgImg.width || newTotalW);
    const nativeH = Math.max(1, bgImg.height || newTotalH);
    const coverScale = mode === 'normal'
      ? Math.min(newDims.widthPx / nativeW, newDims.heightPx / nativeH)
      : Math.max(newTotalW / nativeW, newTotalH / nativeH);
    bgImg.set({
      originX: 'center',
      originY: 'center',
      left: newTotalW / 2,
      top: newTotalH / 2,
      scaleX: coverScale,
      scaleY: coverScale,
      dirty: true,
    });
    bgImg.setCoords();
  }
}

function isFullBleedBackgroundElement(
  obj: FabricObject,
  bounds: BBox,
  oldDims: CanvasDimensions,
  index: number
): boolean {
  if (isTextObj(obj)) return false;
  if (obj instanceof Group && !obj.get('isCustomFrame' as any) && index > 2) return false;

  const oldBleed = Math.max(0, Number(oldDims.bleedPx) || 0);
  const oldTrimW = Math.max(1, oldDims.widthPx);
  const oldTrimH = Math.max(1, oldDims.heightPx);
  const oldTotalW = oldTrimW + oldBleed * 2;
  const oldTotalH = oldTrimH + oldBleed * 2;

  const coversTrim =
    bounds.width >= oldTrimW * 0.94 &&
    bounds.height >= oldTrimH * 0.94 &&
    bounds.left <= oldBleed + oldTrimW * 0.04 &&
    bounds.top <= oldBleed + oldTrimH * 0.04;

  const coversTotal =
    bounds.width >= oldTotalW * 0.9 &&
    bounds.height >= oldTotalH * 0.9;

  return (coversTrim || coversTotal) && index <= 3;
}

function detectBackdropBand(
  obj: FabricObject,
  bounds: BBox,
  oldDims: CanvasDimensions
): 'horizontal' | 'vertical' | null {
  if (isTextObj(obj)) return null;
  if (obj.get('isFrame' as any) || obj.get('isPhotoShapeGroup' as any)) return null;

  const oldTrimW = Math.max(1, oldDims.widthPx);
  const oldTrimH = Math.max(1, oldDims.heightPx);
  const spansFullWidth = bounds.width >= oldTrimW * 0.92 && bounds.height < oldTrimH * 0.55;
  const spansFullHeight = bounds.height >= oldTrimH * 0.92 && bounds.width < oldTrimW * 0.55;

  if (spansFullWidth && Math.abs((obj.angle || 0) % 180) < 1) return 'horizontal';
  if (spansFullHeight && Math.abs((obj.angle || 0) % 180) < 1) return 'vertical';
  return null;
}

function scaleFullBleedElement(
  obj: FabricObject,
  bounds: BBox,
  newTotalW: number,
  newTotalH: number
): void {
  const baseW = Math.max(1, bounds.width / Math.max(0.01, obj.scaleX || 1));
  const baseH = Math.max(1, bounds.height / Math.max(0.01, obj.scaleY || 1));
  const type = String(obj.type || '').toLowerCase();

  if (type === 'rect' && Math.abs((obj.angle || 0) % 90) < 1) {
    obj.set({
      scaleX: newTotalW / baseW,
      scaleY: newTotalH / baseH,
      dirty: true,
    });
  } else {
    // Images and non-rect artwork maintain aspect ratio via cover fit
    const coverScale = Math.max(newTotalW / baseW, newTotalH / baseH);
    obj.set({
      scaleX: coverScale,
      scaleY: coverScale,
      dirty: true,
    });
  }

  obj.setPositionByOrigin(new Point(newTotalW / 2, newTotalH / 2), 'center', 'center');
  obj.setCoords();
}

function applyUniformObjectScale(
  obj: FabricObject,
  scale: number,
  textWidthScale = scale
): void {
  if (isTextObj(obj)) {
    const curFontSize = Number((obj as any).fontSize || 16);
    const nextFontSize = Math.max(2, Number((curFontSize * scale).toFixed(2)));
    (obj as any).set('fontSize', nextFontSize);

    if (isTextboxObj(obj)) {
      const curWidth = Number(obj.width || 100);
      obj.set('width', Math.max(16, Number((curWidth * textWidthScale).toFixed(2))));
    }
    scaleStrokeIfNeeded(obj, scale);
    (obj as any).initDimensions?.();
    obj.set('dirty', true);
    obj.setCoords();
    return;
  }

  obj.set({
    scaleX: (obj.scaleX || 1) * scale,
    scaleY: (obj.scaleY || 1) * scale,
    dirty: true,
  });
  scaleStrokeIfNeeded(obj, scale);
  obj.setCoords();
}

function clampObjectToBounds(
  obj: FabricObject,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): boolean {
  let bounds = getBBox(obj);
  const safeW = Math.max(16, maxX - minX);
  const safeH = Math.max(16, maxY - minY);
  let adjusted = false;

  // If object still exceeds safe dimensions, shrink uniformly so it fits cleanly
  if (bounds.width > safeW + 1 || bounds.height > safeH + 1) {
    const shrinkFactor = Math.min(safeW / Math.max(1, bounds.width), safeH / Math.max(1, bounds.height)) * 0.98;
    if (shrinkFactor < 0.995 && shrinkFactor > 0.2) {
      applyUniformObjectScale(obj, shrinkFactor, shrinkFactor);
      bounds = getBBox(obj);
      adjusted = true;
    }
  }

  const center = obj.getCenterPoint();
  let dx = 0;
  let dy = 0;

  if (bounds.left < minX) {
    dx = minX - bounds.left;
  } else if (bounds.right > maxX) {
    dx = maxX - bounds.right;
  }

  if (bounds.top < minY) {
    dy = minY - bounds.top;
  } else if (bounds.bottom > maxY) {
    dy = maxY - bounds.bottom;
  }

  // Keep centered if clamping both sides slightly overflows
  if (bounds.width > safeW) {
    dx = (minX + maxX) / 2 - (bounds.left + bounds.width / 2);
  }
  if (bounds.height > safeH) {
    dy = (minY + maxY) / 2 - (bounds.top + bounds.height / 2);
  }

  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
    obj.setPositionByOrigin(new Point(center.x + dx, center.y + dy), 'center', 'center');
    obj.setCoords();
    adjusted = true;
  }

  return adjusted;
}

/**
 * Transforms all artwork objects and background on a Fabric Canvas / StaticCanvas
 * from oldDims to newDims using either Normal (proportional) or Smart (Canva-style) resize.
 * Print production guides are never modified as design objects.
 */
export function resizeFabricCanvasObjects(
  canvas: Canvas | StaticCanvas,
  oldDims: CanvasDimensions,
  newDims: CanvasDimensions,
  mode: ResizeMode
): ResizeAnalysis {
  const warnings: ResizeWarning[] = [];
  let adjustedCount = 0;

  const oldBleedPx = Math.max(0, Number(oldDims.bleedPx) || 0);
  const newBleedPx = Math.max(0, Number(newDims.bleedPx) || 0);
  const oldTrimW = Math.max(1, oldDims.widthPx);
  const oldTrimH = Math.max(1, oldDims.heightPx);
  const newTrimW = Math.max(1, newDims.widthPx);
  const newTrimH = Math.max(1, newDims.heightPx);
  const newTotalW = newTrimW + newBleedPx * 2;
  const newTotalH = newTrimH + newBleedPx * 2;

  const oldSafePx = Math.max(0, Number(oldDims.safeZonePx ?? oldDims.marginPx ?? 0));
  const newSafePx = Math.max(0, Number(newDims.safeZonePx ?? newDims.marginPx ?? 0));

  const oldSafeMinX = oldBleedPx + oldSafePx;
  const oldSafeMinY = oldBleedPx + oldSafePx;
  const oldSafeMaxX = oldBleedPx + oldTrimW - oldSafePx;
  const oldSafeMaxY = oldBleedPx + oldTrimH - oldSafePx;

  const newSafeMinX = newBleedPx + newSafePx;
  const newSafeMinY = newBleedPx + newSafePx;
  const newSafeMaxX = Math.max(newSafeMinX + 20, newBleedPx + newTrimW - newSafePx);
  const newSafeMaxY = Math.max(newSafeMinY + 20, newBleedPx + newTrimH - newSafePx);
  const newSafeW = newSafeMaxX - newSafeMinX;
  const newSafeH = newSafeMaxY - newSafeMinY;

  const scaleX = newTrimW / oldTrimW;
  const scaleY = newTrimH / oldTrimH;
  const uniformScale = Math.min(scaleX, scaleY);

  // Step 1: Resize canvas background color/gradient/image
  resizeCanvasBackground(canvas, oldDims, newDims, mode);

  // Collect ordinary design objects (exclude print production guides)
  const designObjects = canvas.getObjects().filter((obj) => !isPrintGuideObject(obj));
  if (designObjects.length === 0) {
    return { warnings, adjustedCount: 0, totalObjects: 0 };
  }

  // Option A: Normal Proportional Resize
  if (mode === 'normal') {
    const fitW = oldTrimW * uniformScale;
    const fitH = oldTrimH * uniformScale;
    const originOffsetX = newBleedPx + (newTrimW - fitW) / 2;
    const originOffsetY = newBleedPx + (newTrimH - fitH) / 2;

    designObjects.forEach((obj, index) => {
      const wasGroup = obj instanceof Group;
      const oldCaching = obj.objectCaching;
      if (wasGroup) obj.objectCaching = false;

      const oldBounds = getBBox(obj);
      const center = obj.getCenterPoint();

      if (obj.type === 'rect' && isFullBleedBackgroundElement(obj, oldBounds, oldDims, index)) {
        scaleFullBleedElement(obj, oldBounds, newTotalW, newTotalH);
      } else {
        const nextCx = originOffsetX + (center.x - oldBleedPx) * uniformScale;
        const nextCy = originOffsetY + (center.y - oldBleedPx) * uniformScale;
        applyUniformObjectScale(obj, uniformScale, uniformScale);

        if (obj.clipPath && (obj.clipPath as any).absolutePositioned) {
          scaleAbsoluteClipPath(
            obj.clipPath as FabricObject,
            uniformScale,
            uniformScale,
            oldBleedPx,
            oldBleedPx,
            originOffsetX,
            originOffsetY,
            uniformScale
          );
        }

        obj.setPositionByOrigin(new Point(nextCx, nextCy), 'center', 'center');
        obj.setCoords();
      }

      if (wasGroup) obj.objectCaching = oldCaching;
      adjustedCount += 1;

      const finalBounds = getBBox(obj);
      if (
        !isFullBleedBackgroundElement(obj, oldBounds, oldDims, index) &&
        (finalBounds.left < newSafeMinX - 1 ||
          finalBounds.right > newSafeMaxX + 1 ||
          finalBounds.top < newSafeMinY - 1 ||
          finalBounds.bottom > newSafeMaxY + 1)
      ) {
        const label = getReadableObjectName(obj, index);
        const id = String(obj.get('id' as any) || `obj-${index}`);
        warnings.push({
          code: 'safe-area',
          objectId: id,
          objectName: label,
          message: `${label} extends beyond the green safe margin at this size.`,
        });
      }
    });

    return { warnings, adjustedCount, totalObjects: designObjects.length };
  }

  // Option B: Smart Resize (Canva-style intelligent layout & overflow protection)
  const geometricScale = Math.sqrt(scaleX * scaleY);
  const dpi = Math.max(72, Number(newDims.dpi) || 300);
  // Minimum legible print font floor (~6pt at 300 DPI, never artificially upscaling smaller existing captions)
  const legibleMinFontPx = Math.max(8, mmToPx(2.1, dpi));
  const smartFontScale = Math.min(
    Math.max(scaleX, scaleY),
    Math.max(Math.min(scaleX, scaleY) * 1.15, geometricScale)
  );

  // Phase 1: Snapshot initial layout & intentionally overlapping pairs
  const metas: SmartObjectMeta[] = designObjects.map((obj, idx) => {
    const oldBounds = getBBox(obj);
    const oldCenter = obj.getCenterPoint();
    const id = String(obj.get('id' as any) || `smart-${idx}`);
    const name = getReadableObjectName(obj, idx);
    const isText = isTextObj(obj);
    const isTextbox = isTextboxObj(obj);
    const isFullBleedBg = isFullBleedBackgroundElement(obj, oldBounds, oldDims, idx);
    const isBackdropBand = isFullBleedBg ? null : detectBackdropBand(obj, oldBounds, oldDims);
    const wasInsideSafe =
      oldBounds.left >= oldSafeMinX - 4 &&
      oldBounds.right <= oldSafeMaxX + 4 &&
      oldBounds.top >= oldSafeMinY - 4 &&
      oldBounds.bottom <= oldSafeMaxY + 4;

    return {
      obj,
      id,
      name,
      isText,
      isTextbox,
      isFullBleedBg,
      isBackdropBand,
      wasInsideSafe,
      oldBounds,
      oldCenter,
      nx: (oldCenter.x - oldBleedPx) / oldTrimW,
      ny: (oldCenter.y - oldBleedPx) / oldTrimH,
      origFontSize: Number((obj as any).fontSize || 16),
      origBoxWidth: Number(obj.width || 100),
    };
  });

  const initiallyOverlappingPairs = new Set<string>();
  const foregroundMetas = metas.filter((m) => !m.isFullBleedBg && !m.isBackdropBand);
  for (let i = 0; i < foregroundMetas.length; i += 1) {
    for (let j = i + 1; j < foregroundMetas.length; j += 1) {
      if (boxesOverlap(foregroundMetas[i].oldBounds, foregroundMetas[j].oldBounds, 2)) {
        initiallyOverlappingPairs.add(pairKey(foregroundMetas[i].id, foregroundMetas[j].id));
      }
    }
  }

  // Phase 2 & 3: Scale backgrounds, bands, and foreground objects cleanly
  for (const meta of metas) {
    const { obj } = meta;
    const wasGroup = obj instanceof Group;
    const oldCaching = obj.objectCaching;
    if (wasGroup) obj.objectCaching = false;

    if (meta.isFullBleedBg) {
      scaleFullBleedElement(obj, meta.oldBounds, newTotalW, newTotalH);
      adjustedCount += 1;
      if (wasGroup) obj.objectCaching = oldCaching;
      continue;
    }

    if (meta.isBackdropBand === 'horizontal') {
      const targetCy = newBleedPx + meta.ny * newTrimH;
      const targetBandW =
        meta.oldBounds.left <= oldBleedPx && meta.oldBounds.right >= oldBleedPx + oldTrimW
          ? newTotalW
          : newTrimW;
      const baseW = Math.max(1, meta.oldBounds.width / Math.max(0.01, obj.scaleX || 1));
      obj.set({
        scaleX: targetBandW / baseW,
        scaleY: (obj.scaleY || 1) * Math.max(uniformScale, Math.min(scaleY, geometricScale)),
        dirty: true,
      });
      scaleStrokeIfNeeded(obj, geometricScale);
      obj.setPositionByOrigin(new Point(newTotalW / 2, targetCy), 'center', 'center');
      obj.setCoords();
      adjustedCount += 1;
      if (wasGroup) obj.objectCaching = oldCaching;
      continue;
    }

    if (meta.isBackdropBand === 'vertical') {
      const targetCx = newBleedPx + meta.nx * newTrimW;
      const targetBandH =
        meta.oldBounds.top <= oldBleedPx && meta.oldBounds.bottom >= oldBleedPx + oldTrimH
          ? newTotalH
          : newTrimH;
      const baseH = Math.max(1, meta.oldBounds.height / Math.max(0.01, obj.scaleY || 1));
      obj.set({
        scaleX: (obj.scaleX || 1) * Math.max(uniformScale, Math.min(scaleX, geometricScale)),
        scaleY: targetBandH / baseH,
        dirty: true,
      });
      scaleStrokeIfNeeded(obj, geometricScale);
      obj.setPositionByOrigin(new Point(targetCx, newTotalH / 2), 'center', 'center');
      obj.setCoords();
      adjustedCount += 1;
      if (wasGroup) obj.objectCaching = oldCaching;
      continue;
    }

    // Foreground elements (text, images, logos, shapes, groups, frames, rotated items)
    const targetCx = newBleedPx + meta.nx * newTrimW;
    const targetCy = newBleedPx + meta.ny * newTrimH;

    if (meta.isText) {
      const minFloor = Math.min(meta.origFontSize, legibleMinFontPx);
      const nextFontSize = Math.max(minFloor, Number((meta.origFontSize * smartFontScale).toFixed(2)));
      (obj as any).set('fontSize', nextFontSize);

      if (meta.isTextbox) {
        const effScaleX = Math.max(0.1, obj.scaleX || 1);
        const scaledWidth = meta.origBoxWidth * Math.max(Math.min(scaleX, smartFontScale), scaleX * 0.92);
        const maxSafeBoxWidth = (newSafeW * 0.96) / effScaleX;
        obj.set('width', Math.max(24, Math.min(maxSafeBoxWidth, scaledWidth)));
      }
      scaleStrokeIfNeeded(obj, smartFontScale);
      (obj as any).initDimensions?.();
      obj.set('dirty', true);
    } else {
      applyUniformObjectScale(obj, geometricScale, geometricScale);
    }

    if (obj.clipPath && (obj.clipPath as any).absolutePositioned) {
      scaleAbsoluteClipPath(
        obj.clipPath as FabricObject,
        scaleX,
        scaleY,
        oldBleedPx,
        oldBleedPx,
        newBleedPx,
        newBleedPx,
        geometricScale
      );
    }

    obj.setPositionByOrigin(new Point(targetCx, targetCy), 'center', 'center');
    obj.setCoords();

    // Phase 4: Safe-area containment & text overflow mitigation
    if (meta.isText) {
      let tbBounds = getBBox(obj);
      // If text is wider than safe area: try widening Textbox if height allows, or scale font cleanly
      if (tbBounds.width > newSafeW) {
        const fitFactor = Math.max(0.55, (newSafeW / Math.max(1, tbBounds.width)) * 0.96);
        const nextSize = Math.max(
          Math.min(meta.origFontSize, legibleMinFontPx * 0.85),
          Number((((obj as any).fontSize || 16) * fitFactor).toFixed(2))
        );
        (obj as any).set('fontSize', nextSize);
        if (meta.isTextbox) {
          obj.set('width', Math.min((newSafeW * 0.96) / Math.max(0.1, obj.scaleX || 1), obj.width || 100));
        }
        (obj as any).initDimensions?.();
        obj.setCoords();
        tbBounds = getBBox(obj);
      }

      // If text is taller than safe area: widen Textbox into available width first, then trim font size
      if (tbBounds.height > newSafeH) {
        if (meta.isTextbox) {
          const widerWidth = Math.min(
            (newSafeW * 0.96) / Math.max(0.1, obj.scaleX || 1),
            Math.max(obj.width || 100, (tbBounds.width * 1.35) / Math.max(0.1, obj.scaleX || 1))
          );
          obj.set('width', widerWidth);
          (obj as any).initDimensions?.();
          obj.setCoords();
          tbBounds = getBBox(obj);
        }
        if (tbBounds.height > newSafeH) {
          const heightFit = Math.max(0.55, Math.sqrt(newSafeH / Math.max(1, tbBounds.height)) * 0.95);
          const curFs = Number((obj as any).fontSize || 16);
          (obj as any).set(
            'fontSize',
            Math.max(Math.min(meta.origFontSize, legibleMinFontPx * 0.8), Number((curFs * heightFit).toFixed(2)))
          );
          (obj as any).initDimensions?.();
          obj.setCoords();
        }
      }
    }

    if (meta.wasInsideSafe || meta.isText) {
      clampObjectToBounds(obj, newSafeMinX, newSafeMinY, newSafeMaxX, newSafeMaxY);
    } else {
      // Keep non-safe-zone decorative elements inside the outer bleed bounds
      clampObjectToBounds(obj, 0, 0, newTotalW, newTotalH);
    }

    if (wasGroup) obj.objectCaching = oldCaching;
    adjustedCount += 1;
  }

  // Phase 5: Gentle overlap resolution between foreground elements that did NOT overlap originally
  if (foregroundMetas.length > 1) {
    const gap = Math.max(4, Math.round(6 * Math.min(1.5, geometricScale)));
    const sorted = [...foregroundMetas].sort((a, b) => {
      const ba = getBBox(a.obj);
      const bb = getBBox(b.obj);
      if (Math.abs(ba.top - bb.top) > 6) return ba.top - bb.top;
      return ba.left - bb.left;
    });

    for (let pass = 0; pass < 2; pass += 1) {
      let movedAny = false;
      for (let i = 0; i < sorted.length; i += 1) {
        const upper = sorted[i];
        for (let j = i + 1; j < sorted.length; j += 1) {
          const lower = sorted[j];
          if (initiallyOverlappingPairs.has(pairKey(upper.id, lower.id))) continue;

          const bUpper = getBBox(upper.obj);
          const bLower = getBBox(lower.obj);
          if (!boxesOverlap(bUpper, bLower, 1)) continue;

          const overlapY = bUpper.bottom + gap - bLower.top;
          const overlapX = Math.min(bUpper.right, bLower.right) - Math.max(bUpper.left, bLower.left);
          if (overlapY <= 0 || overlapX <= 0) continue;

          const lowerCenter = lower.obj.getCenterPoint();
          const upperCenter = upper.obj.getCenterPoint();
          const headroomBelow = newSafeMaxY - bLower.bottom;
          const headroomAbove = bUpper.top - newSafeMinY;

          // Only gently push along vertical stack if headroom exists inside safe area
          if (headroomBelow >= overlapY * 0.5 || headroomAbove >= overlapY * 0.5) {
            const downShift = Math.min(overlapY, Math.max(0, headroomBelow));
            const remaining = Math.max(0, overlapY - downShift);
            const upShift = Math.min(remaining, Math.max(0, headroomAbove));

            if (downShift > 0.5) {
              lower.obj.setPositionByOrigin(new Point(lowerCenter.x, lowerCenter.y + downShift), 'center', 'center');
              lower.obj.setCoords();
              movedAny = true;
            }
            if (upShift > 0.5) {
              upper.obj.setPositionByOrigin(new Point(upperCenter.x, upperCenter.y - upShift), 'center', 'center');
              upper.obj.setCoords();
              movedAny = true;
            }
          } else {
            // If vertical space is tight (e.g. Portrait -> Landscape), slightly shrink oversized elements proportionally
            const tightenScale = 0.88;
            if (!lower.isText || Number((lower.obj as any).fontSize || 16) * tightenScale >= legibleMinFontPx) {
              applyUniformObjectScale(lower.obj, tightenScale, tightenScale);
            }
            if (!upper.isText || Number((upper.obj as any).fontSize || 16) * tightenScale >= legibleMinFontPx) {
              applyUniformObjectScale(upper.obj, tightenScale, tightenScale);
            }
            const nextBUpper = getBBox(upper.obj);
            const nextBLower = getBBox(lower.obj);
            const nextOverlapY = nextBUpper.bottom + gap - nextBLower.top;
            if (nextOverlapY > 0) {
              const downShift = Math.min(nextOverlapY, Math.max(0, newSafeMaxY - nextBLower.bottom));
              if (downShift > 0.5) {
                const lc = lower.obj.getCenterPoint();
                lower.obj.setPositionByOrigin(new Point(lc.x, lc.y + downShift), 'center', 'center');
                lower.obj.setCoords();
              }
            }
            movedAny = true;
          }
        }
      }
      if (!movedAny) break;
    }
  }

  // Phase 6: Final validation & transparent warnings (preserve all objects)
  const finalBoxes = new Map<string, BBox>();
  for (const meta of metas) {
    finalBoxes.set(meta.id, getBBox(meta.obj));
  }

  const warnedOverlapIds = new Set<string>();
  for (let i = 0; i < foregroundMetas.length; i += 1) {
    const a = foregroundMetas[i];
    const ba = finalBoxes.get(a.id)!;

    if (
      (a.wasInsideSafe || a.isText) &&
      (ba.left < newSafeMinX - 2 ||
        ba.right > newSafeMaxX + 2 ||
        ba.top < newSafeMinY - 2 ||
        ba.bottom > newSafeMaxY + 2)
    ) {
      warnings.push({
        code: a.isText && (ba.width > newSafeW || ba.height > newSafeH) ? 'text-overflow' : 'safe-area',
        objectId: a.id,
        objectName: a.name,
        message:
          a.isText && (ba.width > newSafeW || ba.height > newSafeH)
            ? `${a.name} exceeds the safe margin at this size. Consider shortening text or adjusting font size.`
            : `${a.name} sits near or outside the safe area.`,
      });
    }

    for (let j = i + 1; j < foregroundMetas.length; j += 1) {
      const b = foregroundMetas[j];
      if (initiallyOverlappingPairs.has(pairKey(a.id, b.id))) continue;
      const bb = finalBoxes.get(b.id)!;
      if (boxesOverlap(ba, bb, 3) && !warnedOverlapIds.has(b.id)) {
        warnedOverlapIds.add(b.id);
        warnings.push({
          code: 'overlap',
          objectId: b.id,
          objectName: b.name,
          message: `${b.name} overlaps ${a.name} after resizing. You can fine-tune its spacing on the canvas.`,
        });
      }
    }
  }

  return {
    warnings,
    adjustedCount,
    totalObjects: designObjects.length,
  };
}

/**
 * Resizes serialized canvas JSON via a detached offscreen Fabric StaticCanvas.
 * Used for:
 *  1. Transforming inactive pages (Back side / additional pages) without touching the live canvas.
 *  2. Generating a pixel-accurate preview inside the Resize modal without modifying the live canvas.
 */
export async function transformCanvasJsonWithResize(
  canvasJson: Record<string, any>,
  oldDims: CanvasDimensions,
  newDims: CanvasDimensions,
  mode: ResizeMode,
  customProperties: string[] = [],
  options?: {
    renderPreview?: boolean;
    previewMaxSidePx?: number;
    onResized?: (canvas: StaticCanvas) => Promise<void>;
  }
): Promise<{
  canvasJson: Record<string, any>;
  analysis: ResizeAnalysis;
  previewDataUrl?: string;
}> {
  const newBleedPx = Math.max(0, Number(newDims.bleedPx) || 0);
  const newTotalW = Math.max(1, newDims.widthPx + newBleedPx * 2);
  const newTotalH = Math.max(1, newDims.heightPx + newBleedPx * 2);

  const staticCanvas = new StaticCanvas(undefined, {
    width: newTotalW,
    height: newTotalH,
    enableRetinaScaling: false,
    renderOnAddRemove: false,
  });

  try {
    const safeInput = typeof structuredClone === 'function'
      ? structuredClone(canvasJson || { version: '6.0.0', objects: [], background: '#ffffff' })
      : JSON.parse(JSON.stringify(canvasJson || { version: '6.0.0', objects: [], background: '#ffffff' }));

    await loadVerified(staticCanvas, safeInput);
    const analysis = resizeFabricCanvasObjects(staticCanvas, oldDims, newDims, mode);
    staticCanvas.setDimensions({ width: newTotalW, height: newTotalH });
    await options?.onResized?.(staticCanvas);
    staticCanvas.renderAll();

    const resizedJson = staticCanvas.toObject(customProperties);
    resizedJson.width = newTotalW;
    resizedJson.height = newTotalH;

    let previewDataUrl: string | undefined;
    if (options?.renderPreview) {
      try {
        const maxEdge = options.previewMaxSidePx ?? 480;
        const multiplier = Math.min(1, maxEdge / Math.max(newTotalW, newTotalH, 1));
        previewDataUrl = staticCanvas.toDataURL({
          format: 'png',
          multiplier: Math.max(0.05, multiplier),
        });
      } catch {
        // Cross-origin image taint should not fail resize preview analysis
        previewDataUrl = undefined;
      }
    }

    return {
      canvasJson: resizedJson,
      analysis,
      previewDataUrl,
    };
  } finally {
    try {
      staticCanvas.dispose();
    } catch {
      // ignore disposal cleanup errors
    }
  }
}
