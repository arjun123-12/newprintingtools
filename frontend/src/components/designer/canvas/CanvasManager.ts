import { MissingTemplateImage, missingImageMarker, commitPage, normalizePage, stagePage } from './templateRestore';
import {
  Canvas,
  Rect,
  Circle,
  Triangle,
  Polygon,
  IText,
  Textbox,
  FabricImage,
  FabricObject,
  ActiveSelection,
  Group,
  Point,
  PencilBrush,
  SprayBrush,
  CircleBrush,
  Shadow,
  Path,
  Gradient,
  Canvas2dFilterBackend,
  filters,
  loadSVGFromURL,
  loadSVGFromString,
  util,
} from 'fabric';
import {
  SelectedObjectState,
  AlignmentType,
  CanvasDimensions,
  PrintGuidesSettings,
  LayerItem,
  DesignerTemplate,
  FrameShapeType,
  BrushSettings,
  BrushType,
  BackgroundSettings,
  ArtworkConfig,
  DocumentSettings,
  PrintSides,
  UnitType,
  DesignerGradientValue,
} from '@/types/designer';
import {
  resizeFabricCanvasObjects,
  type ResizeMode,
  type ResizeAnalysis,
} from '../utils/resizeEngine';
import { fabricGradientToDesignerGradient, colorOrGradientToCss, normalizeHexColor } from '@/utils/colorUtils';
import { calculateCanvasDimensions } from '../utils/dimensions';
import { CanvasGuides } from './CanvasGuides';
import { CanvasSnapping } from './CanvasSnapping';
import { SmartSpacingManager } from './SmartSpacingManager';
import {
  applyCanvaControlsGlobal,
  applyCanvaControlsToObject,
  getCurveArcAngle,
  getCurvedTextSelectionBox,
  getObjectVisualSelectionBox,
  getCroppedElementSelectionBox,
  BLACK_ARTWORK_CURSOR,
} from './CanvaControls';
import { createFrameClipPath } from './frameHelpers';
import {
  getEffectiveCornerRadius,
  syncObjectCornerGeometry,
  syncVisualEffectsGeometry,
  installShadowSilhouetteHook,
  applyCornerRadiusToObject,
  getTrianglePoints,
  getHexagonPoints,
  STAR_POINTS,
} from './visualGeometry';
import { installHollowTextRenderer } from './hollowTextRenderer';

// Initialize clean hollow text renderer
installHollowTextRenderer();
import { CANVA_FRAME_PLACEHOLDER_SVG, FRAME_PRESETS } from '../data/framesData';
import { POPULAR_FONTS, ensureFontLoaded, loadFont, loadCustomFont } from '../utils/fonts';
import { designAssetService, type DesignAsset } from '@/services/designAssetService';
import { calculateImageQuality, calculateFabricImageEffectiveDpi } from '../utils/imageQuality';
import { runPreflightCheck, PreflightReport } from '../utils/preflightCheck';
import { urlToSafeDataUrl, formatImageUrl, getProxiedImageUrl } from '@/utils/imageUrl';
import { isSvg, normalizeSvgUrl } from '@/utils/svgNormalizer';
import {
  ImportedPsdDocument,
  ImportedPsdLayer,
  PsdImportOptions,
} from '../services/psdImportService';

let templateFontAssetsPromise: Promise<DesignAsset[]> | null = null;

function getTemplateFontAssets(): Promise<DesignAsset[]> {
  if (!templateFontAssetsPromise) {
    templateFontAssetsPromise = (async () => {
      const first = await designAssetService.getPublicAssets({
        asset_type: 'text', font_files: 1, page: 1, per_page: 100,
      });
      const pages = await Promise.all(
        Array.from({ length: Math.max(0, first.last_page - 1) }, (_, index) =>
          designAssetService.getPublicAssets({
            asset_type: 'text', font_files: 1, page: index + 2, per_page: 100,
          })
        )
      );
      return [...(first.data ?? []), ...pages.flatMap((page) => page.data ?? [])];
    })().catch((error) => {
      templateFontAssetsPromise = null;
      throw error;
    });
  }
  return templateFontAssetsPromise;
}

// Apply Canva-style selection frame, handles and silhouette shadow hook globally
applyCanvaControlsGlobal();
installShadowSilhouetteHook();

// Patch Fabric's Blur filter WebGL fragment shader to safely handle transparent / background-removed images without division by zero
if (
  typeof filters !== 'undefined' &&
  filters.Blur &&
  filters.Blur.prototype &&
  typeof filters.Blur.prototype.getFragmentSource === 'function'
) {
  const originalBlurGetFragmentSource = filters.Blur.prototype.getFragmentSource;
  filters.Blur.prototype.getFragmentSource = function () {
    const src = originalBlurGetFragmentSource.call(this);
    return src
      .replace(
        'gl_FragColor.rgb = color.rgb / totalC;',
        'gl_FragColor.rgb = totalC > 0.0001 ? (color.rgb / totalC) : vec3(0.0);'
      )
      .replace(
        'gl_FragColor.a = color.a / totalA;',
        'gl_FragColor.a = totalA > 0.0001 ? (color.a / totalA) : 0.0;'
      );
  };
}

/**
 * Fabric's WebGL pixel filters should preserve the source image's pixel bounds.
 * Some browser/GPU combinations return a surface with a different aspect ratio,
 * which makes an image appear cropped after applying an otherwise cosmetic
 * filter. Rebuild such a result from the untouched source with Fabric's 2D
 * backend at the exact source dimensions. This also covers restored artwork.
 */
const installBlurOutputBoundsGuard = (() => {
  let installed = false;

  return () => {
    if (installed) return;
    installed = true;

    const imagePrototype = FabricImage.prototype as any;
    const originalApplyFilters = imagePrototype.applyFilters;
    const fallbackBackend = new Canvas2dFilterBackend();

    imagePrototype.applyFilters = function (
      this: any,
      filterList: any[] = this.filters || []
    ) {
      const activeFilters = (filterList || this.filters || []).filter(
        (filter: any) => filter && !filter.isNeutralState?.()
      );
      const source = this._originalElement;

      if (activeFilters.length === 0 || !source) {
        return originalApplyFilters.call(this, filterList);
      }

      const sourceWidth = Math.round(
        Number(source.naturalWidth || source.width || this.width) || 0
      );
      const sourceHeight = Math.round(
        Number(source.naturalHeight || source.height || this.height) || 0
      );
      // `_element` is the bitmap Fabric actually draws. `_filteredEl` may still
      // be the full-size intermediate while a resize filter has replaced the
      // render element with a clipped/incorrectly-sized surface.
      if (!sourceWidth || !sourceHeight) {
        return originalApplyFilters.call(this, filterList);
      }

      try {
        // Apply color/effect filters to a full-resolution bitmap. Fabric's
        // WebGL backend can downscale its output to the GPU texture limit;
        // with cropped images this changes the crop-to-source scale and makes
        // the photo look zoomed/cut after a cosmetic adjustment. The 2D path
        // keeps the source pixel bounds exact, so these effects cannot alter
        // placement, crop, or aspect ratio.
        const canvas = document.createElement('canvas');
        canvas.width = sourceWidth;
        canvas.height = sourceHeight;
        const fallbackResult = fallbackBackend.applyFilters(
          activeFilters,
          source,
          sourceWidth,
          sourceHeight,
          canvas
        );

        if (fallbackResult) {
          this._filteredEl = canvas;
          this._element = canvas;
          this._filterScalingX = 1;
          this._filterScalingY = 1;
          this.dirty = true;
          return fallbackResult;
        } else {
          return originalApplyFilters.call(this, filterList);
        }
      } catch (error) {
        // Keep filters available as a fallback on browsers that reject pixel
        // readback from the 2D canvas (for example, a cross-origin image).
        console.warn('Full-size 2D filter failed; using Fabric filter backend:', error);
        return originalApplyFilters.call(this, filterList);
      }
    };
  };
})();

installBlurOutputBoundsGuard();

// Ensure all Fabric text objects render directly from vector glyphs (no blurry bitmap caching)
(Textbox as any).ownDefaults = {
  ...((Textbox as any).ownDefaults || {}),
  objectCaching: false,
};
(IText as any).ownDefaults = {
  ...((IText as any).ownDefaults || {}),
  objectCaching: false,
};

export const ZOOM_PRESETS = [
  0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0,
];

// Keep the interactive editor bitmap inside browser-friendly limits. Print
// exports use document dimensions separately and are not reduced by this cap.
// Keep the live editor responsive on large-format artwork while leaving room
// to zoom in beyond the previous ~10% ceiling. Print/export renders use their
// own full-resolution pipeline and are unaffected by this interactive budget.
const MAX_EDITOR_CANVAS_SIDE = 12288;
const MAX_EDITOR_CANVAS_AREA = 12_000_000;

const CANVAS_API_URL = (
  process.env.NEXT_PUBLIC_API_URL ||
  'http://127.0.0.1:8000/api/v1'
).replace(/\/$/, '');

export type CanvasEventCallback = () => void;
export type SelectionEventCallback = (state: SelectedObjectState | null) => void;
export type ZoomEventCallback = (zoom: number) => void;
export type GuidesEventCallback = (visible: boolean) => void;
export type LayersEventCallback = (layers: LayerItem[]) => void;
export type PreflightEventCallback = (report: PreflightReport) => void;
export type DrawingModeEventCallback = (enabled: boolean) => void;
export type PanModeEventCallback = (enabled: boolean) => void;
export type BrushSettingsEventCallback = (settings: BrushSettings) => void;
export type BackgroundEventCallback = (settings: BackgroundSettings) => void;

export interface AddTextOptions {
  text?: string;
  startEditing?: boolean;
  fontSize?: number;
  /** Canva-style typographic size, converted using the artwork DPI. */
  fontSizePt?: number;
  fontFamily?: string;
  fontWeight?: string | number;
  fontStyle?: string;
  fill?: string;
  left?: number;
  top?: number;
  width?: number;
  textAlign?: 'left' | 'center' | 'right' | 'justify';
  name?: string;
}

export interface ImageMetadata {
  naturalWidth?: number;
  naturalHeight?: number;
  fileSizeBytes?: number;
  originalSrc?: string;
  name?: string;
  photoFit?: 'cover' | 'contain';
  provider?: string;
  providerAssetId?: string | number;
  sourceType?: string;
  maskUrl?: string;
  isIcon?: boolean;
  /** Internal frame-resize state: keep the photo size while changing the mask. */
  framePhotoScale?: number;
  frameCropCenterX?: number;
  frameCropCenterY?: number;
}

export interface FrameCropState {
  scale: number;
  centerX: number;
  centerY: number;
}

interface FrameResizeSnapshot {
  photoScale: number;
  cropCenterX: number;
  cropCenterY: number;
  naturalWidth: number;
  naturalHeight: number;
  anchorX?: number;
  anchorY?: number;
  anchorOriginX?: 'left' | 'center' | 'right';
  anchorOriginY?: 'top' | 'center' | 'bottom';
}

export interface AltDragState {
  target: FabricObject;
  startX: number;
  startY: number;
  initialLeft: number;
  initialTop: number;
  initialIndex: number;
  clonePromise: Promise<FabricObject>;
  clonedPlaced: boolean;
  hasMoved: boolean;
  altKeyDownAtStart: boolean;
  clonedObject?: FabricObject | null;
}

export type ImagePlacementOptions = Partial<FabricObject> & {
  skipFrameSlotting?: boolean;
  /**
   * Place the loaded source at its original 1:1 pixel scale and bypass all
   * provider/artwork auto-fit rules.
   */
  preserveOriginalSize?: boolean;
  /**
   * Fit the complete image inside the artwork while leaving at least this
   * much space on every edge. For example, 20 means 20 mm on the left,
   * right, top and bottom. Aspect ratio is always preserved.
   * The value is converted using the artwork DPI and is not affected by zoom.
   */
  fitToArtworkInsetMm?: number;
};

export interface FrameAssetMetadata extends ImageMetadata {
  assetId?: string;
  provider?: string;
  overlayUrl?: string;
  maskUrl?: string;
  maskType?: string;
  shape?: string;
  width?: number;
  height?: number;
}

export interface ShapeAssetMetadata extends ImageMetadata {
  assetId?: string;
  provider?: string;
  photoFit?: 'cover' | 'contain';
  fill?: string;
  recolourable?: boolean;
  allowPhotoDrop?: boolean;
  left?: number;
  top?: number;
}

export function hexWithAlpha(hex: string, alpha: number): string {
  let clean = (hex || '#000000').replace('#', '').trim();
  if (clean.length === 3) {
    clean = clean.split('').map((c) => c + c).join('');
  }
  if (clean.length !== 6) clean = '000000';
  const r = parseInt(clean.substring(0, 2), 16) || 0;
  const g = parseInt(clean.substring(2, 4), 16) || 0;
  const b = parseInt(clean.substring(4, 6), 16) || 0;
  const a = Number(Math.min(Math.max(alpha !== undefined ? alpha : 1, 0), 1).toFixed(2));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export { urlToSafeDataUrl, formatImageUrl, getProxiedImageUrl };

export const CUSTOM_CANVAS_PROPERTIES = [
  'id',
  'name',
  'isGuide',
  'isPrintGuide',
  'isRulerGuide',
  'isBackground',
  'excludeFromSelection',
  'isBrushPath',
  'isPencilStroke',
  'brushType',
  'imageId',
  'previewSrc',
  'originalSrc',
  'upscaledSrc',
  'sourceWidth',
  'sourceHeight',
  'naturalWidth',
  'naturalHeight',
  'fileSizeBytes',
  'framePhotoScale',
  'frameCropCenterX',
  'frameCropCenterY',
  'effectiveDpi',
  'upscaleFactor',
  'upscaleStatus',
  'sourceUrl',
  'sourceType',
  'provider',
  'providerAssetId',
  'assetId',
  'isFrame',
  'isShape',
  'frameId',
  'slotId',
  'isCanvaPlaceholder',
  'frameShape',
  'shapeType',
  'photoFit',
  'isCustomFrame',
  'frameOverlayUrl',
  'frameMaskUrl',
  'frameMaskType',
  'frameUsesSingleSvg',
  'frameWidth',
  'frameHeight',
  'frameRole',
  'customShapeUrl',
  'allowPhotoDrop',
  'isPhotoShapeGroup',
  '_activeFilterPreset',
  '_filterIntensity',
  '_adjustments',
  '_requestedRadius',
  'cornerRadius',
  'originalShapePoints',
  'originalShapeType',
  '_shadowSettings',
  '_activeEffect',
  '_activeEffects',
  '_secondaryShadow',
  '_blurAmount',
  '_effectSettings',
  '_userStrokeEnabled',
  'isElementCropped',
  'cropX',
  'cropY',
  'cropWidth',
  'cropHeight',
  'rx',
  'ry',
  'strokeDashArray',
  'strokeUniform',
  'strokePosition',
  'baseStrokeWidth',
  'lockMovementX',
  'lockMovementY',
  'isLocked',
  'lockRotation',
  'lockScalingX',
  'lockScalingY',
  'hasControls',
  'selectable',
  'evented',
  'fontSizePt',
  // Curved text metadata - additive only.
  'curve',
  'curveMode',
  'curveRadius',
  'curveDirection',
  'textShape',
  'curveBaseFontSize',
  'curveOriginalTextboxWidth',
  'curveOriginalTextAlign',
  'naturalWidth',
  'naturalHeight',
  'fileSizeBytes',
  'psdLayerId',
  'psdLayerName',
  'psdLayerType',
  'psdParentId',
  'psdBlendMode',
  'psdDocumentId',
  'psdRasterized',
  'psdRasterizeReason',
];

/** Properties that must be painted on Group children, not only on the Group wrapper. */
const GROUP_RECURSIVE_PROPERTIES = new Set<keyof SelectedObjectState>([
  'fill',
  'stroke',
  'strokeWidth',
  'strokePosition',
  'baseStrokeWidth',
  'strokeDashArray',
  'strokeLineCap',
  'strokeLineJoin',
  'rx',
  'ry',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'underline',
  'linethrough',
  'textAlign',
  'charSpacing',
  'lineHeight',
]);

const PSD_TO_CANVAS_BLEND_MODES: Record<string, GlobalCompositeOperation> = {
  normal: 'source-over',
  'pass through': 'source-over',
  multiply: 'multiply',
  screen: 'screen',
  overlay: 'overlay',
  darken: 'darken',
  lighten: 'lighten',
  'color dodge': 'color-dodge',
  'color-dodge': 'color-dodge',
  'color burn': 'color-burn',
  'color-burn': 'color-burn',
  'hard light': 'hard-light',
  'hard-light': 'hard-light',
  'soft light': 'soft-light',
  'soft-light': 'soft-light',
  difference: 'difference',
  exclusion: 'exclusion',
  hue: 'hue',
  saturation: 'saturation',
  color: 'color',
  luminosity: 'luminosity',
};

export interface DocumentHistorySnapshot {
  documentSettings: DocumentSettings;
  dimensions: CanvasDimensions;
  pages: Array<{ id: string; thumbnail: string | null; canvasJson: Record<string, any> }>;
  activePageIndex: number;
  sideNames: string[];
  printSides: PrintSides;
}

export class CanvasManager {
  private canvas: Canvas | null = null;
  private restoreSequence = 0;
  private pendingTemplateImages = new Map<string, Promise<string>>();
  private openingImages?: Map<string, Promise<string>>;

  public beginTemplateOpening() {
    // Page validation and the thumbnail tray may request the same bytes a
    // second apart. Release references when this opening finishes or changes.
    const cache = new Map<string, Promise<string>>();
    this.openingImages = cache;
    return () => {
      if (this.openingImages === cache) this.openingImages = undefined;
      cache.clear();
    };
  }

  public cancelTemplateRestore() {
    this.restoreSequence++;
    this.templateRestoring = false;
  }
  public adminTemplateId?: string;
  public readonly missingImages = new Map<string, { image: MissingTemplateImage; marker: string }>();
  public resetRepairedHistory() {
    this.undoStack = [];
    this.redoStack = [];
    this.saveHistoryState();
    this.notifyHistory();
  }
  public templateRestoreFailed = false;
  public templateRestoring = false;
  private dimensions: CanvasDimensions;
  private guides: CanvasGuides;
  private snapping: CanvasSnapping;
  private smartSpacingManager: SmartSpacingManager;
  private zoom: number = 1.0;
  private pendingZoom: number | null = null;
  private pendingZoomPivot: { clientX?: number; clientY?: number } | null = null;
  private zoomAnimationFrame: number | null = null;
  private viewportElement: HTMLElement | null = null;
  private shapeCacheRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private zoomNotifyTrailingTimer: ReturnType<typeof setTimeout> | null = null;
  private isPanMode: boolean = false;
  private isDrawing: boolean = false;
  private isErasing: boolean = false;
  private lastErasePoint: { x: number; y: number } | null = null;
  private hasErasedInCurrentStroke: boolean = false;
  private brushSettings: BrushSettings = {
    tool: 'brush',
    size: 12,
    color: '#2563eb',
    opacity: 1.0,
    smoothness: 1.0,
    strokeLineCap: 'round',
    strokeLineJoin: 'round',
    sprayDensity: 40,
    sprayDotWidth: 2,
    calligraphyAngle: 30,
  };
  private backgroundSettings: BackgroundSettings = {
    type: 'color',
    color: '#ffffff',
  };
  // Canva-Style Frame Image Crop Engine
  private activeCropFrame: FabricObject | null = null;
  private cropUnclippedPhoto: FabricImage | null = null;
  private isCommittingCrop: boolean = false;
  private cropSnapshot: {
    frameObj: FabricObject;
    photoObj: FabricImage;
    originalSrc: string;
    naturalWidth: number;
    naturalHeight: number;
    initialCropCenterX: number;
    initialCropCenterY: number;
    initialPhotoScale: number;
    currentCropState?: FrameCropState;
  } | null = null;
  private altDragState: AltDragState | null = null;
  private dragStartObjectPos: { left: number; top: number; index: number } | null = null;

  // Event Listeners
  private selectionListeners: Set<SelectionEventCallback> = new Set();
  private canvasTextClickListeners: Set<(textObj: Textbox | IText) => void> = new Set();
  private isSelectingFromLayers: boolean = false;
  private zoomListeners: Set<ZoomEventCallback> = new Set();
  private changeListeners: Set<CanvasEventCallback> = new Set();
  private guidesListeners: Set<GuidesEventCallback> = new Set();
  private layersListeners: Set<LayersEventCallback> = new Set();
  private preflightListeners: Set<PreflightEventCallback> = new Set();
  private drawingModeListeners: Set<DrawingModeEventCallback> = new Set();
  private panModeListeners: Set<PanModeEventCallback> = new Set();
  private brushSettingsListeners: Set<BrushSettingsEventCallback> = new Set();
  private backgroundListeners: Set<BackgroundEventCallback> = new Set();
  private historyListeners: Set<(canUndo: boolean, canRedo: boolean) => void> = new Set();
  private documentHistoryListeners: Set<(snapshot: DocumentHistorySnapshot) => void | Promise<void>> = new Set();
  private cropRequestListeners: Set<(target: FabricObject) => void> = new Set();
  private isPreflightScheduled: boolean = false;
  private preflightDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private textSelectionThrottleTimer: ReturnType<typeof setTimeout> | null = null;

  // History / Undo & Redo Stack
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private isProcessingHistory: boolean = false;
  private maxHistoryLength: number = 25;
  private pageThumbnail: Promise<string | null> | null = null;
  private historyDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private preventNativeDragHandler: ((e: DragEvent) => void) | null = null;
  private clipboardObject: FabricObject | null = null;

  // Shape-to-Image / Image-to-Shape Hover & Fit State
  private currentHoverFitTarget: FabricObject | null = null;
  private pendingDropFrame: FabricObject | null = null;
  private origHoverTargetProps: {
    stroke?: any;
    strokeWidth?: number;
    strokeDashArray?: any;
    shadow?: any;
    outlineChild?: FabricObject | null;
    origOutlineProps?: {
      stroke?: any;
      strokeWidth?: number;
      strokeDashArray?: any;
    } | null;
  } | null = null;
  private origMovingObj: FabricObject | null = null;
  private origMovingObjOpacity: number = 1.0;
  private isProcessingShapeFit: boolean = false;
  private isNormalizingFrameTransform: boolean = false;
  private frameResizeSnapshots = new WeakMap<FabricObject, FrameResizeSnapshot>();

  // High-performance live drag batching with requestAnimationFrame
  private dragMoveRaf: number | null = null;
  private pendingMoveTarget: FabricObject | null = null;
  private pendingMovePointer: { x: number; y: number } | undefined = undefined;
  private pendingMoveOpt: any = null;

  // Print-boundary warning state.
  // Warnings are evaluated after the user finishes moving/resizing an object,
  // so dragging stays smooth and browser alerts do not fire on every pointer move.
  private lastBoundaryWarningKey: string | null = null;

  constructor(dimensions: CanvasDimensions, initialGuidesSettings?: Partial<PrintGuidesSettings>) {
    this.dimensions = dimensions;
    this.guides = new CanvasGuides(dimensions, initialGuidesSettings);
    this.snapping = new CanvasSnapping(dimensions);
    this.smartSpacingManager = new SmartSpacingManager(dimensions);
  }

  /**
   * CanvasGuides paints the black artwork edge and inner safe margin. This
   * method paints only the red bleed boundary outside the Fabric canvas.
   * Using an outline instead of a border keeps the canvas hit area stable and
   * prevents pointer glitches when crossing safe/trim/bleed boundaries.
   */
  private syncArtworkBoundaryLines(): void {
    if (!this.canvas) return;

    const wrapper = (this.canvas as any).wrapperEl as HTMLElement | undefined;
    if (!wrapper) return;

    // Bleed is now part of the real Fabric canvas. CanvasGuides draws:
    //   RED   = outer Fabric/artwork edge
    //   BLACK = trim edge inset by bleedPx
    // Do not create another outline outside the canvas.
    wrapper
      .querySelector<HTMLElement>('[data-print-safe-margin="true"]')
      ?.remove();

    wrapper.style.boxSizing = 'content-box';
    wrapper.style.border = 'none';
    wrapper.style.outline = 'none';
    wrapper.style.outlineOffset = '0px';
    wrapper.style.overflow = 'visible';

    // Keep only the normal paper shadow. Never paint an opaque bleed band here,
    // otherwise objects visible between black trim and red bleed can be covered.
    wrapper.style.boxShadow = this.guides.getSettings().artworkShape === 'circle' ? 'none'
      : '0 10px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1)';

    // Fabric owns the actual artwork background, including bleed.
    wrapper.style.backgroundImage = 'none';
    wrapper.style.backgroundColor = 'transparent';
  }

  /**
   * Disables HTML5 native drag-and-drop on Fabric's upper canvas.
   * In modern browsers, upperCanvasEl having draggable="true" intercepts mousedown/mousemove
   * and fires HTML5 'dragstart', completely killing Fabric's mouse/drag transform loop.
   */
  public ensureUpperCanvasNonDraggable(): void {
    if (!this.canvas?.upperCanvasEl) return;
    const upperEl = this.canvas.upperCanvasEl;

    upperEl.draggable = false;
    upperEl.removeAttribute('draggable');

    if (!(upperEl as any)._hasDragPreventer) {
      (upperEl as any)._hasDragPreventer = true;
      const preventNativeDrag = (e: DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        return false;
      };
      upperEl.addEventListener('dragstart', preventNativeDrag, { capture: true });
      this.preventNativeDragHandler = preventNativeDrag;

      // Prevent Fabric 7 or any extensions from resetting draggable="true"
      const origSetAttribute = upperEl.setAttribute.bind(upperEl);
      upperEl.setAttribute = function (name: string, value: string) {
        if (name.toLowerCase() === 'draggable') {
          origSetAttribute('draggable', 'false');
          this.draggable = false;
          return;
        }
        return origSetAttribute(name, value);
      };
    }
  }

  public initialize(
    canvasEl: HTMLCanvasElement,
    containerWidth: number,
    containerHeight: number
  ): Canvas {
    if (this.canvas) {
      try {
        this.canvas.dispose();
      } catch {
        // ignore
      }
      this.canvas = null;
    }

    // Fit before constructing Fabric. Allocating a 100% 300-DPI canvas first
    // can exceed browser canvas limits for banners and other large formats.
    const baseSize = this.getEditorCanvasSize(1);
    const availableWidth = Math.max(containerWidth - 32 * 2 - 48, 80);
    const availableHeight = Math.max(containerHeight - 32 * 2 - 48, 80);
    const requestedZoom = this.zoom || 1.0;
    const maxEditorZoom = this.getMaxEditorZoom();
    const fittedZoom = Math.min(
      requestedZoom,
      availableWidth / Math.max(baseSize.width, 1),
      availableHeight / Math.max(baseSize.height, 1),
      maxEditorZoom
    );
    this.zoom = Math.max(Math.min(0.01, maxEditorZoom), fittedZoom);
    const editorSize = this.getEditorCanvasSize(this.zoom);
    const targetWidth = editorSize.width;
    const targetHeight = editorSize.height;

    const canvas = new Canvas(canvasEl, {
      width: targetWidth,
      height: targetHeight,
      backgroundColor: '#ffffff',
      defaultCursor: BLACK_ARTWORK_CURSOR,
      preserveObjectStacking: true,
      selection: true,
      selectionColor: 'rgba(139, 61, 255, 0.12)',
      selectionBorderColor: '#8b3dff',
      selectionLineWidth: 1.5,
      stopContextMenu: true,
      fireRightClick: true,
      enableRetinaScaling: true,
      imageSmoothingEnabled: true,
      uniformScaling: true,
      // Resize from the dragged control and keep the opposite corner fixed.
      // Centered scaling makes left/top appear to drift while resizing.
      centeredScaling: false,
      controlsAboveOverlay: true,
      // Do not rasterize objects whose bounds are outside the current canvas
      // viewport. This keeps editing responsive when a design has many layers.
      skipOffscreen: true,
    });
    (canvas as any).uniformScaling = true;
    (canvas as any).centeredScaling = false;
    canvas.defaultCursor = BLACK_ARTWORK_CURSOR;
    canvas.setCursor(BLACK_ARTWORK_CURSOR);

    applyCanvaControlsGlobal();
    canvas.setZoom(this.zoom);
    const workspaceOffset = this.getWorkspacePaddingPx() * this.zoom;
    canvas.setViewportTransform([this.zoom, 0, 0, this.zoom, workspaceOffset, workspaceOffset]);

    const drawControls = canvas.drawControls.bind(canvas);
    canvas.drawControls = (ctx) => {
      const active = canvas.getActiveObject();
      if (active instanceof ActiveSelection && active.isMoving) {
        // The selection outline is sufficient while moving; restore child outlines on release.
        FabricObject.prototype._renderControls.call(active, ctx);
      } else {
        drawControls(ctx);
      }
    };

    this.canvas = canvas;
    if (typeof window !== 'undefined') {
      (window as any).__fabricCanvas = canvas;
      (window as any).__canvasManager = this;
    }
    this.ensureUpperCanvasNonDraggable();
    this.guides.attach(canvas);
    this.snapping.attach(canvas);
    this.snapping.setUserGuidesProvider(() => this.guides.getUserGuides());
    this.smartSpacingManager.attach(canvas);
    this.bindEvents();
    canvas.calcOffset();
    this.syncArtworkBoundaryLines();

    // Initialize history baseline
    this.undoStack = [];
    this.redoStack = [];
    this.saveHistoryState();

    if (!this.viewportElement && canvasEl) {
      this.viewportElement = canvasEl.closest('.overflow-auto') as HTMLElement | null;
    }

    return canvas;
  }

  public setViewportElement(el: HTMLElement | null): void {
    this.viewportElement = el;
  }

  public getViewportElement(): HTMLElement | null {
    return this.viewportElement;
  }

  public getCanvas(): Canvas | null {
    return this.canvas;
  }

  public getDimensions(): CanvasDimensions {
    return this.dimensions;
  }

  /** Keep a 20 CSS-pixel editor-only pasteboard around the artwork at every zoom. */
  public getWorkspacePaddingPx(zoom = this.zoom): number {
    return 20 / Math.max(zoom, 0.001);
  }

  private getEditorCanvasSize(zoom = this.zoom): { width: number; height: number } {
    const bleedPx = Math.max(0, Number(this.dimensions.bleedPx) || 0);
    const paddingPx = this.getWorkspacePaddingPx(zoom);
    const artworkWidth = (this.dimensions.widthPx || 1063) + bleedPx * 2;
    const artworkHeight = (this.dimensions.heightPx || 591) + bleedPx * 2;
    return {
      width: Math.round((artworkWidth + paddingPx * 2) * zoom),
      height: Math.round((artworkHeight + paddingPx * 2) * zoom),
    };
  }

  private getMaxEditorZoom(): number {
    const baseSize = this.getEditorCanvasSize(1);
    const baseArea = baseSize.width * baseSize.height;

    // Keep the existing zoom range for common formats. Apply the tighter
    // interactive bitmap budget only to unusually large print documents.
    if (
      baseSize.width <= MAX_EDITOR_CANVAS_SIDE &&
      baseSize.height <= MAX_EDITOR_CANVAS_SIDE &&
      baseArea <= 24_000_000
    ) {
      return 8;
    }

    const maxBySide = Math.min(
      MAX_EDITOR_CANVAS_SIDE / Math.max(baseSize.width, 1),
      MAX_EDITOR_CANVAS_SIDE / Math.max(baseSize.height, 1)
    );
    const maxByArea = Math.sqrt(
      MAX_EDITOR_CANVAS_AREA /
        Math.max(baseArea, 1)
    );

    return Math.max(0.001, Math.min(8, maxBySide, maxByArea));
  }

  /** Keep document coordinates unchanged while shifting the artboard into the pasteboard. */
  private applyEditorViewportTransform(zoom = this.zoom): void {
    if (!this.canvas) return;
    const offset = this.getWorkspacePaddingPx(zoom) * zoom;
    this.canvas.setViewportTransform([zoom, 0, 0, zoom, offset, offset]);
  }

  public setDimensions(dims: CanvasDimensions): void {
    this.dimensions = dims;
    this.guides.updateDimensions(dims);
    this.snapping.updateDimensions(dims);
    this.smartSpacingManager.updateDimensions(dims);

    if (this.canvas) {
      const previousZoom = this.zoom;
      this.zoom = Math.min(this.zoom, this.getMaxEditorZoom());
      const editorSize = this.getEditorCanvasSize(this.zoom);
      const targetWidth = editorSize.width;
      const targetHeight = editorSize.height;

      this.canvas.setDimensions({
        width: targetWidth,
        height: targetHeight,
      });

      this.canvas.setZoom(this.zoom);
      this.applyEditorViewportTransform(this.zoom);
      this.syncArtworkBoundaryLines();
      if (Math.abs(previousZoom - this.zoom) >= 0.001) {
        this.notifyZoom();
      }
      this.canvas.calcOffset();
      this.canvas.forEachObject((obj) => {
        obj.setCoords();
      });
      this.canvas.requestRenderAll();
      this.notifyChange();

      if (typeof requestAnimationFrame !== 'undefined') {
        requestAnimationFrame(() => {
          if (!this.canvas) return;
          this.canvas.calcOffset();
          this.canvas.forEachObject((obj) => {
            obj.setCoords();
          });
        });
      }
    }
  }

  public getGuidesSettings(): PrintGuidesSettings {
    return this.guides.getSettings();
  }

  /**
   * Dynamically initializes the artwork canvas and guidelines based on a template's
   * specific artwork configuration (width, height, unit, bleed, safe area, margin, trim, DPI, etc.).
   * Eliminates any hardcoded dimensions.
   */
  public initializeArtwork(config: ArtworkConfig | any): DocumentSettings {
    if (!config) {
      return {
        width: this.dimensions.widthMm || 90,
        height: this.dimensions.heightMm || 50,
        unit: 'mm',
        dpi: this.dimensions.dpi || 300,
        bleed: this.dimensions.bleedMm ?? 3,
        safeArea: this.dimensions.safeZoneMm ?? 3,
        backgroundColor: '#ffffff',
        showGuides: true,
      };
    }

    const width = Number(config.width ?? config.widthMm ?? 90);
    const height = Number(config.height ?? config.heightMm ?? 50);
    const unit: UnitType = (config.unit as UnitType) || 'mm';
    const dpi = Number(config.dpi) || 300;
    const bleed = Number(config.bleed !== undefined ? config.bleed : (config.bleedMm !== undefined ? config.bleedMm : 3));
    const safeArea = Number(
      config.safeArea !== undefined
        ? config.safeArea
        : (config.safe_area !== undefined
          ? config.safe_area
          : (config.margin !== undefined ? config.margin : 3))
    );
    const margin = Number(
      config.margin !== undefined
        ? config.margin
        : (config.safeArea !== undefined
          ? config.safeArea
          : (config.safe_area !== undefined ? config.safe_area : 2))
    );

    const backgroundColor = config.backgroundColor || config.background || '#ffffff';
    const orientation = config.orientation || (width >= height ? 'landscape' : 'portrait');
    const showGuides = config.showGuides !== false;

    const docSettings: DocumentSettings = {
      width,
      height,
      unit,
      dpi,
      bleed,
      safeArea,
      margin,
      backgroundColor,
      showGuides,
      orientation,
      name: config.name,
      printLayout: config.print_layout || config.printLayout || null,
    };

    const newDims = calculateCanvasDimensions(docSettings);
    if (docSettings.printLayout) {
      newDims.printLayout = docSettings.printLayout;
    }
    const previousZoom = this.zoom;
    this.dimensions = newDims;
    this.zoom = Math.min(this.zoom, this.getMaxEditorZoom());
    this.guides.setPrintLayout(docSettings.printLayout || null);
    this.guides.updateDimensions(newDims);
    this.snapping.updateDimensions(newDims);
    this.smartSpacingManager.updateDimensions(newDims);

    // Show only the supported artwork, safe-margin and outside-bleed lines.
    this.guides.updateSettings({
      ...(config.guides || {}),
      showTrim: true,
      showSafeZone: true,
      showBleed: true,
    });

    if (backgroundColor && this.canvas && !config.restoringTemplate) {
      this.setBackgroundColor(backgroundColor);
    }

    if (this.canvas) {
      const editorSize = this.getEditorCanvasSize(this.zoom);
      const targetWidth = editorSize.width;
      const targetHeight = editorSize.height;

      this.canvas.setDimensions({
        width: targetWidth,
        height: targetHeight,
      });

      this.canvas.setZoom(this.zoom);
      this.applyEditorViewportTransform(this.zoom);
      this.syncArtworkBoundaryLines();
      if (Math.abs(previousZoom - this.zoom) >= 0.001) {
        this.notifyZoom();
      }
      this.canvas.requestRenderAll();
      this.notifyChange();
    }

    return docSettings;
  }

  // --- Background Management ---

  public getBackgroundSettings(): BackgroundSettings {
    return { ...this.backgroundSettings };
  }

  public onBackgroundChange(callback: BackgroundEventCallback): () => void {
    this.backgroundListeners.add(callback);
    return () => this.backgroundListeners.delete(callback);
  }

  private notifyBackground(): void {
    this.backgroundListeners.forEach((cb) => cb({ ...this.backgroundSettings }));
  }

  public setBackgroundColor(color: string): void {
    if (!this.canvas) return;
    this.canvas.backgroundImage = undefined;
    this.canvas.backgroundColor = color;
    this.backgroundSettings = {
      type: 'color',
      color,
    };
    this.syncArtworkBoundaryLines();
    this.canvas.requestRenderAll();
    this.notifyBackground();
    this.notifyChange();
  }

  public getColorsInDesign(): string[] {
    if (!this.canvas) return ['#000000', '#ffffff', '#2563eb', '#10b981', '#ef4444'];
    const colors = new Set<string>();

    if (this.canvas.backgroundColor && typeof this.canvas.backgroundColor === 'string') {
      colors.add(this.canvas.backgroundColor);
    }

    this.canvas.getObjects().forEach((obj) => {
      if (obj.get('isGuide' as any)) return;

      const fill = obj.fill;
      if (typeof fill === 'string' && fill !== 'transparent' && fill !== '' && !fill.startsWith('blob:')) {
        colors.add(fill);
      }

      const stroke = obj.stroke;
      if (typeof stroke === 'string' && stroke !== 'transparent' && stroke !== '') {
        colors.add(stroke);
      }
    });

    const result = Array.from(colors).filter((c) => c && c !== 'transparent');
    return result.length > 0 ? result : ['#000000', '#ffffff', '#2563eb', '#10b981', '#ef4444'];
  }

  private activeEditableColorIndex: number = 0;

  public getActiveEditableColorIndex(): number {
    return this.activeEditableColorIndex;
  }

  public setActiveEditableColorIndex(index: number): void {
    this.activeEditableColorIndex = Math.max(0, index);
    this.notifySelection();
  }

  /**
   * Detects all unique visible editable fill and stroke colors in the currently active object.
   * If the active object is a group, activeSelection, or SVG-like grouped element,
   * it recursively inspects child objects.
   * Filters out transparent, none, empty, rgba(..., 0), and fully invisible colors.
   * Returns an array of normalized hex colors (#rrggbb).
   */
  public getSelectedEditableColors(): string[] {
    if (!this.canvas) return [];
    const active = this.canvas.getActiveObject();
    if (!active) return [];

    // Raster photos don't have vector editable colors (unless placeholder)
    if (
      (active instanceof FabricImage || active.type === 'image' || active.type === 'fabricImage') &&
      !active.get('isCanvaPlaceholder' as any)
    ) {
      return [];
    }

    const uniqueColors: string[] = [];
    const seen = new Set<string>();
    const colorToSlot = new Map<string, number>();

    const getOrAssignSlot = (normalized: string): number => {
      let slot = colorToSlot.get(normalized);
      if (slot === undefined) {
        slot = uniqueColors.length;
        colorToSlot.set(normalized, slot);
        uniqueColors.push(normalized);
        seen.add(normalized);
      }
      return slot;
    };

    const inspectObject = (obj: FabricObject) => {
      if (!obj || this.isNonInteractiveObject(obj)) return;
      if (obj.visible === false || (obj.opacity !== undefined && obj.opacity <= 0)) return;

      // Don't inspect raster photo objects inside frames
      if (
        (obj instanceof FabricImage || obj.type === 'image' || obj.type === 'fabricImage') &&
        !obj.get('isCanvaPlaceholder' as any)
      ) {
        return;
      }

      if (obj instanceof Group || obj instanceof ActiveSelection) {
        obj.getObjects().forEach(inspectObject);
        return;
      }

      // Check fill
      if (typeof obj.fill === 'string') {
        const norm = normalizeHexColor(obj.fill);
        if (norm) {
          const slot = getOrAssignSlot(norm);
          obj.set('_colorSlot_fill' as any, slot);
        }
      }

      // Check stroke
      if (
        typeof obj.stroke === 'string' &&
        obj.strokeWidth !== 0 &&
        obj.get('_userStrokeEnabled' as any) !== false
      ) {
        const norm = normalizeHexColor(obj.stroke);
        if (norm) {
          const slot = getOrAssignSlot(norm);
          obj.set('_colorSlot_stroke' as any, slot);
        }
      }
    };

    if (active instanceof Group || active instanceof ActiveSelection) {
      active.getObjects().forEach(inspectObject);
    } else {
      inspectObject(active);
    }

    return uniqueColors;
  }

  /**
   * Updates only matching fill/stroke values inside the selected object
   * (including child objects in groups/SVGs). Recursively updates children.
   * Marks objects dirty, triggers requestRenderAll, saves history, and refreshes selected state.
   */
  public updateSelectedColorBySource(
    oldColor: string,
    newColor: string,
    slotIndex?: number
  ): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;

    const normOld = normalizeHexColor(oldColor);
    const normNew = normalizeHexColor(newColor) || newColor;
    if (!normOld || !normNew) return;

    let modified = false;

    const updateObject = (obj: FabricObject) => {
      if (!obj || this.isNonInteractiveObject(obj)) return;

      // Skip raster photos
      if (
        (obj instanceof FabricImage || obj.type === 'image' || obj.type === 'fabricImage') &&
        !obj.get('isCanvaPlaceholder' as any)
      ) {
        return;
      }

      if (obj instanceof Group || obj instanceof ActiveSelection) {
        obj.getObjects().forEach(updateObject);
        obj.set('dirty', true);
        return;
      }

      let objChanged = false;

      // Check fill
      if (typeof obj.fill === 'string') {
        const fillSlot = obj.get('_colorSlot_fill' as any);
        const matchesSlot = slotIndex !== undefined && fillSlot === slotIndex;
        const matchesColor = normalizeHexColor(obj.fill) === normOld;

        if (matchesSlot || matchesColor) {
          obj.set('fill', normNew);
          if (slotIndex !== undefined) {
            obj.set('_colorSlot_fill' as any, slotIndex);
          }
          objChanged = true;
        }
      }

      // Check stroke
      if (typeof obj.stroke === 'string' && (obj.strokeWidth || 0) > 0) {
        const strokeSlot = obj.get('_colorSlot_stroke' as any);
        const matchesSlot = slotIndex !== undefined && strokeSlot === slotIndex;
        const matchesColor = normalizeHexColor(obj.stroke) === normOld;

        if (matchesSlot || matchesColor) {
          obj.set('stroke', normNew);
          if (slotIndex !== undefined) {
            obj.set('_colorSlot_stroke' as any, slotIndex);
          }
          objChanged = true;
        }
      }

      if (objChanged) {
        obj.set('dirty', true);
        modified = true;
      }
    };

    if (active instanceof Group || active instanceof ActiveSelection) {
      active.getObjects().forEach(updateObject);
      active.set('dirty', true);
      active.setCoords();
    } else {
      updateObject(active);
      active.set('dirty', true);
      active.setCoords();
    }

    if (modified) {
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.scheduleHistorySave();
    }
  }

  public setBackgroundGradient(
    gradientConfig: {
      type: 'linear' | 'radial';
      angle: number;
      stops: Array<{ offset: number; color: string }>;
    },
    isLivePreview: boolean = false
  ): void {
    if (!this.canvas) return;
    this.canvas.backgroundImage = undefined;

    const bleedPx = Math.max(0, this.dimensions.bleedPx || 0);
    const baseW = (this.dimensions.widthPx || 1063) + bleedPx * 2;
    const baseH = (this.dimensions.heightPx || 591) + bleedPx * 2;

    let coords: any;
    if (gradientConfig.type === 'radial') {
      const cx = baseW / 2;
      const cy = baseH / 2;
      const r = Math.max(baseW, baseH) / 2;
      coords = { r1: 0, r2: r, x1: cx, y1: cy, x2: cx, y2: cy };
    } else {
      // Linear gradient with angle in degrees
      const angleRad = ((gradientConfig.angle - 90) * Math.PI) / 180;
      const cx = baseW / 2;
      const cy = baseH / 2;
      const length = Math.sqrt(baseW * baseW + baseH * baseH) / 2;
      coords = {
        x1: cx - Math.cos(angleRad) * length,
        y1: cy - Math.sin(angleRad) * length,
        x2: cx + Math.cos(angleRad) * length,
        y2: cy + Math.sin(angleRad) * length,
      };
    }

    const fabricGradient = new Gradient({
      type: gradientConfig.type,
      gradientUnits: 'pixels',
      coords,
      colorStops: gradientConfig.stops.map((s) => ({
        offset: s.offset,
        color: s.color,
      })),
    });

    this.canvas.backgroundColor = fabricGradient as any;
    this.backgroundSettings = {
      type: 'gradient',
      gradient: gradientConfig,
    };
    this.syncArtworkBoundaryLines();
    this.canvas.requestRenderAll();
    this.notifyBackground();
    if (!isLivePreview) {
      this.notifyChange();
    }
  }

  public async setBackgroundImage(
    url: string,
    options?: Partial<NonNullable<BackgroundSettings['image']>>
  ): Promise<void> {
    if (!this.canvas) return;

    const fit = options?.fit || 'contain';
    const scaleFactor = options?.scale !== undefined ? options?.scale : 1.0;
    const offsetX = options?.offsetX || 0;
    const offsetY = options?.offsetY || 0;
    const opacity = options?.opacity !== undefined ? options?.opacity : 1.0;
    const blur = options?.blur || 0;
    const name = options?.name || 'Background Image';

    try {
      // A browser <img> preview can display a cross-origin storage URL even
      // when Fabric cannot safely read it. Convert/proxy the source first so
      // the same admin image can be used by the canvas and later exported.
      const safeUrl = await urlToSafeDataUrl(url);
      const img = await FabricImage.fromURL(safeUrl, {
        crossOrigin: 'anonymous',
      });
      if (!this.canvas) return;

      if (!img.width || !img.height) {
        throw new Error('The background image has invalid dimensions.');
      }

      // Cover out to the full bleed boundary line area
      const bleedPx = Math.max(0, this.dimensions.bleedPx || 0);
      const baseW = this.dimensions.widthPx || 1063;
      const baseH = this.dimensions.heightPx || 591;
      const targetW = baseW + bleedPx * 2;
      const targetH = baseH + bleedPx * 2;

      const imgW = img.width || targetW;
      const imgH = img.height || targetH;

      // Preserve aspect ratio and keep the full image visible without unintentional cropping or distortion
      const baseScale = Math.min(targetW / imgW, targetH / imgH);
      const finalScaleX = baseScale * scaleFactor;
      const finalScaleY = baseScale * scaleFactor;

      img.set({
        originX: 'center',
        originY: 'center',
        left: targetW / 2 + offsetX,
        top: targetH / 2 + offsetY,
        scaleX: finalScaleX,
        scaleY: finalScaleY,
        opacity,
        selectable: false,
        evented: false,
      });

      // Preserve any existing background filters/adjustments/effects when resizing or updating
      const existingBg = this.canvas.backgroundImage as FabricImage | undefined;
      if (existingBg) {
        if ((existingBg as any)._activeFilterPreset) {
          (img as any)._activeFilterPreset = (existingBg as any)._activeFilterPreset;
          (img as any)._filterIntensity = (existingBg as any)._filterIntensity;
        }
        if ((existingBg as any)._adjustments) {
          (img as any)._adjustments = { ...(existingBg as any)._adjustments };
        }
        if ((existingBg as any)._activeEffects) {
          (img as any)._activeEffects = { ...(existingBg as any)._activeEffects };
          (img as any)._activeEffect = (existingBg as any)._activeEffect;
          (img as any)._effectSettings = { ...(existingBg as any)._effectSettings };
        }
      }

      this.canvas.backgroundColor = 'transparent';
      this.canvas.backgroundImage = img;

      if (
        (img as any)._activeFilterPreset ||
        (img as any)._adjustments ||
        (img as any)._activeEffects
      ) {
        this.reapplyCombinedImageFilters(img);
      }

      this.backgroundSettings = {
        type: 'image',
        image: {
          url,
          fit,
          scale: scaleFactor,
          offsetX,
          offsetY,
          opacity,
          blur,
          name,
        },
      };

      this.syncArtworkBoundaryLines();
      this.canvas.requestRenderAll();
      this.notifyBackground();
      this.notifyChange();
    } catch (err) {
      console.error('Failed to load background image:', err);
      // Let the panel keep the Photos tab open and show a useful error instead
      // of incorrectly marking a failed background as selected.
      throw err instanceof Error
        ? err
        : new Error('Failed to load background image.');
    }
  }

  public async updateBackground(settings: Partial<BackgroundSettings>): Promise<void> {
    if (settings.type === 'color' && settings.color) {
      this.setBackgroundColor(settings.color);
    } else if (settings.type === 'gradient' && settings.gradient) {
      this.setBackgroundGradient(settings.gradient);
    } else if (settings.type === 'image' || (this.backgroundSettings.type === 'image' && settings.image)) {
      const mergedImage = {
        ...this.backgroundSettings.image,
        ...settings.image,
      };
      if (mergedImage.url) {
        await this.setBackgroundImage(mergedImage.url, mergedImage);
      }
    }
  }

  public setBackgroundOpacity(opacity: number): void {
    if (!this.canvas) return;
    const safeOpacity = Math.max(0, Math.min(1, opacity));
    if (this.canvas.backgroundImage) {
      (this.canvas.backgroundImage as FabricObject).set('opacity', safeOpacity);
      if (this.backgroundSettings.image) {
        this.backgroundSettings.image.opacity = safeOpacity;
      }
      this.syncArtworkBoundaryLines();
      this.canvas.requestRenderAll();
      this.notifyBackground();
      this.notifyChange();
      return;
    }
    (this.backgroundSettings as any).opacity = safeOpacity;
    this.syncArtworkBoundaryLines();
    this.canvas.requestRenderAll();
    this.notifyBackground();
    this.notifyChange();
  }

  public resetBackground(): void {
    if (!this.canvas) return;
    this.canvas.backgroundImage = undefined;
    this.canvas.backgroundColor = '#ffffff';
    this.backgroundSettings = {
      type: 'color',
      color: '#ffffff',
    };
    this.syncArtworkBoundaryLines();
    this.canvas.requestRenderAll();
    this.notifyBackground();
    this.notifyChange();
    this.saveHistoryState();
  }

  public clearBackground(): void {
    this.resetBackground();
  }

  public async setImageAsBackground(targetObj?: FabricObject | null): Promise<void> {
    if (!this.canvas) return;
    const obj = targetObj || this.canvas.getActiveObject();
    if (!obj || !this.isImageObject(obj)) return;

    const imageUrl =
      (obj as any).getSrc?.() ||
      (obj as any)._element?.currentSrc ||
      (obj as any)._element?.src ||
      obj.get('originalSrc' as any) ||
      '';

    if (!imageUrl) return;

    const name = (obj.get('name' as any) as string) || 'Background Image';

    this.canvas.remove(obj);
    await this.setBackgroundImage(imageUrl, { name, fit: 'contain' });
    this.saveHistoryState();
  }

  public convertBackgroundToLayer(): void {
    if (!this.canvas || !this.canvas.backgroundImage) return;
    const bgImg = this.canvas.backgroundImage as FabricImage;
    if (!bgImg) return;

    const baseW = this.dimensions.widthPx || 1063;
    const baseH = this.dimensions.heightPx || 591;

    // Clone as selectable regular object
    const el = bgImg.getElement() as HTMLImageElement;
    if (!el) return;

    const newImg = new FabricImage(el, {
      left: bgImg.left !== undefined ? bgImg.left : baseW / 2,
      top: bgImg.top !== undefined ? bgImg.top : baseH / 2,
      originX: 'center',
      originY: 'center',
      scaleX: bgImg.scaleX || 1,
      scaleY: bgImg.scaleY || 1,
      opacity: bgImg.opacity !== undefined ? bgImg.opacity : 1,
      selectable: true,
      evented: true,
      hasControls: true,
      hasBorders: true,
    });
    newImg.set('name' as any, this.backgroundSettings.image?.name || 'Background Layer');
    newImg.set('isImage' as any, true);
    newImg.set('sourceType' as any, 'image');

    this.canvas.backgroundImage = undefined;
    this.canvas.backgroundColor = '#ffffff';
    this.canvas.insertAt(0, newImg);
    this.canvas.setActiveObject(newImg);

    this.backgroundSettings = {
      type: 'color',
      color: '#ffffff',
    };

    this.syncArtworkBoundaryLines();
    this.canvas.requestRenderAll();
    this.notifyBackground();
    this.notifyLayers();
    this.notifyChange();
    this.saveHistoryState();
  }

  // --- Print Guides Management ---

  public toggleGuides(): boolean {
    const isVisible = this.guides.toggleVisible();
    this.syncArtworkBoundaryLines();
    this.notifyGuides(isVisible);
    return isVisible;
  }

  public setGuidesVisible(visible: boolean): void {
    this.guides.setVisible(visible);
    this.syncArtworkBoundaryLines();
    this.notifyGuides(visible);
  }

  public getGuidesVisible(): boolean {
    return this.guides.getVisible();
  }

  public updateGuidesSettings(settings: Partial<PrintGuidesSettings>): void {
    this.guides.updateSettings(settings);
    this.syncArtworkBoundaryLines();
  }

  public setPrintLayout(layout: any): void {
    this.guides.setPrintLayout(layout);
    if (this.canvas) {
      this.canvas.requestRenderAll();
    }
  }

  public getPrintLayout(): any {
    return this.guides.getPrintLayout();
  }

  public setActiveSide(side: 'front' | 'back'): void {
    this.guides.setActiveSide(side);
    if (this.canvas) {
      this.canvas.requestRenderAll();
    }
  }

  public getActiveSide(): 'front' | 'back' {
    return this.guides.getActiveSide();
  }

  // --- Zoom & Viewport Sizing (10% to 800%) ---

  public getZoom(): number {
    return this.zoom;
  }

  /**
   * Returns the newest requested zoom, including a value waiting for the next
   * animation frame. Wheel events must use this value so rapid input builds on
   * the previous request instead of repeatedly starting from the last frame.
   */
  public getTargetZoom(): number {
    return this.pendingZoom ?? this.zoom;
  }

  /**
   * Fabric keeps separate bitmap caches for groups and clipPaths. Custom SVG
   * photo shapes use both, so a viewport-only zoom can otherwise leave their
   * old cache visible while every normal canvas object zooms correctly.
   *
   * Mark only shape/frame trees dirty. This preserves the lightweight zoom
   * path: objects are not recreated/resized and React state is not involved.
   */
  private refreshShapeCachesForZoom(): void {
    if (!this.canvas) return;

    const markTreeDirty = (node: any): void => {
      if (!node) return;

      node.dirty = true;

      if (node.clipPath) {
        markTreeDirty(node.clipPath);
      }

      if (typeof node.getObjects === 'function') {
        node.getObjects().forEach((child: FabricObject) => {
          markTreeDirty(child);
        });
      }
    };

    this.canvas.getObjects().forEach((object) => {
      if (this.isTextObject(object)) {
        object.set({
          objectCaching: false,
          noScaleCache: false,
          dirty: true,
        });
        object.setCoords();
      } else if (
        this.isShapeObject(object) ||
        Boolean(object.get('isFrame' as any)) ||
        Boolean(object.get('isPhotoShapeGroup' as any))
      ) {
        markTreeDirty(object);
        object.setCoords();
      }
    });
  }

  private scheduleShapeCacheRefresh(): void {
    if (this.shapeCacheRefreshTimer !== null) {
      clearTimeout(this.shapeCacheRefreshTimer);
    }
    this.shapeCacheRefreshTimer = setTimeout(() => {
      this.shapeCacheRefreshTimer = null;
      this.refreshShapeCachesForZoom();
      this.canvas?.requestRenderAll();
    }, 150);
  }

  public setZoom(newZoom: number, pivotPoint?: { clientX?: number; clientY?: number }): void {
    if (!this.canvas) return;
    // Keep fractional zoom values. One-percent jumps are very large on wide
    // banner artwork and make trackpad zoom look like it is snapping.
    const maxEditorZoom = this.getMaxEditorZoom();
    const clampedZoom = Math.min(
      Math.max(newZoom, Math.min(0.01, maxEditorZoom)),
      maxEditorZoom
    );

    if (
      Math.abs(clampedZoom - this.zoom) < 0.00000001 &&
      this.pendingZoom === null &&
      this.zoomAnimationFrame === null
    ) {
      return;
    }

    this.pendingZoom = clampedZoom;
    if (pivotPoint && typeof pivotPoint.clientX === 'number' && typeof pivotPoint.clientY === 'number') {
      this.pendingZoomPivot = pivotPoint;
    }

    if (this.zoomAnimationFrame !== null) return;

    const applyZoom = () => {
      this.zoomAnimationFrame = null;

      if (!this.canvas || this.pendingZoom === null) return;

      const zoomToApply = this.pendingZoom;
      const pivot = this.pendingZoomPivot;
      this.pendingZoom = null;
      this.pendingZoomPivot = null;

      const oldZoom = this.zoom;

      // IMPORTANT: zoom the complete bleed-inclusive artwork.
      // Using trim-only dimensions here clips the right/bottom bleed edges after zoom.
      const editorSize = this.getEditorCanvasSize(zoomToApply);
      const targetWidth = editorSize.width;
      const targetHeight = editorSize.height;
      const workspaceOffsetPx = this.getWorkspacePaddingPx();

      const viewport =
        this.viewportElement ||
        (this.canvas.wrapperEl
          ? (this.canvas.wrapperEl.closest('.overflow-auto') as HTMLElement | null)
          : null);
      const wrapperEl = (this.canvas as any).wrapperEl as HTMLElement | undefined;

      if (viewport && wrapperEl) {
        const viewportRect = viewport.getBoundingClientRect();
        const wrapperRect = wrapperEl.getBoundingClientRect();

        const clientX =
          pivot && typeof pivot.clientX === 'number'
            ? pivot.clientX
            : viewportRect.left + viewportRect.width / 2;
        const clientY =
          pivot && typeof pivot.clientY === 'number'
            ? pivot.clientY
            : viewportRect.top + viewportRect.height / 2;

        const mouseViewportX = clientX - viewportRect.left;
        const mouseViewportY = clientY - viewportRect.top;

        const safeOldZoom = Math.max(oldZoom, 0.001);
        const designX = (clientX - wrapperRect.left) / safeOldZoom;
        const designY = (clientY - wrapperRect.top) / safeOldZoom;

        this.canvas.setDimensions({
          width: targetWidth,
          height: targetHeight,
        });

        this.canvas.setZoom(zoomToApply);
        this.applyEditorViewportTransform(zoomToApply);
        this.zoom = zoomToApply;

        const paddingX = 16;
        const paddingY = 16;
        const totalContentW = targetWidth + paddingX * 2;
        const totalContentH = targetHeight + paddingY * 2;

        if (totalContentW > viewport.clientWidth) {
          const targetScrollLeft = paddingX + (workspaceOffsetPx + designX) * zoomToApply - mouseViewportX;
          viewport.scrollLeft = Math.max(0, targetScrollLeft);
        } else {
          viewport.scrollLeft = 0;
        }

        if (totalContentH > viewport.clientHeight) {
          const targetScrollTop = paddingY + (workspaceOffsetPx + designY) * zoomToApply - mouseViewportY;
          viewport.scrollTop = Math.max(0, targetScrollTop);
        } else {
          viewport.scrollTop = 0;
        }
      } else {
        this.canvas.setDimensions({
          width: targetWidth,
          height: targetHeight,
        });

        this.canvas.setZoom(zoomToApply);
        this.applyEditorViewportTransform(zoomToApply);
        this.zoom = zoomToApply;
      }

      this.scheduleShapeCacheRefresh();
      this.syncArtworkBoundaryLines();
      this.canvas.calcOffset();
      // setDimensions clears both Fabric canvas layers immediately. Deferring
      // the redraw with requestRenderAll() leaves one browser paint where the
      // white paper is visible, producing a white flash at every zoom step.
      // We are already inside requestAnimationFrame, so render synchronously
      // and commit the resized bitmap in this same frame.
      this.canvas.cancelRequestedRender();
      this.canvas.renderAll();
      this.notifyZoomThrottled();

      if (this.pendingZoom !== null && this.zoomAnimationFrame === null) {
        this.zoomAnimationFrame = requestAnimationFrame(applyZoom);
      }
    };

    this.zoomAnimationFrame = requestAnimationFrame(applyZoom);
  }

  public zoomIn(): void {
    const current = this.pendingZoom !== null ? this.pendingZoom : this.zoom;
    this.setZoom(current * 1.1);
  }

  public zoomOut(): void {
    const current = this.pendingZoom !== null ? this.pendingZoom : this.zoom;
    this.setZoom(current / 1.1);
  }

  public resetZoom(): void {
    if (this.zoomNotifyTrailingTimer !== null) {
      clearTimeout(this.zoomNotifyTrailingTimer);
      this.zoomNotifyTrailingTimer = null;
    }
    this.setZoom(1.0);
  }

  public fitToViewport(containerWidth: number, containerHeight: number, padding = 32, rulerOffset = 48): void {
    if (!this.canvas || !containerWidth || !containerHeight) return;

    const availableW = Math.max(containerWidth - padding * 2 - rulerOffset, 80);
    const availableH = Math.max(containerHeight - padding * 2 - rulerOffset, 80);

    const editorSize = this.getEditorCanvasSize(1);
    const baseWidth = editorSize.width;
    const baseHeight = editorSize.height;

    const scaleX = availableW / baseWidth;
    const scaleY = availableH / baseHeight;
    const fitZoom = Math.min(scaleX, scaleY);

    this.setZoom(Math.max(fitZoom, 0.01));
  }

  public centerViewport(): void {
    if (!this.viewportElement || !this.canvas) return;
    const editorSize = this.getEditorCanvasSize(this.zoom);
    const targetWidth = editorSize.width;
    const targetHeight = editorSize.height;

    const paddingX = 16;
    const paddingY = 16;
    const totalContentW = targetWidth + paddingX * 2;
    const totalContentH = targetHeight + paddingY * 2;

    if (totalContentW > this.viewportElement.clientWidth) {
      this.viewportElement.scrollLeft = Math.max(0, (totalContentW - this.viewportElement.clientWidth) / 2);
    } else {
      this.viewportElement.scrollLeft = 0;
    }

    if (totalContentH > this.viewportElement.clientHeight) {
      this.viewportElement.scrollTop = Math.max(0, (totalContentH - this.viewportElement.clientHeight) / 2);
    } else {
      this.viewportElement.scrollTop = 0;
    }
  }

  /**
   * Fabric objects can cross serialization, cloning and optimized bundle
   * boundaries where instanceof is not reliable. Always retain a type-name
   * fallback so reselected text continues to expose typography properties.
   */
  public isTextObject(
    obj: FabricObject | null | undefined
  ): obj is Textbox | IText {
    if (!obj) return false;

    const normalizedType = String(obj.type || '')
      .toLowerCase()
      .replace(/[-_\s]/g, '');

    return (
      obj instanceof Textbox ||
      obj instanceof IText ||
      normalizedType === 'textbox' ||
      normalizedType === 'itext' ||
      normalizedType === 'text'
    );
  }

  /** Returns true for editor-only objects that must never capture clicks. */
  private isNonInteractiveObject(obj: FabricObject | null | undefined): boolean {
    if (!obj) return false;

    const getValue = (key: string): unknown => {
      if (typeof (obj as any).get === 'function') {
        return (obj as any).get(key);
      }

      return (obj as any)[key];
    };

    return Boolean(
      getValue('isGuide') ||
      getValue('isPrintGuide') ||
      getValue('excludeFromSelection') ||
      getValue('isBackground')
    );
  }

  /** Restores selection without unlocking objects explicitly locked by the user. */
  /** Restores selection without unlocking objects explicitly locked by the user. */
  private restoreObjectInteractivity(obj: unknown): void {
    // Sometimes mouse events can return a wrapper/plain object.
    // Only process a real Fabric-like object.
    if (
      !obj ||
      typeof obj !== 'object' ||
      typeof (obj as any).set !== 'function' ||
      typeof (obj as any).setCoords !== 'function'
    ) {
      return;
    }

    const fabricObject = obj as FabricObject;

    const getValue = (key: string): any => {
      if (typeof (fabricObject as any).get === 'function') {
        return (fabricObject as any).get(key);
      }

      return (fabricObject as any)[key];
    };

    if (this.isNonInteractiveObject(fabricObject)) {
      fabricObject.set({
        selectable: false,
        evented: false,
        hasControls: false,
        hasBorders: false,
        hoverCursor: BLACK_ARTWORK_CURSOR,
        moveCursor: BLACK_ARTWORK_CURSOR,
      });

      fabricObject.setCoords();
      return;
    }

    const isLocked = getValue('isLocked') === true;
    const isText = this.isTextObject(fabricObject);

    fabricObject.set({
      strokeUniform: true,
    });

    if (isText) {
      fabricObject.set({
        objectCaching: false,
        noScaleCache: false,
      });
    }

    if (isLocked) {
      fabricObject.set({
        selectable: true,
        evented: true,
        lockMovementX: true,
        lockMovementY: true,
        lockRotation: true,
        lockScalingX: true,
        lockScalingY: true,
        hasControls: false,
        hasBorders: true,
        hoverCursor: 'default',
        moveCursor: 'default',
        ...(isText ? { editable: false } : {}),
      });
    } else {
      fabricObject.set({
        selectable: true,
        evented: true,
        hasControls: true,
        hasBorders: true,
        lockMovementX: false,
        lockMovementY: false,
        lockRotation: false,
        lockScalingX: false,
        lockScalingY: false,
        centeredScaling: false,
        hoverCursor:
          isText && (fabricObject as any).isEditing
            ? 'text'
            : 'move',
        moveCursor: 'move',
        ...(isText ? { editable: true } : {}),
      });
    }

    applyCanvaControlsToObject(fabricObject);
    fabricObject.setCoords();
  }

  /** Activates the normal pointer/select tool. */
  public enableSelectionMode(): void {
    this.isPanMode = false;
    this.isDrawing = false;
    this.isErasing = false;
    this.lastErasePoint = null;

    if (!this.canvas) return;

    (this.canvas as any).isDragging = false;
    this.canvas.selection = true;
    this.canvas.skipTargetFind = false;
    this.canvas.isDrawingMode = false;
    this.canvas.freeDrawingBrush = undefined;
    this.canvas.defaultCursor = BLACK_ARTWORK_CURSOR;
    this.canvas.hoverCursor = 'move';
    this.canvas.moveCursor = 'move';
    this.canvas.setCursor(BLACK_ARTWORK_CURSOR);

    this.ensureUpperCanvasNonDraggable();

    this.canvas.forEachObject((obj) => {
      this.restoreObjectInteractivity(obj);
    });

    this.canvas.calcOffset();
    this.canvas.requestRenderAll();
    this.drawingModeListeners.forEach((cb) => cb(false));
    this.notifyPanMode(false);
  }

  public setPanMode(enabled: boolean): void {
    this.isPanMode = enabled;
    if (!this.canvas) return;

    if (enabled) {
      this.canvas.isDrawingMode = false;
      this.isDrawing = false;
      this.canvas.skipTargetFind = true;
      (this.canvas as any).isDragging = false;
      this.canvas.defaultCursor = 'grab';
      this.canvas.hoverCursor = 'grab';
      this.canvas.moveCursor = 'grabbing';
      this.canvas.setCursor('grab');
      this.canvas.selection = false;
      this.canvas.forEachObject((obj) => {
        obj.selectable = false;
        obj.evented = false;
      });
      this.notifyPanMode(true);
    } else {
      this.enableSelectionMode();
      return;
    }
    this.canvas.requestRenderAll();
  }

  public getIsPanMode(): boolean {
    return this.isPanMode;
  }

  // --- Drawing / Brush Engine (Illustrator-Grade) ---

  public isDrawingMode(): boolean {
    return this.isDrawing;
  }

  public setDrawingMode(enabled: boolean): void {
    this.isDrawing = enabled;
    if (!this.canvas) return;

    if (enabled) {
      this.isPanMode = false;
      this.notifyPanMode(false);
      this.canvas.discardActiveObject();
      this.applyBrushSettings();
    } else {
      this.enableSelectionMode();
      return;
    }

    this.canvas.requestRenderAll();
    this.drawingModeListeners.forEach((cb) => cb(enabled));
  }

  public getBrushSettings(): BrushSettings {
    return { ...this.brushSettings };
  }

  public setBrushSettings(settings: Partial<BrushSettings>): void {
    const previousTool = this.brushSettings.tool;

    this.brushSettings = {
      ...this.brushSettings,
      ...settings,
    };

    if (this.canvas) {
      if (this.isDrawing) {
        this.applyBrushSettings();
      }
    }

    this.brushSettingsListeners.forEach((cb) =>
      cb({ ...this.brushSettings })
    );
  }

  private applyBrushSettings(): void {
    if (!this.canvas) return;

    const {
      tool,
      size,
      color,
      opacity,
      strokeLineCap,
      strokeLineJoin,
      sprayDensity,
      sprayDotWidth,
    } = this.brushSettings;

    const rgbaColor = hexWithAlpha(color, opacity);

    // ================================================================
    // ERASER: Custom interactive eraser for pencil/brush strokes ONLY
    // ================================================================
    if (tool === 'eraser') {
      // Disable Fabric's free drawing brush & normal object selection
      this.canvas.isDrawingMode = false;
      this.canvas.freeDrawingBrush = undefined;
      this.canvas.selection = false;
      this.canvas.discardActiveObject();
      this.canvas.defaultCursor = 'crosshair';
      this.canvas.hoverCursor = 'crosshair';
      return;
    }

    // Normal drawing brushes: enable freeDrawingMode
    this.canvas.isDrawingMode = true;
    this.canvas.selection = false;
    this.canvas.defaultCursor = BLACK_ARTWORK_CURSOR;
    this.canvas.hoverCursor = 'move';

    // =========================
    // SPRAY
    // =========================
    if (tool === 'spray') {
      const spray = new SprayBrush(this.canvas);
      spray.width = Math.max(size * 2.5, 6);
      spray.color = rgbaColor;
      spray.density = sprayDensity || 40;
      spray.dotWidth = sprayDotWidth || 2;
      this.canvas.freeDrawingBrush = spray;
      return;
    }

    // =========================
    // NORMAL BRUSHES
    // =========================
    const pencil = new PencilBrush(this.canvas);
    pencil.decimate = 0.2;

    if (tool === 'pencil') {
      pencil.width = Math.max(size * 0.5, 1);
      pencil.color = rgbaColor;
      pencil.strokeLineCap = 'round';
      pencil.strokeLineJoin = 'round';
    } else if (tool === 'marker') {
      pencil.width = Math.max(size * 2.5, 16);
      pencil.color = hexWithAlpha(
        color,
        Math.min(opacity, 0.4)
      );
      pencil.strokeLineCap = 'square';
      pencil.strokeLineJoin = 'miter';
    } else if (tool === 'calligraphy') {
      pencil.width = Math.max(size * 1.8, 8);
      pencil.color = rgbaColor;
      pencil.strokeLineCap = 'square';
      pencil.strokeLineJoin = 'bevel';

      pencil.shadow = new Shadow({
        blur: 1,
        offsetX: 1,
        offsetY: 1,
        color: hexWithAlpha(color, 0.25),
      });
    } else {
      // brush / freehand
      pencil.width = size;
      pencil.color = rgbaColor;
      pencil.strokeLineCap = strokeLineCap || 'round';
      pencil.strokeLineJoin = strokeLineJoin || 'round';
    }

    this.canvas.freeDrawingBrush = pencil;
  }

  /**
   * Selective Pencil Eraser: erases ONLY pencil and brush strokes on the canvas.
   * Text, images, shapes, and frames are protected and never touched.
   */
  public erasePencilStrokesAt(pointerX: number, pointerY: number, eraserRadius: number): boolean {
    if (!this.canvas) return false;

    // Filter for ONLY freehand/pencil/brush strokes
    const objects = this.canvas.getObjects().filter((obj) => {
      if (obj.get('isGuide' as any)) return false;
      return Boolean(
        obj.get('isBrushPath' as any) ||
        obj.get('isPencilStroke' as any) ||
        (obj instanceof Path && obj.get('brushType' as any))
      );
    });

    if (objects.length === 0) return false;

    let canvasModified = false;

    for (const obj of objects) {
      if (!(obj instanceof Path) || !obj.path) continue;

      const pathObj = obj as Path;
      const matrix = pathObj.calcTransformMatrix();
      const pathOffset = pathObj.pathOffset || new Point(0, 0);

      // Check bounding box intersection
      pathObj.setCoords();
      const bounds = pathObj.getBoundingRect();
      const strokeW = pathObj.strokeWidth || 4;
      const hitRadius = eraserRadius + strokeW / 2;

      if (
        pointerX + hitRadius < bounds.left ||
        pointerX - hitRadius > bounds.left + bounds.width ||
        pointerY + hitRadius < bounds.top ||
        pointerY - hitRadius > bounds.top + bounds.height
      ) {
        continue;
      }

      // Inspect commands in path
      const commands = pathObj.path as Array<any[]>;
      if (!commands || commands.length === 0) continue;

      const erasedIndices = new Set<number>();

      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        const cx = cmd[cmd.length - 2];
        const cy = cmd[cmd.length - 1];
        if (typeof cx !== 'number' || typeof cy !== 'number') continue;

        // Transform local path coordinate to canvas space
        const localPt = new Point(cx - pathOffset.x, cy - pathOffset.y);
        const canvasPt = localPt.transform(matrix);

        const dist = Math.hypot(canvasPt.x - pointerX, canvasPt.y - pointerY);
        if (dist <= hitRadius) {
          erasedIndices.add(i);
        }
      }

      if (erasedIndices.size === 0) continue;

      canvasModified = true;
      const originalIndex = this.canvas.getObjects().indexOf(pathObj);

      // If entire stroke erased -> remove from canvas
      if (erasedIndices.size >= commands.length) {
        this.canvas.remove(pathObj);
        continue;
      }

      // Partition into remaining continuous sub-paths
      const segments: Array<any[][]> = [];
      let currentSeg: any[][] = [];

      for (let i = 0; i < commands.length; i++) {
        if (!erasedIndices.has(i)) {
          const cmd = [...commands[i]];
          if (currentSeg.length === 0 && cmd[0] !== 'M') {
            const cx = cmd[cmd.length - 2];
            const cy = cmd[cmd.length - 1];
            currentSeg.push(['M', cx, cy]);
          } else {
            currentSeg.push(cmd);
          }
        } else {
          if (currentSeg.length >= 2) {
            segments.push(currentSeg);
          }
          currentSeg = [];
        }
      }
      if (currentSeg.length >= 2) {
        segments.push(currentSeg);
      }

      this.canvas.remove(pathObj);

      if (segments.length === 0) {
        continue;
      }

      const commonProps = {
        stroke: pathObj.stroke,
        strokeWidth: pathObj.strokeWidth,
        fill: pathObj.fill || null,
        strokeLineCap: pathObj.strokeLineCap || 'round',
        strokeLineJoin: pathObj.strokeLineJoin || 'round',
        opacity: pathObj.opacity,
        selectable: true,
        evented: true,
        hasControls: true,
        hasBorders: true,
      };

      let insertIdx = originalIndex;
      for (const seg of segments) {
        try {
          const newPath = new Path(seg as any, commonProps);
          this.ensureObjectId(newPath, pathObj.get('name' as any) || 'Pencil Stroke');
          newPath.set('isBrushPath' as any, true);
          newPath.set('isPencilStroke' as any, true);
          newPath.set('brushType' as any, pathObj.get('brushType' as any) || 'pencil');
          this.canvas.insertAt(insertIdx, newPath);
          insertIdx++;
        } catch {
          // ignore parsing edge cases
        }
      }
    }

    return canvasModified;
  }

  /**
   * Waits for all images currently on the canvas (including within groups,
   * clip paths, background and overlay images) to fully finish loading and decoding.
   */
  public async waitForAllImagesToLoad(timeoutMs: number = 8000): Promise<void> {
    if (!this.canvas) return;

    const imagePromises: Promise<void>[] = [];

    const checkElement = (imgEl: any, parentObj?: any) => {
      if (!imgEl || typeof imgEl !== 'object') return;
      if (!(imgEl instanceof HTMLImageElement || imgEl.tagName === 'IMG' || typeof imgEl.src === 'string')) return;

      if (!imgEl.complete || imgEl.naturalWidth === 0) {
        imagePromises.push(
          new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              if (parentObj && typeof parentObj.setCoords === 'function') {
                parentObj.setCoords();
              }
              resolve();
            }, timeoutMs);
            const onComplete = () => {
              clearTimeout(timer);
              if (typeof imgEl.decode === 'function') {
                imgEl.decode().catch(() => { }).finally(() => {
                  if (parentObj && typeof parentObj.setCoords === 'function') {
                    parentObj.setCoords();
                  }
                  resolve();
                });
              } else {
                if (parentObj && typeof parentObj.setCoords === 'function') {
                  parentObj.setCoords();
                }
                resolve();
              }
            };
            imgEl.addEventListener('load', onComplete, { once: true });
            imgEl.addEventListener(
              'error',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          })
        );
      } else if (typeof imgEl.decode === 'function') {
        imagePromises.push(
          imgEl.decode().catch(() => { }).finally(() => {
            if (parentObj && typeof parentObj.setCoords === 'function') {
              parentObj.setCoords();
            }
          })
        );
      }
    };

    const inspectObject = (obj: any) => {
      if (!obj) return;

      const el =
        (typeof obj.getElement === 'function' ? obj.getElement() : null) ||
        obj._element ||
        obj.image ||
        obj._originalElement;

      if (el) {
        checkElement(el, obj);
      }

      if (obj.clipPath) {
        inspectObject(obj.clipPath);
      }

      if (Array.isArray(obj._objects)) {
        obj._objects.forEach(inspectObject);
      } else if (Array.isArray(obj.objects)) {
        obj.objects.forEach(inspectObject);
      }
    };

    this.canvas.getObjects().forEach(inspectObject);

    if (this.canvas.backgroundImage) {
      inspectObject(this.canvas.backgroundImage);
    }
    if (this.canvas.overlayImage) {
      inspectObject(this.canvas.overlayImage);
    }
    if (this.canvas.clipPath) {
      inspectObject(this.canvas.clipPath);
    }

    if (imagePromises.length > 0) {
      await Promise.allSettled(imagePromises);
    }

    this.canvas.requestRenderAll();
  }

  /**
   * Share the small thumbnail between the page strip and artwork saves.
   * Full previews and print exports use their own resolution.
   */
  public getPageThumbnail(): Promise<string | null> {
    if (!this.canvas) return Promise.resolve(null);
    if (this.pageThumbnail) return this.pageThumbnail;

    const bleed = Math.max(0, Number(this.dimensions.bleedPx) || 0);
    const longestSide = Math.max(this.dimensions.widthPx || 1063, this.dimensions.heightPx || 591) + 2 * bleed;
    const multiplier = Math.min(0.35, 480 / longestSide);
    const request: Promise<string | null> = this.getCleanPreviewDataUrl(multiplier, () => this.pageThumbnail === request)
      .then((thumbnail) => {
        if (this.pageThumbnail !== request) return null;
        if (!thumbnail) this.pageThumbnail = null;
        return thumbnail;
      })
      .catch(() => {
        if (this.pageThumbnail === request) this.pageThumbnail = null;
        return null;
      });
    this.pageThumbnail = request;
    return request;
  }

  /**
   * Generates a clean Canva-style presentation snapshot without selection borders,
   * handles, or editor guides.
   */
  /**
   * Generates a clean Canva-style presentation snapshot without selection borders,
   * handles, or editor guides.
   */
  public async getCleanPreviewDataUrl(multiplier: number = 1.0, isCurrent?: () => boolean): Promise<string | null> {
    if (!this.canvas) return null;

    // Do NOT generate previews if user is actively dragging or transforming an object
    const initialActiveObject = this.canvas.getActiveObject() as any;
    if ((this.canvas as any)._currentTransform || initialActiveObject?.isEditing) {
      return null;
    }

    // Wait for web fonts before Fabric measures and rasterizes text. Otherwise
    // the saved preview can capture fallback-font wrapping and dimensions.
    if (typeof document !== 'undefined' && document.fonts) {
      await document.fonts.ready;
    }

    // Ensure all canvas textures are fully loaded and decoded
    await this.waitForAllImagesToLoad();
    if (!this.canvas || (isCurrent && !isCurrent())) return null;

    // Image decoding may yield to the browser. Recheck after the await so a
    // preview queued before a drag or text edit cannot rerender the live canvas
    // in the middle of that interaction.
    const activeObject = this.canvas.getActiveObject() as any;
    if ((this.canvas as any)._currentTransform || activeObject?.isEditing) {
      return null;
    }

    const wasGuidesVisible = this.guides.getVisible();
    const cachedStates = new Map<any, boolean>();

    try {
      if (wasGuidesVisible) {
        this.guides.setVisible(false);
      }

      // Temporarily disable objectCaching on all objects so text, vectors, and shapes
      // are rasterized directly at the target preview multiplier without using low-res bitmap caches
      this.canvas.forEachObject((obj) => {
        cachedStates.set(obj, Boolean(obj.objectCaching));
        obj.set({
          objectCaching: false,
          dirty: true,
        });
      });

      this.canvas.renderAll();

      const previewWidth = (this.dimensions.widthPx || 1063) + Math.max(0, Number(this.dimensions.bleedPx) || 0) * 2;
      const previewHeight = (this.dimensions.heightPx || 591) + Math.max(0, Number(this.dimensions.bleedPx) || 0) * 2;
      // Preview thumbnails are screen assets, not print exports. Bound their
      // raster size so large-format documents cannot produce a data:, URL or
      // exhaust the browser canvas/texture limits.
      // Template thumbnails are shown at card size and must stay below the
      // backend's 5 MB upload limit even for photo-heavy artwork. Print
      // exports do not use this preview path.
      const maxPreviewSide = 1200;
      const effectiveMultiplier = Math.min(multiplier, maxPreviewSide / Math.max(previewWidth, previewHeight));
      const previousViewportTransform = this.canvas.viewportTransform
        ? ([...this.canvas.viewportTransform] as [number, number, number, number, number, number])
        : null;

      let dataUrl: string | null = null;

      try {
        // In Fabric.js, toDataURL() exports only lowerCanvas objects.
        // UpperCanvas selection outlines and control handles are never exported.
        // Temporarily remove the editor-only viewport translation and crop to
        // the original artwork bounds so pasteboard never enters previews.
        this.canvas.setViewportTransform([1, 0, 0, 1, 0, 0]);
        this.canvas.renderAll();
        dataUrl = this.canvas.toDataURL({
          format: 'png',
          multiplier: effectiveMultiplier,
          left: 0,
          top: 0,
          width: previewWidth,
          height: previewHeight,
          quality: 1.0,
          enableRetinaScaling: false,
        });
      } catch (toDataUrlErr) {
        console.warn('Standard toDataURL failed, attempting lower element fallback:', toDataUrlErr);
        try {
          const lowerCanvas = this.canvas.lowerCanvasEl;
          if (lowerCanvas) {
            dataUrl = lowerCanvas.toDataURL('image/png');
          }
        } catch (lowerErr) {
          console.error('All toDataURL attempts failed (canvas tainted):', lowerErr);
        }
      } finally {
        if (previousViewportTransform && this.canvas) {
          this.canvas.setViewportTransform(previousViewportTransform);
          this.canvas.renderAll();
        }
      }

      return dataUrl?.startsWith('data:image/') ? dataUrl : null;
    } catch (err) {
      console.error('Failed to generate clean preview data URL:', err);
      return null;
    } finally {
      // Restore cached states
      this.canvas.forEachObject((obj) => {
        if (cachedStates.has(obj)) {
          obj.set({ objectCaching: cachedStates.get(obj) });
        }
      });

      if (wasGuidesVisible) {
        this.guides.setVisible(true);
      }
    }
  }

  public onDrawingModeChange(cb: DrawingModeEventCallback): () => void {
    this.drawingModeListeners.add(cb);
    return () => this.drawingModeListeners.delete(cb);
  }

  public onPanModeChange(cb: PanModeEventCallback): () => void {
    this.panModeListeners.add(cb);
    return () => this.panModeListeners.delete(cb);
  }

  private notifyPanMode(enabled: boolean): void {
    this.panModeListeners.forEach((cb) => cb(enabled));
  }

  public onBrushSettingsChange(cb: BrushSettingsEventCallback): () => void {
    this.brushSettingsListeners.add(cb);
    return () => this.brushSettingsListeners.delete(cb);
  }

  // --- Helper: Ensure Object has Unique ID & Name ---

  private ensureObjectId(obj: FabricObject, defaultName?: string, forceNewId: boolean = false): void {
    if (forceNewId || !obj.get('id' as any)) {
      obj.set(
        'id' as any,
        `obj_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
      );
    }
    if (!obj.get('name' as any)) {
      const type = obj.type || 'Object';
      const formatted = type === 'textbox' || type === 'i-text' ? 'Text Layer' : type === 'image' ? 'Image Layer' : `${type.charAt(0).toUpperCase() + type.slice(1)}`;
      obj.set('name' as any, defaultName || formatted);
    }
    applyCanvaControlsToObject(obj);
  }

  // --- Selection Management ---

  public getActiveObject(): FabricObject | null {
    return this.canvas?.getActiveObject() ?? null;
  }

  public getActiveObjects(): FabricObject[] {
    return this.canvas?.getActiveObjects() ?? [];
  }

  public selectAll(): void {
    if (!this.canvas) return;
    this.canvas.discardActiveObject();
    const allObjects = this.canvas.getObjects().filter((obj) => obj.visible && !obj.get('isGuide' as any));
    if (allObjects.length === 0) return;

    const sel = new ActiveSelection(allObjects, {
      canvas: this.canvas,
    });
    this.canvas.setActiveObject(sel);
    this.canvas.requestRenderAll();
    this.notifySelection();
  }

  public deselectAll(): void {
    if (!this.canvas) return;
    this.canvas.discardActiveObject();
    this.canvas.requestRenderAll();
    this.notifySelection();
  }

  public deleteSelected(): void {
    if (!this.canvas) return;
    const activeObjects = this.canvas.getActiveObjects();
    if (activeObjects.length === 0) return;

    this.canvas.discardActiveObject();
    activeObjects.forEach((obj) => {
      this.canvas?.remove(obj);
    });
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  public disableDrawingMode(): void {
    this.enableSelectionMode();
  }

  /**
   * Deeply clones any canvas object, preserving all Canva frame metadata, clipPaths,
   * vector shape points, effects, and child object structures.
   */
  public async cloneCanvasObject(obj: FabricObject): Promise<FabricObject> {
    const cloned = await obj.clone(CUSTOM_CANVAS_PROPERTIES);

    // 1. If it's a Canva Frame (Group or Image)
    const isFrame =
      Boolean(obj.get('isFrame' as any)) ||
      Boolean((obj as any).isPhotoShapeGroup) ||
      Boolean((obj as any).isCustomFrame);

    if (isFrame) {
      cloned.set('isFrame' as any, true);
      cloned.set('allowPhotoDrop' as any, true);
      cloned.set('isShape' as any, true);
      if (obj.get('frameShape' as any)) cloned.set('frameShape' as any, obj.get('frameShape' as any));
      if (obj.get('shapeType' as any)) cloned.set('shapeType' as any, obj.get('shapeType' as any));
      if (obj.get('photoFit' as any)) cloned.set('photoFit' as any, obj.get('photoFit' as any));
      if (obj.get('originalSrc' as any)) cloned.set('originalSrc' as any, obj.get('originalSrc' as any));
      if (obj.get('isCanvaPlaceholder' as any) !== undefined) cloned.set('isCanvaPlaceholder' as any, obj.get('isCanvaPlaceholder' as any));
      if (obj.get('customShapeUrl' as any)) cloned.set('customShapeUrl' as any, obj.get('customShapeUrl' as any));
      if (obj.get('isCustomFrame' as any)) cloned.set('isCustomFrame' as any, true);
      if (obj.get('frameOverlayUrl' as any)) cloned.set('frameOverlayUrl' as any, obj.get('frameOverlayUrl' as any));
      if (obj.get('frameMaskUrl' as any)) cloned.set('frameMaskUrl' as any, obj.get('frameMaskUrl' as any));
      if (obj.get('frameUsesSingleSvg' as any)) cloned.set('frameUsesSingleSvg' as any, obj.get('frameUsesSingleSvg' as any));
      if (obj.get('naturalWidth' as any)) cloned.set('naturalWidth' as any, obj.get('naturalWidth' as any));
      if (obj.get('naturalHeight' as any)) cloned.set('naturalHeight' as any, obj.get('naturalHeight' as any));
      if (obj.get('framePhotoScale' as any)) cloned.set('framePhotoScale' as any, obj.get('framePhotoScale' as any));
      if (obj.get('frameCropCenterX' as any)) cloned.set('frameCropCenterX' as any, obj.get('frameCropCenterX' as any));
      if (obj.get('frameCropCenterY' as any)) cloned.set('frameCropCenterY' as any, obj.get('frameCropCenterY' as any));
      if (obj.get('stroke' as any)) cloned.set('stroke' as any, obj.get('stroke' as any));
      if (obj.get('strokeWidth' as any) !== undefined) cloned.set('strokeWidth' as any, obj.get('strokeWidth' as any));
      if (obj.get('strokeDashArray' as any)) cloned.set('strokeDashArray' as any, obj.get('strokeDashArray' as any));
      if ((obj as any).isPhotoShapeGroup || obj.get('isPhotoShapeGroup' as any)) {
        cloned.set('isPhotoShapeGroup' as any, true);
        (cloned as any).isPhotoShapeGroup = true;
      }
      cloned.set('sourceType' as any, obj.get('sourceType' as any) || 'shape');
      cloned.set('objectCaching', false);
      cloned.set('noScaleCache', false);

      if (cloned instanceof Group && obj instanceof Group) {
        const origChildren = obj.getObjects();
        const clonedChildren = cloned.getObjects();
        clonedChildren.forEach((child, i) => {
          const orig = origChildren[i];
          if (orig) {
            this.ensureObjectId(child, `${orig.get('name' as any) || 'Child'} (Copy)`, true);
            const role = orig.get('frameRole' as any);
            if (role) child.set('frameRole' as any, role);
            if (orig.get('originalSrc' as any)) child.set('originalSrc' as any, orig.get('originalSrc' as any));
            if (orig.get('isFrame' as any)) child.set('isFrame' as any, true);
            if (orig.get('isCanvaPlaceholder' as any) !== undefined) {
              child.set('isCanvaPlaceholder' as any, orig.get('isCanvaPlaceholder' as any));
            }
            if (orig.get('stroke' as any)) child.set('stroke' as any, orig.get('stroke' as any));
            if (orig.get('strokeWidth' as any) !== undefined) child.set('strokeWidth' as any, orig.get('strokeWidth' as any));
            if (orig.get('strokeDashArray' as any)) child.set('strokeDashArray' as any, orig.get('strokeDashArray' as any));

            // Deep clone points on child polygon (e.g. shapeOutline or polygon frame)
            if ((orig as any).points && Array.isArray((orig as any).points)) {
              (child as any).points = (orig as any).points.map(
                (p: any) => new Point(p.x, p.y)
              );
            }

            child.set('selectable', false);
            child.set('evented', false);
            child.set('objectCaching', false);
            child.set('noScaleCache', false);
            child.set('dirty', true);

            // Deep clone and center clipPath on child (the photo)
            const origClip = orig.clipPath as any;
            if (origClip) {
              const targetClip = child.clipPath as any;
              if (targetClip) {
                if (origClip.points && Array.isArray(origClip.points)) {
                  targetClip.points = origClip.points.map((p: any) => new Point(p.x, p.y));
                }
                targetClip.set({
                  originX: 'center',
                  originY: 'center',
                  absolutePositioned: false,
                  objectCaching: false,
                  dirty: true,
                  selectable: false,
                  evented: false,
                });
                targetClip.setPositionByOrigin(new Point(0, 0), 'center', 'center');
                targetClip.setCoords();
              }
            }
            child.setCoords();
          }
        });
      }
    }

    if (obj.clipPath && cloned.clipPath) {
      if ((obj.clipPath as any).points && Array.isArray((obj.clipPath as any).points)) {
        (cloned.clipPath as any).points = (obj.clipPath as any).points.map(
          (p: any) => new Point(p.x, p.y)
        );
      }
      cloned.clipPath.set({
        originX: 'center',
        originY: 'center',
        absolutePositioned: false,
        objectCaching: false,
        dirty: true,
        selectable: false,
        evented: false,
      } as any);
      (cloned.clipPath as FabricObject).setPositionByOrigin(new Point(0, 0), 'center', 'center');
      cloned.clipPath.setCoords();
    }

    // 2. Clone custom shape points and corner radii for vector polygons/rectangles
    if ((obj as any).originalShapePoints && Array.isArray((obj as any).originalShapePoints)) {
      (cloned as any).originalShapePoints = (obj as any).originalShapePoints.map((pt: any) => ({
        x: pt.x,
        y: pt.y,
      }));
    }
    if ((obj as any).originalShapeType) (cloned as any).originalShapeType = (obj as any).originalShapeType;
    if ((obj as any).cornerRadius !== undefined) (cloned as any).cornerRadius = (obj as any).cornerRadius;
    if ((obj as any)._requestedRadius !== undefined) (cloned as any)._requestedRadius = (obj as any)._requestedRadius;
    if ((obj as any).rx !== undefined) (cloned as any).rx = (obj as any).rx;
    if ((obj as any).ry !== undefined) (cloned as any).ry = (obj as any).ry;

    // 3. Clone visual effect settings
    if ((obj as any)._shadowSettings) (cloned as any)._shadowSettings = { ...(obj as any)._shadowSettings };
    if ((obj as any)._activeEffect) (cloned as any)._activeEffect = (obj as any)._activeEffect;
    if ((obj as any)._activeEffects) (cloned as any)._activeEffects = { ...(obj as any)._activeEffects };
    if ((obj as any)._secondaryShadow) (cloned as any)._secondaryShadow = { ...(obj as any)._secondaryShadow };
    if ((obj as any)._blurAmount !== undefined) (cloned as any)._blurAmount = (obj as any)._blurAmount;
    if ((obj as any)._effectSettings) (cloned as any)._effectSettings = { ...(obj as any)._effectSettings };

    return cloned;
  }

  /**
   * Canva/Photoshop-style internal canvas clipboard.
   * Preserves frame metadata, clip paths, custom properties and groups after paste.
   */
  public async copySelected(): Promise<void> {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;

    try {
      this.clipboardObject = await this.cloneCanvasObject(active);
    } catch (error) {
      console.error('Could not copy selected object:', error);
    }
  }

  public async pasteClipboard(): Promise<void> {
    if (!this.canvas || !this.clipboardObject) return;

    try {
      const cloned = await this.cloneCanvasObject(this.clipboardObject);
      if (!this.canvas) return;

      this.canvas.discardActiveObject();

      cloned.set({
        left: (cloned.left || 0) + 20,
        top: (cloned.top || 0) + 20,
        evented: true,
        selectable: true,
      });

      if (cloned instanceof ActiveSelection) {
        cloned.canvas = this.canvas;
        cloned.forEachObject((obj) => {
          this.ensureObjectId(obj, `${obj.get('name' as any) || 'Object'} (Copy)`, true);
          obj.set({
            left: (obj.left || 0) + 20,
            top: (obj.top || 0) + 20,
            evented: true,
            selectable: true,
          });
          applyCanvaControlsToObject(obj);
          this.restoreObjectInteractivity(obj);
          obj.setCoords();
          this.canvas?.add(obj);
        });
        cloned.setCoords();
      } else {
        this.ensureObjectId(cloned, `${cloned.get('name' as any) || 'Object'} (Copy)`, true);
        applyCanvaControlsToObject(cloned);
        this.restoreObjectInteractivity(cloned);
        cloned.setCoords();
        this.canvas.add(cloned);
      }

      this.canvas.setActiveObject(cloned);
      this.syncVisualEffectsGeometry(cloned);
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
      this.saveHistoryState();

      // Move the clipboard origin so repeated Ctrl/Cmd+V cascades naturally.
      this.clipboardObject.set({
        left: (this.clipboardObject.left || 0) + 20,
        top: (this.clipboardObject.top || 0) + 20,
      });
    } catch (error) {
      console.error('Could not paste clipboard object:', error);
    }
  }

  public async cutSelected(): Promise<void> {
    if (!this.canvas?.getActiveObject()) return;
    await this.copySelected();
    this.deleteSelected();
  }

  public async duplicateSelected(
    targetObj?: FabricObject,
    offset: { x: number; y: number } = { x: 20, y: 20 },
    preloadedClone?: Promise<FabricObject> | FabricObject
  ): Promise<FabricObject | null> {
    if (!this.canvas) return null;
    const active = targetObj || this.canvas.getActiveObject();
    if (!active) return null;

    try {
      const cloned = preloadedClone ? await preloadedClone : await this.cloneCanvasObject(active);
      if (!this.canvas) return null;

      this.canvas.discardActiveObject();
      this.ensureObjectId(cloned, `${active.get('name' as any) || 'Object'} (Copy)`, true);

      cloned.set({
        left: (cloned.left || 0) + offset.x,
        top: (cloned.top || 0) + offset.y,
        evented: true,
        selectable: true,
      });

      if (cloned instanceof ActiveSelection) {
        cloned.canvas = this.canvas;
        cloned.forEachObject((obj) => {
          this.ensureObjectId(obj, `${obj.get('name' as any) || 'Object'} (Copy)`, true);
          obj.set({
            left: (obj.left || 0) + offset.x,
            top: (obj.top || 0) + offset.y,
            evented: true,
            selectable: true,
          });
          applyCanvaControlsToObject(obj);
          this.restoreObjectInteractivity(obj);
          obj.setCoords();
          this.canvas?.add(obj);
        });
        cloned.setCoords();
      } else {
        applyCanvaControlsToObject(cloned);
        this.restoreObjectInteractivity(cloned);
        cloned.setCoords();
        this.canvas.add(cloned);
      }

      this.canvas.setActiveObject(cloned);
      this.syncVisualEffectsGeometry(cloned);
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
      this.saveHistoryState();
      return cloned;
    } catch (error) {
      console.error('Could not duplicate selected object:', error);
      return null;
    }
  }

  /**
   * Smoothly inserts a stationary duplicate at the drag start position while Alt-dragging.
   * Keeps the stationary clone non-evented during the active drag so pointer focus never stutters.
   */
  private placeStationaryClone(state: AltDragState, cloned: FabricObject): void {
    if (state.clonedPlaced || !this.canvas) return;
    state.clonedPlaced = true;

    this.ensureObjectId(cloned, `${state.target.get('name' as any) || 'Object'} (Original)`, true);
    cloned.set({
      left: state.initialLeft,
      top: state.initialTop,
      evented: false,
      selectable: false,
    });

    if (cloned instanceof ActiveSelection) {
      cloned.canvas = this.canvas;
      let idx = state.initialIndex >= 0 ? state.initialIndex : 0;
      cloned.forEachObject((obj) => {
        this.ensureObjectId(obj, `${obj.get('name' as any) || 'Object'} (Original)`, true);
        obj.set({
          evented: false,
          selectable: false,
        });
        applyCanvaControlsToObject(obj);
        this.restoreObjectInteractivity(obj);
        obj.setCoords();
        this.canvas?.insertAt(idx++, obj);
      });
    } else {
      applyCanvaControlsToObject(cloned);
      this.restoreObjectInteractivity(cloned);
      cloned.setCoords();
      const idx = state.initialIndex >= 0 ? state.initialIndex : 0;
      this.canvas.insertAt(idx, cloned);
    }

    this.syncVisualEffectsGeometry(cloned);
    this.canvas.requestRenderAll();
  }

  // --- Canva Grouping & Ungrouping Engine ---

  public canGroup(): boolean {
    if (!this.canvas) return false;
    const active = this.canvas.getActiveObject();
    if (!active || !(active instanceof ActiveSelection)) return false;
    const valid = active.getObjects().filter(
      (obj) => !obj.get('isGuide' as any) && !(obj.lockMovementX && obj.lockMovementY)
    );
    return valid.length >= 2;
  }

  public canUngroup(): boolean {
    if (!this.canvas) return false;
    const active = this.canvas.getActiveObject();
    if (!active) return false;
    return (
      (active.type === 'Group' || active.type === 'group' || active instanceof Group) &&
      !(active instanceof ActiveSelection)
    );
  }

  public groupSelected(): void {
    if (!this.canvas || !this.canGroup()) return;
    const active = this.canvas.getActiveObject();
    if (!active || !(active instanceof ActiveSelection)) return;

    const objects = active.getObjects().filter(
      (obj) => !obj.get('isGuide' as any) && !(obj.lockMovementX && obj.lockMovementY)
    );
    if (objects.length < 2) return;

    // Preserve lowest canvas stacking index
    const allCanvasObjs = this.canvas.getObjects();
    const indices = objects.map((o) => allCanvasObjs.indexOf(o)).filter((i) => i >= 0);
    const insertIndex = Math.min(...indices);

    // Discard active selection to restore objects to canvas coordinate space
    this.canvas.discardActiveObject();

    // Remove objects from canvas
    objects.forEach((obj) => this.canvas?.remove(obj));

    // Create new Group with objects
    const group = new Group(objects, {
      subTargetCheck: true,
    });
    this.ensureObjectId(group, 'Group');

    // Store representative visual values on the wrapper for toolbar display.
    const styleSource = objects.find((obj) => !this.isNonInteractiveObject(obj));
    if (styleSource) {
      group.set({
        fill: typeof styleSource.fill === 'string' ? styleSource.fill : undefined,
        stroke: typeof styleSource.stroke === 'string' ? styleSource.stroke : undefined,
        strokeWidth: styleSource.strokeWidth || 0,
        strokeDashArray: styleSource.strokeDashArray || undefined,
        strokeLineCap: styleSource.strokeLineCap,
        strokeLineJoin: styleSource.strokeLineJoin,
      } as any);
      group.set('rx' as any, Number((styleSource as any).rx) || 0);
      group.set('ry' as any, Number((styleSource as any).ry) || 0);
    }

    this.canvas.insertAt(insertIndex, group);
    group.setCoords();
    this.canvas.setActiveObject(group);
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  public ungroupSelected(): void {
    if (!this.canvas || !this.canUngroup()) return;
    const active = this.canvas.getActiveObject();
    if (
      !active ||
      !(active.type === 'Group' || active.type === 'group' || active instanceof Group) ||
      active instanceof ActiveSelection
    ) {
      return;
    }

    const group = active as Group;
    const children = group.getObjects();
    if (children.length === 0) return;

    const groupIndex = this.canvas.getObjects().indexOf(group);
    this.canvas.discardActiveObject();
    this.canvas.remove(group);

    // In Fabric 7, group.remove(child) triggers exitGroup(child, false), which
    // applies the group transformation matrix to child and resets coordinates to canvas space!
    const restoredChildren: FabricObject[] = [];
    let currentIdx = groupIndex >= 0 ? groupIndex : this.canvas.getObjects().length;

    // Shallow copy of children because group.remove mutates internal objects array
    const childrenCopy = [...children];
    for (const child of childrenCopy) {
      group.remove(child);
      this.canvas.insertAt(currentIdx++, child);
      child.setCoords();
      restoredChildren.push(child);
    }

    if (restoredChildren.length > 0) {
      const sel = new ActiveSelection(restoredChildren, { canvas: this.canvas });
      this.canvas.setActiveObject(sel);
    }

    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  // --- Templates Engine ---

  // --- Ruler Guides Management ---

  public addUserGuide(orientation: 'horizontal' | 'vertical', posPx: number) {
    return this.guides.addUserGuide(orientation, posPx);
  }

  public updateUserGuide(id: string, posPx: number) {
    return this.guides.updateUserGuide(id, posPx);
  }

  public removeUserGuide(id: string): void {
    this.guides.removeUserGuide(id);
  }

  public clearUserGuides(): void {
    this.guides.clearUserGuides();
  }

  public getUserGuides() {
    return this.guides.getUserGuides();
  }

  public updateMargin(marginMm: number): void {
    const dpi = this.dimensions.dpi || 300;

    // Prefer physical trim dimensions when available, but derive them from
    // pixels as a safe fallback. This keeps margin adjustment working for
    // templates/documents that only supplied widthPx/heightPx.
    const trimWidthMm =
      Number(this.dimensions.widthMm) > 0
        ? Number(this.dimensions.widthMm)
        : ((Number(this.dimensions.widthPx) || 1063) / dpi) * 25.4;

    const trimHeightMm =
      Number(this.dimensions.heightMm) > 0
        ? Number(this.dimensions.heightMm)
        : ((Number(this.dimensions.heightPx) || 591) / dpi) * 25.4;

    const maximumMarginMm = Math.max(
      0,
      Math.min(trimWidthMm, trimHeightMm) / 2 - 0.1
    );

    const normalizedMarginMm = Number(
      Math.min(
        maximumMarginMm,
        Math.max(0, Number(marginMm) || 0)
      ).toFixed(1)
    );

    const marginPx = (normalizedMarginMm / 25.4) * dpi;

    // Keep the manager dimensions in sync because preflight/snapping and
    // serialization read margin from CanvasDimensions.
    this.dimensions = {
      ...this.dimensions,
      marginMm: normalizedMarginMm,
      marginPx,
      safeZoneMm: normalizedMarginMm,
      safeZonePx: marginPx,
    };

    // CanvasGuides now owns the live editable margin. Calling setMarginMm()
    // makes the green margin line move immediately without recreating canvas.
    this.guides.updateDimensions(this.dimensions);
    this.guides.setMarginMm(normalizedMarginMm);

    this.snapping.updateDimensions(this.dimensions);
    this.smartSpacingManager.updateDimensions(this.dimensions);

    if (this.canvas) {
      this.canvas.requestRenderAll();
    }

    // Refresh the existing Print Warnings / PreflightBadge as soon as margin
    // changes, so safe-area violations match the newly positioned line.
    this.notifyPreflight();
    this.notifyChange();
  }

  // --- Templates Engine ---

  public async prepareBackendTemplateJson(rawJson: any, allowRepair = false): Promise<any> {
    const templateId = this.adminTemplateId;
    const json = JSON.parse(JSON.stringify(normalizePage(rawJson)));
    const assets = new Map<string, Promise<string>>();
    const resolve = (source: string) => {
      if (assets.has(source)) return assets.get(source)!;
      const key = (this.adminTemplateId ?? '') + ':' + source;
      let pending = this.openingImages?.get(key) ?? this.pendingTemplateImages.get(key);
      if (!pending) {
        pending = urlToSafeDataUrl(source, 10000, true, this.adminTemplateId)
          .finally(() => this.pendingTemplateImages.delete(key));
        this.pendingTemplateImages.set(key, pending);
      }
      this.openingImages?.set(key, pending);
      assets.set(source, pending);
      return assets.get(source)!;
    };

    const prepareNode = async (node: any): Promise<void> => {
      if (!node || typeof node !== 'object') return;

      const rawType = String(node.type || '').toLowerCase();
      if (rawType === 'image' || rawType === 'fabricimage') {
        const sources = [...new Set<string>([node.src, node.sourceUrl, node.url, node.originalSrc]
          .filter(value => typeof value === 'string' && value.trim()))];
        if (rawType === 'fabricimage') node.type = 'Image';
        let loaded = false;
        for (const source of sources) {
          try {
            node.src = await resolve(source);
            node.originalSrc ||= source;
            node.crossOrigin = 'anonymous';
            loaded = true;
            break;
          } catch { /* Try the next saved reference for this image. */ }
        }
        if (!loaded) {
          const image = new MissingTemplateImage(node, sources[0] || '');
          if (!allowRepair || !templateId || templateId !== this.adminTemplateId || !image.source) throw image;
          let entry = this.missingImages.get(image.source);
          if (!entry) {
            entry = { image, marker: missingImageMarker(image, this.missingImages.size) };
            this.missingImages.set(image.source, entry);
          }
          node.src = entry.marker;
          node.originalSrc = image.source;
        }
      }
      for (const paint of [node.fill, node.stroke, node.background, node.overlay]) {
        if (typeof paint?.source === 'string') paint.source = await resolve(paint.source);
      }
      if (node._objects && !node.objects) {
        node.objects = node._objects;
        delete node._objects;
      }
      await Promise.all([
        ...(Array.isArray(node.objects) ? node.objects : []),
        node.clipPath, node.backgroundImage, node.overlayImage,
      ].filter(Boolean).map(prepareNode));
    };

    await prepareNode(json);

    return json;
  }

  private async waitForTemplateFonts(json: any): Promise<void> {
    const fontSpecs = new Map<string, { family: string; weight: string | number; style: string; url?: string }>();
    const visit = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      const type = String(node.type || '').toLowerCase();
      const family = typeof node.fontFamily === 'string' ? node.fontFamily.trim() : '';
      if (family && (type === 'textbox' || type === 'text' || type === 'itext')) {
        const weight = node.fontWeight ?? 400;
        const style = node.fontStyle || 'normal';
        const url = typeof node.fontUrl === 'string' ? node.fontUrl : undefined;
        fontSpecs.set(`${family}|${weight}|${style}|${url || ''}`, { family, weight, style, url });
      }
      Object.values(node).forEach((value) => {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      });
    };
    visit(json);

    const specs = [...fontSpecs.values()];
    const normalizeFamily = (value: string) =>
      value.replace(/[\"']/g, '').split(',')[0].trim().toLowerCase();
    const customSpecs = specs.filter(({ family, url }) => {
      if (url) return false;
      const cleanName = normalizeFamily(family);
      return !POPULAR_FONTS.some((item) =>
        normalizeFamily(item.family) === cleanName || item.name.trim().toLowerCase() === cleanName
      );
    });
    let uploadedFonts: DesignAsset[] = [];
    if (customSpecs.length) {
      try {
        // The Text panel previously loaded these uploaded fonts as a side
        // effect. Resolve them before canvas restore so opening the panel is
        // no longer required to fix fallback-font layout.
        uploadedFonts = await getTemplateFontAssets();
      } catch (error) {
        console.warn('Could not preload uploaded template fonts:', error);
      }
    }

    await Promise.all(specs.map(async ({ family, weight, style, url }) => {
      const cleanName = normalizeFamily(family);
      if (url) {
        await loadCustomFont(cleanName, url, weight, style);
      } else {
        const font = POPULAR_FONTS.find((item) =>
          item.family.replace(/[\"']/g, '').split(',')[0].trim().toLowerCase() === cleanName ||
          item.name.trim().toLowerCase() === cleanName
        );
        if (font) {
          await loadFont(font);
        } else {
          const uploaded = uploadedFonts.find((asset) => {
            const config = asset.fabric_json || {};
            const metadata = asset.metadata || {};
            const assetFamily = String(
              config.fontFamily || metadata.fontFamily || metadata.textStyle?.fontFamily || asset.name
            );
            return normalizeFamily(assetFamily) === cleanName;
          });
          const fontUrl = uploaded?.file_url || uploaded?.file_path;
          if (fontUrl) {
            await loadCustomFont(
              cleanName,
              getProxiedImageUrl(fontUrl) || formatImageUrl(fontUrl),
              weight,
              style
            );
          } else {
            await ensureFontLoaded(family, weight, style);
          }
        }
      }
    }));
    if (typeof document !== 'undefined' && document.fonts) await document.fonts.ready;
  }

  public async loadTemplate(template: DesignerTemplate | any, pageSwitch = false): Promise<void> {
    if (!this.canvas) throw new Error('Canvas unavailable.');

    const sequence = ++this.restoreSequence;
    this.templateRestoring = true;
    try {
      await this.restoreTemplate(template, pageSwitch, sequence);
    } catch (error) {
      if (sequence === this.restoreSequence) this.templateRestoreFailed = true;
      throw error;
    } finally {
      if (sequence === this.restoreSequence) this.templateRestoring = false;
    }
  }

  public async validateTemplatePage(raw: unknown): Promise<void> {
    const json = await this.prepareBackendTemplateJson(raw, true);
    await this.waitForTemplateFonts(json);
    const stage = await stagePage(json);
    await stage.dispose();
  }

  private async restoreTemplate(template: any, pageSwitch: boolean, sequence: number): Promise<void> {
    if (!this.canvas) throw new Error('Canvas unavailable.');
    // If template includes an artwork configuration, dynamically initialize canvas to match
    if (template && (template.artwork_config || template.widthMm || template.heightMm)) {
      const config = template.artwork_config || {
        width: template.widthMm,
        height: template.heightMm,
        unit: 'mm',
        backgroundColor: template.backgroundColor,
      };
      this.initializeArtwork({ ...config, restoringTemplate: true });
    }

    const clearArtwork = () => {
      this.canvas?.discardActiveObject();
      this.canvas?.getObjects().forEach((obj) => {
        if (!obj.get('isGuide' as any)) this.canvas?.remove(obj);
      });
      if (template.backgroundColor) this.setBackgroundColor(template.backgroundColor);
    };


    const canvasW = this.dimensions.widthPx;
    const canvasH = this.dimensions.heightPx;

    const rawCanvasJson =
      (template as any).template_json ??
      (template as any).canvas_json ??
      (template as any).design_json ??
      (template as any).template_data ??
      ((template as any).objects ? template : null);

    if (rawCanvasJson != null) {
      const canvas = this.canvas;
      const json = normalizePage(rawCanvasJson, template.backgroundColor);
      const preparedJson = await this.prepareBackendTemplateJson(json, !!template.allowImageRepair);
      await this.waitForTemplateFonts(preparedJson);
      const stage = await stagePage(preparedJson);
      try {
        if (canvas !== this.canvas || sequence !== this.restoreSequence) throw new Error('Template load superseded.');
        commitPage(canvas, stage);
      } finally {
        await stage.dispose();
      }
      if (canvas.backgroundImage instanceof FabricImage) {
        const image = canvas.backgroundImage;
        this.backgroundSettings = { type: 'image', image: {
          url: image.getSrc(), fit: 'contain', scale: 1, offsetX: 0, offsetY: 0,
          opacity: image.opacity, blur: 0,
        } };
        this.notifyBackground();
      } else if (typeof canvas.backgroundColor === 'string') {
        this.backgroundSettings = { type: 'color', color: canvas.backgroundColor };
        this.notifyBackground();
      }

      // Guarantee that canvas dimensions, bleed margins, and boundary lines are strictly initialized
      this.setDimensions(this.dimensions);
      this.canvas.setZoom(this.zoom);
      this.applyEditorViewportTransform(this.zoom);
      this.guides.updateDimensions(this.dimensions);
      this.syncArtworkBoundaryLines();
      this.canvas.calcOffset();
      this.canvas.forEachObject((obj) => {
        obj.setCoords();
      });
      this.canvas.requestRenderAll();
      if (!pageSwitch) await this.waitForAllImagesToLoad();
      this.syncAllVisualEffects();
      this.centerViewport();

      this.finishTemplateLoading();
      return;
    }

    clearArtwork();
    const objects = Array.isArray(template.objects) ? template.objects : [];

    for (const objDef of objects) {
      // All coordinates in templatesData are normalized 0.0–1.0 fractions
      // Multiply by canvasW / canvasH to get pixel positions for any canvas size
      const normLeft = (objDef.left as number) ?? 0;
      const normTop = (objDef.top as number) ?? 0;
      const normWidth = (objDef.width as number) || 0.6;
      const normHeight = (objDef.height as number) || 0.1;

      // Detect normalized coords: values <= 1.0 are treated as fractions (0.0–1.0)
      // Values > 1.0 are legacy pixel coords → divide by ref dimensions
      const isNormalized = normWidth <= 1.0 && normLeft <= 1.0 && normTop <= 1.0;
      const REF_W = 1063;
      const REF_H = 591;

      const pxLeft = Math.round(isNormalized ? normLeft * canvasW : (normLeft / REF_W) * canvasW);
      const pxTop = Math.round(isNormalized ? normTop * canvasH : (normTop / REF_H) * canvasH);
      const pxWidth = Math.round(isNormalized ? normWidth * canvasW : (normWidth / REF_W) * canvasW);
      const pxHeight = Math.round(isNormalized ? normHeight * canvasH : (normHeight / REF_H) * canvasH);

      if (objDef.type === 'textbox') {
        const fontName = (objDef.fontFamily as string) || 'Inter, sans-serif';
        const fontItem = POPULAR_FONTS.find((f) => f.family === fontName || f.name === fontName);
        if (fontItem) {
          await loadFont(fontItem);
        }

        const rawFontSize = (objDef.fontSize as number) || 0.04;
        const fontSize = rawFontSize <= 1.0
          ? Math.max(8, Math.round(rawFontSize * canvasH))
          : Math.max(8, Math.round((rawFontSize / REF_H) * canvasH));

        const textAlign = (objDef.textAlign as 'left' | 'center' | 'right' | 'justify') || 'left';

        const tb = new Textbox((objDef.text as string) || 'Text', {
          left: pxLeft,
          top: pxTop,
          width: Math.max(pxWidth, 40),
          fontSize,
          fontFamily: fontName,
          fontWeight: (objDef.fontWeight as string | number) || 'normal',
          fontStyle: ((objDef.fontStyle as string) || 'normal') as 'normal' | 'italic' | 'oblique',
          fill: (objDef.fill as string) || '#0f172a',
          textAlign,
          charSpacing: (objDef.charSpacing as number) || 0,
          lineHeight: (objDef.lineHeight as number) || 1.2,
          originX: 'left',
          originY: 'top',
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
          padding: 6,
          selectable: true,
          evented: true,
          hoverCursor: 'move',
          moveCursor: 'move',
          objectCaching: false,
          noScaleCache: false,
          strokeUniform: true,
        });

        // Canva-style default: newly created text has no editable border/stroke.
        tb.set({
          stroke: 'transparent',
          strokeWidth: 0,
          strokeDashArray: null,
          strokeUniform: true,
        });
        tb.set('baseStrokeWidth' as any, 0);
        tb.set('_userStrokeEnabled' as any, false);

        tb.set('sourceType' as any, 'vector-text');
        tb.set(
          'fontSizePt' as any,
          (fontSize * 72) / Math.max(72, Number(this.dimensions.dpi) || 96)
        );

        this.ensureObjectId(tb, (objDef.name as string) || 'Template Text');
        this.canvas.add(tb);
      } else if (objDef.type === 'rect') {
        const rawStroke = (objDef.strokeWidth as number) || 0;
        const strokeWidth = rawStroke < 0.1 && rawStroke > 0 ? Math.max(1, Math.round(rawStroke * canvasH)) : rawStroke;
        const rawRx = (objDef.rx as number) || 0;
        const rx = rawRx < 0.1 && rawRx > 0 ? Math.round(rawRx * Math.min(canvasW, canvasH)) : rawRx;

        const rect = new Rect({
          left: pxLeft,
          top: pxTop,
          width: Math.max(pxWidth, 1),
          height: Math.max(pxHeight, 1),
          fill: (objDef.fill as string) || '#2563eb',
          stroke: (objDef.stroke as string) || undefined,
          strokeWidth,
          rx,
          ry: rx,
          originX: 'left',
          originY: 'top',
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
          selectable: true,
          evented: true,
        });
        this.ensureObjectId(rect, (objDef.name as string) || 'Template Shape');
        this.canvas.add(rect);
      } else if (objDef.type === 'circle') {
        const rawRadius = (objDef.radius as number) || 0.1;
        const radius = rawRadius <= 1.0
          ? Math.round(rawRadius * Math.min(canvasW, canvasH))
          : Math.round((rawRadius / Math.min(REF_W, REF_H)) * Math.min(canvasW, canvasH));

        const circle = new Circle({
          left: pxLeft,
          top: pxTop,
          radius: Math.max(radius, 2),
          fill: (objDef.fill as string) || '#2563eb',
          originX: 'left',
          originY: 'top',
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
          selectable: true,
          evented: true,
        });
        this.ensureObjectId(circle, (objDef.name as string) || 'Circle');
        this.canvas.add(circle);
      } else if (objDef.type === 'image' || (objDef.type as string) === 'FabricImage') {
        const imgSrc = (objDef.src as string) || (objDef.url as string) || (template as any).thumbnailUrl;
        if (imgSrc) {
          try {
            await this.addImageFromUrl(
              imgSrc,
              {
                name: (objDef.name as string) || template.title || 'Template Image',
                originalSrc: imgSrc,
              },
              {
                left: pxLeft,
                top: pxTop,
                preserveOriginalSize: true,
              }
            );
          } catch (imgErr) {
            console.warn('Could not load template image object:', imgErr);
          }
        }
      }
    }

    if (objects.length === 0 && (template as any).thumbnailUrl) {
      try {
        await this.addImageFromUrl((template as any).thumbnailUrl, {
          name: template.title || 'Template Image',
          originalSrc: (template as any).thumbnailUrl,
        }, { preserveOriginalSize: true });
      } catch (imgErr) {
        console.warn('Could not load fallback template image:', imgErr);
      }
    }

    await this.waitForAllImagesToLoad();
    this.finishTemplateLoading();
  }

  /**
   * Refreshes interactive flags, coordinate geometry, and Canva controls for all canvas objects.
   * Ensures that deserialized or dynamically loaded elements can immediately be clicked,
   * selected, and moved without glitches across any zoom level.
   */
  public refreshCanvasInteractivity(): void {
    if (!this.canvas) return;

    this.enableSelectionMode();

    this.canvas.forEachObject((obj) => {
      if (this.isNonInteractiveObject(obj)) return;

      // Border frames or transparent shapes should allow clicks to pass through to underlying objects
      const fill = obj.fill;
      const isTransparentFill =
        !fill ||
        fill === 'transparent' ||
        fill === '' ||
        fill === 'rgba(0,0,0,0)' ||
        fill === 'rgba(0, 0, 0, 0)';
      if (isTransparentFill) {
        obj.set({
          perPixelTargetFind: true,
          strokeUniform: true,
        });
      }

      this.restoreObjectInteractivity(obj);
    });

    this.canvas.requestRenderAll();

    if (typeof requestAnimationFrame !== 'undefined') {
      requestAnimationFrame(() => {
        if (!this.canvas) return;
        this.canvas.calcOffset();
        this.canvas.forEachObject((obj) => {
          obj.setCoords();
        });
      });
    }
  }

  /**
   * Finalize every template-loading path in one place.
   *
   * Manual canvas edits emit Fabric object events automatically, but an
   * asynchronous loadFromJSON() operation does not provide the preview modal
   * with one reliable "finished loading" event. This method renders the final
   * template state, updates all CanvasManager subscribers, and then emits a
   * dedicated event that live previews can listen for.
   */
  private finishTemplateLoading(): void {
    if (!this.canvas) return;

    // Imported Fabric JSON may contain the default bitmap cache setting.
    // Force every editable text object to render from glyph/vector data.
    this.canvas.getObjects().forEach((object) => {
      if (this.isTextObject(object)) {
        object.set({
          objectCaching: false,
          noScaleCache: false,
          strokeUniform: true,
          dirty: true,
        });
        if (object.get('sourceType' as any) !== 'psd-layer') {
          object.set('sourceType' as any, 'vector-text');
        }
      }

      // Uploaded frame overlays already contain their complete visible
      // design. Remove any legacy/generated rectangular Fabric stroke without
      // changing the artwork inside the overlay.
      if (object instanceof Group && object.get('isCustomFrame' as any)) {
        object.set({
          stroke: 'transparent',
          strokeWidth: 0,
          strokeDashArray: null,
          dirty: true,
        });
        object.getObjects().forEach((child) => {
          child.set({
            stroke: 'transparent',
            strokeWidth: 0,
            strokeDashArray: null,
            dirty: true,
          });
        });
      }
    });

    this.refreshCanvasInteractivity();

    this.canvas.discardActiveObject();
    this.canvas.renderAll();

    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
    this.notifyPreflight();

    (this.canvas as any).fire('template:loaded', {
      source: 'backend-template',
    });
  }

  // --- Canva Photo Frames Engine (with ClipPaths & Image Slotting) ---

  private async loadFrameOverlayObject(url: string): Promise<FabricObject> {
    let safeUrl = await urlToSafeDataUrl(url);

    if (isSvg(url) || isSvg(safeUrl)) {
      try {
        const normalized = await normalizeSvgUrl(safeUrl);
        safeUrl = normalized.dataUrl;
      } catch (error) {
        console.warn('Frame SVG normalization failed; using the original SVG source:', error);
      }
    }

    return FabricImage.fromURL(safeUrl, { crossOrigin: 'anonymous' });
  }

  private async loadFrameMaskObject(url: string): Promise<FabricImage> {
    let safeUrl = await urlToSafeDataUrl(url);

    try {
      const normalized = await normalizeSvgUrl(safeUrl);
      safeUrl = normalized.dataUrl;
    } catch (error) {
      console.warn('Frame mask normalization failed; using the original SVG source:', error);
    }

    return FabricImage.fromURL(safeUrl, { crossOrigin: 'anonymous' });
  }

  private async createCustomFrameGroup(
    overlayUrl: string,
    maskUrl: string,
    photoUrl: string,
    metadata: FrameAssetMetadata,
    frameWidth: number,
    frameHeight: number,
    isPlaceholder: boolean
  ): Promise<Group> {
    const [overlay, mask, safePhotoUrl] = await Promise.all([
      this.loadFrameOverlayObject(overlayUrl),
      this.loadFrameMaskObject(maskUrl),
      urlToSafeDataUrl(photoUrl),
    ]);
    const photo = await FabricImage.fromURL(safePhotoUrl, { crossOrigin: 'anonymous' });

    // IMPORTANT: cover/crop math must use the bitmap Fabric actually loaded.
    // Freepik metadata can contain dimensions for the original/full rendition
    // while `photo` may be a different downloaded/used rendition. Mixing those
    // coordinate spaces makes the photo appear tiny or only partly fill the frame.
    const naturalWidth = Math.max(Number(photo.width) || Number(metadata.naturalWidth) || frameWidth, 1);
    const naturalHeight = Math.max(Number(photo.height) || Number(metadata.naturalHeight) || frameHeight, 1);
    const photoFit = metadata.photoFit === 'contain' ? 'contain' : 'cover';
    const minimumCoverScale = Math.max(
      frameWidth / naturalWidth,
      frameHeight / naturalHeight
    );
    const preservedPhotoScale = Math.max(
      Number(metadata.framePhotoScale) || 0,
      0
    );
    const photoScale = photoFit === 'contain'
      ? Math.min(frameWidth / naturalWidth, frameHeight / naturalHeight)
      : Math.max(minimumCoverScale, preservedPhotoScale);

    let visibleSourceWidth = naturalWidth;
    let visibleSourceHeight = naturalHeight;
    let cropX = 0;
    let cropY = 0;

    if (photoFit === 'cover') {
      visibleSourceWidth = Math.min(naturalWidth, frameWidth / photoScale);
      visibleSourceHeight = Math.min(naturalHeight, frameHeight / photoScale);
      const cropCenterX =
        typeof metadata.frameCropCenterX === 'number' &&
          Number.isFinite(metadata.frameCropCenterX)
          ? metadata.frameCropCenterX
          : naturalWidth / 2;
      const cropCenterY =
        typeof metadata.frameCropCenterY === 'number' &&
          Number.isFinite(metadata.frameCropCenterY)
          ? metadata.frameCropCenterY
          : naturalHeight / 2;
      cropX = Math.min(
        Math.max(0, cropCenterX - visibleSourceWidth / 2),
        Math.max(0, naturalWidth - visibleSourceWidth)
      );
      cropY = Math.min(
        Math.max(0, cropCenterY - visibleSourceHeight / 2),
        Math.max(0, naturalHeight - visibleSourceHeight)
      );
    }

    photo.set({
      originX: 'center',
      originY: 'center',
      left: 0,
      top: 0,
      width: visibleSourceWidth,
      height: visibleSourceHeight,
      cropX,
      cropY,
      scaleX: photoScale,
      scaleY: photoScale,
      selectable: false,
      evented: false,
      objectCaching: false,
      stroke: 'transparent',
      strokeWidth: 0,
      strokeDashArray: null,
    });

    const clipWidth = frameWidth / photoScale;
    const clipHeight = frameHeight / photoScale;
    mask.set({
      originX: 'center',
      originY: 'center',
      left: 0,
      top: 0,
      scaleX: clipWidth / Math.max(mask.width || 1, 1),
      scaleY: clipHeight / Math.max(mask.height || 1, 1),
      absolutePositioned: false,
      objectCaching: false,
      stroke: 'transparent',
      strokeWidth: 0,
    });
    photo.set('clipPath', mask);
    photo.set('frameRole' as any, 'photo');
    photo.set('framePhotoScale' as any, photoScale);
    photo.set('frameCropCenterX' as any, cropX + visibleSourceWidth / 2);
    photo.set('frameCropCenterY' as any, cropY + visibleSourceHeight / 2);

    overlay.set({
      originX: 'center',
      originY: 'center',
      left: 0,
      top: 0,
      scaleX: frameWidth / Math.max(overlay.width || 1, 1),
      scaleY: frameHeight / Math.max(overlay.height || 1, 1),
      selectable: false,
      evented: false,
      objectCaching: false,
      stroke: 'transparent',
      strokeWidth: 0,
      strokeDashArray: null,
    });
    overlay.set('frameRole' as any, 'overlay');

    /*
     * Shape-style admin frames can use ONE SVG for both the visible geometry
     * and the clipping mask. In that case the SVG must NOT also be rendered
     * above the photo as an overlay: a solid SVG overlay would cover the
     * successfully-filled photo and make the frame look blank.
     *
     * Two-file decorative frames still keep their real overlay.
     */
    const normalizeFrameSource = (value: string) =>
      String(value || '').trim().replace(/^https?:\/\/[^/]+/i, '');

    const usesSameSvgForMaskAndOverlay =
      normalizeFrameSource(overlayUrl) === normalizeFrameSource(maskUrl);

    const shapeOutline = await this.loadCustomShapeObject(maskUrl || overlayUrl);
    shapeOutline.setCoords();
    const outlineBounds = shapeOutline.getBoundingRect();
    const outlineRenderedW = Math.max(Number(outlineBounds.width) || 1, 1);
    const outlineRenderedH = Math.max(Number(outlineBounds.height) || 1, 1);
    const outlineBaseScaleX = Number(shapeOutline.scaleX) || 1;
    const outlineBaseScaleY = Number(shapeOutline.scaleY) || 1;

    shapeOutline.set({
      originX: 'center',
      originY: 'center',
      left: 0,
      top: 0,
      angle: 0,
      scaleX: outlineBaseScaleX * (frameWidth / outlineRenderedW),
      scaleY: outlineBaseScaleY * (frameHeight / outlineRenderedH),
      selectable: false,
      evented: false,
      objectCaching: false,
      fill: 'transparent',
      stroke: 'transparent',
      strokeWidth: 0,
      strokeDashArray: null,
    });
    shapeOutline.setPositionByOrigin(new Point(0, 0), 'center', 'center');
    shapeOutline.set('frameRole' as any, 'shape-outline');

    const frameChildren: FabricObject[] = usesSameSvgForMaskAndOverlay
      ? [photo, shapeOutline]
      : [photo, overlay, shapeOutline];

    const group = new Group(frameChildren, {
      originX: 'center',
      originY: 'center',
      centeredScaling: false,
      cornerColor: '#ffffff',
      cornerStrokeColor: '#8b3dff',
      borderColor: '#8b3dff',
      cornerStyle: 'circle',
      cornerSize: 12,
      transparentCorners: false,
      objectCaching: false,
      stroke: 'transparent',
      strokeWidth: 0,
      strokeDashArray: null,
    });

    const frameName = metadata.name || 'Custom Photo Frame';
    this.ensureObjectId(group, frameName);
    group.set('isFrame' as any, true);
    // A frame is shape-based geometry, but unlike a normal Shape it is an
    // explicit photo container.
    group.set('isShape' as any, true);
    group.set('isCustomFrame' as any, true);
    group.set('allowPhotoDrop' as any, true);
    group.set('frameShape' as any, metadata.shape || 'custom-svg');
    group.set('shapeType' as any, metadata.shape || 'custom-svg');
    group.set('sourceType' as any, 'frame');
    group.set('assetId' as any, metadata.assetId);
    group.set('provider' as any, metadata.provider || 'admin');
    group.set('photoFit' as any, photoFit);
    group.set('isCanvaPlaceholder' as any, isPlaceholder);
    group.set('originalSrc' as any, metadata.originalSrc || photoUrl);
    group.set('naturalWidth' as any, naturalWidth);
    group.set('naturalHeight' as any, naturalHeight);
    group.set('fileSizeBytes' as any, metadata.fileSizeBytes || 0);
    group.set('framePhotoScale' as any, photoScale);
    group.set('frameCropCenterX' as any, cropX + visibleSourceWidth / 2);
    group.set('frameCropCenterY' as any, cropY + visibleSourceHeight / 2);
    group.set('frameOverlayUrl' as any, overlayUrl);
    group.set('frameMaskUrl' as any, maskUrl);
    group.set('frameUsesSingleSvg' as any, usesSameSvgForMaskAndOverlay);
    group.set('frameMaskType' as any, metadata.maskType || 'svg_mask');
    group.set('frameWidth' as any, frameWidth);
    group.set('frameHeight' as any, frameHeight);
    group.set('photoFit' as any, photoFit);
    group.set('sourceWidth' as any, naturalWidth);
    group.set('sourceHeight' as any, naturalHeight);

    return group;
  }

  public addFrame(
    shapeType: FrameShapeType,
    customImageUrl?: string,
    options?: { left?: number; top?: number; width?: number; height?: number }
  ): void {
    if (!this.canvas) return;

    this.enableSelectionMode();

    const preset = FRAME_PRESETS.find((p) => p.shape === shapeType) || FRAME_PRESETS[0];
    const aspectRatio = preset.aspectRatio || 1.0;

    const canvasW = this.dimensions.widthPx || 1063;
    const canvasH = this.dimensions.heightPx || 591;

    const baseDim = Math.min(canvasW * 0.32, 280);
    const frameW = options?.width || (aspectRatio >= 1.0 ? baseDim * aspectRatio : baseDim);
    const frameH = options?.height || (aspectRatio < 1.0 ? baseDim / aspectRatio : baseDim);

    const defaultImg = customImageUrl || CANVA_FRAME_PLACEHOLDER_SVG;
    const isPlaceholder = !customImageUrl;

    FabricImage.fromURL(defaultImg, { crossOrigin: 'anonymous' })
      .then((img) => {
        if (!this.canvas) return;

        const natW = img.width || 400;
        const natH = img.height || 400;

        // Canva-style "cover": use one scale on both axes, then crop the
        // overflow. Independent X/Y scales distort the photo.
        const photoScale = Math.max(frameW / natW, frameH / natH);
        const visibleSourceWidth = Math.min(natW, frameW / photoScale);
        const visibleSourceHeight = Math.min(natH, frameH / photoScale);
        const cropX = Math.max(0, (natW - visibleSourceWidth) / 2);
        const cropY = Math.max(0, (natH - visibleSourceHeight) / 2);

        img.set({
          originX: 'center',
          originY: 'center',
          width: visibleSourceWidth,
          height: visibleSourceHeight,
          cropX,
          cropY,
          scaleX: photoScale,
          scaleY: photoScale,
          objectCaching: false,
        });

        // The mask changes the visible area; it never changes photo geometry.
        const clipPath = createFrameClipPath(
          shapeType,
          frameW / photoScale,
          frameH / photoScale
        );
        clipPath.set({
          originX: 'center',
          originY: 'center',
          absolutePositioned: false,
          objectCaching: false,
        });

        img.set({
          clipPath,
          left: 0,
          top: 0,
          selectable: false,
          evented: false,
          objectCaching: false,
        });

        img.set('isFrame' as any, true);
        img.set('frameShape' as any, shapeType);
        img.set('isCanvaPlaceholder' as any, isPlaceholder);
        img.set('originalSrc' as any, defaultImg);
        img.set('naturalWidth' as any, natW);
        img.set('naturalHeight' as any, natH);
        img.set('photoFit' as any, 'cover');
        img.set('frameRole' as any, 'photo');

        // Built-in frames must use the same Group structure as filled/admin
        // frames. Otherwise Fabric scales the photo object itself and the live
        // crop-only resize handler cannot cancel X/Y stretching.
        const shapeOutline = createFrameClipPath(shapeType, frameW, frameH);
        shapeOutline.set({
          originX: 'center',
          originY: 'center',
          left: 0,
          top: 0,
          selectable: false,
          evented: false,
          objectCaching: false,
        });
        shapeOutline.set('frameRole' as any, 'shape-outline');
        this.applyShapeOutlineProperty(shapeOutline, 'stroke', 'transparent');
        this.applyShapeOutlineProperty(shapeOutline, 'strokeWidth', 0);

        const frameName = `${preset.name} Frame`;
        const frameGroup = new Group([img, shapeOutline], {
          originX: 'center',
          originY: 'center',
          centeredScaling: false,
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
          objectCaching: false,
        });
        this.ensureObjectId(frameGroup, frameName);
        frameGroup.set('isFrame' as any, true);
        frameGroup.set('isShape' as any, true);
        frameGroup.set('isPhotoShapeGroup' as any, true);
        frameGroup.set('allowPhotoDrop' as any, true);
        frameGroup.set('frameShape' as any, shapeType);
        frameGroup.set('shapeType' as any, shapeType);
        frameGroup.set('sourceType' as any, 'shape');
        frameGroup.set('photoFit' as any, 'cover');
        frameGroup.set('isCanvaPlaceholder' as any, isPlaceholder);
        frameGroup.set('originalSrc' as any, defaultImg);
        frameGroup.set('naturalWidth' as any, natW);
        frameGroup.set('naturalHeight' as any, natH);

        this.canvas.add(frameGroup);

        if (options?.left !== undefined && options?.top !== undefined) {
          frameGroup.set({ left: options.left, top: options.top });
          frameGroup.setCoords();
        } else {
          this.centerObjectOnCanvas(frameGroup);
        }

        this.canvas.setActiveObject(frameGroup);
        this.canvas.requestRenderAll();
        this.notifyChange();
        this.notifySelection();
        this.notifyLayers();
      })
      .catch((err) => {
        console.error('Failed to create Canva Frame:', err);
      });
  }

  /**
   * Slots an image into an existing Frame object, preserving its shape mask, position, scale, and angle.
   * Accurately constrains the image to the frame bounds with cover or contain fit.
   */
  public async slotImageIntoFrame(
    frameObj: FabricObject,
    newImageUrl: string,
    metadata?: ImageMetadata
  ): Promise<FabricImage | null> {
    if (!this.canvas || !frameObj) return null;
    if (Boolean(frameObj.get('isLocked' as any)) || Boolean((frameObj as any).isLocked)) return null;

    try {
      const customShapeUrl = frameObj.get('customShapeUrl' as any) as string;

      if (customShapeUrl) {
        const angle = frameObj.angle || 0;
        const targetScaledW = frameObj.getScaledWidth();
        const targetScaledH = frameObj.getScaledHeight();
        const centerPoint = frameObj.getCenterPoint();
        const objects = this.canvas.getObjects();
        const zIndex = objects.indexOf(frameObj);
        const safeImageUrl = await urlToSafeDataUrl(newImageUrl);
        const newImg = await FabricImage.fromURL(safeImageUrl, {
          crossOrigin: 'anonymous',
        });
        const [clipPath, shapeOutline] = await Promise.all([
          this.loadCustomShapeObject(customShapeUrl),
          this.loadCustomShapeObject(customShapeUrl),
        ]);

        /*
         * CUSTOM SVG PHOTO SHAPE
         *
         * Do NOT physically crop the FabricImage by changing width/height/cropX/cropY.
         * That was causing Freepik/admin photos to lose half of their pixels before
         * the SVG clipPath was applied.
         *
         * Keep the complete source image, scale it proportionally with cover/contain,
         * centre it, and let ONLY the SVG clipPath decide what is visible.
         */
        const actualImageW = Math.max(Number(newImg.width) || 1, 1);
        const actualImageH = Math.max(Number(newImg.height) || 1, 1);

        // Prefer the dimensions Fabric actually decoded. Provider metadata can be
        // stale/different from the stored/proxied file and must not control clipping.
        const natW = actualImageW;
        const natH = actualImageH;

        const photoFit =
          metadata?.photoFit ||
          (frameObj.get('photoFit' as any) as 'cover' | 'contain') ||
          'cover';

        /*
         * The PHOTO must adopt the TARGET SHAPE'S visible box.
         * Fabric Group bounds include the whole image even when an image clipPath
         * hides most of it. If we keep the full Freepik bitmap behind the mask,
         * the selection/resize box follows the PHOTO dimensions instead of the
         * shape dimensions.
         *
         * For COVER, crop the SOURCE bitmap mathematically to the target shape's
         * aspect ratio first, then scale that cropped window exactly to the shape.
         * We use Fabric's actually decoded image width/height, not provider metadata.
         */
        let visibleSourceWidth = natW;
        let visibleSourceHeight = natH;
        let cropX = 0;
        let cropY = 0;
        let scaleFit = 1;

        if (photoFit === 'contain') {
          scaleFit = Math.min(
            targetScaledW / natW,
            targetScaledH / natH
          );
        } else {
          const targetAspect = targetScaledW / Math.max(targetScaledH, 0.000001);
          const imageAspect = natW / Math.max(natH, 0.000001);

          const minimumCoverScale = Math.max(
            targetScaledW / Math.max(natW, 0.000001),
            targetScaledH / Math.max(natH, 0.000001)
          );
          const storedScale =
            typeof metadata?.framePhotoScale === 'number' &&
              Number.isFinite(metadata.framePhotoScale)
              ? metadata.framePhotoScale
              : 0;
          scaleFit = Math.max(minimumCoverScale, storedScale);

          visibleSourceWidth = Math.min(
            natW,
            targetScaledW / Math.max(scaleFit, 0.000001)
          );
          visibleSourceHeight = Math.min(
            natH,
            targetScaledH / Math.max(scaleFit, 0.000001)
          );

          const cropCenterX =
            typeof metadata?.frameCropCenterX === 'number' &&
              Number.isFinite(metadata.frameCropCenterX)
              ? metadata.frameCropCenterX
              : natW / 2;
          const cropCenterY =
            typeof metadata?.frameCropCenterY === 'number' &&
              Number.isFinite(metadata.frameCropCenterY)
              ? metadata.frameCropCenterY
              : natH / 2;

          cropX = Math.min(
            Math.max(0, cropCenterX - visibleSourceWidth / 2),
            Math.max(0, natW - visibleSourceWidth)
          );
          cropY = Math.min(
            Math.max(0, cropCenterY - visibleSourceHeight / 2),
            Math.max(0, natH - visibleSourceHeight)
          );
        }

        /*
         * The SVG clip lives in the image's local coordinate system.
         * Its local dimensions therefore match the visible/cropped source window.
         */
        const clipW = targetScaledW / Math.max(scaleFit, 0.000001);
        const clipH = targetScaledH / Math.max(scaleFit, 0.000001);

        /*
         * getBoundingRect() already includes the SVG object's existing scale /
         * transform. Do NOT replace scaleX/scaleY with target/bounds directly:
         * doing that applies the SVG transform twice and produces the tiny
         * clipped photo seen inside a much larger selection box.
         *
         * Scale RELATIVE to the current rendered SVG bounds instead.
         */
        clipPath.setCoords();
        const clipBounds = clipPath.getBoundingRect();
        const clipRenderedW = Math.max(Number(clipBounds.width) || 1, 1);
        const clipRenderedH = Math.max(Number(clipBounds.height) || 1, 1);
        const clipBaseScaleX = Number(clipPath.scaleX) || 1;
        const clipBaseScaleY = Number(clipPath.scaleY) || 1;

        clipPath.set({
          originX: 'center',
          originY: 'center',
          angle: 0,
          fill: 'black',
          scaleX: clipBaseScaleX * (clipW / clipRenderedW),
          scaleY: clipBaseScaleY * (clipH / clipRenderedH),
          absolutePositioned: false,
          selectable: false,
          evented: false,
          objectCaching: false,
        } as any);
        clipPath.setPositionByOrigin(new Point(0, 0), 'center', 'center');
        clipPath.setCoords();

        newImg.set({
          originX: 'center',
          originY: 'center',
          left: 0,
          top: 0,
          angle: 0,

          // Critical: Fabric's object/group bounds now follow the SHAPE window,
          // not the original Freepik photo dimensions.
          width: visibleSourceWidth,
          height: visibleSourceHeight,
          cropX,
          cropY,

          scaleX: scaleFit,
          scaleY: scaleFit,
          clipPath,
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
          objectCaching: false,
          noScaleCache: false,
        } as any);

        newImg.set('isFrame' as any, true);
        newImg.set('isShape' as any, true);
        newImg.set('frameShape' as any, 'custom-svg');
        newImg.set('shapeType' as any, 'custom-svg');
        newImg.set('sourceType' as any, 'shape');
        newImg.set('customShapeUrl' as any, customShapeUrl);
        newImg.set('assetId' as any, frameObj.get('assetId' as any));
        newImg.set('provider' as any, frameObj.get('provider' as any));
        newImg.set('photoFit' as any, photoFit);
        newImg.set('allowPhotoDrop' as any, true);
        newImg.set('isCanvaPlaceholder' as any, false);
        newImg.set('originalSrc' as any, metadata?.originalSrc || newImageUrl);
        newImg.set('naturalWidth' as any, natW);
        newImg.set('naturalHeight' as any, natH);
        newImg.set('fileSizeBytes' as any, metadata?.fileSizeBytes || 0);
        newImg.set('frameRole' as any, 'photo');
        newImg.set('framePhotoScale' as any, scaleFit);
        newImg.set('frameCropCenterX' as any, cropX + visibleSourceWidth / 2);
        newImg.set('frameCropCenterY' as any, cropY + visibleSourceHeight / 2);

        // Scale the outline RELATIVE to its current rendered SVG bounds.
        // SVG paths may already carry transforms; replacing scaleX/scaleY from
        // raw width/height makes the visible outline tiny inside the group.
        shapeOutline.setCoords();
        const outlineBoundsBeforeFit = shapeOutline.getBoundingRect();
        const outlineRenderedW = Math.max(Number(outlineBoundsBeforeFit.width) || 1, 1);
        const outlineRenderedH = Math.max(Number(outlineBoundsBeforeFit.height) || 1, 1);
        const outlineBaseScaleX = Number(shapeOutline.scaleX) || 1;
        const outlineBaseScaleY = Number(shapeOutline.scaleY) || 1;

        shapeOutline.set({
          angle: 0,
          scaleX: outlineBaseScaleX * (targetScaledW / outlineRenderedW),
          scaleY: outlineBaseScaleY * (targetScaledH / outlineRenderedH),
          selectable: false,
          evented: false,
          objectCaching: false,
        });
        shapeOutline.set({ originX: 'center', originY: 'center' });
        shapeOutline.setPositionByOrigin(new Point(0, 0), 'center', 'center');
        shapeOutline.set('frameRole' as any, 'shape-outline');
        this.applyShapeOutlineProperty(
          shapeOutline,
          'stroke',
          (frameObj.get('stroke' as any) as string) || 'transparent'
        );
        this.applyShapeOutlineProperty(
          shapeOutline,
          'strokeWidth',
          Number(frameObj.get('strokeWidth' as any)) || 0
        );
        const existingDash = frameObj.get('strokeDashArray' as any) as number[] | null;
        if (existingDash) {
          this.applyShapeOutlineProperty(shapeOutline, 'strokeDashArray', existingDash);
        }

        const photoShapeGroup = new Group([newImg, shapeOutline], {
          originX: 'center',
          originY: 'center',
          centeredScaling: false,
          left: centerPoint.x,
          top: centerPoint.y,
          angle,
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
          objectCaching: false,
          flipX: frameObj.flipX,
          flipY: frameObj.flipY,
        });

        const objectName =
          (frameObj.get('name' as any) as string) || 'Custom Photo Shape';
        this.ensureObjectId(photoShapeGroup, objectName);
        photoShapeGroup.set('isFrame' as any, true);
        photoShapeGroup.set('isShape' as any, true);
        photoShapeGroup.set('isPhotoShapeGroup' as any, true);
        photoShapeGroup.set('frameShape' as any, 'custom-svg');
        photoShapeGroup.set('shapeType' as any, 'custom-svg');
        photoShapeGroup.set('sourceType' as any, 'shape');
        photoShapeGroup.set('customShapeUrl' as any, customShapeUrl);
        photoShapeGroup.set('assetId' as any, frameObj.get('assetId' as any));
        photoShapeGroup.set('provider' as any, frameObj.get('provider' as any));
        photoShapeGroup.set('photoFit' as any, photoFit);
        photoShapeGroup.set('allowPhotoDrop' as any, true);
        photoShapeGroup.set('isCanvaPlaceholder' as any, false);
        photoShapeGroup.set('originalSrc' as any, metadata?.originalSrc || newImageUrl);
        photoShapeGroup.set('naturalWidth' as any, natW);
        photoShapeGroup.set('naturalHeight' as any, natH);
        photoShapeGroup.set('fileSizeBytes' as any, metadata?.fileSizeBytes || 0);
        photoShapeGroup.set('framePhotoScale' as any, scaleFit);
        photoShapeGroup.set('frameCropCenterX' as any, cropX + visibleSourceWidth / 2);
        photoShapeGroup.set('frameCropCenterY' as any, cropY + visibleSourceHeight / 2);
        photoShapeGroup.set('stroke' as any, frameObj.get('stroke' as any) || 'transparent');
        photoShapeGroup.set('strokeWidth' as any, Number(frameObj.get('strokeWidth' as any)) || 0);
        photoShapeGroup.set('strokeDashArray' as any, existingDash || null);

        if (frameObj.shadow) {
          photoShapeGroup.set('shadow', frameObj.shadow);
        }
        if ((frameObj as any)._shadowSettings) {
          (photoShapeGroup as any)._shadowSettings = { ...(frameObj as any)._shadowSettings };
        }
        if ((frameObj as any)._activeEffect) {
          (photoShapeGroup as any)._activeEffect = (frameObj as any)._activeEffect;
        }
        if ((frameObj as any)._activeEffects) {
          (photoShapeGroup as any)._activeEffects = { ...(frameObj as any)._activeEffects };
        }
        if ((frameObj as any)._secondaryShadow) {
          (photoShapeGroup as any)._secondaryShadow = { ...(frameObj as any)._secondaryShadow };
        }
        if ((frameObj as any)._blurAmount !== undefined) {
          (photoShapeGroup as any)._blurAmount = (frameObj as any)._blurAmount;
        }
        if ((frameObj as any)._effectSettings) {
          (photoShapeGroup as any)._effectSettings = { ...(frameObj as any)._effectSettings };
        }

        this.canvas.remove(frameObj);
        this.canvas.insertAt(
          zIndex >= 0 ? zIndex : this.canvas.getObjects().length,
          photoShapeGroup
        );
        photoShapeGroup.setCoords();
        applyCanvaControlsToObject(photoShapeGroup);
        this.restoreObjectInteractivity(photoShapeGroup);
        this.canvas.setActiveObject(photoShapeGroup);
        this.canvas.requestRenderAll();
        this.notifyChange();
        this.notifySelection();
        this.notifyLayers();
        this.saveHistoryState();
        return photoShapeGroup as unknown as FabricImage;
      }

      if (Boolean(frameObj.get('isCustomFrame' as any))) {
        const overlayUrl =
          (frameObj.get('frameOverlayUrl' as any) as string) ||
          (frameObj.get('customShapeUrl' as any) as string) ||
          (frameObj.get('frameMaskUrl' as any) as string);
        const maskUrl =
          (frameObj.get('frameMaskUrl' as any) as string) || overlayUrl;
        if (!overlayUrl || !maskUrl) {
          throw new Error('Custom frame is missing its overlay or mask URL.');
        }

        const objects = this.canvas.getObjects();
        const zIndex = objects.indexOf(frameObj);
        // Bake the rendered dimensions into the replacement. Keeping the old
        // scaleX/scaleY on the Group would stretch every child, including the
        // photo, and is the main cause of distorted frame images.
        const frameWidth = Math.max(frameObj.getScaledWidth(), 1);
        const frameHeight = Math.max(frameObj.getScaledHeight(), 1);
        const photoFit = metadata?.photoFit ||
          (frameObj.get('photoFit' as any) as 'cover' | 'contain') ||
          'cover';
        const isPlaceholder = newImageUrl === CANVA_FRAME_PLACEHOLDER_SVG;

        const replacement = await this.createCustomFrameGroup(
          overlayUrl,
          maskUrl,
          newImageUrl,
          {
            ...metadata,
            name: (frameObj.get('name' as any) as string) || metadata?.name,
            assetId: frameObj.get('assetId' as any) as string,
            provider: frameObj.get('provider' as any) as string,
            maskType: frameObj.get('frameMaskType' as any) as string,
            shape: frameObj.get('frameShape' as any) as string,
            photoFit,
            originalSrc: metadata?.originalSrc || newImageUrl,
          },
          frameWidth,
          frameHeight,
          isPlaceholder
        );

        replacement.set({
          left: frameObj.left,
          top: frameObj.top,
          angle: frameObj.angle || 0,
          scaleX: 1,
          scaleY: 1,
          flipX: frameObj.flipX,
          flipY: frameObj.flipY,
          opacity: frameObj.opacity,
          visible: frameObj.visible,
        });
        replacement.set('id' as any, frameObj.get('id' as any));
        if (frameObj.shadow) {
          replacement.set('shadow', frameObj.shadow);
        }
        if ((frameObj as any)._shadowSettings) {
          (replacement as any)._shadowSettings = { ...(frameObj as any)._shadowSettings };
        }
        if ((frameObj as any)._activeEffect) {
          (replacement as any)._activeEffect = (frameObj as any)._activeEffect;
        }
        if ((frameObj as any)._activeEffects) {
          (replacement as any)._activeEffects = { ...(frameObj as any)._activeEffects };
        }
        if ((frameObj as any)._secondaryShadow) {
          (replacement as any)._secondaryShadow = { ...(frameObj as any)._secondaryShadow };
        }
        if ((frameObj as any)._blurAmount !== undefined) {
          (replacement as any)._blurAmount = (frameObj as any)._blurAmount;
        }
        if ((frameObj as any)._effectSettings) {
          (replacement as any)._effectSettings = { ...(frameObj as any)._effectSettings };
        }
        replacement.setCoords();
        applyCanvaControlsToObject(replacement);
        this.restoreObjectInteractivity(replacement);

        this.canvas.remove(frameObj);
        this.canvas.insertAt(zIndex >= 0 ? zIndex : this.canvas.getObjects().length, replacement);
        this.canvas.setActiveObject(replacement);
        this.canvas.requestRenderAll();
        this.notifyChange();
        this.notifySelection();
        this.notifyLayers();
        this.saveHistoryState();

        return replacement as unknown as FabricImage;
      }

      const shapeType =
        (frameObj.get('frameShape' as any) as FrameShapeType) ||
        this.getShapeTypeFromObject(frameObj);
      const angle = frameObj.angle || 0;
      const targetScaledW = frameObj.getScaledWidth();
      const targetScaledH = frameObj.getScaledHeight();
      const centerPoint = frameObj.getCenterPoint();

      // Find z-index in canvas objects
      const objects = this.canvas.getObjects();
      const zIndex = objects.indexOf(frameObj);

      const safeUrl = await urlToSafeDataUrl(newImageUrl);
      const newImg = await FabricImage.fromURL(safeUrl, { crossOrigin: 'anonymous' });

      const natW = metadata?.naturalWidth || newImg.width || 400;
      const natH = metadata?.naturalHeight || newImg.height || 400;

      const photoFit = metadata?.photoFit || (frameObj.get('photoFit' as any) as 'cover' | 'contain') || 'cover';

      const minimumCoverScale = Math.max(
        targetScaledW / natW,
        targetScaledH / natH
      );
      const preservedPhotoScale = Math.max(
        Number(metadata?.framePhotoScale) || 0,
        0
      );
      const scaleFit = photoFit === 'contain'
        ? Math.min(targetScaledW / natW, targetScaledH / natH)
        : Math.max(minimumCoverScale, preservedPhotoScale);
      let visibleSourceWidth = natW;
      let visibleSourceHeight = natH;
      let cropX = 0;
      let cropY = 0;

      if (photoFit === 'cover') {
        visibleSourceWidth = Math.min(natW, targetScaledW / scaleFit);
        visibleSourceHeight = Math.min(natH, targetScaledH / scaleFit);
        const cropCenterX =
          typeof metadata?.frameCropCenterX === 'number' &&
            Number.isFinite(metadata.frameCropCenterX)
            ? metadata.frameCropCenterX
            : natW / 2;
        const cropCenterY =
          typeof metadata?.frameCropCenterY === 'number' &&
            Number.isFinite(metadata.frameCropCenterY)
            ? metadata.frameCropCenterY
            : natH / 2;
        cropX = Math.min(
          Math.max(0, cropCenterX - visibleSourceWidth / 2),
          Math.max(0, natW - visibleSourceWidth)
        );
        cropY = Math.min(
          Math.max(0, cropCenterY - visibleSourceHeight / 2),
          Math.max(0, natH - visibleSourceHeight)
        );
      }

      const clipW = targetScaledW / scaleFit;
      const clipH = targetScaledH / scaleFit;

      newImg.set({
        originX: 'center',
        originY: 'center',
        left: 0,
        top: 0,
        angle: 0,
        width: visibleSourceWidth,
        height: visibleSourceHeight,
        cropX,
        cropY,
        scaleX: scaleFit,
        scaleY: scaleFit,
        cornerColor: '#ffffff',
        cornerStrokeColor: '#8b3dff',
        borderColor: '#8b3dff',
        cornerStyle: 'circle',
        cornerSize: 12,
        transparentCorners: false,
        objectCaching: false,
      });

      // Generate matching centered clipPath matching exact frame dimensions
      const clipPath = createFrameClipPath(shapeType, clipW, clipH);
      clipPath.set({
        originX: 'center',
        originY: 'center',
        absolutePositioned: false,
        objectCaching: false,
      });
      // Guarantee the clip shape is centred at (0,0) in the image's local space
      // regardless of how the shape was constructed.
      clipPath.setPositionByOrigin(new Point(0, 0), 'center', 'center');
      newImg.set('clipPath', clipPath);
      newImg.set('isFrame' as any, true);
      newImg.set('frameShape' as any, shapeType);
      newImg.set('photoFit' as any, photoFit);
      newImg.set('isCanvaPlaceholder' as any, false);
      newImg.set('originalSrc' as any, metadata?.originalSrc || newImageUrl);
      newImg.set('naturalWidth' as any, natW);
      newImg.set('naturalHeight' as any, natH);
      newImg.set('fileSizeBytes' as any, metadata?.fileSizeBytes || 0);
      newImg.set('frameRole' as any, 'photo');
      newImg.set('framePhotoScale' as any, scaleFit);
      newImg.set('frameCropCenterX' as any, cropX + visibleSourceWidth / 2);
      newImg.set('frameCropCenterY' as any, cropY + visibleSourceHeight / 2);

      const shapeOutline = createFrameClipPath(shapeType, targetScaledW, targetScaledH);
      shapeOutline.set({
        originX: 'center',
        originY: 'center',
        left: 0,
        top: 0,
        selectable: false,
        evented: false,
        objectCaching: false,
      });
      shapeOutline.set('frameRole' as any, 'shape-outline');
      this.applyShapeOutlineProperty(
        shapeOutline,
        'stroke',
        (frameObj.get('stroke' as any) as string) || 'transparent'
      );
      this.applyShapeOutlineProperty(
        shapeOutline,
        'strokeWidth',
        Number(frameObj.get('strokeWidth' as any)) || 0
      );
      const existingDash = frameObj.get('strokeDashArray' as any) as number[] | null;
      if (existingDash) {
        this.applyShapeOutlineProperty(shapeOutline, 'strokeDashArray', existingDash);
      }

      const photoShapeGroup = new Group([newImg, shapeOutline], {
        originX: 'center',
        originY: 'center',
        centeredScaling: false,
        left: centerPoint.x,
        top: centerPoint.y,
        angle,
        cornerColor: '#ffffff',
        cornerStrokeColor: '#8b3dff',
        borderColor: '#8b3dff',
        cornerStyle: 'circle',
        cornerSize: 12,
        transparentCorners: false,
        objectCaching: false,
        flipX: frameObj.flipX,
        flipY: frameObj.flipY,
      });

      const shapeName = `${shapeType.charAt(0).toUpperCase() + shapeType.slice(1)} Photo Shape`;
      this.ensureObjectId(photoShapeGroup, shapeName);
      photoShapeGroup.set('isFrame' as any, true);
      photoShapeGroup.set('isShape' as any, true);
      photoShapeGroup.set('isPhotoShapeGroup' as any, true);
      photoShapeGroup.set('allowPhotoDrop' as any, true);
      photoShapeGroup.set('frameShape' as any, shapeType);
      photoShapeGroup.set('shapeType' as any, shapeType);
      photoShapeGroup.set('sourceType' as any, 'shape');
      photoShapeGroup.set('photoFit' as any, photoFit);
      photoShapeGroup.set(
        'isCanvaPlaceholder' as any,
        newImageUrl === CANVA_FRAME_PLACEHOLDER_SVG
      );
      photoShapeGroup.set('originalSrc' as any, metadata?.originalSrc || newImageUrl);
      photoShapeGroup.set('naturalWidth' as any, natW);
      photoShapeGroup.set('naturalHeight' as any, natH);
      photoShapeGroup.set('fileSizeBytes' as any, metadata?.fileSizeBytes || 0);
      photoShapeGroup.set('framePhotoScale' as any, scaleFit);
      photoShapeGroup.set('frameCropCenterX' as any, cropX + visibleSourceWidth / 2);
      photoShapeGroup.set('frameCropCenterY' as any, cropY + visibleSourceHeight / 2);
      photoShapeGroup.set('stroke' as any, frameObj.get('stroke' as any) || 'transparent');
      photoShapeGroup.set('strokeWidth' as any, Number(frameObj.get('strokeWidth' as any)) || 0);
      photoShapeGroup.set('strokeDashArray' as any, existingDash || null);

      if (frameObj.shadow) {
        photoShapeGroup.set('shadow', frameObj.shadow);
      }
      if ((frameObj as any)._shadowSettings) {
        (photoShapeGroup as any)._shadowSettings = { ...(frameObj as any)._shadowSettings };
      }
      if ((frameObj as any)._activeEffect) {
        (photoShapeGroup as any)._activeEffect = (frameObj as any)._activeEffect;
      }
      if ((frameObj as any)._activeEffects) {
        (photoShapeGroup as any)._activeEffects = { ...(frameObj as any)._activeEffects };
      }
      if ((frameObj as any)._secondaryShadow) {
        (photoShapeGroup as any)._secondaryShadow = { ...(frameObj as any)._secondaryShadow };
      }
      if ((frameObj as any)._blurAmount !== undefined) {
        (photoShapeGroup as any)._blurAmount = (frameObj as any)._blurAmount;
      }
      if ((frameObj as any)._effectSettings) {
        (photoShapeGroup as any)._effectSettings = { ...(frameObj as any)._effectSettings };
      }

      // Replace old frame object in canvas
      this.canvas.remove(frameObj);
      this.canvas.insertAt(
        zIndex >= 0 ? zIndex : this.canvas.getObjects().length,
        photoShapeGroup
      );
      photoShapeGroup.setCoords();
      applyCanvaControlsToObject(photoShapeGroup);
      this.restoreObjectInteractivity(photoShapeGroup);

      this.canvas.setActiveObject(photoShapeGroup);
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
      this.saveHistoryState();

      return photoShapeGroup as unknown as FabricImage;
    } catch (err) {
      console.error('Failed to slot image into Canva Frame:', err);
      return null;
    }
  }

  private getFramePhotoObject(frameObj: FabricObject): FabricImage | null {
    if (frameObj instanceof FabricImage) return frameObj;

    if (frameObj instanceof Group) {
      const photo = frameObj.getObjects().find(
        (child) =>
          child instanceof FabricImage &&
          child.get('frameRole' as any) === 'photo'
      );
      return (photo as FabricImage | undefined) || null;
    }

    return null;
  }

  /**
   * Resolve the edge/corner opposite the control being dragged. Keeping this
   * point fixed gives Canva-style one-sided resizing, even for rotated frames.
   */
  private getFrameResizeAnchor(
    frameObj: FabricObject,
    corner?: string
  ): Pick<
    FrameResizeSnapshot,
    'anchorX' | 'anchorY' | 'anchorOriginX' | 'anchorOriginY'
  > | null {
    const anchors: Record<
      string,
      {
        x: 'left' | 'center' | 'right';
        y: 'top' | 'center' | 'bottom';
      }
    > = {
      ml: { x: 'right', y: 'center' },
      mr: { x: 'left', y: 'center' },
      mt: { x: 'center', y: 'bottom' },
      mb: { x: 'center', y: 'top' },
      tl: { x: 'right', y: 'bottom' },
      tr: { x: 'left', y: 'bottom' },
      bl: { x: 'right', y: 'top' },
      br: { x: 'left', y: 'top' },
    };

    const origin = corner ? anchors[corner] : undefined;
    if (!origin) return null;

    const point = frameObj.getPositionByOrigin(origin.x, origin.y);
    return {
      anchorX: point.x,
      anchorY: point.y,
      anchorOriginX: origin.x,
      anchorOriginY: origin.y,
    };
  }

  /** Restore the untouched edge after any custom Fabric control calculation. */
  private keepFrameResizeAnchor(frameObj: FabricObject): void {
    const snapshot = this.frameResizeSnapshots.get(frameObj);
    const anchorX = snapshot?.anchorX;
    const anchorY = snapshot?.anchorY;
    if (
      !snapshot ||
      typeof anchorX !== 'number' ||
      !Number.isFinite(anchorX) ||
      typeof anchorY !== 'number' ||
      !Number.isFinite(anchorY) ||
      !snapshot.anchorOriginX ||
      !snapshot.anchorOriginY
    ) {
      return;
    }

    frameObj.setPositionByOrigin(
      new Point(anchorX, anchorY),
      snapshot.anchorOriginX,
      snapshot.anchorOriginY
    );
  }

  /** Capture the photo geometry before Fabric starts scaling the frame Group. */
  private rememberFrameResizeState(
    frameObj: FabricObject,
    corner?: string
  ): void {
    if (!frameObj) return;

    const existing = this.frameResizeSnapshots.get(frameObj);
    if (existing) {
      // mouse:down can occur before Fabric exposes the active control. Fill
      // the fixed anchor on the first scaling event when necessary.
      if (
        (typeof existing.anchorX !== 'number' ||
          !Number.isFinite(existing.anchorX)) &&
        corner
      ) {
        const anchor = this.getFrameResizeAnchor(frameObj, corner);
        if (anchor) Object.assign(existing, anchor);
      }
      return;
    }

    const photo = this.getFramePhotoObject(frameObj);
    const naturalWidth =
      Number(frameObj.get('naturalWidth' as any)) || photo?.width || frameObj.width || 1;
    const naturalHeight =
      Number(frameObj.get('naturalHeight' as any)) || photo?.height || frameObj.height || 1;
    const groupScale =
      photo === frameObj
        ? 1
        : Math.min(
          Math.abs(Number(frameObj.scaleX) || 1),
          Math.abs(Number(frameObj.scaleY) || 1)
        );
    const photoScale = photo
      ? Math.max(Math.abs(Number(photo.scaleX) || 1) * groupScale, 0.0001)
      : Math.max(Math.abs(Number(frameObj.scaleX) || 1), 0.0001);
    const visibleWidth = photo
      ? Math.min(Number(photo.width) || naturalWidth, naturalWidth)
      : naturalWidth;
    const visibleHeight = photo
      ? Math.min(Number(photo.height) || naturalHeight, naturalHeight)
      : naturalHeight;
    const cropX = photo ? Math.max(0, Number(photo.cropX) || 0) : 0;
    const cropY = photo ? Math.max(0, Number(photo.cropY) || 0) : 0;
    const anchor = this.getFrameResizeAnchor(frameObj, corner);

    this.frameResizeSnapshots.set(frameObj, {
      photoScale,
      cropCenterX: cropX + visibleWidth / 2,
      cropCenterY: cropY + visibleHeight / 2,
      naturalWidth,
      naturalHeight,
      ...(anchor || {}),
    });
  }

  /**
   * Keep the photo visually undistorted while a Group side handle is moving.
   * The Group may have different X/Y scales during Fabric's transform, so the
   * photo receives the inverse scale and its clipPath follows the new viewport.
   */
  /**
   * Keep the photo visually undistorted while a Group or Frame side handle is moving.
   * Dynamically adjusts photo scale and clipPath when reducing or enlarging frame dimensions
   * so live scaling previews fluently in real-time during drag.
   */
  private previewFrameCropDuringScale(frameObj: FabricObject): void {
    if (!frameObj) return;

    if (!this.frameResizeSnapshots.has(frameObj)) {
      this.rememberFrameResizeState(frameObj);
    }

    const snapshot = this.frameResizeSnapshots.get(frameObj);
    const photo = this.getFramePhotoObject(frameObj);
    if (!snapshot || !photo) return;

    const groupScaleX = Math.max(Math.abs(Number(frameObj.scaleX) || 1), 0.0001);
    const groupScaleY = Math.max(Math.abs(Number(frameObj.scaleY) || 1), 0.0001);
    const desiredWidth = Math.max(frameObj.getScaledWidth(), 1);
    const desiredHeight = Math.max(frameObj.getScaledHeight(), 1);

    const natW = Math.max(snapshot.naturalWidth || Number(photo.width) || 1, 1);
    const natH = Math.max(snapshot.naturalHeight || Number(photo.height) || 1, 1);
    const minCoverScale = Math.max(desiredWidth / natW, desiredHeight / natH);

    // If enlarging the frame beyond initial snapshot scale, scale up the photo in real-time
    // so the image expands fluently during drag without getting cut off or frozen.
    const effectivePhotoScale = Math.max(snapshot.photoScale, minCoverScale);

    // Recalculate the source window on EVERY scaling event. This makes both
    // enlargement and shrinking visible immediately instead of waiting for
    // normalizeFrameTransform() after mouse-up.
    const visibleSourceW = Math.min(
      natW,
      desiredWidth / Math.max(effectivePhotoScale, 0.000001)
    );
    const visibleSourceH = Math.min(
      natH,
      desiredHeight / Math.max(effectivePhotoScale, 0.000001)
    );
    const cropX = Math.min(
      Math.max(0, snapshot.cropCenterX - visibleSourceW / 2),
      Math.max(0, natW - visibleSourceW)
    );
    const cropY = Math.min(
      Math.max(0, snapshot.cropCenterY - visibleSourceH / 2),
      Math.max(0, natH - visibleSourceH)
    );

    if (frameObj instanceof Group) {
      photo.set({
        width: visibleSourceW,
        height: visibleSourceH,
        cropX,
        cropY,
        scaleX: effectivePhotoScale / groupScaleX,
        scaleY: effectivePhotoScale / groupScaleY,
        objectCaching: false,
        noScaleCache: false,
        dirty: true,
      } as any);
      photo.set('framePhotoScale' as any, effectivePhotoScale);
      photo.set('frameCropCenterX' as any, cropX + visibleSourceW / 2);
      photo.set('frameCropCenterY' as any, cropY + visibleSourceH / 2);

      const clipPath = photo.clipPath as FabricObject | undefined;
      if (clipPath) {
        const baseClipW = Math.max(Number(clipPath.width) || 1, 1);
        const baseClipH = Math.max(Number(clipPath.height) || 1, 1);
        clipPath.set({
          scaleX: desiredWidth / effectivePhotoScale / baseClipW,
          scaleY: desiredHeight / effectivePhotoScale / baseClipH,
          objectCaching: false,
        });
        clipPath.setCoords();
      }

      const shapeOutline = frameObj.getObjects().find(
        (child: FabricObject) => child.get('frameRole' as any) === 'shape-outline'
      );
      if (shapeOutline) {
        const outlineBaseW = Math.max(Number(shapeOutline.width) || 1, 1);
        const outlineBaseH = Math.max(Number(shapeOutline.height) || 1, 1);
        shapeOutline.set({
          scaleX: desiredWidth / groupScaleX / outlineBaseW,
          scaleY: desiredHeight / groupScaleY / outlineBaseH,
          objectCaching: false,
        });
        shapeOutline.setCoords();
      }

      frameObj.getObjects().forEach((child: FabricObject) => {
        child.set({
          objectCaching: false,
          noScaleCache: false,
          dirty: true,
        } as any);

        const childClip = child.clipPath as FabricObject | undefined;
        if (childClip) {
          childClip.set({
            objectCaching: false,
            noScaleCache: false,
            dirty: true,
          } as any);
          childClip.setCoords();
        }
      });
    } else {
      photo.set({
        width: visibleSourceW,
        height: visibleSourceH,
        cropX,
        cropY,
        scaleX: effectivePhotoScale,
        scaleY: effectivePhotoScale,
        objectCaching: false,
        noScaleCache: false,
        dirty: true,
      } as any);
      photo.set('framePhotoScale' as any, effectivePhotoScale);
      photo.set('frameCropCenterX' as any, cropX + visibleSourceW / 2);
      photo.set('frameCropCenterY' as any, cropY + visibleSourceH / 2);

      const clipPath = photo.clipPath as FabricObject | undefined;
      if (clipPath) {
        const baseClipW = Math.max(Number(clipPath.width) || 1, 1);
        const baseClipH = Math.max(Number(clipPath.height) || 1, 1);
        clipPath.set({
          scaleX: desiredWidth / (photo.scaleX || 1) / baseClipW,
          scaleY: desiredHeight / (photo.scaleY || 1) / baseClipH,
          objectCaching: false,
        });
        clipPath.setCoords();
      }
    }

    photo.setCoords();
    frameObj.set({
      objectCaching: false,
      noScaleCache: false,
      dirty: true,
    } as any);
    frameObj.setCoords();

    // Live resize: cancel queued RAF and re-render immediately for seamless real-time drag preview
    this.canvas?.cancelRequestedRender();
    this.canvas?.renderAll();
  }

  /**
   * Fabric resizes Groups by changing scaleX/scaleY, which also stretches a
   * clipped photo. Rebuild the mask at its rendered dimensions while retaining
   * the photo's previous scale and crop focus. Shrinking the frame therefore
   * hides more of the photo instead of shrinking or stretching it.
   */
  private async normalizeFrameTransform(
    frameObj: FabricObject
  ): Promise<boolean> {
    if (
      !this.canvas ||
      this.isNormalizingFrameTransform ||
      !Boolean(frameObj.get('isFrame' as any))
    ) {
      return false;
    }

    const scaleX = Math.abs(Number(frameObj.scaleX) || 1);
    const scaleY = Math.abs(Number(frameObj.scaleY) || 1);

    if (Math.abs(scaleX - 1) < 0.0001 && Math.abs(scaleY - 1) < 0.0001) {
      this.frameResizeSnapshots.delete(frameObj);
      return false;
    }

    const sourceUrl = frameObj.get('originalSrc' as any) as string;
    if (!sourceUrl) {
      this.frameResizeSnapshots.delete(frameObj);
      return false;
    }

    const snapshot = this.frameResizeSnapshots.get(frameObj);

    this.isNormalizingFrameTransform = true;

    try {
      const replacement = await this.slotImageIntoFrame(frameObj, sourceUrl, {
        naturalWidth:
          snapshot?.naturalWidth ||
          Number(frameObj.get('naturalWidth' as any)) ||
          undefined,
        naturalHeight:
          snapshot?.naturalHeight ||
          Number(frameObj.get('naturalHeight' as any)) ||
          undefined,
        fileSizeBytes:
          Number(frameObj.get('fileSizeBytes' as any)) || undefined,
        originalSrc: sourceUrl,
        name: (frameObj.get('name' as any) as string) || 'Photo Frame',
        photoFit: 'cover',
        provider: frameObj.get('provider' as any) as string,
        providerAssetId: frameObj.get('providerAssetId' as any) as string,
        framePhotoScale: snapshot?.photoScale,
        frameCropCenterX: snapshot?.cropCenterX,
        frameCropCenterY: snapshot?.cropCenterY,
      });

      return Boolean(replacement);
    } finally {
      this.isNormalizingFrameTransform = false;
      this.frameResizeSnapshots.delete(frameObj);
    }
  }

  /**
   * Toggles the photo fit ('cover' vs 'contain') of the active frame or target frame.
   */
  public async toggleActiveFrameFit(targetFrame?: FabricObject): Promise<void> {
    if (!this.canvas) return;

    const frame = targetFrame || this.canvas.getActiveObject();
    if (!frame || !frame.get('isFrame' as any)) return;
    if (Boolean(frame.get('isLocked' as any)) || Boolean((frame as any).isLocked)) return;

    const currentFit = (frame.get('photoFit' as any) as 'cover' | 'contain') || 'cover';
    const nextFit = currentFit === 'cover' ? 'contain' : 'cover';
    const currentSrc = (frame.get('originalSrc' as any) as string) || (frame as any).getSrc?.();
    if (!currentSrc) return;

    await this.slotImageIntoFrame(frame, currentSrc, {
      photoFit: nextFit,
      naturalWidth: Number(frame.get('naturalWidth' as any)) || undefined,
      naturalHeight: Number(frame.get('naturalHeight' as any)) || undefined,
    });
  }

  // --- Canva-Style Double-Click Frame Crop / Adjustment Engine ---

  private getEditorTransformFromFrameCropState(
    cropState: FrameCropState,
    frameObj: FabricObject,
    naturalWidth: number,
    naturalHeight: number
  ): { left: number; top: number; scaleX: number; scaleY: number } {
    const frameCenter = frameObj.getCenterPoint();
    const frameAngle = frameObj.angle || 0;
    const frameRad = (frameAngle * Math.PI) / 180;

    const signX = frameObj.flipX ? -1 : 1;
    const signY = frameObj.flipY ? -1 : 1;

    const localOffsetX =
      (naturalWidth / 2 - cropState.centerX) * cropState.scale * signX;
    const localOffsetY =
      (naturalHeight / 2 - cropState.centerY) * cropState.scale * signY;

    const left =
      frameCenter.x +
      localOffsetX * Math.cos(frameRad) -
      localOffsetY * Math.sin(frameRad);
    const top =
      frameCenter.y +
      localOffsetX * Math.sin(frameRad) +
      localOffsetY * Math.cos(frameRad);

    return {
      left,
      top,
      scaleX: cropState.scale,
      scaleY: cropState.scale,
    };
  }

  private getFrameCropStateFromEditor(
    editorPhoto: FabricObject,
    frameObj: FabricObject,
    naturalWidth: number,
    naturalHeight: number
  ): FrameCropState {
    const frameCenter = frameObj.getCenterPoint();
    const photoCenter = editorPhoto.getCenterPoint();
    const frameAngle = frameObj.angle || 0;
    const frameRad = (frameAngle * Math.PI) / 180;

    const frameW = Math.max(frameObj.getScaledWidth(), 1);
    const frameH = Math.max(frameObj.getScaledHeight(), 1);

    const rawScaleX = Math.abs(Number(editorPhoto.scaleX) || 1);
    const rawScaleY = Math.abs(Number(editorPhoto.scaleY) || rawScaleX);

    const minimumCoverScale = Math.max(
      frameW / naturalWidth,
      frameH / naturalHeight
    );
    const scale = Math.max(minimumCoverScale, rawScaleX, rawScaleY);

    const visibleSourceW = Math.min(
      naturalWidth,
      frameW / Math.max(scale, 0.000001)
    );
    const visibleSourceH = Math.min(
      naturalHeight,
      frameH / Math.max(scale, 0.000001)
    );

    const signX = frameObj.flipX ? -1 : 1;
    const signY = frameObj.flipY ? -1 : 1;

    const dx = photoCenter.x - frameCenter.x;
    const dy = photoCenter.y - frameCenter.y;

    const localOffsetX = dx * Math.cos(frameRad) + dy * Math.sin(frameRad);
    const localOffsetY = -dx * Math.sin(frameRad) + dy * Math.cos(frameRad);

    const rawCenterX =
      naturalWidth / 2 - (localOffsetX * signX) / Math.max(scale, 0.000001);
    const rawCenterY =
      naturalHeight / 2 - (localOffsetY * signY) / Math.max(scale, 0.000001);

    const minCenterX = visibleSourceW / 2;
    const maxCenterX = naturalWidth - visibleSourceW / 2;
    const minCenterY = visibleSourceH / 2;
    const maxCenterY = naturalHeight - visibleSourceH / 2;

    const centerX = Math.max(minCenterX, Math.min(maxCenterX, rawCenterX));
    const centerY = Math.max(minCenterY, Math.min(maxCenterY, rawCenterY));

    return { scale, centerX, centerY };
  }

  public isFrameCropping(): boolean {
    return this.activeCropFrame !== null;
  }

  /**
   * Opens Canva-style image adjustment for a filled frame.
   *
   * The FRAME remains fixed. A temporary full source photo is placed above it.
   * The user moves/scales that temporary photo. Only the source window covered
   * by the frame is written back to the real clipped frame photo.
   */
  public async enterFrameCropMode(targetFrame?: FabricObject): Promise<void> {
    if (!this.canvas) return;

    const frameObj = targetFrame || this.canvas.getActiveObject();
    if (!frameObj) return;
    if (Boolean(frameObj.get('isLocked' as any)) || Boolean((frameObj as any).isLocked)) return;

    const isFrameObj =
      Boolean(frameObj.get('isFrame' as any)) ||
      Boolean(frameObj.get('isPhotoShapeGroup' as any)) ||
      Boolean(frameObj.get('isCustomFrame' as any));

    if (!isFrameObj) return;
    if (Boolean(frameObj.get('isCanvaPlaceholder' as any))) return;

    const photoObj = this.getFramePhotoObject(frameObj);
    if (!photoObj) return;

    const originalSrc =
      (photoObj.get('originalSrc' as any) as string) ||
      (frameObj.get('originalSrc' as any) as string) ||
      (photoObj.getSrc ? photoObj.getSrc() : '');

    if (!originalSrc || originalSrc.includes('canva-frame-placeholder')) return;

    if (this.activeCropFrame) {
      await this.exitFrameCropMode(true);
    }

    try {
      const safeUrl = await urlToSafeDataUrl(originalSrc);
      const unclippedImg = await FabricImage.fromURL(safeUrl, {
        crossOrigin: 'anonymous',
      });

      // Use the bitmap that Fabric actually decoded. This keeps crop coordinates
      // in exactly the same source-pixel space used by slotImageIntoFrame().
      const naturalWidth = Math.max(
        Number(unclippedImg.width) ||
        Number(photoObj.get('naturalWidth' as any)) ||
        Number(frameObj.get('naturalWidth' as any)) ||
        1,
        1
      );
      const naturalHeight = Math.max(
        Number(unclippedImg.height) ||
        Number(photoObj.get('naturalHeight' as any)) ||
        Number(frameObj.get('naturalHeight' as any)) ||
        1,
        1
      );

      const frameW = Math.max(frameObj.getScaledWidth(), 1);
      const frameH = Math.max(frameObj.getScaledHeight(), 1);

      // Minimum scale required so the image always COVERs the frame.
      const minimumCoverScale = Math.max(
        frameW / naturalWidth,
        frameH / naturalHeight
      );

      const storedScale = Math.max(
        Number(photoObj.get('framePhotoScale' as any)) ||
        Number(frameObj.get('framePhotoScale' as any)) ||
        0,
        0
      );

      const photoScale = Math.max(minimumCoverScale, storedScale);

      // The visible source window depends on CURRENT zoom of the photo.
      const visibleSourceW = Math.min(
        naturalWidth,
        frameW / Math.max(photoScale, 0.000001)
      );
      const visibleSourceH = Math.min(
        naturalHeight,
        frameH / Math.max(photoScale, 0.000001)
      );

      const storedCenterX =
        Number(photoObj.get('frameCropCenterX' as any)) ||
        Number(frameObj.get('frameCropCenterX' as any)) ||
        naturalWidth / 2;
      const storedCenterY =
        Number(photoObj.get('frameCropCenterY' as any)) ||
        Number(frameObj.get('frameCropCenterY' as any)) ||
        naturalHeight / 2;

      const initialCropState: FrameCropState = {
        scale: photoScale,
        centerX: Math.max(
          visibleSourceW / 2,
          Math.min(naturalWidth - visibleSourceW / 2, storedCenterX)
        ),
        centerY: Math.max(
          visibleSourceH / 2,
          Math.min(naturalHeight - visibleSourceH / 2, storedCenterY)
        ),
      };

      const initialTransform = this.getEditorTransformFromFrameCropState(
        initialCropState,
        frameObj,
        naturalWidth,
        naturalHeight
      );

      unclippedImg.set({
        originX: 'center',
        originY: 'center',
        left: initialTransform.left,
        top: initialTransform.top,
        scaleX: initialTransform.scaleX,
        scaleY: initialTransform.scaleY,
        angle: frameObj.angle || 0,
        flipX: !!frameObj.flipX,
        flipY: !!frameObj.flipY,

        // Canva-like adjust preview: show the complete source photo faintly.
        opacity: 0.48,
        selectable: true,
        evented: true,
        hasBorders: true,
        hasControls: true,
        lockRotation: true,
        lockUniScaling: true,
        centeredScaling: true,
        cornerColor: '#8b5cf6',
        cornerStrokeColor: '#ffffff',
        borderColor: '#8b5cf6',
        cornerStyle: 'circle',
        cornerSize: 10,
        transparentCorners: false,
        objectCaching: false,
      } as any);

      unclippedImg.set('isCropOverlayPhoto' as any, true);
      unclippedImg.set('excludeFromExport' as any, true);
      unclippedImg.set('excludeFromLayers' as any, true);
      unclippedImg.set('name' as any, 'Frame image adjustment');

      this.activeCropFrame = frameObj;
      this.cropSnapshot = {
        frameObj,
        photoObj,
        originalSrc,
        naturalWidth,
        naturalHeight,
        initialCropCenterX: initialCropState.centerX,
        initialCropCenterY: initialCropState.centerY,
        initialPhotoScale: photoScale,
        currentCropState: initialCropState,
      };
      this.cropUnclippedPhoto = unclippedImg;

      // The frame itself never moves while its photo is being adjusted.
      frameObj.set({
        selectable: false,
        evented: false,
        hasControls: false,
      });

      this.canvas.add(unclippedImg);
      this.canvas.setActiveObject(unclippedImg);

      // Keep the temporary full photo above the frame only while editing.
      this.canvas.bringObjectToFront(unclippedImg);
      unclippedImg.setCoords();

      const syncCrop = () => {
        this.updateLiveFrameCrop();
      };

      unclippedImg.on('moving', syncCrop);
      unclippedImg.on('scaling', syncCrop);
      unclippedImg.on('modified', syncCrop);

      this.canvas.requestRenderAll();
      this.notifySelection();
    } catch (err) {
      console.warn('Failed to enter frame crop mode:', err);
      this.activeCropFrame = null;
      this.cropSnapshot = null;
      this.cropUnclippedPhoto = null;
    }
  }

  /**
   * Convert the temporary full-photo transform into source-pixel crop
   * coordinates, clamp them so the frame can never reveal empty space, and
   * update only the clipped photo inside the frame.
   */
  private updateLiveFrameCrop(): void {
    if (!this.cropSnapshot || !this.cropUnclippedPhoto || !this.canvas) return;

    const {
      frameObj,
      naturalWidth,
      naturalHeight,
      originalSrc,
      photoObj,
    } = this.cropSnapshot;

    const cropState = this.getFrameCropStateFromEditor(
      this.cropUnclippedPhoto,
      frameObj,
      naturalWidth,
      naturalHeight
    );

    const clampedTransform = this.getEditorTransformFromFrameCropState(
      cropState,
      frameObj,
      naturalWidth,
      naturalHeight
    );

    // Keep the editor image clamped so empty pixels can never enter the frame.
    this.cropUnclippedPhoto.set({
      left: clampedTransform.left,
      top: clampedTransform.top,
      scaleX: clampedTransform.scaleX,
      scaleY: clampedTransform.scaleY,
    });
    this.cropUnclippedPhoto.setCoords();

    this.cropSnapshot.currentCropState = cropState;

    frameObj.set('framePhotoScale' as any, cropState.scale);
    frameObj.set('frameCropCenterX' as any, cropState.centerX);
    frameObj.set('frameCropCenterY' as any, cropState.centerY);
    frameObj.set('photoFit' as any, 'cover');
    frameObj.set('originalSrc' as any, originalSrc);

    /*
     * REAL-TIME CANVA PREVIEW
     * -----------------------
     * Previously only crop metadata changed here. The real masked photo was
     * rebuilt in exitFrameCropMode(), so the user did not see the selected
     * portion inside the frame until clicking outside.
     *
     * Update the existing photo child's source window immediately. Its rendered
     * width/height remain exactly the frame viewport size:
     *
     *   sourceWindow * cropState.scale === frame viewport
     *
     * Therefore the Group/frame bounds do NOT change and heart/custom SVG masks
     * remain intact.
     */
    const livePhoto = this.getFramePhotoObject(frameObj) || photoObj;
    if (livePhoto) {
      const frameW = Math.max(frameObj.getScaledWidth(), 1);
      const frameH = Math.max(frameObj.getScaledHeight(), 1);

      const visibleSourceW = Math.min(
        naturalWidth,
        frameW / Math.max(cropState.scale, 0.000001)
      );
      const visibleSourceH = Math.min(
        naturalHeight,
        frameH / Math.max(cropState.scale, 0.000001)
      );

      const cropX = Math.min(
        Math.max(0, cropState.centerX - visibleSourceW / 2),
        Math.max(0, naturalWidth - visibleSourceW)
      );
      const cropY = Math.min(
        Math.max(0, cropState.centerY - visibleSourceH / 2),
        Math.max(0, naturalHeight - visibleSourceH)
      );

      // For Group frames compensate for the wrapper scale so the rendered photo
      // continues to match the fixed viewport exactly.
      const groupScaleX =
        livePhoto === frameObj
          ? 1
          : Math.max(Math.abs(Number(frameObj.scaleX) || 1), 0.000001);
      const groupScaleY =
        livePhoto === frameObj
          ? 1
          : Math.max(Math.abs(Number(frameObj.scaleY) || 1), 0.000001);

      livePhoto.set({
        width: visibleSourceW,
        height: visibleSourceH,
        cropX,
        cropY,
        scaleX: cropState.scale / groupScaleX,
        scaleY: cropState.scale / groupScaleY,
        objectCaching: false,
        noScaleCache: false,
        dirty: true,
      } as any);

      livePhoto.set('framePhotoScale' as any, cropState.scale);
      livePhoto.set('frameCropCenterX' as any, cropState.centerX);
      livePhoto.set('frameCropCenterY' as any, cropState.centerY);
      livePhoto.set('photoFit' as any, 'cover');
      livePhoto.set('originalSrc' as any, originalSrc);

      // Keep the existing SVG/custom mask; only resize its local viewport.
      const clipPath = livePhoto.clipPath as FabricObject | undefined;
      if (clipPath) {
        clipPath.set({
          objectCaching: false,
          noScaleCache: false,
          dirty: true,
        } as any);
        clipPath.setCoords();
      }

      livePhoto.setCoords();
    }

    if (frameObj instanceof Group) {
      frameObj.getObjects().forEach((child: FabricObject) => {
        child.set({ objectCaching: false, dirty: true } as any);
        child.clipPath?.set?.({ objectCaching: false, dirty: true } as any);
      });
    }

    frameObj.set({
      objectCaching: false,
      noScaleCache: false,
      dirty: true,
    } as any);
    frameObj.setCoords();

    // Immediate render is intentional here: this is direct-manipulation UI and
    // must visually follow every pointer event, not the later outside click.
    this.canvas.cancelRequestedRender();
    this.canvas.renderAll();
  }

  public async exitFrameCropMode(confirm = true): Promise<void> {
    if (
      !this.canvas ||
      !this.activeCropFrame ||
      !this.cropSnapshot ||
      this.isCommittingCrop
    )
      return;

    this.isCommittingCrop = true;

    try {
      const {
        frameObj,
        originalSrc,
        naturalWidth,
        naturalHeight,
        initialCropCenterX,
        initialCropCenterY,
        initialPhotoScale,
      } = this.cropSnapshot;

      if (confirm && this.cropUnclippedPhoto) {
        this.cropUnclippedPhoto.setCoords();
        this.updateLiveFrameCrop();
      }

      const currentCropState = this.cropSnapshot.currentCropState;

      const finalScale = confirm
        ? currentCropState
          ? currentCropState.scale
          : Math.max(
            Number(frameObj.get('framePhotoScale' as any)) || initialPhotoScale,
            0.000001
          )
        : initialPhotoScale;
      const finalCenterX = confirm
        ? currentCropState
          ? currentCropState.centerX
          : Number(frameObj.get('frameCropCenterX' as any)) || initialCropCenterX
        : initialCropCenterX;
      const finalCenterY = confirm
        ? currentCropState
          ? currentCropState.centerY
          : Number(frameObj.get('frameCropCenterY' as any)) || initialCropCenterY
        : initialCropCenterY;

      if (this.cropUnclippedPhoto) {
        this.canvas.remove(this.cropUnclippedPhoto);
        this.cropUnclippedPhoto = null;
      }

      frameObj.set({ selectable: true, evented: true, hasControls: true });
      this.activeCropFrame = null;
      this.cropSnapshot = null;

      // Rebuild exactly once. slotImageIntoFrame preserves customShapeUrl for
      // heart/custom SVG frames and frameMaskUrl/frameOverlayUrl for admin frames.
      const replacement = await this.slotImageIntoFrame(frameObj, originalSrc, {
        naturalWidth,
        naturalHeight,
        originalSrc,
        photoFit: 'cover',
        framePhotoScale: finalScale,
        frameCropCenterX: finalCenterX,
        frameCropCenterY: finalCenterY,
      });

      const finalFrame = (replacement as unknown as FabricObject | null) || frameObj;
      const finalPhoto = this.getFramePhotoObject(finalFrame);

      for (const obj of [finalFrame, finalPhoto].filter(Boolean) as FabricObject[]) {
        obj.set('framePhotoScale' as any, finalScale);
        obj.set('frameCropCenterX' as any, finalCenterX);
        obj.set('frameCropCenterY' as any, finalCenterY);
        obj.set('photoFit' as any, 'cover');
        obj.set('originalSrc' as any, originalSrc);
        obj.setCoords();
      }

      this.canvas.setActiveObject(finalFrame);
      this.canvas.requestRenderAll();
      this.notifySelection();
      this.notifyLayers();
      this.notifyChange();
      // slotImageIntoFrame already records the committed frame in history.
    } finally {
      this.isCommittingCrop = false;
    }
  }

  /**
   * Detaches the photo from a Frame, extracting it as a standalone image and resetting the frame to the Canva landscape placeholder.
   */
  public async detachImageFromFrame(targetFrame?: FabricObject): Promise<void> {
    if (!this.canvas) return;

    const frame = targetFrame || this.canvas.getActiveObject();
    if (!frame || !frame.get('isFrame' as any)) return;
    if (Boolean(frame.get('isLocked' as any)) || Boolean((frame as any).isLocked)) return;

    const isPlaceholder = Boolean(frame.get('isCanvaPlaceholder' as any));
    const currentSrc =
      (frame.get('originalSrc' as any) as string) ||
      (frame as any).getSrc?.();

    /*
     * DETACH MUST BE ONE ATOMIC HISTORY ACTION.
     *
     * A pending debounced history save can otherwise fire while the async
     * placeholder/image work is in progress. More importantly, the latest
     * "photo inside frame" state may still only be waiting in that debounce
     * timer when Ctrl+Z is pressed after Detach.
     *
     * Flush the exact BEFORE state now, suppress all intermediate history
     * writes, then commit exactly one AFTER state when the operation finishes.
     */
    if (this.historyDebounceTimer) {
      clearTimeout(this.historyDebounceTimer);
      this.historyDebounceTimer = null;
    }

    // Commit the exact state the user sees before Detach.
    this.saveHistoryState();

    const wasProcessingHistory = this.isProcessingHistory;
    this.isProcessingHistory = true;

    let didChange = false;

    try {
      if (
        !isPlaceholder &&
        currentSrc &&
        currentSrc !== CANVA_FRAME_PLACEHOLDER_SVG
      ) {
        // Record exact visual dimensions and position before rebuilding frame.
        const frameWidth = Math.max(frame.getScaledWidth(), 1);
        const frameHeight = Math.max(frame.getScaledHeight(), 1);
        const frameLeft = frame.left ?? 100;
        const frameTop = frame.top ?? 100;

        // 1. Keep the frame itself, but restore its empty Canva placeholder.
        const placeholderFrame = await this.slotImageIntoFrame(
          frame,
          CANVA_FRAME_PLACEHOLDER_SVG
        );

        if (placeholderFrame) {
          placeholderFrame.set('isCanvaPlaceholder' as any, true);
          placeholderFrame.setCoords();
        }

        // 2. Create the detached photo as a normal independent image.
        const detachedLeft = frameLeft + 30;
        const detachedTop = frameTop + 30;

        const newImg = await this.addImageFromUrl(
          currentSrc,
          undefined,
          {
            left: detachedLeft,
            top: detachedTop,
            skipFrameSlotting: true,
            preserveOriginalSize: false,
          }
        );

        if (newImg) {
          // Preserve the approximate visible size of the photo when detached.
          const natW = Math.max(newImg.width || 1, 1);
          const natH = Math.max(newImg.height || 1, 1);
          const scale = Math.min(frameWidth / natW, frameHeight / natH);

          newImg.set({
            scaleX: scale,
            scaleY: scale,
            left: detachedLeft,
            top: detachedTop,
          });
          newImg.setCoords();

          this.canvas.setActiveObject(newImg);
        } else if (placeholderFrame) {
          this.canvas.setActiveObject(placeholderFrame);
        }

        didChange = Boolean(placeholderFrame || newImg);
      } else {
        // Detaching/clearing an already-placeholder frame should still remain
        // a single history action and must never create an intermediate state.
        const placeholderFrame = await this.slotImageIntoFrame(
          frame,
          CANVA_FRAME_PLACEHOLDER_SVG
        );

        if (placeholderFrame) {
          placeholderFrame.set('isCanvaPlaceholder' as any, true);
          placeholderFrame.setCoords();
          this.canvas.setActiveObject(placeholderFrame);
          didChange = true;
        }
      }
    } finally {
      // Intermediate calls from slotImageIntoFrame/addImageFromUrl were blocked
      // from touching history while isProcessingHistory=true.
      this.isProcessingHistory = wasProcessingHistory;
    }

    if (!didChange || !this.canvas) return;

    this.canvas.requestRenderAll();
    this.notifySelection();
    this.notifyLayers();

    // Notify normal editor listeners WITHOUT scheduling another debounced
    // history entry. The transaction is committed explicitly below.
    this.emitArtworkChange();
    this.notifyPreflight();

    if (!wasProcessingHistory) {
      // Exactly one AFTER state:
      // Ctrl+Z => original filled frame
      // Ctrl+Shift+Z / Redo => placeholder frame + detached photo
      this.saveHistoryState();
    }
  }

  /**
   * Clears the image in a Frame, restoring the Canva landscape placeholder artwork.
   */
  public async clearFrameImage(targetFrame?: FabricObject): Promise<void> {
    if (!this.canvas) return;

    const frame = targetFrame || this.canvas.getActiveObject();
    if (!frame || !frame.get('isFrame' as any)) return;
    if (Boolean(frame.get('isLocked' as any)) || Boolean((frame as any).isLocked)) return;

    await this.slotImageIntoFrame(frame, CANVA_FRAME_PLACEHOLDER_SVG);
    const active = this.canvas.getActiveObject();
    if (active) {
      active.set('isCanvaPlaceholder' as any, true);
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
    }
  }

  /**
   * Identifies whether a canvas object is a shape or frame capable of masking/fitting an image.
   */
  public isShapeObject(obj?: FabricObject | null): boolean {
    if (!obj) return false;
    if (obj.get('isGuide' as any) || (obj as any).excludeFromExport) return false;
    if (obj.type === 'i-text' || obj.type === 'textbox' || obj.type === 'text') return false;

    // Canva frames
    if (obj.get('isFrame' as any)) return true;
    // Explicit shape flag
    if (obj.get('isShape' as any)) return true;

    // Admin shapes & frames
    const sourceType = obj.get('sourceType' as any) || (obj as any).metadata?.sourceType;
    if (sourceType === 'shape' || sourceType === 'frame') return true;

    const type = (obj.type || '').toLowerCase();
    if (type === 'circle' || type === 'triangle' || type === 'polygon' || type === 'rect' || type === 'path') {
      // Must not be a raster image
      if (!obj.get('isImage' as any) && !(obj as any).getSrc) {
        return true;
      }
    }

    return false;
  }

  /**
   * Identifies whether a canvas object is any kind of photo frame, custom SVG frame,
   * preset frame, or group containing framed photo elements.
   */
  public isAnyFrameObject(obj?: FabricObject | null): boolean {
    if (!obj) return false;
    if (obj.get('isGuide' as any) || (obj as any).excludeFromExport) return false;

    // Basic/vector shapes also carry `frameShape` as their geometry hint (for
    // example, a triangle shape). That metadata alone does not make them photo
    // frames; treating it as one disables normal shape controls such as corner
    // rounding. Explicit frame flags always take precedence.
    const isShape =
      Boolean(obj.get('isShape' as any)) ||
      Boolean((obj as any).isShape) ||
      String(obj.get('sourceType' as any) || (obj as any).sourceType || '').toLowerCase() === 'shape';

    if (
      Boolean(obj.get('isFrame' as any)) ||
      Boolean((obj as any).isFrame) ||
      Boolean(obj.get('isPhotoShapeGroup' as any)) ||
      Boolean((obj as any).isPhotoShapeGroup) ||
      Boolean(obj.get('isCustomFrame' as any)) ||
      Boolean((obj as any).isCustomFrame) ||
      (!isShape && (
        Boolean(obj.get('customShapeUrl' as any)) ||
        Boolean((obj as any).customShapeUrl) ||
        (Boolean(obj.get('frameShape' as any)) && obj.get('frameShape' as any) !== 'none') ||
        (Boolean((obj as any).frameShape) && (obj as any).frameShape !== 'none')
      ))
    ) {
      return true;
    }

    if (obj instanceof Group) {
      return obj.getObjects().some(
        (c: any) =>
          c.get('frameRole') === 'photo' ||
          c.get('frameRole') === 'shape-outline' ||
          c.get('frameRole') === 'overlay' ||
          Boolean(c.get('isFrame' as any)) ||
          Boolean((c as any).isFrame) ||
          Boolean(c.get('isPhotoShapeGroup' as any)) ||
          Boolean((c as any).isPhotoShapeGroup)
      );
    }

    return false;
  }

  /**
   * Identifies whether a canvas object is an image (and not an empty placeholder frame).
   */
  public isImageObject(obj?: FabricObject | null): boolean {
    if (!obj) return false;
    if (obj.get('isGuide' as any) || (obj as any).excludeFromExport) return false;

    const type = String(obj.type || '').toLowerCase();
    const sourceType = String(obj.get('sourceType' as any) || '').toLowerCase();

    // HARD RULE: Frames accept only actual raster/photo FabricImage objects.
    // SVG shapes/elements/groups/text/other frames are never valid frame content.
    if (
      this.isAnyFrameObject(obj) ||
      this.isPhotoDropFrame(obj) ||
      Boolean(obj.get('isShape' as any)) ||
      Boolean((obj as any).isShape) ||
      sourceType === 'shape' ||
      sourceType === 'frame' ||
      type === 'group' ||
      type === 'path' ||
      type === 'rect' ||
      type === 'circle' ||
      type === 'triangle' ||
      type === 'polygon' ||
      type === 'i-text' ||
      type === 'textbox' ||
      type === 'text'
    ) {
      return false;
    }

    if (sourceType === 'element' && !(type === 'image' || obj instanceof FabricImage)) {
      return false;
    }

    return type === 'image' || obj instanceof FabricImage;
  }

  /**
   * Derives a FrameShapeType from any shape object (basic shape, polygon, or frame).
   */
  public getShapeTypeFromObject(obj: FabricObject): FrameShapeType {
    const metaShape =
      (obj as any).metadata?.shape ||
      (obj as any).metadata?.frame?.shape ||
      obj.get('metadata' as any)?.shape ||
      obj.get('metadata' as any)?.frame?.shape;

    const explicit =
      obj.get('frameShape' as any) ||
      obj.get('shapeType' as any) ||
      metaShape;

    if (explicit && typeof explicit === 'string') {
      const clean = explicit.toLowerCase().trim();
      // Map generic 'rect' / 'rectangle' to our 'rect' type (sharp rectangle)
      // rather than 'rounded-rect' so the correct clip shape is generated.
      if (clean === 'rect' || clean === 'rectangle') return 'rect';
      return clean as FrameShapeType;
    }

    const type = (obj.type || '').toLowerCase();
    if (type === 'circle') return 'circle';
    if (type === 'triangle') return 'triangle';
    if (type === 'rect') {
      const rect = obj as Rect;
      // Only use 'rounded-rect' when the shape explicitly has large rounded corners.
      // A plain Rect (rx === 0 or very small) should be treated as 'rect'.
      if (rect.rx && rect.rx > 8) return 'rounded-rect';
      const w = obj.getScaledWidth();
      const h = obj.getScaledHeight();
      return Math.abs(w - h) < 10 ? 'square' : 'rect';
    }
    if (type === 'polygon') {
      const points = (obj as Polygon).points || [];
      if (points.length === 10) return 'star';
      if (points.length === 8) return 'octagon';
      if (points.length === 6) return 'hexagon';
      if (points.length === 5) return 'pentagon';
      if (points.length === 4) return 'diamond';
      if (points.length === 3) return 'triangle';
      return 'pentagon';
    }

    return 'circle';
  }

  /**
   * Returns true only for real photo frames.
   *
   * IMPORTANT:
   * Normal Shapes/Elements must NEVER absorb an image on hover/drop.
   * The photo-fit interaction belongs only to FramesPanel-created frames.
   */
  public isPhotoDropFrame(obj?: FabricObject | null): boolean {
    if (!obj) return false;
    if (obj.get('isGuide' as any) || (obj as any).excludeFromExport) return false;
    if (Boolean(obj.get('isLocked' as any)) || Boolean((obj as any).isLocked)) return false;

    // Normal non-frame shapes have isShape=true without any frame markers
    const isFrame = this.isAnyFrameObject(obj);
    if (!isFrame) return false;

    const allowPhotoDrop = obj.get('allowPhotoDrop' as any);
    return allowPhotoDrop !== false;
  }

  /**
   * Extracts the photo source URL and metadata from any canvas object,
   * whether it is a standalone image, an existing frame containing a photo, or an image inside a group.
   */
  public getPhotoSourceFromObject(obj?: FabricObject | null): {
    url: string;
    metadata?: ImageMetadata;
    isFromFrame?: boolean;
    sourceFrame?: FabricObject;
  } | null {
    if (!obj) return null;
    if (obj.get('isGuide' as any) || (obj as any).excludeFromExport) return null;

    // Case 1: Standalone image (FabricImage or type === 'image') - NEVER a frame!
    if (this.isImageObject(obj) && !this.isAnyFrameObject(obj)) {
      const url =
        (obj as any).getSrc?.() ||
        (obj as any)._element?.currentSrc ||
        (obj as any)._element?.src ||
        obj.get('originalSrc' as any) ||
        '';
      if (!url || url === CANVA_FRAME_PLACEHOLDER_SVG) return null;

      const metadata: ImageMetadata = {
        naturalWidth: Number(obj.get('naturalWidth' as any)) || (obj as any).width || undefined,
        naturalHeight: Number(obj.get('naturalHeight' as any)) || (obj as any).height || undefined,
        originalSrc: obj.get('originalSrc' as any) || url,
        name: obj.get('name' as any) || undefined,
        photoFit: (obj.get('photoFit' as any) as 'cover' | 'contain') || 'cover',
      };
      return { url, metadata, isFromFrame: false };
    }

    // Case 2: ANY frame containing an image (isAnyFrameObject)
    if (this.isAnyFrameObject(obj)) {
      const isPlaceholder = Boolean(obj.get('isCanvaPlaceholder' as any));
      const explicitSrc = (obj.get('originalSrc' as any) as string) || '';

      if (isPlaceholder || explicitSrc === CANVA_FRAME_PLACEHOLDER_SVG) {
        return null;
      }

      // Find photo child if group
      let photoChild: FabricImage | null = null;
      if (obj instanceof Group) {
        photoChild =
          (obj.getObjects().find(
            (c: any) =>
              c.get('frameRole') === 'photo' ||
              c instanceof FabricImage ||
              c.type === 'image' ||
              c.type === 'fabricImage'
          ) as FabricImage) || null;
      }

      const url =
        explicitSrc ||
        (photoChild as any)?.getSrc?.() ||
        (photoChild as any)?._element?.currentSrc ||
        (photoChild as any)?._element?.src ||
        '';

      if (!url || url === CANVA_FRAME_PLACEHOLDER_SVG) return null;

      const metadata: ImageMetadata = {
        naturalWidth:
          Number(obj.get('naturalWidth' as any)) ||
          photoChild?.width ||
          undefined,
        naturalHeight:
          Number(obj.get('naturalHeight' as any)) ||
          photoChild?.height ||
          undefined,
        originalSrc: obj.get('originalSrc' as any) || url,
        name: obj.get('name' as any) || undefined,
        photoFit: (obj.get('photoFit' as any) as 'cover' | 'contain') || 'cover',
        framePhotoScale: obj.get('framePhotoScale' as any) || undefined,
        frameCropCenterX: obj.get('frameCropCenterX' as any) || undefined,
        frameCropCenterY: obj.get('frameCropCenterY' as any) || undefined,
      };

      return { url, metadata, isFromFrame: true, sourceFrame: obj };
    }

    // Case 3: Group that contains a FabricImage child (e.g. grouped element)
    // IMPORTANT: A Group on canvas must NEVER be treated as a loose photo that deletes the group!
    // It is marked isFromFrame: true so it never triggers hover translucency or canvas.remove(group).
    if (obj instanceof Group) {
      const imgChild = obj.getObjects().find(
        (c: any) => c instanceof FabricImage || c.type === 'image' || c.type === 'fabricImage'
      ) as FabricImage | undefined;
      if (imgChild) {
        const url =
          (imgChild as any).getSrc?.() ||
          (imgChild as any)._element?.currentSrc ||
          (imgChild as any)._element?.src ||
          imgChild.get('originalSrc' as any) ||
          '';
        if (url && url !== CANVA_FRAME_PLACEHOLDER_SVG) {
          return {
            url,
            metadata: {
              naturalWidth: Number(imgChild.get('naturalWidth' as any)) || imgChild.width || undefined,
              naturalHeight: Number(imgChild.get('naturalHeight' as any)) || imgChild.height || undefined,
              originalSrc: url,
            },
            isFromFrame: true,
            sourceFrame: obj,
          };
        }
      }
    }

    return null;
  }

  /**
   * Finds an overlapping candidate for Canva-style FRAME <-> IMAGE fitting.
   * Supports dragging standalone images over frames, frames with photos over other frames,
   * or empty frames over images.
   */
  public findOverlappingTarget(
    movingObj: FabricObject,
    pointer?: { x: number; y: number }
  ): FabricObject | null {
    if (!this.canvas || !movingObj) return null;

    // A frame that already contains a photo is an independent design object
    // and must NEVER interact with or be absorbed by other frames.
    if (this.isAnyFrameObject(movingObj)) {
      const isPlaceholder =
        Boolean(movingObj.get('isCanvaPlaceholder' as any)) ||
        (movingObj.get('originalSrc' as any) as string) === CANVA_FRAME_PLACEHOLDER_SVG;
      if (!isPlaceholder) {
        return null;
      }
    }

    const photoSource = this.getPhotoSourceFromObject(movingObj);
    const isMovingEmptyFrame =
      this.isPhotoDropFrame(movingObj) &&
      (Boolean(movingObj.get('isCanvaPlaceholder' as any)) || !photoSource);

    // If movingObj is already a frame containing a photo, it is an independent design object
    // and must NEVER transfer its photo to another frame or trigger hover fitting/translucency.
    if (photoSource?.isFromFrame) return null;

    // If moving object has no photo AND is not an empty frame, it cannot engage in frame hover/drop
    if (!photoSource && !isMovingEmptyFrame) return null;

    movingObj.setCoords();
    const movingCenter = movingObj.getCenterPoint();
    const movingBounds = movingObj.getBoundingRect();

    const objects = this.canvas.getObjects().slice().reverse();
    let bestTarget: FabricObject | null = null;
    let bestScore = 0;

    for (let i = 0; i < objects.length; i++) {
      const other = objects[i];
      if (other === movingObj) continue;
      if (
        other.visible === false ||
        (other as any).excludeFromExport ||
        other.get('isGuide' as any)
      ) {
        continue;
      }

      // If moving object has a photo: target must be another Frame (isPhotoDropFrame)
      // If moving object is an empty frame: target must be a standalone image (isImageObject)
      const isTargetValid = photoSource
        ? this.isPhotoDropFrame(other)
        : this.isImageObject(other);

      if (!isTargetValid) continue;

      other.setCoords();
      const otherCenter = other.getCenterPoint();
      const otherBounds = other.getBoundingRect();

      let score = 0;

      // 1. Pointer inside other object (highest priority when dragging)
      // When a pointer is available, require it to be inside the actual Fabric
      // object. Bounding-box or object-overlap fallback makes irregular frames
      // capture photos even when the pointer is visibly outside the frame.
      if (pointer) {
        const pt = new Point(pointer.x, pointer.y);
        if (!other.containsPoint(pt)) continue;
        const zBonus = (objects.length - i) * 20;
        score += 10000 + zBonus;
      }

      // 2. Center containment
      const movingInOther =
        movingCenter.x >= otherBounds.left &&
        movingCenter.x <= otherBounds.left + otherBounds.width &&
        movingCenter.y >= otherBounds.top &&
        movingCenter.y <= otherBounds.top + otherBounds.height;

      const otherInMoving =
        otherCenter.x >= movingBounds.left &&
        otherCenter.x <= movingBounds.left + movingBounds.width &&
        otherCenter.y >= movingBounds.top &&
        otherCenter.y <= movingBounds.top + movingBounds.height;

      if (movingInOther || otherInMoving) {
        score += 500;
      }

      if (
        other.containsPoint(new Point(movingCenter.x, movingCenter.y)) ||
        movingObj.containsPoint(new Point(otherCenter.x, otherCenter.y))
      ) {
        score += 400;
      }

      // 3. Overlap area
      const overlapX = Math.max(
        0,
        Math.min(movingBounds.left + movingBounds.width, otherBounds.left + otherBounds.width) -
        Math.max(movingBounds.left, otherBounds.left)
      );
      const overlapY = Math.max(
        0,
        Math.min(movingBounds.top + movingBounds.height, otherBounds.top + otherBounds.height) -
        Math.max(movingBounds.top, otherBounds.top)
      );
      const overlapArea = overlapX * overlapY;
      const minArea = Math.min(
        movingBounds.width * movingBounds.height,
        otherBounds.width * otherBounds.height
      );

      const overlapRatio = minArea > 0 ? overlapArea / minArea : 0;

      if (overlapRatio >= 0.08 || (overlapX > 20 && overlapY > 20)) {
        score += Math.round(overlapRatio * 300);
      }

      if (score > bestScore) {
        bestScore = score;
        bestTarget = other;
      }
    }

    return bestTarget;
  }

  /**
   * Handles Canva-style live visual hover feedback:
   * Target frame glows with Canva purple border + glowing shadow.
   * Dragged image smoothly turns translucent (opacity 0.38) for instant snap feel.
   */
  public handleShapeImageHover(
    movingObj: FabricObject,
    pointer?: { x: number; y: number }
  ): void {
    if (!this.canvas || this.isProcessingShapeFit || !movingObj) return;

    // Ordinary text, shapes, and groups cannot participate in photo fitting.
    // Avoid recursively inspecting their children and scanning every canvas
    // object on each animation frame of a drag.
    const objectType = String(movingObj.type || '').toLowerCase();
    const isImage = objectType === 'image' || movingObj instanceof FabricImage;
    const mayBePhotoFrame =
      movingObj.get('allowPhotoDrop' as any) === true ||
      Boolean(
        movingObj.get('isFrame' as any) ||
          movingObj.get('isPhotoShapeGroup' as any) ||
          movingObj.get('isCustomFrame' as any) ||
          movingObj.get('customShapeUrl' as any) ||
          movingObj.get('isCanvaPlaceholder' as any) ||
          (movingObj.get('frameShape' as any) &&
            movingObj.get('frameShape' as any) !== 'none' &&
            movingObj.get('allowPhotoDrop' as any) !== false)
      );
    if (!isImage && !mayBePhotoFrame) {
      if (this.currentHoverFitTarget) {
        this.clearHoverFitHighlight();
      }
      return;
    }

    // A frame that already contains a photo must NEVER become translucent or trigger hover-glow on other frames
    if (this.isAnyFrameObject(movingObj)) {
      const isPlaceholder =
        Boolean(movingObj.get('isCanvaPlaceholder' as any)) ||
        (movingObj.get('originalSrc' as any) as string) === CANVA_FRAME_PLACEHOLDER_SVG;
      if (!isPlaceholder) {
        if (this.currentHoverFitTarget) {
          this.clearHoverFitHighlight();
        }
        return;
      }
    }

    // An existing framed photo must NEVER become translucent or trigger hover-glow on other frames
    const photoSource = this.getPhotoSourceFromObject(movingObj);
    if (photoSource?.isFromFrame) {
      if (this.currentHoverFitTarget) {
        this.clearHoverFitHighlight();
      }
      return;
    }

    const target = this.findOverlappingTarget(movingObj, pointer);

    if (target) {
      if (target !== this.currentHoverFitTarget) {
        this.clearHoverFitHighlight();
        this.currentHoverFitTarget = target;
        this.pendingDropFrame = target;

        // Find shape outline child if target is a Group
        let outlineChild: FabricObject | null = null;
        if (target instanceof Group) {
          outlineChild =
            target.getObjects().find(
              (c: any) => c.get('frameRole') === 'shape-outline'
            ) || null;
        }

        this.origHoverTargetProps = {
          stroke: target.stroke,
          strokeWidth: target.strokeWidth,
          strokeDashArray: target.strokeDashArray,
          shadow: target.shadow,
          outlineChild,
          origOutlineProps: outlineChild
            ? {
              stroke: outlineChild.stroke,
              strokeWidth: outlineChild.strokeWidth,
              strokeDashArray: outlineChild.strokeDashArray,
            }
            : null,
        };

        const canvaPurpleGlow = new Shadow({
          color: 'rgba(139, 61, 255, 0.65)',
          blur: 18,
          offsetX: 0,
          offsetY: 0,
        });

        // 1. Highlight target frame with Canva purple glowing border
        if (outlineChild) {
          this.applyShapeOutlineProperty(outlineChild, 'stroke', '#8b3dff');
          this.applyShapeOutlineProperty(outlineChild, 'strokeWidth', 3);
          outlineChild.set({
            strokeDashArray: [6, 4],
            strokeUniform: true,
          });
          target.set({
            shadow: canvaPurpleGlow,
            dirty: true,
          });
        } else {
          target.set({
            stroke: '#8b3dff',
            strokeWidth: 3,
            strokeDashArray: [6, 4],
            strokeUniform: true,
            shadow: canvaPurpleGlow,
            dirty: true,
          });
        }

        // 2. Canva-style ghost snap effect: make dragged image translucent
        if (movingObj && movingObj !== target) {
          this.origMovingObj = movingObj;
          this.origMovingObjOpacity =
            typeof movingObj.opacity === 'number' ? movingObj.opacity : 1.0;
          movingObj.set({
            opacity: 0.38,
            dirty: true,
          });
        }

        this.canvas.requestRenderAll();
      }
    } else {
      if (this.currentHoverFitTarget) {
        this.clearHoverFitHighlight();
      }
    }
  }

  /**
   * Handles external drag hover (e.g. dragging photos from the left sidebar onto canvas frames).
   */
  public handleExternalDragHover(point: { x: number; y: number }): void {
    if (!this.canvas || this.isProcessingShapeFit) return;

    const targetFrame = this.getFrameUnderPoint(point);

    if (targetFrame) {
      if (targetFrame !== this.currentHoverFitTarget) {
        this.clearHoverFitHighlight();
        this.currentHoverFitTarget = targetFrame;
        this.pendingDropFrame = targetFrame;

        let outlineChild: FabricObject | null = null;
        if (targetFrame instanceof Group) {
          outlineChild =
            targetFrame.getObjects().find(
              (c: any) => c.get('frameRole') === 'shape-outline'
            ) || null;
        }

        this.origHoverTargetProps = {
          stroke: targetFrame.stroke,
          strokeWidth: targetFrame.strokeWidth,
          strokeDashArray: targetFrame.strokeDashArray,
          shadow: targetFrame.shadow,
          outlineChild,
          origOutlineProps: outlineChild
            ? {
              stroke: outlineChild.stroke,
              strokeWidth: outlineChild.strokeWidth,
              strokeDashArray: outlineChild.strokeDashArray,
            }
            : null,
        };

        const canvaPurpleGlow = new Shadow({
          color: 'rgba(139, 61, 255, 0.65)',
          blur: 18,
          offsetX: 0,
          offsetY: 0,
        });

        if (outlineChild) {
          this.applyShapeOutlineProperty(outlineChild, 'stroke', '#8b3dff');
          this.applyShapeOutlineProperty(outlineChild, 'strokeWidth', 3);
          outlineChild.set({
            strokeDashArray: [6, 4],
            strokeUniform: true,
          });
          targetFrame.set({
            shadow: canvaPurpleGlow,
            dirty: true,
          });
        } else {
          targetFrame.set({
            stroke: '#8b3dff',
            strokeWidth: 3,
            strokeDashArray: [6, 4],
            strokeUniform: true,
            shadow: canvaPurpleGlow,
            dirty: true,
          });
        }
        this.canvas.requestRenderAll();
      }
    } else {
      if (this.currentHoverFitTarget) {
        this.clearHoverFitHighlight();
      }
    }
  }

  /**
   * Clears any active hover fitting visual feedback and restores original styles.
   */
  public clearHoverFitHighlight(): void {
    if (!this.canvas) return;

    if (this.currentHoverFitTarget && this.origHoverTargetProps) {
      const { outlineChild, origOutlineProps } = this.origHoverTargetProps;

      if (outlineChild && origOutlineProps) {
        this.applyShapeOutlineProperty(
          outlineChild,
          'stroke',
          origOutlineProps.stroke || 'transparent'
        );
        this.applyShapeOutlineProperty(
          outlineChild,
          'strokeWidth',
          origOutlineProps.strokeWidth || 0
        );
        outlineChild.set({
          strokeDashArray: origOutlineProps.strokeDashArray || null,
        });
      }

      this.currentHoverFitTarget.set({
        stroke: this.origHoverTargetProps.stroke || 'transparent',
        strokeWidth: this.origHoverTargetProps.strokeWidth || 0,
        strokeDashArray: this.origHoverTargetProps.strokeDashArray || null,
        shadow: this.origHoverTargetProps.shadow || null,
        dirty: true,
      });
    }

    if (this.origMovingObj) {
      this.origMovingObj.set({
        opacity: this.origMovingObjOpacity,
        dirty: true,
      });
      this.origMovingObj = null;
    }

    this.currentHoverFitTarget = null;
    this.pendingDropFrame = null;
    this.origHoverTargetProps = null;
    this.canvas.requestRenderAll();
  }

  /**
   * Automatically fits an image into a frame when released on drop.
   * Supports:
   * 1. Dropping a loose standalone photo over a frame -> photo is slotted, loose image removed.
   * 2. Dropping an empty frame over a loose standalone photo -> photo is slotted into the moving frame.
   * Note: Framed photos are independent objects and NEVER transfer their photos to other frames.
   */
  public async handleShapeImageDrop(
    movingObj: FabricObject,
    pointer?: { x: number; y: number }
  ): Promise<boolean> {
    if (this.isProcessingShapeFit || !this.canvas || !movingObj) {
      this.clearHoverFitHighlight();
      return false;
    }

    // Existing framed photos must NEVER drop or transfer photos into other frames
    if (this.isAnyFrameObject(movingObj)) {
      const isPlaceholder =
        Boolean(movingObj.get('isCanvaPlaceholder' as any)) ||
        (movingObj.get('originalSrc' as any) as string) === CANVA_FRAME_PLACEHOLDER_SVG;
      if (!isPlaceholder) {
        this.clearHoverFitHighlight();
        return false;
      }
    }

    const photoSource = this.getPhotoSourceFromObject(movingObj);
    if (photoSource?.isFromFrame) {
      this.clearHoverFitHighlight();
      return false;
    }

    // Only drop if there was an active hover target OR pointer is directly over a valid frame
    const target =
      this.currentHoverFitTarget ||
      this.pendingDropFrame ||
      (pointer ? this.findOverlappingTarget(movingObj, pointer) : null);

    // Ensure moving object opacity is restored
    if (this.origMovingObj) {
      this.origMovingObj.set({
        opacity: this.origMovingObjOpacity,
        dirty: true,
      });
      this.origMovingObj = null;
    }
    this.clearHoverFitHighlight();

    if (!target || target === movingObj) return false;

    this.isProcessingShapeFit = true;
    try {
      // Case 1: movingObj has a loose standalone photo (never an existing framed photo)
      const movingPhoto = this.getPhotoSourceFromObject(movingObj);
      const isTargetFrame = this.isPhotoDropFrame(target);

      if (movingPhoto && !movingPhoto.isFromFrame && isTargetFrame) {
        // Frame-fill happens after Fabric has already moved the source photo.
        // Commit that exact pre-fill canvas first so one Ctrl+Z removes only
        // the fill and restores the loose photo plus the empty frame in place.
        if (this.historyDebounceTimer) {
          clearTimeout(this.historyDebounceTimer);
          this.historyDebounceTimer = null;
        }
        this.saveHistoryState();
        const wasProcessingHistory = this.isProcessingHistory;
        this.isProcessingHistory = true;
        let slotted: FabricImage | null = null;
        try {
          slotted = await this.slotImageIntoFrame(
            target,
            movingPhoto.url,
            movingPhoto.metadata
          );

          if (slotted && movingObj !== target) {
            // Remove the loose source before the single AFTER snapshot. If the
            // slot helper records history first, undo exposes a duplicate photo.
            this.canvas.remove(movingObj);
          }
        } finally {
          this.isProcessingHistory = wasProcessingHistory;
        }

        if (slotted) {
          this.canvas.setActiveObject(slotted);
          this.canvas.requestRenderAll();
          this.notifyChange();
          this.notifySelection();
          this.notifyLayers();
          this.saveHistoryState();
          return true;
        }
      }

      // Case 2: movingObj is an empty frame dropped onto a standalone image
      const isMovingFrame = this.isPhotoDropFrame(movingObj);
      const targetPhoto = this.getPhotoSourceFromObject(target);

      if (isMovingFrame && targetPhoto && !targetPhoto.isFromFrame) {
        // Preserve the final positions of both loose objects as the undo
        // baseline before replacing them with the filled frame.
        if (this.historyDebounceTimer) {
          clearTimeout(this.historyDebounceTimer);
          this.historyDebounceTimer = null;
        }
        this.saveHistoryState();
        const wasProcessingHistory = this.isProcessingHistory;
        this.isProcessingHistory = true;
        let slotted: FabricImage | null = null;
        try {
          slotted = await this.slotImageIntoFrame(
            movingObj,
            targetPhoto.url,
            targetPhoto.metadata
          );
          if (slotted) this.canvas.remove(target);
        } finally {
          this.isProcessingHistory = wasProcessingHistory;
        }

        if (slotted) {
          this.canvas.setActiveObject(slotted);
          this.canvas.requestRenderAll();
          this.notifyChange();
          this.notifySelection();
          this.notifyLayers();
          this.saveHistoryState();
          return true;
        }
      }
    } catch (err) {
      console.error('Failed to slot image into frame on drop:', err);
    } finally {
      this.isProcessingShapeFit = false;
    }

    return false;
  }

  /**
   * Fits an image into a shape (or frame), positioning and sizing the image to fit
   * the shape's bounds with clipping/masking, and removing the loose image from canvas.
   * IMPORTANT: Never steals or transfers photos from existing frames.
   */
  public async fitImageIntoShape(
    shapeObj: FabricObject,
    imageObjOrUrl: FabricObject | string,
    metadata?: ImageMetadata
  ): Promise<FabricImage | null> {
    if (!this.canvas || !shapeObj) return null;
    if (Boolean(shapeObj.get('isLocked' as any)) || Boolean((shapeObj as any).isLocked)) return null;

    // A frame can contain ONLY an image. Never slot shapes/elements/text/groups.
    if (!this.isPhotoDropFrame(shapeObj)) return null;

    let imageUrl: string = '';
    let imageMetadata: ImageMetadata | undefined = metadata;
    let imageObjToRemove: FabricObject | null = null;

    if (typeof imageObjOrUrl === 'string') {
      imageUrl = imageObjOrUrl;
    } else if (imageObjOrUrl && typeof imageObjOrUrl === 'object') {
      // Must NOT be an existing frame! Frames are independent and never transfer photos to other frames.
      if (this.isPhotoDropFrame(imageObjOrUrl as FabricObject)) {
        return null;
      }

      const source = this.getPhotoSourceFromObject(imageObjOrUrl);
      if (source) {
        if (source.isFromFrame) {
          return null;
        }
        imageUrl = source.url;
        imageMetadata = {
          ...source.metadata,
          ...(metadata || {}),
        };
        imageObjToRemove = imageObjOrUrl;
      } else {
        imageUrl =
          (imageObjOrUrl as any).getSrc?.() ||
          (imageObjOrUrl as any)._element?.currentSrc ||
          (imageObjOrUrl as any)._element?.src ||
          imageObjOrUrl.get('originalSrc' as any) ||
          '';
        imageObjToRemove = imageObjOrUrl;
      }
    }

    if (!imageUrl || imageUrl === CANVA_FRAME_PLACEHOLDER_SVG) return null;

    const shapeType = this.getShapeTypeFromObject(shapeObj);
    shapeObj.set('frameShape' as any, shapeType);
    shapeObj.set('isFrame' as any, true);

    const slotted = await this.slotImageIntoFrame(shapeObj, imageUrl, imageMetadata);

    if (slotted && imageObjToRemove && imageObjToRemove !== shapeObj) {
      this.canvas.remove(imageObjToRemove);
      this.canvas.requestRenderAll();
      this.notifyLayers();
      this.saveHistoryState();
    }

    return slotted;
  }

  /**
   * Checks if a point on canvas (pointer { x, y }) lies within any Frame or Shape object.
   * Uses two-pass testing: exact shape containment on topmost frame, with edge proximity fallback.
   */
  public getFrameUnderPoint(point: { x: number; y: number }): FabricObject | null {
    if (!this.canvas) return null;

    const pt = new Point(point.x, point.y);
    const objects = this.canvas.getObjects().slice().reverse();

    // Pass 1: Topmost object with exact point containment
    for (const obj of objects) {
      if (!this.isPhotoDropFrame(obj) || obj.visible === false || (obj as any).excludeFromExport || obj.get('isGuide' as any)) {
        continue;
      }
      obj.setCoords();
      if (obj.containsPoint(pt)) {
        return obj;
      }
    }

    // Pass 2: Edge proximity fallback - closest frame center to cursor wins
    let bestObj: FabricObject | null = null;
    let closestDistSq = Infinity;

    for (const obj of objects) {
      if (!this.isPhotoDropFrame(obj) || obj.visible === false || (obj as any).excludeFromExport || obj.get('isGuide' as any)) {
        continue;
      }
      const bounds = obj.getBoundingRect();
      if (
        point.x >= bounds.left - 5 &&
        point.x <= bounds.left + bounds.width + 5 &&
        point.y >= bounds.top - 5 &&
        point.y <= bounds.top + bounds.height + 5
      ) {
        const center = obj.getCenterPoint();
        const distSq = (center.x - point.x) ** 2 + (center.y - point.y) ** 2;
        if (distSq < closestDistSq) {
          closestDistSq = distSq;
          bestObj = obj;
        }
      }
    }
    return bestObj;
  }

  // --- Image Handling & Non-Destructive Crop ---

  public async addImageFromUrl(
    url: string,
    metadata?: ImageMetadata,
    options?: ImagePlacementOptions
  ): Promise<FabricImage | null> {
    if (!this.canvas) return null;

    // Canva Frame & Shape automatic slotting:
    // If a shape or frame is currently selected, or if an empty placeholder frame exists on the canvas,
    // slot this image directly into the shape/frame so it catches its size and shape mask!
    // IMPORTANT:
    // skipFrameSlotting must disable ALL automatic shape/frame slotting,
    // including the currently selected shape. Previously a selected shape
    // bypassed this flag, so clicking a Freepik image unexpectedly replaced
    // the shape and made the inserted image appear much smaller.
    //
    // Explicit drag-hover/drop still calls fitImageIntoShape() directly and
    // therefore continues to fill the hovered shape/frame.
    if (!(options as any)?.isFrame) {
      const activeObj = this.canvas.getActiveObject();
      let targetFrame: FabricObject | null | undefined = null;

      if (!options?.skipFrameSlotting && activeObj && this.isPhotoDropFrame(activeObj)) {
        targetFrame = activeObj;
      }

      if (targetFrame && this.isPhotoDropFrame(targetFrame)) {
        return this.fitImageIntoShape(targetFrame, url, metadata);
      }
    }

    // Adding an asset always returns the editor to the pointer/select tool.
    this.enableSelectionMode();

    try {
      let safeUrl = await urlToSafeDataUrl(url);

      // Normalize SVG data/URL to prevent 300x150 default fallback or viewBox clipping
      let svgNormWidth: number | undefined;
      let svgNormHeight: number | undefined;

      if (isSvg(url) || isSvg(safeUrl)) {
        try {
          const norm = await normalizeSvgUrl(safeUrl);
          safeUrl = norm.dataUrl;
          svgNormWidth = norm.width;
          svgNormHeight = norm.height;
        } catch (normErr) {
          console.warn('SVG normalization in addImageFromUrl failed:', normErr);
        }
      }

      let img: FabricImage;
      try {
        img = await FabricImage.fromURL(safeUrl, { crossOrigin: 'anonymous' });
      } catch {
        img = await new Promise<FabricImage>((resolve, reject) => {
          const el = new Image();
          el.crossOrigin = 'anonymous';
          el.onload = () => resolve(new FabricImage(el));
          el.onerror = () => {
            reject(
              new Error(
                `Image cannot be loaded safely for export: ${safeUrl}`
              )
            );
          };
          el.src = safeUrl;
        });
      }

      // If SVG normalization provided dimensions, ensure FabricImage bounds match
      if (svgNormWidth && svgNormHeight) {
        img.set({
          width: svgNormWidth,
          height: svgNormHeight,
        });
      }

      const canvasW = this.dimensions.widthPx || 1063;
      const canvasH = this.dimensions.heightPx || 591;

      const naturalW = metadata?.naturalWidth || svgNormWidth || img.width || 400;
      const naturalH = metadata?.naturalHeight || svgNormHeight || img.height || 300;

      // Library drag/drop commonly transfers only the CDN URL. Detect the
      // supported providers so click insertion and drag/drop size identically.
      const provider = String(metadata?.provider || '').toLowerCase();
      const isSupportedLibraryProvider = [
        'pexels',
        'pixabay',
        'freepik',
      ].includes(provider);
      const isSupportedLibraryUrl =
        /^https?:\/\/(?:[^/]+\.)?(?:pexels|pixabay|freepik|flaticon)\.com\//i.test(
          url.trim()
        );

      const isSvgImage = isSvg(url) || isSvg(safeUrl);
      const isExcludedAsset =
        isSvgImage ||
        metadata?.sourceType === 'frame-overlay' ||
        metadata?.sourceType === 'icon' ||
        (metadata as any)?.isIcon === true ||
        (options as any)?.isFrame === true ||
        Boolean(metadata?.maskUrl);

      // Centralized image-placement rule:
      // Fit new raster images inside artwork with minimum 20 mm inset on every side.
      // Default to 20 mm for ordinary raster images so any caller without options
      // also receives the same 20 mm placement rule.
      const requestedInsetMm = Number(
        options?.fitToArtworkInsetMm ??
        (isSupportedLibraryProvider || isSupportedLibraryUrl || (!isExcludedAsset && !options?.preserveOriginalSize)
          ? 20
          : Number.NaN)
      );
      const shouldFitToArtwork =
        Number.isFinite(requestedInsetMm) && requestedInsetMm >= 0;

      let scale: number;

      if (shouldFitToArtwork) {
        const dpi = Math.max(Number(this.dimensions.dpi) || 300, 1);
        const pxPerMm = dpi / 25.4;

        // Never allow the inset to collapse a small artwork to zero or a
        // negative size. Keep at least a 1 mm target area on each axis.
        // Example: a 52 x 30 mm artwork cannot physically have a full 20 mm
        // inset on every side, so the inset is reduced safely for that size.
        const minimumTargetPx = pxPerMm;
        const maximumInsetPx = Math.max(
          0,
          (Math.min(canvasW, canvasH) - minimumTargetPx) / 2
        );
        const requestedInsetPx = requestedInsetMm * pxPerMm;
        const insetPx = Math.min(requestedInsetPx, maximumInsetPx);
        const availableWidth = Math.max(1, canvasW - insetPx * 2);
        const availableHeight = Math.max(1, canvasH - insetPx * 2);

        // Preserve aspect ratio and scale using contain behavior:
        // Large images scale down, small images scale up.
        scale = Math.min(
          availableWidth / Math.max(naturalW, 1),
          availableHeight / Math.max(naturalH, 1)
        );
      } else if (options?.preserveOriginalSize === true) {
        scale = 1;
      } else {
        const maxDisplayWidth = canvasW * 0.6;
        const maxDisplayHeight = canvasH * 0.6;

        scale = Math.min(
          maxDisplayWidth / Math.max(naturalW, 1),
          maxDisplayHeight / Math.max(naturalH, 1),
          1.0
        );
      }

      img.set({
        scaleX: scale,
        scaleY: scale,
        lockUniScaling: true,
        selectable: true,
        evented: true,
        hasControls: true,
        hasBorders: true,
        lockMovementX: false,
        lockMovementY: false,
        lockRotation: false,
        lockScalingX: false,
        lockScalingY: false,
        hoverCursor: 'move',
        moveCursor: 'move',
        cornerColor: '#ffffff',
        cornerStrokeColor: '#8b3dff',
        borderColor: '#8b3dff',
        cornerStyle: 'circle',
        cornerSize: 12,
        transparentCorners: false,
      });

      img.set('originalSrc' as any, metadata?.originalSrc || url);
      img.set('naturalWidth' as any, naturalW);
      img.set('naturalHeight' as any, naturalH);
      img.set('fileSizeBytes' as any, metadata?.fileSizeBytes || 0);
      if (metadata?.provider) {
        img.set('provider' as any, metadata.provider);
      }
      if (metadata?.providerAssetId !== undefined) {
        img.set('providerAssetId' as any, String(metadata.providerAssetId));
      }
      this.ensureObjectId(img, metadata?.name || 'Image Layer');

      this.canvas.add(img);

      if (shouldFitToArtwork || (options?.left === undefined && options?.top === undefined)) {
        this.centerObjectOnCanvas(img);
      } else {
        if (options?.left !== undefined) img.set('left', options.left);
        if (options?.top !== undefined) img.set('top', options.top);
        img.setCoords();
      }

      this.canvas.setActiveObject(img);
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();

      return img;
    } catch (err) {
      console.error('Failed to load image into canvas:', err);
      return null;
    }
  }

  /**
   * Imports a fully parsed PSD document into the Fabric canvas.
   *
   * Preserves layer hierarchy, ordering, visibility, opacity, blend modes,
   * typography for editable text, and Canva controls for all imported objects.
   * Scales proportionally to fit the artwork and centers the result.
   * Executes in a single history transaction and issues single batch notifications.
   */
  public async importPsdDocument(
    document: ImportedPsdDocument,
    options?: PsdImportOptions
  ): Promise<void> {
    if (!this.canvas) return;

    this.enableSelectionMode();
    this.canvas.discardActiveObject();

    if (options?.clearCanvas) {
      const existing = [...this.canvas.getObjects()];
      existing.forEach((obj) => {
        if (!obj.get('isGuide' as any) && !obj.get('isPrintGuide' as any) && !obj.get('isRulerGuide' as any)) {
          this.canvas?.remove(obj);
        }
      });
    }

    const bleedPx = Math.max(0, Number(this.dimensions.bleedPx) || 0);
    const canvasW = (this.dimensions.widthPx || 1000) + bleedPx * 2;
    const canvasH = (this.dimensions.heightPx || 1000) + bleedPx * 2;
    const psdW = Math.max(1, document.width || 1000);
    const psdH = Math.max(1, document.height || 1000);

    let scale = 1;
    if (options?.fitToArtwork !== false) {
      scale = Math.min(canvasW / psdW, canvasH / psdH);
    }

    const scaledPsdW = psdW * scale;
    const scaledPsdH = psdH * scale;
    const offsetX = (canvasW - scaledPsdW) / 2;
    const offsetY = (canvasH - scaledPsdH) / 2;

    const addedObjects: FabricObject[] = [];

    const convertLayerToObject = async (
      layer: ImportedPsdLayer,
      parentId?: string
    ): Promise<FabricObject | null> => {
      const layerLeft = offsetX + layer.left * scale;
      const layerTop = offsetY + layer.top * scale;
      const layerWidth = Math.max(1, layer.width * scale);

      const rawBlend = String(layer.blendMode || 'normal').toLowerCase();
      const compositeOp: GlobalCompositeOperation =
        PSD_TO_CANVAS_BLEND_MODES[rawBlend] || 'source-over';

      // 1. Group Layer
      if (layer.type === 'group' && Array.isArray(layer.children) && layer.children.length > 0) {
        const childFabricObjects: FabricObject[] = [];
        for (const childLayer of layer.children) {
          const childObj = await convertLayerToObject(childLayer, layer.id);
          if (childObj) {
            childFabricObjects.push(childObj);
          }
        }

        if (childFabricObjects.length === 0) return null;

        try {
          const group = new Group(childFabricObjects, {
            subTargetCheck: true,
            opacity: layer.opacity,
            visible: layer.visible,
          });

          group.set('sourceType' as any, 'psd-layer');
          group.set('psdLayerId' as any, layer.id);
          group.set('psdLayerName' as any, layer.name);
          group.set('psdLayerType' as any, 'group');
          group.set('psdParentId' as any, parentId || null);
          group.set('psdBlendMode' as any, layer.blendMode || 'normal');
          group.set('psdDocumentId' as any, document.name);
          group.set('globalCompositeOperation', compositeOp);

          this.ensureObjectId(group, layer.name);
          return group;
        } catch (groupErr) {
          console.warn('Could not construct Fabric group, adding children individually:', groupErr);
          for (const c of childFabricObjects) {
            this.canvas?.add(c);
            addedObjects.push(c);
          }
          return null;
        }
      }

      // 2. Editable Text Layer
      if (layer.type === 'text' && layer.text) {
        const textData = layer.text;
        const fontSize = Math.max(6, Math.round(textData.fontSize * scale));
        const fontItem = POPULAR_FONTS.find(
          (f) => f.family === textData.fontFamily || f.name === textData.fontFamily
        );
        if (fontItem) {
          try {
            await loadFont(fontItem);
          } catch {
            // Fallback font
          }
        }

        const artworkDpi = Math.max(72, Number(this.dimensions.dpi) || 96);
        const fontSizePt = (fontSize * 72) / artworkDpi;

        const textbox = new Textbox(textData.text || '', {
          left: layerLeft,
          top: layerTop,
          width: layerWidth,
          fontSize,
          fontFamily: textData.fontFamily || 'Inter, sans-serif',
          fontWeight: textData.fontWeight || 'normal',
          fontStyle: (textData.fontStyle as any) || 'normal',
          fill: textData.fill || '#0f172a',
          textAlign: textData.textAlign || 'left',
          opacity: layer.opacity,
          visible: layer.visible,
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
          padding: 6,
          hoverCursor: 'move',
          moveCursor: 'move',
          objectCaching: false,
          noScaleCache: false,
          strokeUniform: true,
        });

        // Canva-style default: newly created text has no editable border/stroke.
        textbox.set({
          stroke: 'transparent',
          strokeWidth: 0,
          strokeDashArray: null,
          strokeUniform: true,
        });
        textbox.set('baseStrokeWidth' as any, 0);
        textbox.set('_userStrokeEnabled' as any, false);

        textbox.set('fontSizePt' as any, fontSizePt);
        textbox.set('sourceType' as any, 'psd-layer');
        textbox.set('psdLayerId' as any, layer.id);
        textbox.set('psdLayerName' as any, layer.name);
        textbox.set('psdLayerType' as any, 'text');
        textbox.set('psdParentId' as any, parentId || null);
        textbox.set('psdBlendMode' as any, layer.blendMode || 'normal');
        textbox.set('psdDocumentId' as any, document.name);
        textbox.set('psdRasterized' as any, false);
        textbox.set('globalCompositeOperation', compositeOp);

        this.ensureObjectId(textbox, layer.name);
        textbox.setCoords();
        return textbox;
      }

      // 3. Raster Image Layer (including rasterized text, Smart Objects, adjustment layers)
      const imageSrc = layer.imageUrl || (layer.imageBlob ? URL.createObjectURL(layer.imageBlob) : null);
      if (!imageSrc) return null;

      try {
        let safeSrc = await urlToSafeDataUrl(imageSrc);
        let img: FabricImage;
        try {
          img = await FabricImage.fromURL(safeSrc, { crossOrigin: 'anonymous' });
        } catch {
          img = await new Promise<FabricImage>((resolve, reject) => {
            const el = new Image();
            el.crossOrigin = 'anonymous';
            el.onload = () => resolve(new FabricImage(el));
            el.onerror = () => reject(new Error(`Failed to load PSD layer image: ${layer.name}`));
            el.src = safeSrc;
          });
        }

        img.set({
          left: layerLeft,
          top: layerTop,
          scaleX: scale,
          scaleY: scale,
          opacity: layer.opacity,
          visible: layer.visible,
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
          lockUniScaling: false,
        });

        img.set('sourceType' as any, 'psd-layer');
        img.set('psdLayerId' as any, layer.id);
        img.set('psdLayerName' as any, layer.name);
        img.set('psdLayerType' as any, 'image');
        img.set('psdParentId' as any, parentId || null);
        img.set('psdBlendMode' as any, layer.blendMode || 'normal');
        img.set('psdDocumentId' as any, document.name);
        img.set('originalSrc' as any, layer.imageUrl || '');
        img.set('psdRasterized' as any, Boolean(layer.psdRasterized));
        img.set('psdRasterizeReason' as any, layer.psdRasterizeReason || '');
        img.set('globalCompositeOperation', compositeOp);

        this.ensureObjectId(img, layer.name);
        img.setCoords();
        return img;
      } catch (imgError) {
        console.warn(`Could not render PSD layer "${layer.name}":`, imgError);
        return null;
      }
    };

    // Sequential preparation preserving exact PSD bottom-to-top layer order
    for (const layer of document.layers) {
      const obj = await convertLayerToObject(layer);
      if (obj) {
        this.canvas.add(obj);
        addedObjects.push(obj);
      }
    }

    // Refresh coordinates and interactivity across any zoom level
    this.refreshCanvasInteractivity();

    // Select the uppermost visible imported object if available
    const selectableObjs = addedObjects.filter((o) => o.visible && !o.get('isGuide' as any));
    if (selectableObjs.length > 0) {
      this.canvas.setActiveObject(selectableObjs[selectableObjs.length - 1]);
    }

    // Perform single final render
    this.canvas.requestRenderAll();

    // Save history once for the complete import (enables 1-click Undo)
    this.saveHistoryState();

    // Single final event notifications
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
    this.notifyPreflight();
  }

  public async replaceActiveImage(newUrl: string, metadata?: ImageMetadata): Promise<void> {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;

    if (
      this.isPhotoDropFrame(active) ||
      Boolean(active.get('isFrame' as any)) ||
      Boolean((active as any).isPhotoShapeGroup) ||
      Boolean((active as any).isCustomFrame)
    ) {
      await this.slotImageIntoFrame(active, newUrl, metadata);
      return;
    }

    if (!(active instanceof FabricImage || active.type === 'image' || active.type === 'fabricImage')) return;

    try {
      const prevName = active.get('name' as any);
      this.canvas.remove(active);

      await this.addImageFromUrl(
        newUrl,
        {
          name: metadata?.name || prevName || 'Image Layer',
          ...metadata,
        },
        {
          left: active.left,
          top: active.top,
          fitToArtworkInsetMm: 20,
          skipFrameSlotting: true,
          preserveOriginalSize: false,
        }
      );
    } catch (err) {
      console.error('Failed to replace image:', err);
    }
  }

  public async restoreOriginalImage(): Promise<void> {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active || !(active instanceof FabricImage)) return;

    const originalUrl = active.get('originalUrl' as any);
    if (!originalUrl) return;

    try {
      const newImg = await FabricImage.fromURL(originalUrl, { crossOrigin: 'anonymous' });

      const displayedWidth = active.getScaledWidth();
      const displayedHeight = active.getScaledHeight();

      const newScaleX = displayedWidth / newImg.width!;
      const newScaleY = displayedHeight / newImg.height!;

      const prevIndex = this.canvas.getObjects().indexOf(active);

      this.canvas.remove(active);

      newImg.set({
        left: active.left,
        top: active.top,
        angle: active.angle,
        flipX: active.flipX,
        flipY: active.flipY,
        opacity: active.opacity,
        originX: active.originX,
        originY: active.originY,
        scaleX: newScaleX,
        scaleY: newScaleY,
        cropX: active.cropX,
        cropY: active.cropY,
        selectable: active.selectable,
        evented: active.evented,
        visible: active.visible,
        skewX: active.skewX,
        skewY: active.skewY,
        clipPath: active.clipPath,
      });

      // Copy custom properties
      newImg.set('id' as any, active.get('id' as any));
      newImg.set('name' as any, active.get('name' as any));
      newImg.set('assetId' as any, active.get('assetId' as any));
      newImg.set('provider' as any, active.get('provider' as any));
      newImg.set('providerAssetId' as any, active.get('providerAssetId' as any));
      newImg.set('sourceType' as any, active.get('sourceType' as any));

      // Restore original metadata
      newImg.set('originalUrl' as any, originalUrl);
      newImg.set('originalFileId' as any, active.get('originalFileId' as any));

      // Clear processed flags
      newImg.set('backgroundRemoved' as any, false);
      newImg.set('processedFileId' as any, null);
      newImg.set('processedUrl' as any, null);
      newImg.set('processingType' as any, null);

      // Preserve adjustments, effects and filters across restore
      (newImg as any)._adjustments = (active as any)._adjustments ? { ...(active as any)._adjustments } : undefined;
      (newImg as any)._activeEffect = (active as any)._activeEffect;
      (newImg as any)._activeEffects = (active as any)._activeEffects ? { ...(active as any)._activeEffects } : undefined;
      (newImg as any)._shadowSettings = (active as any)._shadowSettings ? { ...(active as any)._shadowSettings } : undefined;
      newImg.set('shadow', active.shadow);
      (newImg as any)._secondaryShadow = (active as any)._secondaryShadow ? { ...(active as any)._secondaryShadow } : undefined;
      (newImg as any)._secondaryShadows = (active as any)._secondaryShadows ? [...(active as any)._secondaryShadows] : undefined;
      (newImg as any)._blurAmount = (active as any)._blurAmount;
      (newImg as any)._effectSettings = (active as any)._effectSettings ? { ...(active as any)._effectSettings } : undefined;
      (newImg as any)._activeFilterPreset = (active as any)._activeFilterPreset;
      (newImg as any)._filterIntensity = (active as any)._filterIntensity;
      if ((newImg as any)._adjustments || (newImg as any)._activeFilterPreset) {
        this.reapplyCombinedImageFilters(newImg);
      }

      this.canvas.insertAt(prevIndex, newImg);
      newImg.setCoords();

      this.canvas.setActiveObject(newImg);
      this.canvas.requestRenderAll();

      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
      this.scheduleHistorySave();
    } catch (e) {
      console.error('Failed to restore original image', e);
    }
  }

  public async removeBackgroundFromSelectedImage(
    onProgress?: (progress: { stage: string; message: string; progress?: number }) => void
  ): Promise<void> {
    if (!this.canvas) return;

    const active = this.canvas.getActiveObject();
    if (!active || !(active instanceof FabricImage)) {
      throw new Error('Please select an image first.');
    }

    // Reject SVGs
    const src = active.getSrc();
    if (src && src.toLowerCase().includes('.svg')) {
      throw new Error('Background removal is not supported for SVGs.');
    }

    // Preserve original URL if this is the first processing
    const existingOriginalUrl = active.get('originalUrl' as any);
    if (!existingOriginalUrl) {
      active.set('originalUrl' as any, src);
    }

    const activeId = active.get('id' as any);

    // Dynamically import the background removal service
    const { removeImageBackground } = await import('@/services/backgroundRemoval');

    let bgResult: any;
    try {
      bgResult = await removeImageBackground(src, onProgress as any);
    } catch (err: any) {
      throw err;
    }

    // Verify object still exists and is selected
    const currentActive = this.canvas.getActiveObject();
    if (!currentActive || currentActive.get('id' as any) !== activeId) {
      return;
    }

    onProgress?.({ stage: 'complete', message: 'Updating canvas...' });

    const resultUrl = bgResult.fileUrl || bgResult.url;
    const newImg = await FabricImage.fromURL(resultUrl, { crossOrigin: 'anonymous' });

    const displayedWidth = active.getScaledWidth();
    const displayedHeight = active.getScaledHeight();

    const newScaleX = displayedWidth / newImg.width!;
    const newScaleY = displayedHeight / newImg.height!;

    const prevIndex = this.canvas.getObjects().indexOf(active);
    this.canvas.remove(active);

    newImg.set({
      left: active.left,
      top: active.top,
      angle: active.angle,
      flipX: active.flipX,
      flipY: active.flipY,
      opacity: active.opacity,
      originX: active.originX,
      originY: active.originY,
      scaleX: newScaleX,
      scaleY: newScaleY,
      cropX: active.cropX,
      cropY: active.cropY,
      selectable: active.selectable,
      evented: active.evented,
      visible: active.visible,
      skewX: active.skewX,
      skewY: active.skewY,
      clipPath: active.clipPath,
    });

    // Preserve all custom properties
    newImg.set('id' as any, active.get('id' as any));
    newImg.set('name' as any, active.get('name' as any));
    newImg.set('assetId' as any, active.get('assetId' as any));
    newImg.set('provider' as any, active.get('provider' as any));
    newImg.set('providerAssetId' as any, active.get('providerAssetId' as any));
    newImg.set('sourceType' as any, active.get('sourceType' as any));

    // Save metadata
    newImg.set('originalUrl' as any, active.get('originalUrl' as any) || src);
    newImg.set('originalFileId' as any, active.get('originalFileId' as any));

    newImg.set('backgroundRemoved' as any, true);
    newImg.set('processedFileId' as any, bgResult.filePath || bgResult.url);
    newImg.set('processedUrl' as any, resultUrl);
    newImg.set('processingType' as any, 'remove_background');

    // Preserve adjustments, effects and blur across background removal
    (newImg as any)._adjustments = (active as any)._adjustments ? { ...(active as any)._adjustments } : undefined;
    (newImg as any)._activeEffect = (active as any)._activeEffect;
    (newImg as any)._activeEffects = (active as any)._activeEffects ? { ...(active as any)._activeEffects } : undefined;
    (newImg as any)._shadowSettings = (active as any)._shadowSettings ? { ...(active as any)._shadowSettings } : undefined;
    newImg.set('shadow', active.shadow);
    (newImg as any)._secondaryShadow = (active as any)._secondaryShadow ? { ...(active as any)._secondaryShadow } : undefined;
    (newImg as any)._secondaryShadows = (active as any)._secondaryShadows ? [...(active as any)._secondaryShadows] : undefined;
    (newImg as any)._blurAmount = (active as any)._blurAmount;
    (newImg as any)._effectSettings = (active as any)._effectSettings ? { ...(active as any)._effectSettings } : undefined;
    (newImg as any)._activeFilterPreset = (active as any)._activeFilterPreset;
    (newImg as any)._filterIntensity = (active as any)._filterIntensity;
    if ((newImg as any)._adjustments || (newImg as any)._activeFilterPreset) {
      this.reapplyCombinedImageFilters(newImg);
    }

    this.canvas.insertAt(prevIndex, newImg);
    newImg.setCoords();

    this.canvas.setActiveObject(newImg);
    this.canvas.requestRenderAll();

    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
    this.scheduleHistorySave();

    onProgress?.({ stage: 'complete', message: 'Background removed' });
  }

  public applyCropToActiveImage(cropData: {
    cropX: number;
    cropY: number;
    cropWidth: number;
    cropHeight: number;
  }): void {
    this.applyCropToActiveElement(cropData);
  }

  public applyCropToActiveElement(cropData: {
    cropX: number;
    cropY: number;
    cropWidth: number;
    cropHeight: number;
  }): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active || this.isNonInteractiveObject(active)) return;

    if (active instanceof FabricImage) {
      active.set({
        cropX: cropData.cropX,
        cropY: cropData.cropY,
        width: cropData.cropWidth,
        height: cropData.cropHeight,
      });

      active.set('cropX' as any, cropData.cropX);
      active.set('cropY' as any, cropData.cropY);
      active.set('cropWidth' as any, cropData.cropWidth);
      active.set('cropHeight' as any, cropData.cropHeight);
      active.set('isElementCropped' as any, true);

      active.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.saveHistoryState();
      return;
    }

    // For all other elements (Shapes, Polygons, Groups, SVGs, Paths, Text, etc.):
    // Non-destructive rectangular clipPath cropping in local coordinate space
    const baseW = (active.get('naturalWidth' as any) as number) || (active.width || 200);
    const baseH = (active.get('naturalHeight' as any) as number) || (active.height || 200);

    const clipCenterX = -baseW / 2 + cropData.cropX + cropData.cropWidth / 2;
    const clipCenterY = -baseH / 2 + cropData.cropY + cropData.cropHeight / 2;

    const cropClipRect = new Rect({
      left: clipCenterX,
      top: clipCenterY,
      width: cropData.cropWidth,
      height: cropData.cropHeight,
      originX: 'center',
      originY: 'center',
      absolutePositioned: false,
    });

    active.set('clipPath', cropClipRect);
    active.set('isElementCropped' as any, true);
    active.set('cropX' as any, cropData.cropX);
    active.set('cropY' as any, cropData.cropY);
    active.set('cropWidth' as any, cropData.cropWidth);
    active.set('cropHeight' as any, cropData.cropHeight);
    if (!active.get('naturalWidth' as any)) {
      active.set('naturalWidth' as any, baseW);
    }
    if (!active.get('naturalHeight' as any)) {
      active.set('naturalHeight' as any, baseH);
    }

    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
    this.saveHistoryState();
  }

  public resetCropOnActiveImage(): void {
    this.resetCropOnActiveElement();
  }

  public resetCropOnActiveElement(): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;

    if (active instanceof FabricImage) {
      const naturalW = (active.get('naturalWidth' as any) as number) || (active.getOriginalSize().width as number) || 400;
      const naturalH = (active.get('naturalHeight' as any) as number) || (active.getOriginalSize().height as number) || 300;

      active.set({
        cropX: 0,
        cropY: 0,
        width: naturalW,
        height: naturalH,
      });

      active.set('cropX' as any, 0);
      active.set('cropY' as any, 0);
      active.set('cropWidth' as any, naturalW);
      active.set('cropHeight' as any, naturalH);
      active.set('isElementCropped' as any, false);

      active.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.saveHistoryState();
      return;
    }

    const naturalW = (active.get('naturalWidth' as any) as number) || (active.width || 200);
    const naturalH = (active.get('naturalHeight' as any) as number) || (active.height || 200);

    active.set('clipPath', undefined);
    active.set('isElementCropped' as any, false);
    active.set('cropX' as any, 0);
    active.set('cropY' as any, 0);
    active.set('cropWidth' as any, naturalW);
    active.set('cropHeight' as any, naturalH);

    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
    this.saveHistoryState();
  }

  public getActiveObjectPreviewUrl(): string | null {
    if (!this.canvas) return null;
    const active = this.canvas.getActiveObject();
    if (!active) return null;

    if (active instanceof FabricImage) {
      const src = (active.get('originalSrc' as any) as string) || (active.getSrc ? active.getSrc() : null);
      if (src) return src;
    }

    // For other elements: temporarily hide clipPath if cropped to preview uncropped full source
    const existingClip = active.clipPath;
    const isCropped = Boolean(active.get('isElementCropped' as any));
    if (isCropped && existingClip) {
      active.set('clipPath', undefined);
    }

    let url: string | null = null;
    try {
      url = active.toDataURL({
        format: 'png',
        multiplier: 2,
        enableRetinaScaling: false,
      });
    } catch (e) {
      console.warn('Could not generate dataURL for active element:', e);
    }

    if (isCropped && existingClip) {
      active.set('clipPath', existingClip);
      active.setCoords();
      this.canvas.requestRenderAll();
    }

    return url;
  }

  public onCropRequest(cb: (target: FabricObject) => void): () => void {
    this.cropRequestListeners.add(cb);
    return () => this.cropRequestListeners.delete(cb);
  }

  public requestCrop(target?: FabricObject): void {
    if (!this.canvas) return;
    const obj = target || this.canvas.getActiveObject();
    if (!obj || this.isNonInteractiveObject(obj)) return;

    if (this.isPhotoDropFrame(obj) || Boolean(obj.get('isFrame' as any))) {
      void this.enterFrameCropMode(obj);
      return;
    }

    this.cropRequestListeners.forEach((cb) => cb(obj));
  }

  // --- Bi-Directional Synchronized Layers Engine ---

  public getLayersList(): LayerItem[] {
    if (!this.canvas) return [];
    const objects = this.canvas.getObjects().filter((obj) => !obj.get('isGuide' as any));
    const seenIds = new Set<string>();

    // Return reversed so top visual object is index 0 in the UI
    return objects
      .map((obj, index) => {
        this.ensureObjectId(obj);
        let id = obj.get('id' as any) as string;
        // Guarantee every object has an absolute unique ID
        if (!id || seenIds.has(id)) {
          id = `obj_${Date.now()}_${Math.random().toString(36).substring(2, 9)}_${index}`;
          obj.set('id' as any, id);
        }
        seenIds.add(id);

        const isPath = obj instanceof Path || Boolean(obj.get('isBrushPath' as any));
        const rawType = (obj.type || 'object').toLowerCase();
        const isText = this.isTextObject(obj);
        const type = isText ? 'text' : isPath ? 'brush' : rawType;
        const textPreview = isText ? (obj as Textbox).text?.trim() : undefined;

        let thumbnail: string | undefined = undefined;
        if (rawType === 'image' || rawType === 'fabricimage' || obj instanceof FabricImage) {
          thumbnail =
            (obj as any).getSrc?.() ||
            (obj as any)._element?.src ||
            (obj as any).src ||
            (obj as any).get?.('originalUrl') ||
            (obj as any).get?.('imageUrl') ||
            (obj as any).get?.('url');
        } else if (rawType === 'group' || obj instanceof Group) {
          const childObjects = (obj as any)._objects || (obj as any).getObjects?.() || [];
          const imgChild = childObjects.find(
            (c: any) =>
              (c.type || '').toLowerCase() === 'image' ||
              (c.type || '').toLowerCase() === 'fabricimage' ||
              c instanceof FabricImage
          );
          if (imgChild) {
            thumbnail =
              imgChild.getSrc?.() ||
              imgChild._element?.src ||
              imgChild.src ||
              imgChild.get?.('src');
          }
          if (!thumbnail) {
            thumbnail =
              (obj as any).get?.('imageUrl') ||
              (obj as any).get?.('frameImageUrl') ||
              (obj as any).get?.('overlayUrl') ||
              (obj as any).get?.('maskUrl') ||
              (obj as any).get?.('thumbnailUrl');
          }
        }

        const isCustomNamed = Boolean(obj.get('isCustomNamed' as any));
        const customName = (obj.get('customName' as any) as string) || '';
        const savedName = (obj.get('name' as any) as string) || '';
        const name = isCustomNamed && customName ? customName : (savedName || `${type.charAt(0).toUpperCase() + type.slice(1)}`);

        const shapeType = (obj.get('shapeType' as any) as string) || (obj as any).shapeType || rawType;
        const fill = typeof obj.fill === 'string' ? obj.fill : undefined;
        const stroke = typeof obj.stroke === 'string' ? obj.stroke : undefined;

        return {
          id,
          name,
          type,
          isLocked: obj.get('isLocked' as any) === true,
          isVisible: obj.visible !== false,
          zIndex: index,
          textPreview,
          thumbnail,
          opacity: typeof obj.opacity === 'number' ? obj.opacity : 1,
          fill,
          stroke,
          shapeType,
          isCustomNamed,
        };
      })
      .reverse();
  }

  public selectObjectById(id: string): void {
    if (!this.canvas) return;
    const obj = this.canvas.getObjects().find((o) => o.get('id' as any) === id);
    if (obj && obj.visible && !obj.get('isGuide' as any)) {
      this.isSelectingFromLayers = true;
      try {
        this.restoreObjectInteractivity(obj);
        this.canvas.setActiveObject(obj);
        this.canvas.requestRenderAll();
        this.notifySelection();
        this.notifyLayers();
      } finally {
        this.isSelectingFromLayers = false;
      }
    }
  }

  public setObjectVisibility(id: string, isVisible: boolean): void {
    if (!this.canvas) return;
    const obj = this.canvas.getObjects().find((o) => o.get('id' as any) === id);
    if (obj) {
      obj.set('visible', isVisible);
      if (!isVisible && this.canvas.getActiveObject() === obj) {
        this.canvas.discardActiveObject();
      }
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
    }
  }

  public setObjectLocked(id: string, isLocked: boolean): void {
    if (!this.canvas) return;
    const obj = this.canvas.getObjects().find((o) => o.get('id' as any) === id);
    if (obj) {
      obj.set('isLocked' as any, isLocked);
      obj.set({
        lockMovementX: isLocked,
        lockMovementY: isLocked,
        lockRotation: isLocked,
        lockScalingX: isLocked,
        lockScalingY: isLocked,
        hasControls: !isLocked,
        hoverCursor: isLocked ? 'default' : 'move',
        moveCursor: isLocked ? 'default' : 'move',
        selectable: true,
        evented: true,
      });
      obj.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
    }
  }

  public renameObject(id: string, newName: string): void {
    if (!this.canvas) return;
    const obj = this.canvas.getObjects().find((o) => o.get('id' as any) === id);
    if (obj) {
      const trimmed = newName.trim();
      obj.set('name' as any, trimmed || 'Layer');
      obj.set('customName' as any, trimmed);
      obj.set('isCustomNamed' as any, Boolean(trimmed));
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
      this.saveHistoryState();
    }
  }

  public deleteObjectById(id: string): void {
    if (!this.canvas) return;
    const obj = this.canvas.getObjects().find((o) => o.get('id' as any) === id);
    if (obj) {
      if (this.canvas.getActiveObject() === obj) {
        this.canvas.discardActiveObject();
      }
      this.canvas.remove(obj);
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
    }
  }

  public duplicateObjectById(id: string): void {
    if (!this.canvas) return;
    const obj = this.canvas.getObjects().find((o) => o.get('id' as any) === id);
    if (obj) {
      this.cloneCanvasObject(obj).then((cloned: FabricObject) => {
        if (!this.canvas) return;
        this.ensureObjectId(cloned, `${obj.get('name' as any) || 'Object'} (Copy)`, true);

        cloned.set({
          left: (cloned.left || 0) + 20,
          top: (cloned.top || 0) + 20,
          evented: true,
          selectable: true,
        });
        applyCanvaControlsToObject(cloned);
        this.restoreObjectInteractivity(cloned);
        this.canvas.add(cloned);
        this.canvas.setActiveObject(cloned);
        this.syncVisualEffectsGeometry(cloned);
        this.canvas.requestRenderAll();
        this.notifyChange();
        this.notifySelection();
        this.notifyLayers();
        this.saveHistoryState();
      });
    }
  }

  public reorderLayer(id: string, direction: 'up' | 'down' | 'top' | 'bottom'): void {
    if (!this.canvas) return;
    const obj = this.canvas.getObjects().find((o) => o.get('id' as any) === id);
    if (!obj) return;

    if (direction === 'up') {
      this.canvas.bringObjectForward(obj);
    } else if (direction === 'down') {
      this.canvas.sendObjectBackwards(obj);
    } else if (direction === 'top') {
      this.canvas.bringObjectToFront(obj);
    } else if (direction === 'bottom') {
      this.canvas.sendObjectToBack(obj);
    }

    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifyLayers();
    this.saveHistoryState();
  }

  public moveLayer(id: string, toUiIndex: number): void {
    if (!this.canvas) return;
    const objects = this.canvas.getObjects().filter((obj) => !obj.get('isGuide' as any));
    const obj = objects.find((o) => o.get('id' as any) === id);
    if (!obj) return;

    const total = objects.length;
    const clampedUiIndex = Math.max(0, Math.min(total - 1, toUiIndex));
    // In UI, index 0 is top layer (highest visual index in Fabric)
    const targetFabricIndex = (total - 1) - clampedUiIndex;

    if (typeof (this.canvas as any).moveObjectTo === 'function') {
      (this.canvas as any).moveObjectTo(obj, targetFabricIndex);
    } else {
      const currentFabricIndex = this.canvas.getObjects().indexOf(obj);
      const diff = targetFabricIndex - currentFabricIndex;
      if (diff > 0) {
        for (let i = 0; i < diff; i++) {
          this.canvas.bringObjectForward(obj);
        }
      } else if (diff < 0) {
        for (let i = 0; i < Math.abs(diff); i++) {
          this.canvas.sendObjectBackwards(obj);
        }
      }
    }

    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifyLayers();
    this.saveHistoryState();
  }

  public setObjectOpacity(id: string, opacity: number): void {
    if (!this.canvas) return;
    const obj = this.canvas.getObjects().find((o) => o.get('id' as any) === id);
    if (obj) {
      obj.set('opacity', Math.max(0, Math.min(1, opacity)));
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
    }
  }

  // --- Object & Typography Modification ---

  /** Returns the first real leaf object for displaying a group's current style. */
  private getFirstGroupLeaf(root: FabricObject): FabricObject | null {
    if (root.get('isPhotoShapeGroup' as any) && root instanceof Group) {
      const outline = root
        .getObjects()
        .find((object) => object.get('frameRole' as any) === 'shape-outline');
      if (outline) {
        return this.getFirstGroupLeaf(outline);
      }
    }

    const stack: FabricObject[] = [root];

    while (stack.length > 0) {
      const current = stack.shift();
      if (!current) continue;

      if (current instanceof Group || current instanceof ActiveSelection) {
        stack.unshift(...current.getObjects());
        continue;
      }

      if (!this.isNonInteractiveObject(current)) return current;
    }

    return null;
  }

  /**
   * Applies visual properties to the leaf objects of nested Groups and active
   * multi-selections. Fabric Group wrappers do not repaint child fill/stroke.
   * This method deliberately performs only one final canvas render.
   */
  private applyPropertyToGroupChildren(
    root: FabricObject,
    prop: keyof SelectedObjectState,
    value: SelectedObjectState[keyof SelectedObjectState]
  ): void {
    const shapeBorderProperties = new Set<keyof SelectedObjectState>([
      'stroke',
      'strokeWidth',
      'strokePosition',
      'baseStrokeWidth',
      'strokeDashArray',
      'strokeLineCap',
      'strokeLineJoin',
    ]);

    // For photo frames and custom frames, border controls style the shape outline
    // along the frame's silhouette (not the photo rectangle).
    const isFrameGroup =
      root instanceof Group &&
      (Boolean(root.get('isFrame' as any)) ||
        Boolean(root.get('isPhotoShapeGroup' as any)) ||
        Boolean(root.get('isCustomFrame' as any)));

    if (isFrameGroup && shapeBorderProperties.has(prop)) {
      let outline: FabricObject | null | undefined = root
        .getObjects()
        .find((object) => object.get('frameRole' as any) === 'shape-outline');

      if (!outline) {
        outline = this.ensureFrameGroupShapeOutline(root);
      }

      if (outline) {
        this.applyShapeOutlineProperty(outline, prop, value);
      }
      root.set(prop as any, value as any);
      root.set('dirty', true);
      return;
    }

    const stack: FabricObject[] =
      root instanceof Group || root instanceof ActiveSelection
        ? [...root.getObjects()]
        : [root];

    while (stack.length > 0) {
      const obj = stack.pop();
      if (!obj || this.isNonInteractiveObject(obj)) continue;

      if (obj instanceof Group || obj instanceof ActiveSelection) {
        stack.push(...obj.getObjects());
        obj.set('dirty', true);
        continue;
      }

      const isImage = obj instanceof FabricImage || obj.type === 'image';
      const isText = this.isTextObject(obj);

      if (prop === 'fill') {
        if (!isImage) {
          if (typeof value === 'object' && value !== null && 'stops' in value) {
            const config = value as DesignerGradientValue;
            const safeStops = config.stops
              .filter((s) => typeof s.color === 'string')
              .map((s) => ({
                offset: Math.max(0, Math.min(1, Number(s.offset) || 0)),
                color: s.color,
              }))
              .sort((a, b) => a.offset - b.offset);

            if (safeStops.length >= 2) {
              const width = Math.max(obj.width || 1, 1);
              const height = Math.max(obj.height || 1, 1);
              const centerX = width / 2;
              const centerY = height / 2;
              const angleRadians = ((Number(config.angle) || 0) - 90) * Math.PI / 180;
              const radius = Math.sqrt(width * width + height * height) / 2;

              const gradient = config.type === 'radial'
                ? new Gradient({
                  type: 'radial',
                  gradientUnits: 'pixels',
                  coords: {
                    x1: centerX,
                    y1: centerY,
                    r1: 0,
                    x2: centerX,
                    y2: centerY,
                    r2: radius,
                  },
                  colorStops: safeStops,
                })
                : new Gradient({
                  type: 'linear',
                  gradientUnits: 'pixels',
                  coords: {
                    x1: centerX - Math.cos(angleRadians) * radius,
                    y1: centerY - Math.sin(angleRadians) * radius,
                    x2: centerX + Math.cos(angleRadians) * radius,
                    y2: centerY + Math.sin(angleRadians) * radius,
                  },
                  colorStops: safeStops,
                });

              obj.set({ fill: gradient, dirty: true });
              obj.setCoords();
            }
          } else {
            obj.set({ fill: value as string, dirty: true });
          }
        }
      } else if (prop === 'stroke') {
        const nextStroke = value as string;
        obj.set({
          stroke: nextStroke,
          strokeUniform: true,
          // Text outline is rendered BEHIND the fill. Combined with a doubled
          // native Fabric stroke width this makes the requested width visible
          // only outside the glyph, Canva-style, without clipping glyph holes.
          paintFirst: isText ? 'stroke' : 'fill',
          dirty: true,
        });
        syncObjectCornerGeometry(obj);
        syncVisualEffectsGeometry(obj);
      } else if (prop === 'strokeWidth') {
        const baseW = Math.max(0, Number(value) || 0);
        obj.set('baseStrokeWidth' as any, baseW);

        const strokeUpdates: any = {
          // Fabric centers a text stroke on the glyph edge. Draw twice the UI
          // width behind the fill so the inner half is covered by the fill and
          // exactly `baseW` remains visible outside.
          strokeWidth: isText && baseW > 0 ? baseW * 2 : baseW,
          strokeUniform: true,
          paintFirst: isText ? 'stroke' : 'fill',
          dirty: true,
        };

        if (
          baseW > 0 &&
          (!obj.stroke || obj.stroke === 'transparent' || obj.stroke === 'none')
        ) {
          strokeUpdates.stroke = '#000000';
        }

        if (isText) {
          obj.set('strokePosition' as any, 'outside');
        }

        obj.set(strokeUpdates);
        syncObjectCornerGeometry(obj);
        syncVisualEffectsGeometry(obj);
      } else if (prop === 'strokePosition') {
        const pos = value === 'outside' ? 'outside' : 'inside';

        // Text always uses the safe vector outside-stroke technique:
        // native glyph stroke behind fill, no ctx.clip() hacks.
        const effectivePos = isText ? 'outside' : pos;
        obj.set('strokePosition' as any, effectivePos);

        const storedBase = obj.get('baseStrokeWidth' as any);
        const baseW =
          typeof storedBase === 'number'
            ? storedBase
            : isText
              ? (obj.strokeWidth || 0) / 2
              : (obj.strokeWidth || 0);

        obj.set('baseStrokeWidth' as any, baseW);
        obj.set({
          strokeWidth: isText && baseW > 0 ? baseW * 2 : baseW,
          strokeUniform: true,
          paintFirst: isText ? 'stroke' : 'fill',
          dirty: true,
        });
        syncObjectCornerGeometry(obj);
        syncVisualEffectsGeometry(obj);
      } else if (prop === 'strokeDashArray') {
        obj.set('strokeDashArray', value ? (value as number[]) : null);
      } else if (prop === 'strokeLineCap') {
        obj.set('strokeLineCap', value as 'round' | 'square' | 'butt');
      } else if (prop === 'strokeLineJoin') {
        obj.set('strokeLineJoin', value as 'round' | 'bevel' | 'miter');
      } else if (prop === 'rx' || prop === 'ry' || (prop as string) === 'cornerRadius') {
        const requestedRadius = Math.max(0, Number(value) || 0);
        applyCornerRadiusToObject(obj, requestedRadius, this.canvas);
      } else if (isText && prop === 'fontFamily') {
        (obj as Textbox | IText).set('fontFamily', String(value));
      } else if (isText && prop === 'fontSize') {
        const textObject = obj as Textbox | IText;
        const nextFontSize = Math.max(1, Number(value) || 1);
        textObject.set({ fontSize: nextFontSize, dirty: true });
        textObject.set(
          'fontSizePt' as any,
          (nextFontSize * 72) /
          Math.max(72, Number(this.dimensions.dpi) || 96)
        );
        const hasActiveCurve =
          this.isCurveTextObject(textObject) &&
          Boolean((textObject as any).path) &&
          Math.abs(Number(textObject.get('curve' as any) ?? 0)) > 0.001;

        if (hasActiveCurve) {
          textObject.set('curveBaseFontSize' as any, nextFontSize);
          const curveVal = Number(textObject.get('curve' as any) ?? 0);
          this.applyTextCurve(curveVal);
        }
      } else if (isText && prop === 'fontWeight') {
        (obj as Textbox | IText).set('fontWeight', value as string | number);
      } else if (isText && prop === 'fontStyle') {
        (obj as Textbox | IText).set('fontStyle', String(value));
      } else if (isText && prop === 'underline') {
        (obj as Textbox | IText).set('underline', Boolean(value));
      } else if (isText && prop === 'linethrough') {
        (obj as Textbox | IText).set('linethrough', Boolean(value));
      } else if (isText && prop === 'textAlign') {
        (obj as Textbox | IText).set(
          'textAlign',
          value as 'left' | 'center' | 'right' | 'justify'
        );
      } else if (isText && prop === 'charSpacing') {
        this.applyCharSpacingToText(obj as Textbox | IText, Number(value));
        obj.set('dirty', true);
        obj.setCoords();
        this.notifyChange();
        this.notifySelection();
        return;
      } else if (isText && prop === 'lineHeight') {
        (obj as Textbox | IText).set('lineHeight', Number(value));
      }

      if (isText) {
        const textObj = obj as Textbox | IText;
        const prevWidth = textObj.width;
        textObj.set('dirty', true);
        textObj.initDimensions?.();
        if (textObj instanceof Textbox && prevWidth) {
          textObj.set('width', prevWidth);
          textObj.initDimensions?.();
        }
      }

      obj.set('dirty', true);
      obj.setCoords();
    }
  }

  private ensureFrameGroupShapeOutline(root: Group): FabricObject | null {
    let outline = root
      .getObjects()
      .find((object) => object.get('frameRole' as any) === 'shape-outline');
    if (outline) return outline;

    const photo = (root.getObjects().find(
      (o) => o.get('frameRole' as any) === 'photo' || o instanceof FabricImage
    ) || root.getObjects()[0]) as FabricImage | undefined;

    const frameW = root.width || photo?.width || 200;
    const frameH = root.height || photo?.height || 200;

    const shapeType = (root.get('frameShape' as any) || (photo as any)?.get?.('frameShape' as any) || root.get('shapeType' as any)) as string | undefined;

    if (shapeType && typeof shapeType === 'string' && shapeType !== 'custom-svg' && FRAME_PRESETS.some((p) => p.shape === shapeType)) {
      outline = createFrameClipPath(shapeType as FrameShapeType, frameW, frameH);
    }

    if (!outline && photo && photo.clipPath) {
      const srcClip = photo.clipPath;
      const scaleX = (srcClip.scaleX || 1) * (photo.scaleX || 1);
      const scaleY = (srcClip.scaleY || 1) * (photo.scaleY || 1);

      if (srcClip instanceof Path) {
        outline = new Path((srcClip as any).path, {
          originX: 'center',
          originY: 'center',
          scaleX,
          scaleY,
          fill: 'transparent',
        });
      } else if (srcClip instanceof Polygon) {
        outline = new Polygon([...((srcClip as any).points || [])], {
          originX: 'center',
          originY: 'center',
          scaleX,
          scaleY,
          fill: 'transparent',
        });
      } else if (srcClip instanceof Circle) {
        outline = new Circle({
          radius: (srcClip as any).radius,
          originX: 'center',
          originY: 'center',
          scaleX,
          scaleY,
          fill: 'transparent',
        });
      } else if (srcClip instanceof Rect) {
        outline = new Rect({
          width: srcClip.width,
          height: srcClip.height,
          rx: (srcClip as any).rx || 0,
          ry: (srcClip as any).ry || 0,
          originX: 'center',
          originY: 'center',
          scaleX,
          scaleY,
          fill: 'transparent',
        });
      } else if (srcClip instanceof Group) {
        const clonedChildren = (srcClip as any).getObjects().map((c: any) => {
          if (c instanceof Path) {
            return new Path(c.path, {
              originX: c.originX,
              originY: c.originY,
              left: c.left,
              top: c.top,
              scaleX: c.scaleX,
              scaleY: c.scaleY,
              fill: 'transparent',
            });
          }
          return null;
        }).filter(Boolean);
        if (clonedChildren.length > 0) {
          outline = new Group(clonedChildren, {
            originX: 'center',
            originY: 'center',
            scaleX,
            scaleY,
            fill: 'transparent',
          });
        }
      }
    }

    if (outline) {
      outline.set({
        originX: 'center',
        originY: 'center',
        left: 0,
        top: 0,
        selectable: false,
        evented: false,
        objectCaching: false,
        fill: 'transparent',
        stroke: 'transparent',
        strokeWidth: 0,
        strokeDashArray: null,
      });
      outline.setPositionByOrigin(new Point(0, 0), 'center', 'center');
      outline.set('frameRole' as any, 'shape-outline');
      root.add(outline);
      root.set('dirty', true);
      return outline;
    }

    return null;
  }

  private applyShapeOutlineProperty(
    root: FabricObject,
    prop: keyof SelectedObjectState,
    value: SelectedObjectState[keyof SelectedObjectState]
  ): void {
    const stack: FabricObject[] =
      root instanceof Group ? [...root.getObjects()] : [root];

    while (stack.length > 0) {
      const object = stack.pop();
      if (!object) continue;

      if (object instanceof Group) {
        stack.push(...object.getObjects());
        object.set('dirty', true);
        continue;
      }

      object.set({
        fill: 'transparent',
        strokeUniform: true,
        visible: true,
      });

      if (prop === 'stroke') {
        const nextStroke = String(value || 'transparent');
        object.set('stroke', nextStroke);
      } else if (prop === 'strokeWidth' || prop === 'baseStrokeWidth') {
        const baseW = Math.max(0, Number(value) || 0);
        object.set('baseStrokeWidth' as any, baseW);
        object.set('strokeWidth', baseW);
        if (baseW > 0 && (!object.stroke || object.stroke === 'transparent' || object.stroke === 'none')) {
          object.set('stroke', '#000000');
        }
      } else if (prop === 'strokePosition') {
        object.set('strokePosition' as any, value as any);
      } else if (prop === 'strokeDashArray') {
        object.set('strokeDashArray', value ? (value as number[]) : null);
      } else if (prop === 'strokeLineCap') {
        object.set('strokeLineCap', value as 'round' | 'square' | 'butt');
      } else if (prop === 'strokeLineJoin') {
        object.set('strokeLineJoin', value as 'round' | 'bevel' | 'miter');
      }

      object.set('dirty', true);
      object.setCoords();
      syncObjectCornerGeometry(object);
      syncVisualEffectsGeometry(object);
    }

    root.set('dirty', true);
    root.setCoords();
    syncVisualEffectsGeometry(root);
  }

  /**
   * Applies a real Fabric gradient to the selected vector shape. Each SVG leaf
   * gets coordinates based on its own local bounds, so grouped/multi-path SVGs
   * render sharply and the gradient survives Fabric JSON and vector export.
   */
  public setSelectedGradient(
    config: {
      type: 'linear' | 'radial';
      angle: number;
      stops: Array<{ offset: number; color: string }>;
    },
    isLivePreview: boolean = false,
    target: 'fill' | 'stroke' = 'fill'
  ): void {
    if (target === 'stroke') {
      this.setSelectedStrokeGradient(config, isLivePreview);
      return;
    }
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;
    // Do not apply gradients to normal raster image pixels or frames filled with photos
    if (active instanceof FabricImage || active.type === 'image') return;
    const isPhotoFrame = Boolean(active.get('isPhotoShapeGroup' as any)) && !Boolean(active.get('isCanvaPlaceholder' as any));
    if (isPhotoFrame) return;

    const safeStops = config.stops
      .filter((stop) => typeof stop.color === 'string')
      .map((stop) => ({
        offset: Math.max(0, Math.min(1, Number(stop.offset) || 0)),
        color: stop.color,
      }))
      .sort((a, b) => a.offset - b.offset);

    if (safeStops.length < 2) return;

    const applyGradient = (object: FabricObject): void => {
      if (object instanceof Group || object instanceof ActiveSelection) {
        object.getObjects().forEach(applyGradient);
        object.set('dirty', true);
        return;
      }

      // Raster photos inside photo-shape groups must remain unchanged.
      if (object instanceof FabricImage || object.type === 'image') return;
      if (object.get('frameRole' as any) === 'shape-outline') return;

      const width = Math.max(object.width || 1, 1);
      const height = Math.max(object.height || 1, 1);
      const centerX = width / 2;
      const centerY = height / 2;
      const angleRadians = ((Number(config.angle) || 0) - 90) * Math.PI / 180;
      const radius = Math.sqrt(width * width + height * height) / 2;

      const gradient = config.type === 'radial'
        ? new Gradient({
          type: 'radial',
          gradientUnits: 'pixels',
          coords: {
            x1: centerX,
            y1: centerY,
            r1: 0,
            x2: centerX,
            y2: centerY,
            r2: radius,
          },
          colorStops: safeStops,
        })
        : new Gradient({
          type: 'linear',
          gradientUnits: 'pixels',
          coords: {
            x1: centerX - Math.cos(angleRadians) * radius,
            y1: centerY - Math.sin(angleRadians) * radius,
            x2: centerX + Math.cos(angleRadians) * radius,
            y2: centerY + Math.sin(angleRadians) * radius,
          },
          colorStops: safeStops,
        });

      object.set({ fill: gradient, dirty: true });
      object.setCoords();
    };

    applyGradient(active);
    active.set('dirty', true);
    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    if (!isLivePreview) {
      this.notifyLayers();
      this.saveHistoryState();
    }
  }

  /**
   * Applies gradient exclusively to the selected element's border (stroke).
   * Ensures the element's body (fill) color remains completely untouched.
   */
  public setSelectedStrokeGradient(
    config: {
      type: 'linear' | 'radial';
      angle: number;
      stops: Array<{ offset: number; color: string }>;
    },
    isLivePreview: boolean = false
  ): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;
    if (active instanceof FabricImage || active.type === 'image') return;
    const isPhotoFrame = Boolean(active.get('isPhotoShapeGroup' as any)) && !Boolean(active.get('isCanvaPlaceholder' as any));
    if (isPhotoFrame) return;

    const safeStops = config.stops
      .filter((stop) => typeof stop.color === 'string')
      .map((stop) => ({
        offset: Math.max(0, Math.min(1, Number(stop.offset) || 0)),
        color: stop.color,
      }))
      .sort((a, b) => a.offset - b.offset);

    if (safeStops.length < 2) return;

    const applyStrokeGradient = (object: FabricObject): void => {
      if (object instanceof Group || object instanceof ActiveSelection) {
        object.getObjects().forEach(applyStrokeGradient);
        object.set('dirty', true);
        return;
      }

      if (object instanceof FabricImage || object.type === 'image') return;
      if (object.get('frameRole' as any) === 'photo') return;

      const width = Math.max(object.width || 1, 1);
      const height = Math.max(object.height || 1, 1);
      const centerX = width / 2;
      const centerY = height / 2;
      const angleRadians = ((Number(config.angle) || 0) - 90) * Math.PI / 180;
      const radius = Math.sqrt(width * width + height * height) / 2;

      const gradient = config.type === 'radial'
        ? new Gradient({
          type: 'radial',
          gradientUnits: 'pixels',
          coords: {
            x1: centerX,
            y1: centerY,
            r1: 0,
            x2: centerX,
            y2: centerY,
            r2: radius,
          },
          colorStops: safeStops,
        })
        : new Gradient({
          type: 'linear',
          gradientUnits: 'pixels',
          coords: {
            x1: centerX - Math.cos(angleRadians) * radius,
            y1: centerY - Math.sin(angleRadians) * radius,
            x2: centerX + Math.cos(angleRadians) * radius,
            y2: centerY + Math.sin(angleRadians) * radius,
          },
          colorStops: safeStops,
        });

      // Enable user stroke and ensure at least 2px width if currently none
      object.set('_userStrokeEnabled' as any, true);
      const currentStrokeWidth = Number(object.strokeWidth || 0);
      const baseW = Number(object.get('baseStrokeWidth' as any) || currentStrokeWidth);
      const newStrokeWidth = baseW > 0 ? baseW : (currentStrokeWidth > 0 ? currentStrokeWidth : 2);

      const isText = object instanceof Textbox || object.type === 'textbox' || object.type === 'i-text' || object.type === 'text';

      if (isText) {
        object.set({
          stroke: gradient,
          strokeWidth: newStrokeWidth * 2,
          strokeUniform: true,
          paintFirst: 'stroke',
          strokeLineJoin: 'round',
          strokeLineCap: 'round',
          dirty: true,
        });
        object.set('baseStrokeWidth' as any, newStrokeWidth);
        object.set('strokePosition' as any, 'outside');
      } else {
        object.set({
          stroke: gradient,
          strokeWidth: newStrokeWidth,
          strokeUniform: true,
          strokePosition: 'inside',
          paintFirst: 'fill',
          dirty: true,
        });
        object.set('baseStrokeWidth' as any, newStrokeWidth);
      }

      object.setCoords();
      syncObjectCornerGeometry(object);
      syncVisualEffectsGeometry(object);
    };

    applyStrokeGradient(active);
    active.set('dirty', true);
    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    if (!isLivePreview) {
      this.notifyLayers();
      this.saveHistoryState();
    }
  }

  /**
   * Applies letter spacing (charSpacing) to text while preserving its exact
   * visual position (center, left, right, top) and preventing single-line sentences
   * from wrapping to a second line.
   */
  private applyCharSpacingToText(
    textObj: Textbox | IText,
    charSpacingValue: number
  ): void {
    if (!textObj || typeof textObj.set !== 'function') return;

    // 1. Determine alignment anchor so text never jumps or shifts position
    const textAlign = String(textObj.textAlign || 'left').toLowerCase();
    const anchorX: 'left' | 'center' | 'right' =
      textAlign === 'center'
        ? 'center'
        : textAlign === 'right'
          ? 'right'
          : 'left';
    const anchorY: 'top' | 'center' | 'bottom' = 'top';

    // Capture the anchor point in canvas coordinates BEFORE any width or spacing changes
    let anchorPoint: Point | null = null;
    try {
      if (typeof textObj.getPointByOrigin === 'function') {
        anchorPoint = textObj.getPointByOrigin(anchorX, anchorY);
      }
    } catch {
      anchorPoint = null;
    }

    // 2. Check if text is currently open in one line (single-line sentence)
    const rawText = String(textObj.text || '');
    const hardLines = rawText.split(/\r?\n/).length;
    const currentWrappedLines = (textObj as any)._textLines?.length || hardLines;
    const isSingleLine = hardLines <= 1 && currentWrappedLines <= 1;

    // Retain original base width before letter-spacing expansion so it can shrink back cleanly
    const baseWidth =
      Number((textObj as any)._singleLineOriginalWidth) ||
      Number(textObj.width) ||
      0;
    if ((textObj as any)._singleLineOriginalWidth === undefined && baseWidth > 0) {
      (textObj as any)._singleLineOriginalWidth = baseWidth;
    }

    // 3. Set the new charSpacing value
    textObj.set('charSpacing', Number(charSpacingValue));

    // Handle curved text
    const hasActiveCurve =
      this.isCurveTextObject(textObj) &&
      Boolean((textObj as any).path) &&
      Math.abs(Number(textObj.get('curve' as any) ?? 0)) > 0.001;

    if (hasActiveCurve) {
      const curveVal = Number(textObj.get('curve' as any) ?? 0);
      this.applyTextCurve(curveVal);
    } else if (textObj instanceof Textbox) {
      if (isSingleLine) {
        // Expand the textbox width to fit the single-line sentence without wrapping to a second line.
        // Temporarily widen wrapping boundary to calculate natural unwrapped line width.
        textObj.set('width', 100000);
        textObj.set('dirty', true);
        textObj.initDimensions?.();

        const naturalWidth = Math.ceil(
          typeof (textObj as any).calcTextWidth === 'function'
            ? (textObj as any).calcTextWidth()
            : textObj.width || 0
        );

        // Add 8px safety buffer so subpixel anti-aliasing never causes a wrap
        const neededWidth = Math.max(naturalWidth + 8, 24);
        const originalWidth = Number((textObj as any)._singleLineOriginalWidth) || 0;
        const targetWidth = Math.max(originalWidth, neededWidth);

        textObj.set('width', targetWidth);
        textObj.initDimensions?.();
      } else {
        // Multi-line text: preserve previous container width
        const prevWidth = textObj.width;
        textObj.set('dirty', true);
        textObj.initDimensions?.();
        if (prevWidth) {
          textObj.set('width', prevWidth);
          textObj.initDimensions?.();
        }
      }
    } else {
      textObj.set('dirty', true);
      textObj.initDimensions?.();
    }

    // 4. Restore the exact visual position using the anchor point
    if (anchorPoint && typeof textObj.setPositionByOrigin === 'function') {
      try {
        textObj.setPositionByOrigin(anchorPoint, anchorX, anchorY);
      } catch (err) {
        console.warn('Failed to setPositionByOrigin on charSpacing update:', err);
      }
    }

    textObj.set('dirty', true);
    textObj.setCoords();
  }

  public updateSelectedProperty<K extends keyof SelectedObjectState>(
    prop: K,
    value: SelectedObjectState[K]
  ): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;

    // Fabric's ActiveSelection is only a temporary transform wrapper; its own
    // opacity is not composited when rendering the selected child objects.
    // Apply transparency to each selected item so the toolbar slider has a
    // visible effect. Real Groups keep native wrapper opacity below.
    if (active instanceof ActiveSelection && prop === 'opacity') {
      const opacity = Math.max(0, Math.min(1, Number(value) || 0));
      active.getObjects().forEach((object) => {
        object.set({ opacity, dirty: true });
        object.setCoords();
      });
      active.set('dirty', true);
      active.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
      return;
    }

    const isText = this.isTextObject(active);
    const isImage = active instanceof FabricImage || active.type === 'image';

    const isGroupedSelection = active instanceof Group || active instanceof ActiveSelection;

    // Track the user-editable border separately from SVG artwork's own internal
    // strokes. New Elements/Shapes start with Border = None.
    if (prop === 'strokeWidth' || prop === 'baseStrokeWidth') {
      active.set('_userStrokeEnabled' as any, Number(value) > 0);
    } else if (prop === 'stroke') {
      const strokeValue = String(value ?? '').toLowerCase();
      if (strokeValue === 'transparent' || strokeValue === 'none' || strokeValue === '') {
        active.set('_userStrokeEnabled' as any, false);
      }
    }

    if (isGroupedSelection && GROUP_RECURSIVE_PROPERTIES.has(prop)) {
      this.applyPropertyToGroupChildren(
        active,
        prop,
        value as SelectedObjectState[keyof SelectedObjectState]
      );

      // Font changes on grouped text need the same post-load refresh as a
      // standalone text object. Otherwise Fabric keeps its cached fallback
      // glyphs on the artwork even after the selected font has loaded.
      if (prop === 'fontFamily') {
        const requestedFamily = String(value);
        const cleanTarget = requestedFamily
          .replace(/[\"']/g, '')
          .split(',')[0]
          .trim()
          .toLowerCase();
        const fontItem = POPULAR_FONTS.find((font) =>
          font.name.toLowerCase() === cleanTarget ||
          font.family.replace(/[\"']/g, '').split(',')[0].trim().toLowerCase() === cleanTarget ||
          font.id === cleanTarget
        );

        if (fontItem) {
          void loadFont(fontItem).then(() => {
            if (!this.canvas || this.canvas.getActiveObject() !== active) return;

            this.applyPropertyToGroupChildren(active, 'fontFamily', fontItem.family);
            const refreshText = (object: FabricObject) => {
              if (object instanceof Group || object instanceof ActiveSelection) {
                object.getObjects().forEach(refreshText);
                object.set('dirty', true);
                return;
              }
              if (!this.isTextObject(object)) return;

              const textObject = object as Textbox | IText;
              const previousWidth = textObject.width;
              textObject.set({ fontFamily: fontItem.family, dirty: true });
              textObject.initDimensions?.();
              if (textObject instanceof Textbox && previousWidth) {
                textObject.set('width', previousWidth);
                textObject.initDimensions?.();
              }
              textObject.setCoords();
            };

            refreshText(active);
            active.set('dirty', true);
            active.setCoords();
            this.canvas.requestRenderAll();
            this.notifyChange();
            this.notifySelection();
          });
        }
      }

      // Summary properties keep toolbar controls synchronized with the group.
      active.set(prop as any, value as any);
      if (prop === 'rx' || prop === 'ry' || (prop as string) === 'cornerRadius') {
        active.set({ rx: Number(value) || 0, ry: Number(value) || 0, cornerRadius: Number(value) || 0 } as any);
      }

      active.set('dirty', true);
      active.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
      return;
    }

    if (prop === 'left') {
      const bleedPx = Math.max(0, Number(this.dimensions.bleedPx) || 0);
      const targetCanvasLeft = (Number(value) || 0) + bleedPx;
      active.setCoords();
      const bound = active.getBoundingRect();
      const deltaX = targetCanvasLeft - bound.left;
      active.set('left', (active.left ?? 0) + deltaX);
      active.setCoords();
    } else if (prop === 'top') {
      const bleedPx = Math.max(0, Number(this.dimensions.bleedPx) || 0);
      const targetCanvasTop = (Number(value) || 0) + bleedPx;
      active.setCoords();
      const bound = active.getBoundingRect();
      const deltaY = targetCanvasTop - bound.top;
      active.set('top', (active.top ?? 0) + deltaY);
      active.setCoords();
    } else if (prop === 'width') {
      const w = Math.max(Number(value), 1);
      if (this.isTextObject(active) && active.type === 'textbox') {
        active.set('width', w);
      } else if (active.type === 'rect') {
        active.set({ width: w, scaleX: 1 });
      } else {
        active.scaleToWidth(w);
      }
      this.syncVisualEffectsGeometry(active);
      active.setCoords();
    } else if (prop === 'height') {
      const h = Math.max(Number(value), 1);
      if (active.type === 'rect') {
        active.set({ height: h, scaleY: 1 });
      } else {
        active.scaleToHeight(h);
      }
      this.syncVisualEffectsGeometry(active);
      active.setCoords();
    } else if (prop === 'angle') {
      active.set('angle', value as number);
      active.setCoords();
    }
    else if (prop === 'opacity') active.set('opacity', value as number);
    else if (prop === 'fill') {
      if (typeof value === 'object' && value !== null && 'stops' in value) {
        this.setSelectedGradient(value as any, false);
        return;
      }
      active.set('fill', value as string);
    }
    else if (prop === 'stroke') {
      if (typeof value === 'object' && value !== null && 'stops' in value) {
        this.setSelectedStrokeGradient(value as any, false);
        return;
      }
      const nextStroke = String(value ?? '');
      if (isText) {
        const textObj = active as Textbox | IText;
        const storedBase = Number(textObj.get('baseStrokeWidth' as any));
        const baseW = Number.isFinite(storedBase)
          ? Math.max(0, storedBase)
          : Math.max(0, Number(textObj.strokeWidth || 0) / 2);
        textObj.set({
          stroke: nextStroke,
          strokeWidth: baseW > 0 ? baseW * 2 : 0,
          strokeUniform: true,
          paintFirst: 'stroke',
          strokeLineJoin: 'round',
          strokeLineCap: 'round',
          dirty: true,
        });
        textObj.set('baseStrokeWidth' as any, baseW);
        textObj.set('strokePosition' as any, 'outside');
      } else {
        active.set({
          stroke: nextStroke,
          strokeUniform: true,
          strokePosition: 'inside',
          paintFirst: 'fill',
          dirty: true,
        });
      }
      active.setCoords();
      syncObjectCornerGeometry(active);
      syncVisualEffectsGeometry(active);
    } else if (prop === 'strokeWidth' || prop === 'baseStrokeWidth') {
      const baseW = Math.max(0, Number(value) || 0);
      active.set('baseStrokeWidth' as any, baseW);
      if (isText) {
        const textObj = active as Textbox | IText;
        textObj.set({
          strokeWidth: baseW > 0 ? baseW * 2 : 0,
          strokeUniform: true,
          paintFirst: 'stroke',
          strokeLineJoin: 'round',
          strokeLineCap: 'round',
          dirty: true,
        });
        textObj.set('strokePosition' as any, 'outside');
        if (baseW > 0 && (!textObj.stroke || textObj.stroke === 'transparent' || textObj.stroke === 'none')) {
          textObj.set('stroke', '#000000');
        }
      } else {
        active.set({
          strokeWidth: baseW,
          strokeUniform: true,
          strokePosition: 'inside',
          dirty: true,
        });
        if (baseW > 0 && (!active.stroke || active.stroke === 'transparent' || active.stroke === 'none')) {
          active.set('stroke', '#000000');
        }
      }
      active.setCoords();
      syncObjectCornerGeometry(active);
      syncVisualEffectsGeometry(active);
    } else if (prop === 'strokePosition') {
      const requestedPosition = value === 'outside' ? 'outside' : 'inside';
      if (isText) {
        const textObj = active as Textbox | IText;
        const storedBase = textObj.get('baseStrokeWidth' as any);
        const baseW = typeof storedBase === 'number'
          ? Math.max(0, storedBase)
          : Math.max(0, Number(textObj.strokeWidth || 0) / 2);
        textObj.set('strokePosition' as any, 'outside');
        textObj.set('baseStrokeWidth' as any, baseW);
        textObj.set({
          strokeWidth: baseW > 0 ? baseW * 2 : 0,
          strokeUniform: true,
          paintFirst: 'stroke',
          strokeLineJoin: 'round',
          strokeLineCap: 'round',
          dirty: true,
        });
      } else {
        const storedBase = active.get('baseStrokeWidth' as any);
        const baseW = typeof storedBase === 'number'
          ? Math.max(0, storedBase)
          : Math.max(0, Number(active.strokeWidth || 0));
        active.set('strokePosition' as any, requestedPosition);
        active.set('baseStrokeWidth' as any, baseW);
        active.set({ strokeWidth: baseW, strokeUniform: true, dirty: true });
      }
      syncObjectCornerGeometry(active);
      syncVisualEffectsGeometry(active);
    } else if (prop === 'strokeLineCap') active.set('strokeLineCap', value as 'round' | 'square' | 'butt');
    else if (prop === 'strokeLineJoin') active.set('strokeLineJoin', value as 'round' | 'bevel' | 'miter');
    else if (prop === 'flipX') active.set('flipX', value as boolean);
    else if (prop === 'flipY') active.set('flipY', value as boolean);
    else if (prop === 'rx' || prop === 'ry' || (prop as string) === 'cornerRadius') {
      this.setSelectedCornerRadius(Math.max(0, Number(value) || 0), false);
    } else if (prop === 'curve') {
      this.applyTextCurve(Number(value) || 0);
    } else if (prop === 'strokeDashArray') {
      active.set('strokeDashArray', value ? (value as number[]) : null);
    } else if (prop === 'strokeUniform') {
      active.set('strokeUniform', Boolean(value));
    } else if (prop === 'paintFirst') {
      active.set('paintFirst', value as 'fill' | 'stroke');
    } else if (prop === 'isLocked') {
      const locked = value as boolean;
      active.set('isLocked' as any, locked);
      active.set({
        lockMovementX: locked,
        lockMovementY: locked,
        lockRotation: locked,
        lockScalingX: locked,
        lockScalingY: locked,
        hasControls: !locked,
        hoverCursor: locked ? 'default' : 'move',
        moveCursor: locked ? 'default' : 'move',
        selectable: true,
        evented: true,
      });
      active.setCoords();
    }
    // Typography properties
    else if (isText && prop === 'text') {
      (active as Textbox | IText).set('text', String(value));
    } else if (isText && prop === 'fontSize') {
      const textObject = active as Textbox | IText;
      const nextFontSize = Math.max(1, Math.round(Number(value)) || 1);
      const prevWidth = textObject.width;
      const prevScaleX = Math.abs(textObject.scaleX || 1);
      textObject.set({
        fontSize: nextFontSize,
        scaleX: 1,
        scaleY: 1,
        dirty: true,
      });
      if (textObject instanceof Textbox && prevWidth && prevScaleX > 1.001) {
        textObject.set('width', Math.round(prevWidth * prevScaleX));
      }
      textObject.set(
        'fontSizePt' as any,
        (nextFontSize * 72) /
        Math.max(72, Number(this.dimensions.dpi) || 96)
      );

      const hasActiveCurve =
        this.isCurveTextObject(textObject) &&
        Boolean((textObject as any).path) &&
        Math.abs(Number(textObject.get('curve' as any) ?? 0)) > 0.001;

      if (hasActiveCurve) {
        textObject.set('curveBaseFontSize' as any, nextFontSize);
        const curveVal = Number(textObject.get('curve' as any) ?? 0);
        this.applyTextCurve(curveVal);
      } else {
        textObject.initDimensions?.();
        textObject.setCoords();
      }
    } else if (isText && prop === 'fontFamily') {
      const fontName = String(value);
      const cleanTarget = fontName.replace(/['"]/g, '').split(',')[0].trim().toLowerCase();
      const fontItem = POPULAR_FONTS.find((f) => {
        const cleanName = f.name.toLowerCase().trim();
        const cleanFam = f.family.replace(/['"]/g, '').split(',')[0].trim().toLowerCase();
        return f.family === fontName || f.name === fontName || cleanName === cleanTarget || cleanFam === cleanTarget || f.id === cleanTarget;
      });
      if (fontItem) {
        loadFont(fontItem).then(() => {
          // Nested text remains a canvas member through its parent Group even
          // though it is not present in canvas.getObjects().
          if (!this.canvas || active.canvas !== this.canvas) return;
          const textObj = active as Textbox | IText;
          const prevWidth = textObj.width;
          textObj.set({ fontFamily: fontItem.family, dirty: true });
          textObj.initDimensions?.();
          if (textObj instanceof Textbox && prevWidth) {
            textObj.set('width', prevWidth);
            textObj.initDimensions?.();
          }
          active.setCoords();
          this.canvas?.requestRenderAll();
          this.notifyChange();
          this.notifySelection();
        });
        return;
      }
      (active as Textbox | IText).set('fontFamily', fontName);
      if (typeof document !== 'undefined' && document.fonts?.ready) {
        document.fonts.ready.then(() => {
          if (!this.canvas || active.canvas !== this.canvas) return;
          const textObj = active as Textbox | IText;
          const prevWidth = textObj.width;
          textObj.set('dirty', true);
          textObj.initDimensions?.();
          if (textObj instanceof Textbox && prevWidth) {
            textObj.set('width', prevWidth);
            textObj.initDimensions?.();
          }
          active.setCoords();
          this.canvas?.requestRenderAll();
        });
      }
    } else if (isText && prop === 'fontWeight') {
      (active as Textbox | IText).set('fontWeight', value as string | number);
    } else if (isText && prop === 'fontStyle') {
      (active as Textbox | IText).set('fontStyle', value as string);
    } else if (isText && prop === 'underline') {
      (active as Textbox | IText).set('underline', Boolean(value));
    } else if (isText && prop === 'linethrough') {
      (active as Textbox | IText).set('linethrough', Boolean(value));
    } else if (isText && prop === 'textAlign') {
      (active as Textbox | IText).set('textAlign', value as 'left' | 'center' | 'right' | 'justify');
    } else if (isText && prop === 'charSpacing') {
      this.applyCharSpacingToText(active as Textbox | IText, Number(value));
      active.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      return;
    } else if (isText && prop === 'lineHeight') {
      (active as Textbox | IText).set('lineHeight', Number(value));
    }

    if (isText) {
      const textObj = active as Textbox | IText;
      const prevWidth = textObj.width;
      textObj.set('dirty', true);
      textObj.initDimensions?.();
      if (textObj instanceof Textbox && prevWidth) {
        textObj.set('width', prevWidth);
        textObj.initDimensions?.();
      }
    }

    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
  }

  public getActiveObjectBoundingRect(): { left: number; top: number; width: number; height: number } | null {
    if (!this.canvas) return null;
    const active = this.canvas.getActiveObject();
    if (!active) return null;
    return active.getBoundingRect();
  }

  private hexToRgba(hex: string, alpha: number): string {
    let c = (hex || '#000000').replace('#', '').trim();
    if (c.length === 3) {
      c = c.split('').map((x) => x + x).join('');
    }
    const num = parseInt(c, 16);
    if (isNaN(num)) return `rgba(0, 0, 0, ${alpha})`;
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  private parseShadowColor(colorStr: string): { color: string; transparency: number } {
    if (!colorStr) return { color: '#000000', transparency: 30 };
    const rgbaMatch = colorStr.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/i);
    if (rgbaMatch) {
      const r = parseInt(rgbaMatch[1], 10).toString(16).padStart(2, '0');
      const g = parseInt(rgbaMatch[2], 10).toString(16).padStart(2, '0');
      const b = parseInt(rgbaMatch[3], 10).toString(16).padStart(2, '0');
      const alpha = rgbaMatch[4] !== undefined ? parseFloat(rgbaMatch[4]) : 1;
      return {
        color: `#${r}${g}${b}`,
        transparency: Math.round(alpha * 100),
      };
    }
    if (colorStr.startsWith('#')) {
      return { color: colorStr.slice(0, 7), transparency: 100 };
    }
    return { color: '#000000', transparency: 30 };
  }

  private ensureOriginalStylesSaved(obj: FabricObject): void {
    if ((obj as any)._originalFill === undefined && obj.fill && obj.fill !== 'transparent') {
      (obj as any)._originalFill = obj.fill;
    }
    if ((obj as any)._originalStroke === undefined) {
      (obj as any)._originalStroke = obj.stroke ?? null;
      (obj as any)._originalStrokeWidth = obj.strokeWidth ?? 0;
    }
  }

  private resetObjectEffectStyles(obj: FabricObject): void {
    if ((obj as any)._originalCharStyles) {
      (obj as any).styles = JSON.parse(JSON.stringify((obj as any)._originalCharStyles));
      delete (obj as any)._originalCharStyles;
    }
    if ((obj as any)._originalFill !== undefined) {
      obj.set('fill', (obj as any)._originalFill);
    }
    (obj as any)._isHollow = false;
    obj.set('shadow', null);
    (obj as any)._secondaryShadow = null;
    (obj as any)._secondaryShadows = [];
    (obj as any)._blurAmount = 0;
    if ((obj as any)._originalStroke !== undefined) {
      obj.set('stroke', (obj as any)._originalStroke);
      obj.set('strokeWidth', (obj as any)._originalStrokeWidth ?? 0);
    } else {
      obj.set('stroke', null);
      obj.set('strokeWidth', 0);
    }
    (obj as any).initDimensions?.();
    const targetImages = this.getImagesFromObject(obj);
    if (targetImages.length > 0 || this.isImageObject(obj)) {
      this.applyImageAdjustment({ blur: 0 }, obj);
    }
  }

  public recomputeObjectEffects(obj: FabricObject): void {
    if (!obj) return;
    this.ensureOriginalStylesSaved(obj);

    const activeEffects: Record<string, boolean> = (obj as any)._activeEffects || {};
    const effectSettings: Record<string, any> = (obj as any)._effectSettings || {};

    const isText =
      obj instanceof Textbox ||
      obj instanceof IText ||
      (obj as any).type === 'textbox' ||
      (obj as any).type === 'itext' ||
      (obj as any).type === 'text';

    const isDarkColor = (colorStr: string): boolean => {
      if (!colorStr || colorStr === 'transparent') return false;
      const lower = colorStr.toLowerCase().trim();
      if (lower === '#000000' || lower === '#111827' || lower === '#1f2937' || lower === '#000' || lower === 'black') return true;
      if (lower.startsWith('#') && lower.length >= 7) {
        const r = parseInt(lower.slice(1, 3), 16) || 0;
        const g = parseInt(lower.slice(3, 5), 16) || 0;
        const b = parseInt(lower.slice(5, 7), 16) || 0;
        return (r * 0.299 + g * 0.587 + b * 0.114) < 90;
      }
      return false;
    };

    // 1. Fill & Stroke (Hollow, Outline, Neon, or Original)
    const isHollow = Boolean(activeEffects.hollow);
    const isOutline = Boolean(activeEffects.outline);
    const isNeon = Boolean(activeEffects.neon);

    if (isHollow) {
      const origFill = (obj as any)._originalFill || obj.fill || '#000000';
      const hollowSettings = {
        thickness: 2,
        color: origFill === 'transparent' ? '#000000' : origFill,
        ...effectSettings.hollow,
      };

      // Save character-level styles if present so we can restore them when Hollow is turned off
      if ((obj as any).styles && !(obj as any)._originalCharStyles) {
        (obj as any)._originalCharStyles = JSON.parse(JSON.stringify((obj as any).styles));
      }
      // Remove character-level fill overrides so transparent fill applies across all letters
      if ((obj as any).styles) {
        for (const lineKey of Object.keys((obj as any).styles)) {
          const line = (obj as any).styles[lineKey];
          if (line) {
            for (const charKey of Object.keys(line)) {
              if (line[charKey] && line[charKey].fill) {
                delete line[charKey].fill;
              }
            }
          }
        }
      }

      obj.set('fill', 'transparent');
      const strokeColor = isOutline && effectSettings.outline?.color ? effectSettings.outline.color : hollowSettings.color;
      const strokeThickness = isOutline && effectSettings.outline?.thickness !== undefined ? effectSettings.outline.thickness : hollowSettings.thickness;
      obj.set('stroke', strokeColor);
      obj.set('strokeWidth', isText ? strokeThickness * 2 : strokeThickness);
      obj.set('paintFirst', 'stroke');
      obj.set('strokeUniform', true);
      obj.set('strokeLineJoin', 'round');
      obj.set('strokeLineCap', 'round');
      if (isText) {
        (obj as any)._isHollow = true;
        (obj as any).set?.('strokePosition', 'outside');
        (obj as any).set?.('baseStrokeWidth', strokeThickness);
        (obj as any).initDimensions?.();
      }
    } else if (isOutline) {
      (obj as any)._isHollow = false;
      if ((obj as any)._originalCharStyles) {
        (obj as any).styles = JSON.parse(JSON.stringify((obj as any)._originalCharStyles));
        delete (obj as any)._originalCharStyles;
      }
      const origFill = (obj as any)._originalFill || obj.fill || '#000000';
      if ((obj as any)._originalFill !== undefined) {
        obj.set('fill', (obj as any)._originalFill);
      }

      // If text is dark and outline is black, provide a contrasting outline default (#ffffff or #6366f1)
      const defaultOutlineColor = isDarkColor(String(origFill)) ? '#6366f1' : '#000000';
      const outlineSettings = {
        thickness: 3,
        color: defaultOutlineColor,
        ...effectSettings.outline,
      };

      const strokeThickness = Math.max(1, outlineSettings.thickness || 3);
      obj.set('stroke', outlineSettings.color);
      obj.set('strokeWidth', isText ? strokeThickness * 2 : strokeThickness);
      obj.set('paintFirst', 'stroke');
      obj.set('strokeUniform', true);
      obj.set('strokeLineJoin', 'round');
      obj.set('strokeLineCap', 'round');
      if (isText) {
        (obj as any).set?.('strokePosition', 'outside');
        (obj as any).set?.('baseStrokeWidth', strokeThickness);
        (obj as any).initDimensions?.();
      }
    } else if (isNeon) {
      (obj as any)._isHollow = false;
      if ((obj as any)._originalCharStyles) {
        (obj as any).styles = JSON.parse(JSON.stringify((obj as any)._originalCharStyles));
        delete (obj as any)._originalCharStyles;
      }
      const neonSettings = {
        intensity: 50,
        color: '#ec4899',
        ...effectSettings.neon,
      };
      if ((obj as any)._originalFill !== undefined) {
        obj.set('fill', (obj as any)._originalFill);
      }
      obj.set('stroke', neonSettings.color);
      obj.set('strokeWidth', isText ? 3 : 1.5);
      obj.set('paintFirst', 'stroke');
      obj.set('strokeUniform', true);
      obj.set('strokeLineJoin', 'round');
      obj.set('strokeLineCap', 'round');
      if (isText) {
        (obj as any).set?.('strokePosition', 'outside');
        (obj as any).set?.('baseStrokeWidth', 1.5);
        (obj as any).initDimensions?.();
      }
    } else {
      (obj as any)._isHollow = false;
      if ((obj as any)._originalCharStyles) {
        (obj as any).styles = JSON.parse(JSON.stringify((obj as any)._originalCharStyles));
        delete (obj as any)._originalCharStyles;
      }
      if ((obj as any)._originalFill !== undefined) {
        obj.set('fill', (obj as any)._originalFill);
      }
      if ((obj as any)._originalStroke !== undefined) {
        obj.set('stroke', (obj as any)._originalStroke);
        obj.set('strokeWidth', (obj as any)._originalStrokeWidth ?? 0);
      } else {
        obj.set('stroke', null);
        obj.set('strokeWidth', 0);
      }
      if (isText) {
        (obj as any).initDimensions?.();
      }
    }

    // 2. Shadows & Lighting (Shadow, Lift, Glow, Neon)
    const isShadow = Boolean(activeEffects.shadow);
    const isLift = Boolean(activeEffects.lift);
    const isGlow = Boolean(activeEffects.glow);

    // Drop Shadow
    let dropShadowObj: { color: string; blur: number; offsetX: number; offsetY: number } | null = null;
    if (isShadow) {
      const s = {
        direction: -45,
        offset: 20,
        blur: 10,
        transparency: 50,
        color: '#000000',
        ...effectSettings.shadow,
      };
      const rad = (s.direction * Math.PI) / 180;
      const offsetX = Math.round(s.offset * Math.cos(rad));
      const offsetY = Math.round(s.offset * Math.sin(rad));
      const alpha = Math.max(0.1, Math.min(1, (s.transparency ?? 50) / 100));
      const shadowColor = this.hexToRgba(s.color, alpha);
      dropShadowObj = {
        color: shadowColor,
        blur: s.blur,
        offsetX,
        offsetY,
      };
      (obj as any)._shadowSettings = { ...s };
    }

    // Lift
    let liftObj: { color: string; blur: number; offsetX: number; offsetY: number } | null = null;
    if (isLift) {
      const l = {
        intensity: 50,
        blur: 24,
        transparency: 60,
        color: '#000000',
        ...effectSettings.lift,
      };
      const alpha = Math.max(0.25, Math.min(1, (l.transparency ?? 60) / 100));
      const shadowColor = this.hexToRgba(l.color, alpha);
      const intensity = l.intensity ?? 50;
      const offsetY = Math.max(3, Math.round((intensity / 100) * 20));
      const blur = Math.max(6, l.blur ?? Math.round((intensity / 100) * 48));
      liftObj = {
        color: shadowColor,
        blur,
        offsetX: 0,
        offsetY,
      };
    }

    // Glow
    let glowObj: { color: string; blur: number; offsetX: number; offsetY: number } | null = null;
    if (isGlow) {
      const g = {
        blur: 25,
        transparency: 85,
        color: '#2563eb',
        ...effectSettings.glow,
      };
      const alpha = Math.max(0.3, Math.min(1, (g.transparency ?? 85) / 100));
      const glowColor = this.hexToRgba(g.color, alpha);
      glowObj = {
        color: glowColor,
        blur: Math.max(8, g.blur || 25),
        offsetX: 0,
        offsetY: 0,
      };
    }

    // Neon Glow
    let neonGlowObj: { color: string; blur: number; offsetX: number; offsetY: number } | null = null;
    if (isNeon) {
      const n = {
        intensity: 50,
        color: '#ec4899',
        ...effectSettings.neon,
      };
      const intensity = n.intensity ?? 50;
      const blur = Math.max(10, Math.round(15 + (intensity / 100) * 45));
      neonGlowObj = {
        color: n.color,
        blur,
        offsetX: 0,
        offsetY: 0,
      };
    }

    // Collect all active lighting effects in priority order
    const allLighting: Array<{ color: string; blur: number; offsetX: number; offsetY: number }> = [];
    if (dropShadowObj) allLighting.push(dropShadowObj);
    if (liftObj) allLighting.push(liftObj);
    if (glowObj) allLighting.push(glowObj);
    if (neonGlowObj) allLighting.push(neonGlowObj);

    let primaryShadow: Shadow | null = null;
    if (allLighting.length > 0) {
      primaryShadow = new Shadow({
        ...allLighting[0],
        affectStroke: true,
      });
      obj.set('shadow', primaryShadow);
      (obj as any)._secondaryShadows = allLighting.slice(1);
      (obj as any)._secondaryShadow = allLighting[1] || null;
    } else {
      obj.set('shadow', null);
      (obj as any)._secondaryShadows = [];
      (obj as any)._secondaryShadow = null;
    }

    // 3. Blur
    const isBlur = Boolean(activeEffects.blur);
    const targetImages = this.getImagesFromObject(obj);
    // Image blur is rendered by Fabric's image filter pipeline below. Clear
    // legacy context-blur metadata on the image/root so old saved artwork does
    // not also run the vector canvas blur path from CanvaControls.
    if (targetImages.length > 0 || this.isImageObject(obj)) {
      (obj as any)._blurAmount = 0;
      targetImages.forEach((image) => {
        (image as any)._blurAmount = 0;
      });
    }
    if (isBlur) {
      const b = { blur: 25, ...effectSettings.blur };
      if (targetImages.length > 0 || this.isImageObject(obj)) {
        this.applyImageAdjustment({ blur: b.blur }, obj);
      } else {
        (obj as any)._blurAmount = b.blur;
        if (!primaryShadow) {
          obj.set('shadow', new Shadow({
            color: 'rgba(0, 0, 0, 0.4)',
            blur: Math.round((b.blur / 100) * 40),
            offsetX: 0,
            offsetY: 0,
          }));
        }
      }
    } else {
      (obj as any)._blurAmount = 0;
      if (targetImages.length > 0 || this.isImageObject(obj)) {
        this.applyImageAdjustment({ blur: 0 }, obj);
      }
    }

    (obj as any).dirty = true;
  }

  public applyEffect(
    effectType: 'none' | 'shadow' | 'lift' | 'glow' | 'outline' | 'hollow' | 'neon' | 'blur',
    customSettings?: any,
    options?: { remove?: boolean }
  ): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject() || (this.canvas.backgroundImage instanceof FabricImage ? this.canvas.backgroundImage : null);
    if (!active) return;

    if (effectType === 'none') {
      this.clearAllEffects();
      return;
    }

    if (options?.remove) {
      this.removeEffect(effectType as any);
      return;
    }

    const targets = active instanceof ActiveSelection ? active.getObjects() : [active];

    for (const obj of targets) {
      this.ensureOriginalStylesSaved(obj);
      if (!(obj as any)._activeEffects) (obj as any)._activeEffects = {};
      (obj as any)._activeEffects[effectType] = true;
      (obj as any)._activeEffect = effectType;
      if (!(obj as any)._effectSettings) (obj as any)._effectSettings = {};
      if (customSettings) {
        (obj as any)._effectSettings[effectType] = {
          ...((obj as any)._effectSettings[effectType] || {}),
          ...customSettings,
        };
      }
      this.recomputeObjectEffects(obj);
      this.syncVisualEffectsGeometry(obj);
      (obj as any).objectCaching = true;
      (obj as any).dirty = true;
    }

    if (!(active as any)._activeEffects) (active as any)._activeEffects = {};
    (active as any)._activeEffects[effectType] = true;
    (active as any)._activeEffect = effectType;
    if (!(active as any)._effectSettings) (active as any)._effectSettings = {};
    if (customSettings) {
      (active as any)._effectSettings[effectType] = {
        ...((active as any)._effectSettings[effectType] || {}),
        ...customSettings,
      };
    }
    this.syncVisualEffectsGeometry(active);

    (active as any).dirty = true;
    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  public removeEffect(
    effectType: 'shadow' | 'lift' | 'glow' | 'outline' | 'hollow' | 'neon' | 'blur'
  ): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject() || (this.canvas.backgroundImage instanceof FabricImage ? this.canvas.backgroundImage : null);
    if (!active) return;

    const targets = active instanceof ActiveSelection ? active.getObjects() : [active];
    for (const obj of targets) {
      if ((obj as any)._activeEffects) {
        (obj as any)._activeEffects[effectType] = false;
      }
      this.recomputeObjectEffects(obj);
      this.syncVisualEffectsGeometry(obj);
    }

    if ((active as any)._activeEffects) {
      (active as any)._activeEffects[effectType] = false;
    }
    this.recomputeObjectEffects(active);
    this.syncVisualEffectsGeometry(active);

    (active as any).dirty = true;
    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  public clearAllEffects(): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject() || (this.canvas.backgroundImage instanceof FabricImage ? this.canvas.backgroundImage : null);
    if (!active) return;

    const targets = active instanceof ActiveSelection ? active.getObjects() : [active];
    for (const obj of targets) {
      const targetImages = this.getImagesFromObject(obj);
      if (targetImages.length > 0 || this.isImageObject(obj)) {
        this.applyImageAdjustment({ blur: 0 }, obj);
      }
      this.resetObjectEffectStyles(obj);
      (obj as any)._activeEffects = {};
      (obj as any)._activeEffect = 'none';
      delete (obj as any)._shadowSettings;
      delete (obj as any)._originalFill;
      delete (obj as any)._originalStroke;
      delete (obj as any)._originalStrokeWidth;
      (obj as any).dirty = true;
      this.syncVisualEffectsGeometry(obj);
    }

    (active as any)._activeEffects = {};
    (active as any)._activeEffect = 'none';
    delete (active as any)._shadowSettings;
    this.syncVisualEffectsGeometry(active);

    (active as any).dirty = true;
    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  public syncVisualEffectsGeometry(object: FabricObject): void {
    if (!object) return;
    syncVisualEffectsGeometry(object);
  }

  public syncAllVisualEffects(): void {
    if (!this.canvas) return;
    const objects = this.canvas.getObjects();
    for (const obj of objects) {
      syncVisualEffectsGeometry(obj);
    }
    this.canvas.requestRenderAll();
  }

  /**
   * Sets corner radius for the active selection or object.
   * Dispatches automatically across Rects, Images, Polygons, Triangles,
   * Hexagons, Stars, SVGs, Frames, and Groups.
   * Real-time continuous rendering during interaction; single history entry on commit.
   */
  public setSelectedCornerRadius(radius: number, isLivePreview: boolean = true): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;
    // Frames have a fixed silhouette and support stroke only. Never replace a
    // frame's polygon mask with the generic rounded-image clip.
    if (this.isAnyFrameObject(active)) return;

    const clampedRadius = Math.max(0, Number(radius) || 0);

    const resultingObj = applyCornerRadiusToObject(active, clampedRadius, this.canvas);

    if (resultingObj && resultingObj !== active) {
      this.ensureObjectId(resultingObj, active.get('name' as any) || 'Shape');
      applyCanvaControlsToObject(resultingObj);
      this.canvas.setActiveObject(resultingObj);
    }

    this.canvas.requestRenderAll();
    this.notifySelection();

    if (!isLivePreview) {
      this.notifyLayers();
      this.notifyChange();
      this.saveHistoryState();
    } else {
      this.scheduleHistorySave();
    }
  }

  public commitCornerRadius(): void {
    if (!this.canvas) return;
    this.notifyLayers();
    this.notifyChange();
    this.saveHistoryState();
  }

  public applyShadow(settings: Partial<{
    direction: number;
    offset: number;
    blur: number;
    transparency: number;
    color: string;
  }>): void {
    this.applyEffect('shadow', settings);
  }

  public applyTextEffect(
    effectType: 'none' | 'shadow' | 'lift' | 'glow' | 'outline' | 'hollow' | 'neon' | 'blur',
    settings?: any
  ): void {
    this.applyEffect(effectType, settings);
  }

  public getTextEffectState(): {
    effect: string;
    activeEffects: Record<string, boolean>;
    settings: any;
    allSettings?: Record<string, any>;
  } {
    return this.getObjectEffectState();
  }

  public getObjectEffectState(): {
    effect: string;
    activeEffects: Record<string, boolean>;
    settings: any;
    allSettings?: Record<string, any>;
  } {
    const defaultSettings: Record<string, any> = {
      shadow: { direction: -45, offset: 20, blur: 10, transparency: 30, color: '#000000' },
      lift: { intensity: 50, blur: 24, transparency: 30, color: '#000000' },
      glow: { blur: 20, transparency: 80, color: '#2563eb' },
      outline: { thickness: 2, color: '#000000' },
      hollow: { thickness: 2, color: '#000000' },
      neon: { intensity: 50, color: '#ec4899' },
      blur: { blur: 25 },
    };

    if (!this.canvas) return { effect: 'none', activeEffects: {}, settings: defaultSettings.shadow, allSettings: defaultSettings };
    const active = this.canvas.getActiveObject() || (this.canvas.backgroundImage instanceof FabricImage ? this.canvas.backgroundImage : null);
    if (!active) return { effect: 'none', activeEffects: {}, settings: defaultSettings.shadow, allSettings: defaultSettings };

    const activeEffects: Record<string, boolean> = (active as any)._activeEffects
      ? { ...(active as any)._activeEffects }
      : {};
    const allSettings = { ...defaultSettings, ...((active as any)._effectSettings || {}) };

    // Backward compatibility inference if _activeEffects was not explicitly initialized:
    if (Object.keys(activeEffects).length === 0) {
      const storedEffect = (active as any)._activeEffect;
      if (storedEffect && storedEffect !== 'none') {
        activeEffects[storedEffect] = true;
      }
      const shadow = active.shadow as Shadow | undefined;
      if (shadow && shadow.color) {
        if (!activeEffects.glow && !activeEffects.lift && !activeEffects.neon) {
          activeEffects.shadow = true;
          const blur = shadow.blur ?? 10;
          const offsetX = shadow.offsetX ?? 6;
          const offsetY = shadow.offsetY ?? 6;
          const offset = Math.round(Math.sqrt(offsetX * offsetX + offsetY * offsetY));
          const direction = Math.round((Math.atan2(offsetY, offsetX) * 180) / Math.PI);
          const { color, transparency } = this.parseShadowColor(String(shadow.color));
          allSettings.shadow = { direction, offset, blur, transparency, color };
        }
      }
      if (active.stroke && (active.strokeWidth || 0) > 0) {
        if (active.fill === 'transparent') {
          activeEffects.hollow = true;
        } else if (!activeEffects.neon) {
          activeEffects.outline = true;
        }
      }
      const targetImages = this.getImagesFromObject(active);
      const targetImage = targetImages[0] || null;
      const blurAdjustment = (targetImage as any)?._adjustments?.blur ?? (active as any)._adjustments?.blur ?? (active as any)._blurAmount;
      if (typeof blurAdjustment === 'number' && blurAdjustment > 0) {
        activeEffects.blur = true;
        allSettings.blur = { blur: blurAdjustment };
      }
    }

    const currentPrimary = (active as any)._activeEffect || (Object.keys(activeEffects).find(k => activeEffects[k]) || 'none');
    const effectDefault = defaultSettings[currentPrimary] || defaultSettings.shadow;
    const stored = allSettings[currentPrimary] || (currentPrimary === 'shadow' ? (active as any)._shadowSettings : null);

    return {
      effect: currentPrimary,
      activeEffects,
      settings: stored ? { ...effectDefault, ...stored } : effectDefault,
      allSettings,
    };
  }

  /**
   * Returns every image owned by the selected object, including images inside
   * nested groups and frame images. A group can cache its rendered bitmap, so
   * callers must also mark the selected root object as dirty after filtering.
   */
  public getImagesFromObject(root: FabricObject | null): FabricImage[] {
    if (!root) return [];

    const images: FabricImage[] = [];
    const visitedObjects = new Set<FabricObject>();
    const visitedImages = new Set<FabricImage>();
    const pending: FabricObject[] = [root];

    const addImage = (image: FabricImage): void => {
      if (visitedImages.has(image)) return;
      visitedImages.add(image);
      images.push(image);
    };

    while (pending.length > 0) {
      const current = pending.pop();
      if (!current || visitedObjects.has(current)) continue;
      visitedObjects.add(current);

      if (current instanceof FabricImage || current.type === 'image') {
        addImage(current as FabricImage);
        continue;
      }

      const frameImage = (current as any)._frameImage;
      if (frameImage instanceof FabricImage || frameImage?.type === 'image') {
        addImage(frameImage as FabricImage);
      }

      const getObjects = (current as any).getObjects;
      if (typeof getObjects === 'function') {
        const children = getObjects.call(current) as FabricObject[];
        pending.push(...children);
      }
    }

    return images;
  }

  private buildFilterListForImage(
    presetId: string,
    intensity: number,
    adjustments: {
      brightness?: number;
      contrast?: number;
      saturation?: number;
      vibrance?: number;
      hue?: number;
      warmth?: number;
      blur?: number;
    }
  ): any[] {
    const filterList: any[] = [];

    // 1. Add preset filter
    switch (presetId) {
      case 'grayscale':
      case 'mono':
        filterList.push(new filters.Grayscale());
        break;
      case 'sepia':
        filterList.push(new filters.Sepia());
        break;
      case 'blackwhite':
      case 'noir':
        filterList.push(new filters.BlackWhite());
        filterList.push(new filters.Contrast({ contrast: 0.3 * intensity }));
        break;
      case 'vintage':
        filterList.push(new filters.Vintage());
        break;
      case 'kodachrome':
      case 'vivid':
        filterList.push(new filters.Kodachrome());
        filterList.push(new filters.Saturation({ saturation: 0.4 * intensity }));
        break;
      case 'polaroid':
      case 'warm':
        filterList.push(new filters.Polaroid());
        filterList.push(new filters.Gamma({ gamma: [1 + 0.1 * intensity, 1.0, 1 - 0.1 * intensity] }));
        break;
      case 'technicolor':
      case 'solar':
        filterList.push(new filters.Technicolor());
        filterList.push(new filters.Brightness({ brightness: 0.1 * intensity }));
        break;
      case 'brownie':
        filterList.push(new filters.Brownie());
        break;
      case 'invert':
        filterList.push(new filters.Invert());
        break;
      case 'cool':
        filterList.push(new filters.Gamma({ gamma: [1 - 0.1 * intensity, 1.0, 1 + 0.15 * intensity] }));
        filterList.push(new filters.Saturation({ saturation: 0.15 * intensity }));
        break;
      case 'soft':
        filterList.push(new filters.Brightness({ brightness: 0.12 * intensity }));
        filterList.push(new filters.Contrast({ contrast: -0.15 * intensity }));
        break;
      case 'drama':
        filterList.push(new filters.Contrast({ contrast: 0.4 * intensity }));
        filterList.push(new filters.Saturation({ saturation: 0.25 * intensity }));
        break;
      case 'pixelate':
        filterList.push(new filters.Pixelate({ blocksize: Math.max(2, Math.round(6 * intensity)) }));
        break;
      case 'custom':
      case 'none':
      default:
        break;
    }

    // 2. Add custom tuning adjustments
    if (adjustments.brightness && adjustments.brightness !== 0) {
      filterList.push(new filters.Brightness({ brightness: adjustments.brightness / 100 }));
    }
    if (adjustments.contrast && adjustments.contrast !== 0) {
      filterList.push(new filters.Contrast({ contrast: adjustments.contrast / 100 }));
    }
    if (adjustments.saturation && adjustments.saturation !== 0) {
      filterList.push(new filters.Saturation({ saturation: adjustments.saturation / 100 }));
    }
    if (adjustments.vibrance && adjustments.vibrance !== 0) {
      if ((filters as any).Vibrance) {
        filterList.push(new (filters as any).Vibrance({ vibrance: adjustments.vibrance / 100 }));
      } else {
        filterList.push(new filters.Saturation({ saturation: (adjustments.vibrance / 100) * 0.7 }));
      }
    }
    if (adjustments.hue && adjustments.hue !== 0) {
      if ((filters as any).HueRotation) {
        filterList.push(new (filters as any).HueRotation({ rotation: (adjustments.hue / 180) * Math.PI }));
      }
    }
    if (adjustments.warmth && adjustments.warmth !== 0) {
      const factor = adjustments.warmth / 100;
      filterList.push(new filters.Gamma({ gamma: [1 + factor * 0.2, 1, 1 - factor * 0.2] }));
    }

    if (adjustments.blur && adjustments.blur !== 0 && !this.supportsCanvasFilter()) {
      filterList.push(new filters.Blur({ blur: Math.min(1, Math.max(0, adjustments.blur / 100)) }));
    }

    return filterList;
  }
  private supportsCanvasFilter(): boolean {
    if (typeof document === 'undefined') return false;
    try {
      const ctx = document.createElement('canvas').getContext('2d');
      return !!ctx && 'filter' in ctx;
    } catch {
      return false;
    }
  }

  /**
   * Blurs the image bitmap WITHOUT changing its pixel dimensions.
   * The edges are extended by 'pad' pixels before blurring, so the borders
   * never fade to transparent and the image never looks smaller.
   */
  private applyEdgeSafeBlur(img: FabricImage, blurAmount: number): void {
    const amount = Math.max(0, Math.min(100, Number(blurAmount) || 0));
    if (amount <= 0 || !this.supportsCanvasFilter()) return;

    const original = (img as any)._originalElement;
    const current = ((img as any)._element || original) as any;
    if (!original || !current) return;

    const w = Math.round(Number(original.naturalWidth || original.width) || 0);
    const h = Math.round(Number(original.naturalHeight || original.height) || 0);
    if (w < 2 || h < 2) return;

    const sigma = (amount / 100) * Math.max(w, h) * 0.05;
    if (sigma < 0.2) return;
    const pad = Math.min(Math.ceil(sigma * 3), 600);

    try {
      // 1. Padded canvas with edge-extended borders
      const padded = document.createElement('canvas');
      padded.width = w + pad * 2;
      padded.height = h + pad * 2;
      const pctx = padded.getContext('2d');
      if (!pctx) return;

      pctx.drawImage(current, 0, 0, w, h, pad, pad, w, h);                    // center
      pctx.drawImage(current, 0, 0, 1, h, 0, pad, pad, h);                    // left
      pctx.drawImage(current, w - 1, 0, 1, h, pad + w, pad, pad, h);          // right
      pctx.drawImage(current, 0, 0, w, 1, pad, 0, w, pad);                    // top
      pctx.drawImage(current, 0, h - 1, w, 1, pad, pad + h, w, pad);          // bottom
      pctx.drawImage(current, 0, 0, 1, 1, 0, 0, pad, pad);                    // corners
      pctx.drawImage(current, w - 1, 0, 1, 1, pad + w, 0, pad, pad);
      pctx.drawImage(current, 0, h - 1, 1, 1, 0, pad + h, pad, pad);
      pctx.drawImage(current, w - 1, h - 1, 1, 1, pad + w, pad + h, pad, pad);

      // 2. Blur, then crop back to the exact original size
      const out = document.createElement('canvas');
      out.width = w;
      out.height = h;
      const octx = out.getContext('2d');
      if (!octx) return;
      (octx as any).filter = `blur(${sigma}px)`;
      octx.drawImage(padded, -pad, -pad);
      (octx as any).filter = 'none';

      (img as any)._filteredEl = out;
      (img as any)._element = out;
      (img as any)._filterScalingX = 1;
      (img as any)._filterScalingY = 1;
      img.dirty = true;
    } catch (err) {
      console.warn('Edge-safe blur failed:', err);
    }
  }

  public reapplyCombinedImageFilters(targetImage: FabricImage): void {
    const presetId = (targetImage as any)._activeFilterPreset || 'none';
    const intensity = typeof (targetImage as any)._filterIntensity === 'number'
      ? (targetImage as any)._filterIntensity
      : 1;
    const adjustments = (targetImage as any)._adjustments || {};

    /*
     * IMPORTANT: Fabric's applyFilters() replaces/rebuilds the image's rendered
     * element. For a normal photo that is harmless, but a photo inside one of
     * our frames can already have a precise source crop (cropX/cropY +
     * width/height), local scale and clipPath. Never let a visual filter become
     * a geometry/crop operation.
     *
     * Snapshot ALL placement/crop properties before filtering and restore them
     * immediately afterwards. Solar/Warm/etc. must change pixels only.
     */
    const geometrySnapshot = {
      left: targetImage.left,
      top: targetImage.top,
      width: targetImage.width,
      height: targetImage.height,
      scaleX: targetImage.scaleX,
      scaleY: targetImage.scaleY,
      angle: targetImage.angle,
      flipX: targetImage.flipX,
      flipY: targetImage.flipY,
      skewX: targetImage.skewX,
      skewY: targetImage.skewY,
      originX: targetImage.originX,
      originY: targetImage.originY,
      cropX: Number((targetImage as any).cropX) || 0,
      cropY: Number((targetImage as any).cropY) || 0,
      clipPath: targetImage.clipPath,
      framePhotoScale: (targetImage as any).framePhotoScale,
      frameCropCenterX: (targetImage as any).frameCropCenterX,
      frameCropCenterY: (targetImage as any).frameCropCenterY,
      photoFit: (targetImage as any).photoFit,
      originalSrc: (targetImage as any).originalSrc,
    };

    targetImage.filters = this.buildFilterListForImage(presetId, intensity, adjustments);

    try {
      targetImage.applyFilters();
    } catch (err) {
      console.warn('Failed to apply filters to image:', err);
    }

    // Size-preserving blur (runs after the other pixel filters)
    this.applyEdgeSafeBlur(targetImage, Number(adjustments.blur) || 0);

    // If targetImage is the canvas background, preserve aspect ratio and avoid distortion/cropping
    if (targetImage === this.canvas?.backgroundImage) {
      const bleedPx = Math.max(0, this.dimensions.bleedPx || 0);
      const baseW = this.dimensions.widthPx || 1063;
      const baseH = this.dimensions.heightPx || 591;
      const targetW = baseW + bleedPx * 2;
      const targetH = baseH + bleedPx * 2;
      const imgW = geometrySnapshot.width || targetW;
      const imgH = geometrySnapshot.height || targetH;
      const scaleFactor = this.backgroundSettings.image?.scale ?? 1.0;
      const baseScale = Math.min(targetW / imgW, targetH / imgH);
      geometrySnapshot.scaleX = baseScale * scaleFactor;
      geometrySnapshot.scaleY = baseScale * scaleFactor;
      geometrySnapshot.left = targetW / 2 + (this.backgroundSettings.image?.offsetX || 0);
      geometrySnapshot.top = targetH / 2 + (this.backgroundSettings.image?.offsetY || 0);
      geometrySnapshot.originX = 'center';
      geometrySnapshot.originY = 'center';
    }

    // Pixel filters are not allowed to modify frame/image geometry.
    targetImage.set({
      left: geometrySnapshot.left,
      top: geometrySnapshot.top,
      width: geometrySnapshot.width,
      height: geometrySnapshot.height,
      scaleX: geometrySnapshot.scaleX,
      scaleY: geometrySnapshot.scaleY,
      angle: geometrySnapshot.angle,
      flipX: geometrySnapshot.flipX,
      flipY: geometrySnapshot.flipY,
      skewX: geometrySnapshot.skewX,
      skewY: geometrySnapshot.skewY,
      originX: geometrySnapshot.originX,
      originY: geometrySnapshot.originY,
      cropX: geometrySnapshot.cropX,
      cropY: geometrySnapshot.cropY,
      clipPath: geometrySnapshot.clipPath,
      objectCaching: false,
      noScaleCache: false,
      dirty: true,
    } as any);

    targetImage.set('framePhotoScale' as any, geometrySnapshot.framePhotoScale);
    targetImage.set('frameCropCenterX' as any, geometrySnapshot.frameCropCenterX);
    targetImage.set('frameCropCenterY' as any, geometrySnapshot.frameCropCenterY);
    targetImage.set('photoFit' as any, geometrySnapshot.photoFit);
    targetImage.set('originalSrc' as any, geometrySnapshot.originalSrc);

    if (typeof (targetImage as any).clearCache === 'function') {
      (targetImage as any).clearCache();
    }

    targetImage.setCoords();

    let cachedObject: FabricObject | null = targetImage;
    while (cachedObject) {
      (cachedObject as any).dirty = true;
      (cachedObject as any).objectCaching = false;
      (cachedObject as any).noScaleCache = false;
      cachedObject = ((cachedObject as any).group as FabricObject | undefined) || null;
    }
  }

  public applyImageFilter(presetId: string, intensity: number = 1): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject() || (this.canvas.backgroundImage instanceof FabricImage ? this.canvas.backgroundImage : null);
    if (!active) return;

    const targetImages = this.getImagesFromObject(active);

    if (targetImages.length > 0) {
      for (const targetImage of targetImages) {
        (targetImage as any)._activeFilterPreset = presetId;
        (targetImage as any)._filterIntensity = intensity;
        this.reapplyCombinedImageFilters(targetImage);
      }

      (active as any)._activeFilterPreset = presetId;
      (active as any)._filterIntensity = intensity;
      (active as any).dirty = true;
      active.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
    } else {
      if ((active as any)._originalFill === undefined && typeof active.fill === 'string') {
        (active as any)._originalFill = active.fill;
      }
      if ((active as any)._originalOpacity === undefined && active.opacity !== undefined) {
        (active as any)._originalOpacity = active.opacity;
      }

      (active as any)._activeFilterPreset = presetId;
      (active as any)._filterIntensity = intensity;

      if (presetId === 'mono' || presetId === 'grayscale' || presetId === 'blackwhite') {
        active.set('fill', '#333333');
      } else if (presetId === 'sepia' || presetId === 'warm') {
        active.set('fill', '#8B5A2B');
      } else if (presetId === 'cool') {
        active.set('fill', '#2563EB');
      } else if (presetId === 'solar') {
        active.set('fill', '#D97706');
      } else if (presetId === 'vivid') {
        active.set('fill', '#DC2626');
      } else if (presetId === 'soft') {
        active.set('fill', '#F472B6');
        active.set('opacity', 0.85);
      } else if (presetId === 'vintage') {
        active.set('fill', '#92400E');
      } else if (presetId === 'noir') {
        active.set('fill', '#18181B');
      } else if (presetId === 'drama') {
        active.set('fill', '#4338CA');
      } else if (presetId === 'invert') {
        const currentFill = typeof active.fill === 'string' ? active.fill : '#000000';
        if (currentFill.startsWith('#') && currentFill.length === 7) {
          const num = parseInt(currentFill.slice(1), 16);
          const inv = 0xffffff ^ num;
          active.set('fill', '#' + inv.toString(16).padStart(6, '0'));
        }
      } else if (presetId === 'none') {
        if ((active as any)._originalFill !== undefined) {
          active.set('fill', (active as any)._originalFill);
        }
        if ((active as any)._originalOpacity !== undefined) {
          active.set('opacity', (active as any)._originalOpacity);
        }
      }
      (active as any).dirty = true;
      active.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
    }
  }

  public applyImageAdjustment(
    adjustments: {
      brightness?: number;
      contrast?: number;
      saturation?: number;
      vibrance?: number;
      blur?: number;
      hue?: number;
      warmth?: number;
    },
    targetObj?: FabricObject | null
  ): void {
    if (!this.canvas) return;
    const target = targetObj || this.canvas.getActiveObject() || (this.canvas.backgroundImage instanceof FabricImage ? this.canvas.backgroundImage : null);
    if (!target) return;

    const targetImages = this.getImagesFromObject(target);

    if (targetImages.length > 0) {
      // Keep raster images on the pixel-filter path only; legacy vector blur
      // metadata must not be applied on top of the filtered bitmap.
      (target as any)._blurAmount = 0;
      for (const targetImage of targetImages) {
        (targetImage as any)._blurAmount = 0;
        const stored = (targetImage as any)._adjustments || {
          brightness: 0,
          contrast: 0,
          saturation: 0,
          vibrance: 0,
          hue: 0,
          warmth: 0,
          blur: 0,
        };

        const updated = { ...stored, ...adjustments };
        (targetImage as any)._adjustments = updated;
        this.reapplyCombinedImageFilters(targetImage);
      }

      (target as any)._adjustments = { ...((target as any)._adjustments || {}), ...adjustments };
      (target as any).dirty = true;
      target.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
    } else {
      const stored = (target as any)._adjustments || {
        brightness: 0,
        contrast: 0,
        saturation: 0,
        vibrance: 0,
        hue: 0,
        warmth: 0,
        blur: 0,
      };
      const updated = { ...stored, ...adjustments };
      (target as any)._adjustments = updated;

      if ((target as any)._originalOpacity === undefined && target.opacity !== undefined) {
        (target as any)._originalOpacity = target.opacity;
      }
      const baseOpacity = (target as any)._originalOpacity ?? 1;
      const opacityDelta = (updated.brightness || 0) / 200;
      target.set('opacity', Math.max(0.05, Math.min(1, baseOpacity + opacityDelta)));

      (target as any).dirty = true;
      target.setCoords();
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
    }
  }

  public getImageAdjustments(): {
    brightness: number;
    contrast: number;
    saturation: number;
    vibrance: number;
    hue: number;
    warmth: number;
    blur: number;
    activeFilter: string;
    intensity: number;
  } {
    if (!this.canvas) return { brightness: 0, contrast: 0, saturation: 0, vibrance: 0, hue: 0, warmth: 0, blur: 0, activeFilter: 'none', intensity: 100 };
    const active = this.canvas.getActiveObject() || (this.canvas.backgroundImage instanceof FabricImage ? this.canvas.backgroundImage : null);
    if (!active) return { brightness: 0, contrast: 0, saturation: 0, vibrance: 0, hue: 0, warmth: 0, blur: 0, activeFilter: 'none', intensity: 100 };

    const targetImage = this.getImagesFromObject(active)[0] || null;
    const refObj = targetImage || active;

    const adj = (refObj as any)._adjustments || {};
    return {
      brightness: adj.brightness ?? 0,
      contrast: adj.contrast ?? 0,
      saturation: adj.saturation ?? 0,
      vibrance: adj.vibrance ?? 0,
      hue: adj.hue ?? 0,
      warmth: adj.warmth ?? 0,
      blur: adj.blur ?? 0,
      activeFilter: (refObj as any)._activeFilterPreset || (active as any)._activeFilterPreset || 'none',
      intensity: Math.round(((refObj as any)._filterIntensity ?? (active as any)._filterIntensity ?? 1) * 100),
    };
  }

  public toggleBulletList(): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active || !this.isTextObject(active)) return;

    const currentText = active.text || '';
    const lines = currentText.split('\n');
    const hasBullets = lines.every((l) => l.trim().startsWith('• ') || l.trim() === '');

    const newLines = lines.map((line) => {
      if (hasBullets) {
        return line.replace(/^•\s*/, '');
      } else {
        return line.trim() ? `• ${line}` : line;
      }
    });

    active.set('text', newLines.join('\n'));
    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  // --- Layer Order ---

  public bringForward(): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;
    this.canvas.bringObjectForward(active);
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifyLayers();
  }

  public sendBackward(): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;
    this.canvas.sendObjectBackwards(active);
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifyLayers();
  }

  public bringToFront(): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;
    this.canvas.bringObjectToFront(active);
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifyLayers();
  }

  public sendToBack(): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;
    this.canvas.sendObjectToBack(active);
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifyLayers();
  }

  // --- Alignment & Distribution Engine ---

  public alignSelected(type: AlignmentType, relativeTo: 'page' | 'selection' = 'page'): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active) return;

    const canvasWidth = this.dimensions.widthPx || 1063;
    const canvasHeight = this.dimensions.heightPx || 591;

    if (active instanceof ActiveSelection && relativeTo === 'selection') {
      // Multi-object alignment relative to the selection's own outer bounds
      const objects = active.getObjects().filter((o) => !o.get('isGuide' as any));
      if (objects.length < 2) return;

      // Temporarily discard active selection so objects are in canvas space
      this.canvas.discardActiveObject();

      const bounds = objects.map((o) => {
        o.setCoords();
        const b = o.getBoundingRect();
        return {
          obj: o,
          bound: b,
          deltaX: (o.left ?? 0) - b.left,
          deltaY: (o.top ?? 0) - b.top,
        };
      });

      const selMinLeft = Math.min(...bounds.map((b) => b.bound.left));
      const selMaxRight = Math.max(...bounds.map((b) => b.bound.left + b.bound.width));
      const selMinTop = Math.min(...bounds.map((b) => b.bound.top));
      const selMaxBottom = Math.max(...bounds.map((b) => b.bound.top + b.bound.height));
      const selCenterX = selMinLeft + (selMaxRight - selMinLeft) / 2;
      const selCenterY = selMinTop + (selMaxBottom - selMinTop) / 2;

      bounds.forEach(({ obj, bound, deltaX, deltaY }) => {
        switch (type) {
          case 'left':
            obj.set('left', selMinLeft + deltaX);
            break;
          case 'center':
          case 'center-h':
            obj.set('left', selCenterX - bound.width / 2 + deltaX);
            break;
          case 'right':
            obj.set('left', selMaxRight - bound.width + deltaX);
            break;
          case 'top':
            obj.set('top', selMinTop + deltaY);
            break;
          case 'middle':
          case 'center-v':
            obj.set('top', selCenterY - bound.height / 2 + deltaY);
            break;
          case 'bottom':
            obj.set('top', selMaxBottom - bound.height + deltaY);
            break;
          case 'center-both':
            obj.set({
              left: selCenterX - bound.width / 2 + deltaX,
              top: selCenterY - bound.height / 2 + deltaY,
            });
            break;
        }
        obj.setCoords();
      });

      const newSel = new ActiveSelection(objects, { canvas: this.canvas });
      this.canvas.setActiveObject(newSel);
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      return;
    }

    // Align active selection or single object to page / canvas boundaries
    active.setCoords();
    const bound = active.getBoundingRect();
    const currentLeft = active.left ?? 0;
    const currentTop = active.top ?? 0;
    const deltaX = currentLeft - bound.left;
    const deltaY = currentTop - bound.top;

    const bleedPx = Math.max(0, Number(this.dimensions.bleedPx) || 0);
    const trimWidth = this.dimensions.widthPx || 1063;
    const trimHeight = this.dimensions.heightPx || 591;

    let targetBoundLeft = bound.left;
    let targetBoundTop = bound.top;

    switch (type) {
      case 'left':
        targetBoundLeft = bleedPx;
        break;
      case 'center':
      case 'center-h':
        targetBoundLeft = bleedPx + (trimWidth - bound.width) / 2;
        break;
      case 'right':
        targetBoundLeft = bleedPx + trimWidth - bound.width;
        break;
      case 'top':
        targetBoundTop = bleedPx;
        break;
      case 'middle':
      case 'center-v':
        targetBoundTop = bleedPx + (trimHeight - bound.height) / 2;
        break;
      case 'bottom':
        targetBoundTop = bleedPx + trimHeight - bound.height;
        break;
      case 'center-both':
        targetBoundLeft = bleedPx + (trimWidth - bound.width) / 2;
        targetBoundTop = bleedPx + (trimHeight - bound.height) / 2;
        break;
    }

    active.set({
      left: Math.round(targetBoundLeft + deltaX),
      top: Math.round(targetBoundTop + deltaY),
    });
    active.setCoords();
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
  }

  public distributeSelected(direction: 'horizontal' | 'vertical'): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active || !(active instanceof ActiveSelection)) return;

    const objects = active.getObjects().filter((o) => !o.get('isGuide' as any));
    if (objects.length < 3) return;

    this.canvas.discardActiveObject();

    const items = objects.map((obj) => {
      obj.setCoords();
      const b = obj.getBoundingRect();
      return {
        obj,
        bound: b,
        centerX: b.left + b.width / 2,
        centerY: b.top + b.height / 2,
        deltaX: (obj.left ?? 0) - b.left,
        deltaY: (obj.top ?? 0) - b.top,
      };
    });

    if (direction === 'horizontal') {
      items.sort((a, b) => a.centerX - b.centerX);
      const firstCenter = items[0].centerX;
      const lastCenter = items[items.length - 1].centerX;
      const step = (lastCenter - firstCenter) / (items.length - 1);

      for (let i = 1; i < items.length - 1; i++) {
        const targetCenterX = firstCenter + step * i;
        const targetLeft = targetCenterX - items[i].bound.width / 2;
        items[i].obj.set('left', targetLeft + items[i].deltaX);
        items[i].obj.setCoords();
      }
    } else {
      items.sort((a, b) => a.centerY - b.centerY);
      const firstCenter = items[0].centerY;
      const lastCenter = items[items.length - 1].centerY;
      const step = (lastCenter - firstCenter) / (items.length - 1);

      for (let i = 1; i < items.length - 1; i++) {
        const targetCenterY = firstCenter + step * i;
        const targetTop = targetCenterY - items[i].bound.height / 2;
        items[i].obj.set('top', targetTop + items[i].deltaY);
        items[i].obj.setCoords();
      }
    }

    const newSel = new ActiveSelection(objects, { canvas: this.canvas });
    this.canvas.setActiveObject(newSel);
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
  }

  public spaceEvenlySelected(direction: 'horizontal' | 'vertical'): void {
    if (!this.canvas) return;
    const active = this.canvas.getActiveObject();
    if (!active || !(active instanceof ActiveSelection)) return;

    const objects = active.getObjects().filter((o) => !o.get('isGuide' as any));
    if (objects.length < 3) return;

    this.canvas.discardActiveObject();

    const items = objects.map((obj) => {
      obj.setCoords();
      const b = obj.getBoundingRect();
      return {
        obj,
        bound: b,
        deltaX: (obj.left ?? 0) - b.left,
        deltaY: (obj.top ?? 0) - b.top,
      };
    });

    if (direction === 'horizontal') {
      items.sort((a, b) => a.bound.left - b.bound.left);
      const minLeft = items[0].bound.left;
      const maxRight = items[items.length - 1].bound.left + items[items.length - 1].bound.width;
      const totalWidths = items.reduce((sum, item) => sum + item.bound.width, 0);
      const totalGap = maxRight - minLeft - totalWidths;
      const gap = totalGap / (items.length - 1);

      let currentLeft = minLeft;
      for (let i = 0; i < items.length; i++) {
        items[i].obj.set('left', currentLeft + items[i].deltaX);
        items[i].obj.setCoords();
        currentLeft += items[i].bound.width + gap;
      }
    } else {
      items.sort((a, b) => a.bound.top - b.bound.top);
      const minTop = items[0].bound.top;
      const maxBottom = items[items.length - 1].bound.top + items[items.length - 1].bound.height;
      const totalHeights = items.reduce((sum, item) => sum + item.bound.height, 0);
      const totalGap = maxBottom - minTop - totalHeights;
      const gap = totalGap / (items.length - 1);

      let currentTop = minTop;
      for (let i = 0; i < items.length; i++) {
        items[i].obj.set('top', currentTop + items[i].deltaY);
        items[i].obj.setCoords();
        currentTop += items[i].bound.height + gap;
      }
    }

    const newSel = new ActiveSelection(objects, { canvas: this.canvas });
    this.canvas.setActiveObject(newSel);
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
  }

  public centerObjectOnCanvas(obj: FabricObject): void {
    const bleedPx = Math.max(0, Number(this.dimensions.bleedPx) || 0);
    const trimW = this.dimensions.widthPx || 1063;
    const trimH = this.dimensions.heightPx || 591;

    obj.setCoords();
    const bound = obj.getBoundingRect();
    const currentLeft = obj.left ?? 0;
    const currentTop = obj.top ?? 0;
    const deltaX = currentLeft - bound.left;
    const deltaY = currentTop - bound.top;

    const targetBoundLeft = bleedPx + (trimW - bound.width) / 2;
    const targetBoundTop = bleedPx + (trimH - bound.height) / 2;

    obj.set({
      left: Math.round(targetBoundLeft + deltaX),
      top: Math.round(targetBoundTop + deltaY),
    });
    obj.setCoords();
  }

  // --- Canva-style non-destructive Text Curve ------------------------------
  //
  // ADDITIVE FEATURE ONLY.
  // Existing text/stroke/shadow/frame/image code is intentionally untouched.
  // Curved text remains a real editable Textbox/IText using Fabric's native
  // text-on-path support.

  private isCurveTextObject(
    obj: FabricObject | null | undefined
  ): obj is Textbox | IText {
    if (!obj) return false;

    const type = String((obj as any).type || '')
      .toLowerCase()
      .replace(/[-_\s]/g, '');

    return (
      obj instanceof Textbox ||
      obj instanceof IText ||
      type === 'textbox' ||
      type === 'itext' ||
      type === 'text'
    );
  }

  /**
   * Measures curved text as one unwrapped line.
   * This is used only by the curve engine and does not change normal Textbox
   * wrapping behavior.
   */
  private measureCurvedTextSingleLineWidth(
    text: Textbox | IText,
    fontSize: number
  ): number {
    const rawText = String((text as any).text || '')
      .replace(/\r?\n+/g, ' ');

    if (!rawText) {
      return Math.max(1, fontSize * 0.5);
    }

    if (typeof document !== 'undefined') {
      try {
        const measurementCanvas = document.createElement('canvas');
        const ctx = measurementCanvas.getContext('2d');

        if (ctx) {
          const fontStyle = String(
            (text as any).fontStyle || 'normal'
          );
          const fontWeight = String(
            (text as any).fontWeight || 'normal'
          );
          const fontFamily = String(
            (text as any).fontFamily || 'sans-serif'
          );

          ctx.font =
            `${fontStyle} ${fontWeight} ${fontSize}px ${fontFamily}`;

          let width = ctx.measureText(rawText).width;

          const charSpacing =
            Number((text as any).charSpacing) || 0;

          if (charSpacing !== 0 && rawText.length > 1) {
            width +=
              (rawText.length - 1) *
              ((charSpacing / 1000) * fontSize);
          }

          return Math.max(1, width);
        }
      } catch {
        // Fall through to Fabric approximation below.
      }
    }

    const currentFontSize = Math.max(
      1,
      Number((text as any).fontSize) || fontSize || 16
    );

    const currentWidth = Math.max(
      1,
      Number(
        typeof (text as any).calcTextWidth === 'function'
          ? (text as any).calcTextWidth()
          : text.width
      ) || 1
    );

    return Math.max(
      1,
      currentWidth * (fontSize / currentFontSize)
    );
  }

  /**
   * Convert Canva's -100..100 Curve slider into a practical circular arc.
   *
   * Canva does NOT treat 100 as a literal 360-degree circle. A short word at
   * 100 remains an editable arch, like the reference screenshots.
   *
   * Geometry:
   *   25  ~= 30°
   *   50  ~= 60°
   *   75  ~= 90°
   *   100 ~= 120°
   *
   * The radius is calculated from the actual text width, so the letters stay
   * evenly spaced rather than being squeezed into a fixed small circle.
  /**
   * Canonical curve arc angle mapping.
   */
  public getCurveArcAngle(amount: number): number {
    return getCurveArcAngle(amount);
  }

  /**
   * Creates the native Fabric path used by text.
   *
   * Curve uses Canva-style strength:
   *   0     = straight
   *   +100  = complete 360-degree circle (upward)
   *   -100  = complete 360-degree circle (downward)
   *   -99..99 = progressive Canva-style arcs
   */
  private buildTextCurvePath(
    text: Textbox | IText,
    amount: number
  ): {
    path: Path;
    radius: number;
    direction: 1 | -1;
  } {
    const isCircle = Math.abs(amount) >= 99.5;
    const direction: 1 | -1 = amount >= 0 ? 1 : -1;
    const arcAngle = this.getCurveArcAngle(amount);

    const baseFontSize =
      Number(text.get('curveBaseFontSize' as any)) ||
      Math.max(1, Number((text as any).fontSize) || 36);

    const measuredTextWidth = this.measureCurvedTextSingleLineWidth(
      text,
      baseFontSize
    );

    let radius: number;
    let pathData: string;

    if (isCircle) {
      // Circle mode (exactly 100 / -100):
      // Full 360-degree circle with circumference giving letters ample breathing room.
      const circleCircumference = Math.max(
        measuredTextWidth * 1.25,
        baseFontSize * 5.5
      );
      radius = Math.max(
        baseFontSize * 1.5,
        circleCircumference / (2 * Math.PI)
      );

      // In Fabric text-on-path, centered text with textAlign: 'center' sits at
      // pathLength / 2 (the midpoint of the path).
      // For direction > 0 (bend upward), we want apex at top (12 o'clock, 0, -radius).
      // So path starts at bottom (0, radius), sweeps clockwise through top (0, -radius) back to bottom.
      // For direction < 0 (bend downward), apex is at bottom (0, radius).
      // So path starts at top (0, -radius), sweeps counter-clockwise through bottom (0, radius) back to top.
      if (direction > 0) {
        pathData =
          `M 0 ${radius} ` +
          `A ${radius} ${radius} 0 0 1 0 ${-radius} ` +
          `A ${radius} ${radius} 0 0 1 0 ${radius}`;
      } else {
        pathData =
          `M 0 ${-radius} ` +
          `A ${radius} ${radius} 0 0 0 0 ${radius} ` +
          `A ${radius} ${radius} 0 0 0 0 ${-radius}`;
      }
    } else {
      // Standard Canva-style arc (-99..99):
      // Calculate radius from measured single line width so glyphs never overlap.
      const requiredArcLength = measuredTextWidth * 1.08;
      const minRadiusFromText = requiredArcLength / arcAngle;
      radius = Math.max(baseFontSize * 1.25, minRadiusFromText);

      const centerAngle =
        direction > 0 ? -Math.PI / 2 : Math.PI / 2;
      const startAngle = centerAngle - arcAngle / 2;
      const endAngle = centerAngle + arcAngle / 2;

      const sx = Math.cos(startAngle) * radius;
      const sy = Math.sin(startAngle) * radius;
      const ex = Math.cos(endAngle) * radius;
      const ey = Math.sin(endAngle) * radius;

      const largeArc = arcAngle > Math.PI ? 1 : 0;
      const sweep = direction > 0 ? 1 : 0;

      pathData =
        `M ${sx} ${sy} ` +
        `A ${radius} ${radius} 0 ${largeArc} ${sweep} ${ex} ${ey}`;
    }

    const path = new Path(pathData, {
      fill: '',
      stroke: 'transparent',
      strokeWidth: 0,
      selectable: false,
      evented: false,
      objectCaching: false,
    });

    return {
      path,
      radius,
      direction,
    };
  }

  /**
   * Keeps curved text on a single line and reduces font size only when the
   * sentence becomes longer than the available curve length.
   *
   * Normal straight text is never affected by this helper.
   */
  private autoFitCurvedTextToPath(
    text: Textbox | IText
  ): boolean {
    const curve =
      Number(text.get('curve' as any) ?? 0);

    const curveMode =
      String(text.get('curveMode' as any) ?? '');

    const radius = Math.max(
      0,
      Number(text.get('curveRadius' as any) ?? 0)
    );

    if (
      !Boolean((text as any).path) ||
      radius <= 0 ||
      Math.abs(curve) <= 0.001 ||
      curveMode === 'none'
    ) {
      return false;
    }

    const currentFontSize = Math.max(
      1,
      Number((text as any).fontSize) || 16
    );

    let baseFontSize =
      Number(text.get('curveBaseFontSize' as any));

    if (
      !Number.isFinite(baseFontSize) ||
      baseFontSize <= 0
    ) {
      baseFontSize = currentFontSize;

      text.set(
        'curveBaseFontSize' as any,
        baseFontSize
      );
    }

    const isCircle = Math.abs(curve) >= 99.5;
    const arcAngle = this.getCurveArcAngle(curve);

    // Keep safe margins along the curve length so text doesn't overlap
    const pathArcLength = radius * arcAngle;
    const availableLength = isCircle
      ? pathArcLength * 0.85
      : pathArcLength * 0.96;

    const beforeCenter =
      text.getCenterPoint();

    const measuredAtBase =
      this.measureCurvedTextSingleLineWidth(
        text,
        baseFontSize
      );

    let nextFontSize =
      baseFontSize;

    if (measuredAtBase > availableLength) {
      nextFontSize = Math.max(
        6,
        Math.floor(
          baseFontSize *
          (availableLength / measuredAtBase) *
          100
        ) / 100
      );
    }

    let fittedWidth =
      this.measureCurvedTextSingleLineWidth(
        text,
        nextFontSize
      );

    // One correction pass for fonts with unusual metrics.
    if (
      fittedWidth > availableLength * 1.001 &&
      nextFontSize > 6
    ) {
      nextFontSize = Math.max(
        6,
        Math.floor(
          nextFontSize *
          (availableLength / fittedWidth) *
          100
        ) / 100
      );

      fittedWidth =
        this.measureCurvedTextSingleLineWidth(
          text,
          nextFontSize
        );
    }

    const horizontalRoom = Math.max(
      8,
      nextFontSize * 0.35
    );

    text.set({
      fontSize: nextFontSize,
      width: Math.max(
        24,
        Math.ceil(
          fittedWidth + horizontalRoom
        )
      ),
      splitByGrapheme: false,
      objectCaching: false,
      dirty: true,
    } as any);

    if (
      typeof (text as any).initDimensions === 'function'
    ) {
      (text as any).initDimensions();
    }

    const artworkDpi = Math.max(
      72,
      Number(this.dimensions.dpi) || 96
    );

    text.set(
      'fontSizePt' as any,
      (nextFontSize * 72) / artworkDpi
    );

    text.setPositionByOrigin(
      beforeCenter,
      'center',
      'center'
    );

    text.setCoords();

    return (
      Math.abs(
        nextFontSize - currentFontSize
      ) > 0.001
    );
  }

  /**
   * Public API used by TextEffectsPanel.
   *
   * The same Fabric Textbox/IText instance is preserved, so fill, stroke,
   * shadow, effects, id, layer order, rotation and all existing properties
   * remain intact.
   */
  public applyTextCurve(
    value: number
  ): void {
    if (!this.canvas) return;

    const active =
      this.canvas.getActiveObject();

    if (!this.isCurveTextObject(active)) {
      return;
    }

    const curve = Math.max(
      -100,
      Math.min(100, Number(value) || 0)
    );

    if (Math.abs(curve) < 0.5) {
      this.removeTextCurve();
      return;
    }

    const text =
      active as Textbox | IText;

    const oldMode =
      String(text.get('curveMode' as any) ?? '');

    const originalWidth =
      Number(
        text.get(
          'curveOriginalTextboxWidth' as any
        )
      );

    if (
      !Number.isFinite(originalWidth) ||
      originalWidth <= 0 ||
      oldMode === 'none' ||
      !oldMode
    ) {
      text.set(
        'curveOriginalTextboxWidth' as any,
        Math.max(
          24,
          Number(text.width) || 100
        )
      );
    }

    const existingBaseFont =
      Number(
        text.get(
          'curveBaseFontSize' as any
        )
      );

    if (
      !Number.isFinite(existingBaseFont) ||
      existingBaseFont <= 0 ||
      oldMode === 'none' ||
      !oldMode
    ) {
      text.set(
        'curveBaseFontSize' as any,
        Math.max(
          1,
          Number((text as any).fontSize) || 16
        )
      );
    }

    const existingAlign = text.get('curveOriginalTextAlign' as any);
    if (!existingAlign || oldMode === 'none' || !oldMode) {
      text.set(
        'curveOriginalTextAlign' as any,
        text.textAlign || 'center'
      );
    }

    text.setCoords();

    const beforeCenter =
      text.getCenterPoint();

    const {
      path,
      radius,
      direction,
    } = this.buildTextCurvePath(
      text,
      curve
    );

    text.set({
      path,
      pathAlign: 'center' as any,
      pathSide:
        direction > 0
          ? 'left'
          : 'right' as any,
      pathStartOffset: 0,
      textAlign: 'center',
      objectCaching: false,
      dirty: true,
    } as any);

    text.set(
      'curve' as any,
      curve
    );
    text.set(
      'curveMode' as any,
      'fabric-text-path'
    );
    text.set(
      'curveRadius' as any,
      radius
    );
    text.set(
      'curveDirection' as any,
      direction > 0
        ? 'up'
        : 'down'
    );
    text.set(
      'textShape' as any,
      'curve'
    );

    this.autoFitCurvedTextToPath(
      text
    );

    if (
      typeof (text as any).initDimensions === 'function'
    ) {
      (text as any).initDimensions();
    }

    text.setPositionByOrigin(
      beforeCenter,
      'center',
      'center'
    );

    text.setCoords();

    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  /**
   * Removes only the curve and restores the original straight Textbox width
   * and preferred font size. No other text styling is changed.
   */
  public removeTextCurve(): void {
    if (!this.canvas) return;

    const active =
      this.canvas.getActiveObject();

    if (!this.isCurveTextObject(active)) {
      return;
    }

    const text =
      active as Textbox | IText;

    text.setCoords();

    const beforeCenter =
      text.getCenterPoint();

    const originalWidth =
      Number(
        text.get(
          'curveOriginalTextboxWidth' as any
        )
      );

    const originalFontSize =
      Number(
        text.get(
          'curveBaseFontSize' as any
        )
      );

    const originalAlign = text.get('curveOriginalTextAlign' as any);

    text.set({
      path: undefined,
      pathStartOffset: 0,
      objectCaching: false,
      dirty: true,
    } as any);

    text.set(
      'curve' as any,
      0
    );
    text.set(
      'curveMode' as any,
      'none'
    );
    text.set(
      'curveRadius' as any,
      0
    );
    text.set(
      'curveDirection' as any,
      'none'
    );
    text.set(
      'textShape' as any,
      'none'
    );

    if (
      Number.isFinite(originalFontSize) &&
      originalFontSize > 0
    ) {
      text.set({
        fontSize: originalFontSize,
        dirty: true,
      });

      text.set(
        'fontSizePt' as any,
        (originalFontSize * 72) /
        Math.max(
          72,
          Number(this.dimensions.dpi) || 96
        )
      );
    }

    if (
      Number.isFinite(originalWidth) &&
      originalWidth > 0
    ) {
      text.set({
        width: originalWidth,
        dirty: true,
      } as any);
    }

    if (originalAlign) {
      text.set('textAlign', originalAlign);
    }

    text.set(
      'curveBaseFontSize' as any,
      undefined
    );
    text.set(
      'curveOriginalTextboxWidth' as any,
      undefined
    );
    text.set(
      'curveOriginalTextAlign' as any,
      undefined
    );

    if (
      typeof (text as any).initDimensions === 'function'
    ) {
      (text as any).initDimensions();
    }

    text.setPositionByOrigin(
      beforeCenter,
      'center',
      'center'
    );

    text.setCoords();

    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  // --- Rich Textbox Inserter ---

  public async addText(options?: AddTextOptions): Promise<void> {
    if (!this.canvas) return;

    this.enableSelectionMode();

    const requestedFontFamily = options?.fontFamily || 'Inter, sans-serif';
    const requestedFontName = requestedFontFamily
      .split(',')[0]
      .trim()
      .replace(/^['"]|['"]$/g, '');
    const fontItem = POPULAR_FONTS.find(
      (f) =>
        f.family === requestedFontFamily ||
        f.name === requestedFontFamily ||
        f.family === requestedFontName ||
        f.name === requestedFontName
    );

    const textWidth = options?.width || 420;
    const artworkDpi = Math.max(72, Number(this.dimensions.dpi) || 96);
    const fontSize = options?.fontSizePt
      ? (options.fontSizePt * artworkDpi) / 72
      : options?.fontSize || 36;

    const text = new Textbox(options?.text ?? 'Add text here', {
      left: 0,
      top: 0,
      width: textWidth,
      fontSize,
      fontFamily: requestedFontFamily,
      fontWeight: options?.fontWeight || 'normal',
      fontStyle: (options?.fontStyle as '' | 'normal' | 'italic' | 'oblique') || 'normal',
      fill: options?.fill || '#0f172a',
      textAlign: options?.textAlign || 'left',
      cornerColor: '#ffffff',
      cornerStrokeColor: '#8b3dff',
      borderColor: '#8b3dff',
      cornerStyle: 'circle',
      cornerSize: 12,
      transparentCorners: false,
      padding: 6,
      splitByGrapheme: false,
      selectionColor: 'rgba(139, 61, 255, 0.35)',
      cursorColor: '#000000',
      cursorWidth: 2,
      hoverCursor: 'move',
      moveCursor: 'move',
      // Render directly from vector glyphs so text stays sharp across zooms and retina displays
      objectCaching: false,
      noScaleCache: false,
      stroke: null,
      strokeWidth: 0,
      strokeUniform: true,
      paintFirst: 'fill',
      strokeLineJoin: 'round',
      strokeLineCap: 'round',
      lockScalingFlip: true,
      lockUniScaling: false,
      centeredScaling: false,
    });

    // Apply preset stroke if provided, or default to no border
    const rawOpts = options as any;
    const presetStroke = rawOpts?.stroke;
    const presetStrokeWidth = Number(rawOpts?.strokeWidth || 0);

    if (presetStroke && presetStrokeWidth > 0 && presetStroke !== 'transparent') {
      text.set({
        stroke: presetStroke,
        strokeWidth: presetStrokeWidth,
        strokeUniform: true,
      });
      text.set('baseStrokeWidth' as any, presetStrokeWidth);
      text.set('_userStrokeEnabled' as any, true);
    } else {
      text.set({
        stroke: 'transparent',
        strokeWidth: 0,
        strokeDashArray: null,
        strokeUniform: true,
      });
      text.set('baseStrokeWidth' as any, 0);
      text.set('_userStrokeEnabled' as any, false);
    }

    if (rawOpts?.shadow) {
      try {
        text.set('shadow', new Shadow(rawOpts.shadow));
      } catch {
        // ignore
      }
    }

    if (rawOpts?.charSpacing !== undefined) {
      text.set('charSpacing', Number(rawOpts.charSpacing));
    }

    if (rawOpts?.lineHeight !== undefined) {
      text.set('lineHeight', Number(rawOpts.lineHeight));
    }

    if (rawOpts?.fill && typeof rawOpts.fill === 'object' && rawOpts.fill.type === 'linear') {
      try {
        text.set('fill', new Gradient(rawOpts.fill));
      } catch {
        // ignore
      }
    }

    text.set(
      'fontSizePt' as any,
      options?.fontSizePt || (fontSize * 72) / artworkDpi
    );
    text.set('strokePosition' as any, 'outside');
    text.set('sourceType' as any, 'vector-text');

    this.ensureObjectId(text, options?.name || 'Text Layer');
    applyCanvaControlsToObject(text);
    this.canvas.add(text);

    if (options?.left !== undefined || options?.top !== undefined) {
      if (options?.left !== undefined) text.set('left', options.left);
      if (options?.top !== undefined) text.set('top', options.top);
      text.setCoords();
    } else {
      this.centerObjectOnCanvas(text);
    }

    this.canvas.setActiveObject(text);
    if (options?.startEditing) {
      text.enterEditing();
      text.selectAll();
    }
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();

    // Do not block insertion while a web font downloads. Fabric displays the
    // text immediately with the browser fallback, then remeasures it once the
    // requested font is ready. This removes the intermittent first-click lag.
    if (fontItem) {
      void loadFont(fontItem)
        .then(() => {
          if (!this.canvas || !this.canvas.getObjects().includes(text)) return;

          text.set({
            fontFamily: requestedFontFamily,
            dirty: true,
          });
          text.initDimensions();
          text.setCoords();
          this.canvas.requestRenderAll();

          if (this.canvas.getActiveObject() === text) {
            this.notifySelection();
          }
        })
        .catch((error) => {
          console.warn(`Could not load font ${fontItem.family}:`, error);
        });
    } else if (rawOpts?.fontUrl) {
      void loadCustomFont(
        requestedFontFamily,
        rawOpts.fontUrl,
        options?.fontWeight || 'normal',
        options?.fontStyle || 'normal'
      )
        .then(() => {
          if (!this.canvas || !this.canvas.getObjects().includes(text)) return;
          text.set({
            fontFamily: requestedFontFamily,
            dirty: true,
          });
          text.initDimensions();
          text.setCoords();
          this.canvas.requestRenderAll();

          if (this.canvas.getActiveObject() === text) {
            this.notifySelection();
          }
        })
        .catch((err) => {
          console.warn(`Could not load custom font ${requestedFontFamily}:`, err);
        });
    }
  }

  // --- Basic Shapes Inserter ---

  public addShape(shapeType: string, color = '#2563eb'): void {
    if (!this.canvas) return;

    this.enableSelectionMode();

    let shapeObj: FabricObject;

    if (shapeType === 'circle') {
      shapeObj = new Circle({
        radius: 90,
        fill: color,
        stroke: null,
        strokeWidth: 0,
        paintFirst: 'fill',
        strokeUniform: true,
        cornerColor: '#ffffff',
        cornerStrokeColor: '#8b3dff',
        borderColor: '#8b3dff',
        cornerStyle: 'circle',
        cornerSize: 12,
        transparentCorners: false,
      });
      shapeObj.set('isShape' as any, true);
      shapeObj.set('shapeType' as any, 'circle');
      shapeObj.set('frameShape' as any, 'circle');
      shapeObj.set('strokePosition' as any, 'inside');
      shapeObj.set('baseStrokeWidth' as any, 0);
      this.ensureObjectId(shapeObj, 'Circle Shape');
    } else if (shapeType === 'triangle') {
      shapeObj = new Triangle({
        width: 180,
        height: 160,
        fill: color,
        stroke: null,
        strokeWidth: 0,
        paintFirst: 'fill',
        strokeUniform: true,
        cornerColor: '#ffffff',
        cornerStrokeColor: '#8b3dff',
        borderColor: '#8b3dff',
        cornerStyle: 'circle',
        cornerSize: 12,
        transparentCorners: false,
      });
      shapeObj.set('isShape' as any, true);
      shapeObj.set('shapeType' as any, 'triangle');
      shapeObj.set('frameShape' as any, 'triangle');
      shapeObj.set('strokePosition' as any, 'inside');
      shapeObj.set('baseStrokeWidth' as any, 0);
      shapeObj.set('originalShapePoints' as any, getTrianglePoints(180, 160));
      shapeObj.set('originalShapeType' as any, 'triangle');
      shapeObj.set('cornerRadius' as any, 0);
      shapeObj.set('_requestedRadius' as any, 0);
      this.ensureObjectId(shapeObj, 'Triangle Shape');
    } else if (shapeType === 'star') {
      shapeObj = new Polygon(
        STAR_POINTS.map((p) => new Point(p.x, p.y)),
        {
          fill: color,
          stroke: null,
          strokeWidth: 0,
          paintFirst: 'fill',
          strokeUniform: true,
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
        }
      );
      shapeObj.set('isShape' as any, true);
      shapeObj.set('shapeType' as any, 'star');
      shapeObj.set('frameShape' as any, 'star');
      shapeObj.set('strokePosition' as any, 'inside');
      shapeObj.set('baseStrokeWidth' as any, 0);
      shapeObj.set('originalShapePoints' as any, STAR_POINTS.map((p) => ({ ...p })));
      shapeObj.set('originalShapeType' as any, 'star');
      shapeObj.set('cornerRadius' as any, 0);
      shapeObj.set('_requestedRadius' as any, 0);
      this.ensureObjectId(shapeObj, 'Star Shape');
    } else if (shapeType === 'hexagon') {
      const hexPoints = getHexagonPoints(90);
      shapeObj = new Polygon(
        hexPoints.map((p) => new Point(p.x, p.y)),
        {
          fill: color,
          stroke: null,
          strokeWidth: 0,
          paintFirst: 'fill',
          strokeUniform: true,
          cornerColor: '#ffffff',
          cornerStrokeColor: '#8b3dff',
          borderColor: '#8b3dff',
          cornerStyle: 'circle',
          cornerSize: 12,
          transparentCorners: false,
        }
      );
      shapeObj.set('isShape' as any, true);
      shapeObj.set('shapeType' as any, 'hexagon');
      shapeObj.set('frameShape' as any, 'hexagon');
      shapeObj.set('strokePosition' as any, 'inside');
      shapeObj.set('baseStrokeWidth' as any, 0);
      shapeObj.set('originalShapePoints' as any, hexPoints);
      shapeObj.set('originalShapeType' as any, 'hexagon');
      shapeObj.set('cornerRadius' as any, 0);
      shapeObj.set('_requestedRadius' as any, 0);
      this.ensureObjectId(shapeObj, 'Hexagon Shape');
    } else {
      // Rectangle / Square
      shapeObj = new Rect({
        width: 240,
        height: 160,
        fill: color,
        rx: 6,
        ry: 6,
        stroke: null,
        strokeWidth: 0,
        paintFirst: 'fill',
        strokeUniform: true,
        cornerColor: '#ffffff',
        cornerStrokeColor: '#8b3dff',
        borderColor: '#8b3dff',
        cornerStyle: 'circle',
        cornerSize: 12,
        transparentCorners: false,
      });
      shapeObj.set('isShape' as any, true);
      shapeObj.set('shapeType' as any, 'rect');
      shapeObj.set('frameShape' as any, 'rect');
      shapeObj.set('strokePosition' as any, 'inside');
      shapeObj.set('baseStrokeWidth' as any, 0);
      shapeObj.set('cornerRadius' as any, 6);
      shapeObj.set('_requestedRadius' as any, 6);
      this.ensureObjectId(shapeObj, 'Rectangle Shape');
    }

    this.canvas.add(shapeObj);
    this.centerObjectOnCanvas(shapeObj);
    this.canvas.setActiveObject(shapeObj);
    this.canvas.requestRenderAll();
    this.notifyChange();
    this.notifySelection();
    this.notifyLayers();
  }

  // --- Subscriptions ---

  public onSelectionChange(cb: SelectionEventCallback): () => void {
    this.selectionListeners.add(cb);
    return () => this.selectionListeners.delete(cb);
  }

  public onCanvasTextClick(cb: (textObj: Textbox | IText) => void): () => void {
    this.canvasTextClickListeners.add(cb);
    return () => this.canvasTextClickListeners.delete(cb);
  }

  public notifyCanvasTextClick(textObj: Textbox | IText): void {
    this.canvasTextClickListeners.forEach((cb) => cb(textObj));
  }

  public onZoomChange(cb: ZoomEventCallback): () => void {
    this.zoomListeners.add(cb);
    return () => this.zoomListeners.delete(cb);
  }

  public onGuidesChange(cb: GuidesEventCallback): () => void {
    this.guidesListeners.add(cb);
    return () => this.guidesListeners.delete(cb);
  }

  public onLayersChange(cb: LayersEventCallback): () => void {
    this.layersListeners.add(cb);
    return () => this.layersListeners.delete(cb);
  }

  public onPreflightChange(cb: PreflightEventCallback): () => void {
    this.preflightListeners.add(cb);
    cb(this.getPreflightReport());
    return () => this.preflightListeners.delete(cb);
  }

  public onChange(cb: CanvasEventCallback): () => void {
    this.changeListeners.add(cb);
    return () => this.changeListeners.delete(cb);
  }

  public getPreflightReport(): PreflightReport {
    return runPreflightCheck(this.canvas, this.dimensions);
  }

  public notifySelection(): void {
    const state = this.extractSelectedState();
    this.selectionListeners.forEach((cb) => cb(state));
  }

  private notifyZoom(): void {
    this.zoomListeners.forEach((cb) => cb(this.zoom));
  }

  private notifyZoomThrottled(): void {
    // Keep zooming inside Fabric's animation-frame path. Updating React state
    // for every wheel event re-renders the complete editor/sidebar and makes
    // zoom look like the artwork is repeatedly refreshing. Notify React once
    // after the gesture settles instead.
    if (this.zoomNotifyTrailingTimer !== null) {
      clearTimeout(this.zoomNotifyTrailingTimer);
    }
    this.zoomNotifyTrailingTimer = setTimeout(() => {
      this.zoomNotifyTrailingTimer = null;
      this.notifyZoom();
    }, 120);
  }

  private notifyGuides(visible: boolean): void {
    this.guidesListeners.forEach((cb) => cb(visible));
  }

  private notifyLayers(): void {
    const layers = this.getLayersList();
    this.layersListeners.forEach((cb) => cb(layers));
    this.notifyPreflight();
  }

  private notifyPreflight(): void {
    if (this.preflightListeners.size === 0) return;
    if (this.preflightDebounceTimer !== null) {
      clearTimeout(this.preflightDebounceTimer);
    }
    this.preflightDebounceTimer = setTimeout(() => {
      this.preflightDebounceTimer = null;
      if (!this.canvas || this.preflightListeners.size === 0) return;
      const report = this.getPreflightReport();
      this.preflightListeners.forEach((cb) => cb(report));
    }, 250);
  }

  public notifyChange(): void {
    this.emitArtworkChange();
    this.notifyPreflight();
    this.scheduleHistorySave();
  }
  private emitArtworkChange(): void {
    this.pageThumbnail = null;
    this.changeListeners.forEach((cb) => cb());
  }

  public getSerializableJson(): Record<string, any> {
    if (!this.canvas) return {};
    return this.canvas.toObject(CUSTOM_CANVAS_PROPERTIES);
  }

  // --- History Engine (Undo / Redo) ---

  public saveHistoryState(): void {
    if (!this.canvas || this.isProcessingHistory) return;
    try {
      const stateJson = JSON.stringify(
        this.canvas.toObject(CUSTOM_CANVAS_PROPERTIES)
      );

      // Prevent duplicate identical states
      if (this.undoStack.length > 0 && this.undoStack[this.undoStack.length - 1] === stateJson) {
        return;
      }

      this.undoStack.push(stateJson);
      if (this.undoStack.length > this.maxHistoryLength) {
        this.undoStack.shift();
      }
      this.redoStack = [];
      this.notifyHistory();
    } catch (e) {
      console.warn('Failed to save history state:', e);
    }
  }

  public scheduleHistorySave(): void {
    if (this.historyDebounceTimer) {
      clearTimeout(this.historyDebounceTimer);
    }
    this.historyDebounceTimer = setTimeout(() => {
      this.saveHistoryState();
    }, 250);
  }

  public restoreFramesAfterLoad(): void {
    if (!this.canvas) return;

    this.canvas.forEachObject((obj) => {
      const isFrameObj =
        Boolean(obj.get('isFrame' as any)) ||
        Boolean(obj.get('isPhotoShapeGroup' as any)) ||
        Boolean(obj.get('isCustomFrame' as any));

      if (isFrameObj || obj.clipPath) {
        obj.set({
          objectCaching: false,
          noScaleCache: false,
          dirty: true,
        });

        if (obj instanceof Group) {
          obj.getObjects().forEach((child) => {
            child.set({
              objectCaching: false,
              noScaleCache: false,
              dirty: true,
            });

            const childClip = child.clipPath as FabricObject | undefined;
            if (childClip) {
              childClip.set({
                originX: 'center',
                originY: 'center',
                absolutePositioned: false,
                objectCaching: false,
                dirty: true,
              } as any);
              childClip.setPositionByOrigin(new Point(0, 0), 'center', 'center');
              childClip.setCoords();
            }
            child.setCoords();
          });
        }

        const clipPath = obj.clipPath as FabricObject | undefined;
        if (clipPath) {
          clipPath.set({
            originX: 'center',
            originY: 'center',
            absolutePositioned: false,
            objectCaching: false,
            dirty: true,
          } as any);
          clipPath.setPositionByOrigin(new Point(0, 0), 'center', 'center');
          clipPath.setCoords();
        }

        obj.setCoords();
      }
    });

    this.canvas.requestRenderAll();
  }

  public async undo(): Promise<void> {
    if (this.isFrameCropping()) {
      await this.exitFrameCropMode(false);
    }
    if (!this.canvas || this.undoStack.length <= 1 || this.isProcessingHistory) return;
    try {
      this.isProcessingHistory = true;
      const currentState = this.undoStack.pop();
      if (currentState) {
        this.redoStack.push(currentState);
      }

      const previousState = this.undoStack[this.undoStack.length - 1];
      if (previousState) {
        const parsedState = JSON.parse(previousState);
        const docSnapshot = parsedState?._documentSnapshot as DocumentHistorySnapshot | undefined;
        if (parsedState && '_documentSnapshot' in parsedState) {
          delete parsedState._documentSnapshot;
        }

        if (docSnapshot) {
          this.setDimensions(docSnapshot.dimensions);
          this.guides.setPrintLayout(docSnapshot.dimensions.printLayout || null);
          for (const cb of this.documentHistoryListeners) {
            await cb(docSnapshot);
          }
        }

        const stage = await stagePage(parsedState);
        try { commitPage(this.canvas, stage); } finally { await stage.dispose(); }
        this.restoreFramesAfterLoad();
        this.syncAllVisualEffects();
        this.refreshCanvasInteractivity();
        this.syncArtworkBoundaryLines();
        this.canvas.requestRenderAll();
        this.notifySelection();
        this.notifyLayers();
        this.notifyPreflight();
        this.emitArtworkChange();
      }
    } catch (e) {
      console.warn('Failed to undo:', e);
    } finally {
      this.isProcessingHistory = false;
      this.notifyHistory();
    }
  }

  public async redo(): Promise<void> {
    if (this.isFrameCropping()) {
      await this.exitFrameCropMode(false);
    }
    if (!this.canvas || this.redoStack.length === 0 || this.isProcessingHistory) return;
    try {
      this.isProcessingHistory = true;
      const nextState = this.redoStack.pop();
      if (nextState) {
        this.undoStack.push(nextState);
        const parsedState = JSON.parse(nextState);
        const docSnapshot = parsedState?._documentSnapshot as DocumentHistorySnapshot | undefined;
        if (parsedState && '_documentSnapshot' in parsedState) {
          delete parsedState._documentSnapshot;
        }

        if (docSnapshot) {
          this.setDimensions(docSnapshot.dimensions);
          this.guides.setPrintLayout(docSnapshot.dimensions.printLayout || null);
          for (const cb of this.documentHistoryListeners) {
            await cb(docSnapshot);
          }
        }

        const stage = await stagePage(parsedState);
        try { commitPage(this.canvas, stage); } finally { await stage.dispose(); }
        this.restoreFramesAfterLoad();
        this.syncAllVisualEffects();
        this.refreshCanvasInteractivity();
        this.syncArtworkBoundaryLines();
        this.canvas.requestRenderAll();
        this.notifySelection();
        this.notifyLayers();
        this.notifyPreflight();
        this.emitArtworkChange();
      }
    } catch (e) {
      console.warn('Failed to redo:', e);
    } finally {
      this.isProcessingHistory = false;
      this.notifyHistory();
    }
  }

  public onDocumentHistoryRestore(
    cb: (snapshot: DocumentHistorySnapshot) => void | Promise<void>
  ): () => void {
    this.documentHistoryListeners.add(cb);
    return () => this.documentHistoryListeners.delete(cb);
  }

  /**
   * Executes a smooth in-place Normal or Smart Resize on the active Fabric canvas,
   * recalculates guides/dimensions without canvas re-initialization, and records an
   * atomic Undo/Redo history snapshot covering dimensions and multi-page artwork.
   */
  public async applyCanvasResize(params: {
    newDimensions: CanvasDimensions;
    mode: ResizeMode;
    beforeSnapshot: DocumentHistorySnapshot;
    buildAfterSnapshot: (activeCanvasJson: Record<string, any>) => DocumentHistorySnapshot;
  }): Promise<ResizeAnalysis> {
    if (!this.canvas) {
      return { warnings: [], adjustedCount: 0, totalObjects: 0 };
    }

    if (this.isFrameCropping()) {
      await this.exitFrameCropMode(false);
    }

    if (this.historyDebounceTimer) {
      clearTimeout(this.historyDebounceTimer);
      this.historyDebounceTimer = null;
    }

    const oldDims = this.dimensions;
    const { newDimensions, mode, beforeSnapshot, buildAfterSnapshot } = params;

    // Ensure pre-resize canvas state sits at top of undo stack tagged with its document snapshot
    if (this.undoStack.length === 0) {
      this.saveHistoryState();
    }
    const lastIdx = this.undoStack.length - 1;
    if (lastIdx >= 0) {
      try {
        const preParsed = JSON.parse(this.undoStack[lastIdx]);
        preParsed._documentSnapshot = beforeSnapshot;
        this.undoStack[lastIdx] = JSON.stringify(preParsed);
      } catch {
        // Ignore if parse fails
      }
    }

    const prevRenderOnAddRemove = this.canvas.renderOnAddRemove;
    this.isProcessingHistory = true;
    this.canvas.renderOnAddRemove = false;

    try {
      this.canvas.discardActiveObject();

      const analysis = resizeFabricCanvasObjects(this.canvas, oldDims, newDimensions, mode);

      this.dimensions = newDimensions;
      this.guides.setPrintLayout(newDimensions.printLayout || null);
      this.guides.updateDimensions(newDimensions);
      this.snapping.updateDimensions(newDimensions);
      this.smartSpacingManager.updateDimensions(newDimensions);

      this.zoom = Math.min(this.zoom, this.getMaxEditorZoom());
      const editorSize = this.getEditorCanvasSize(this.zoom);
      this.canvas.setDimensions({
        width: editorSize.width,
        height: editorSize.height,
      });
      this.canvas.setZoom(this.zoom);
      this.applyEditorViewportTransform(this.zoom);
      this.syncArtworkBoundaryLines();
      this.canvas.calcOffset();
      this.canvas.forEachObject((obj) => obj.setCoords());
      this.canvas.requestRenderAll();

      const activeResizedJson = this.canvas.toObject(CUSTOM_CANVAS_PROPERTIES);
      const afterSnapshot = buildAfterSnapshot(activeResizedJson);
      const afterEntry = JSON.stringify({
        ...activeResizedJson,
        _documentSnapshot: afterSnapshot,
      });

      this.undoStack.push(afterEntry);
      if (this.undoStack.length > this.maxHistoryLength) {
        this.undoStack.shift();
      }
      this.redoStack = [];

      this.notifySelection();
      this.notifyLayers();
      this.notifyPreflight();
      this.notifyBackground();
      this.notifyZoom();
      this.emitArtworkChange();

      return analysis;
    } finally {
      this.canvas.renderOnAddRemove = prevRenderOnAddRemove;
      this.isProcessingHistory = false;
      this.notifyHistory();
    }
  }

  public canUndo(): boolean {
    return this.undoStack.length > 1;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public onHistoryChange(cb: (canUndo: boolean, canRedo: boolean) => void): () => void {
    this.historyListeners.add(cb);
    cb(this.canUndo(), this.canRedo());
    return () => this.historyListeners.delete(cb);
  }

  private notifyHistory(): void {
    const canU = this.canUndo();
    const canR = this.canRedo();
    this.historyListeners.forEach((cb) => cb(canU, canR));
  }

  public extractSelectedState(): SelectedObjectState | null {
    if (!this.canvas) return null;
    const active = this.canvas.getActiveObject();
    if (!active) return null;

    const usesChildStyles = active instanceof Group || active instanceof ActiveSelection;
    const styleSource =
      usesChildStyles
        ? this.getFirstGroupLeaf(active) || active
        : active;

    const isMultiple = active instanceof ActiveSelection;
    const count = usesChildStyles
      ? (active as Group | ActiveSelection).getObjects().length
      : 1;

    const isText = this.isTextObject(active);
    const selectedTextObjects: (Textbox | IText)[] = [];
    const collectSelectedText = (object: FabricObject) => {
      if (this.isTextObject(object)) {
        selectedTextObjects.push(object);
        return;
      }
      if (object instanceof Group || object instanceof ActiveSelection) {
        object.getObjects().forEach(collectSelectedText);
      }
    };
    collectSelectedText(active);
    const textObj = selectedTextObjects[0] || null;
    const normalizedFontFamilies = new Set(
      selectedTextObjects
        .map((object) => String(object.fontFamily || '').replace(/[\"']/g, '').split(',')[0].trim().toLowerCase())
        .filter(Boolean)
    );

    const isImage = active instanceof FabricImage || active.type === 'image' || active.type === 'fabricImage';
    const isFrameObject = Boolean(active.get('isFrame' as any)) ||
      Boolean((active as any).isPhotoShapeGroup) ||
      Boolean((active as any).isCustomFrame);
    const customFramePhoto = active instanceof Group && isFrameObject
      ? active.getObjects().find((object) => object.get('frameRole' as any) === 'photo' || object instanceof FabricImage || object.type === 'image' || object.type === 'fabricImage')
      : null;
    const imageObj = isImage
      ? (active as FabricImage)
      : customFramePhoto instanceof FabricImage || customFramePhoto?.type === 'image' || (customFramePhoto as any)?.type === 'fabricImage'
        ? (customFramePhoto as FabricImage)
        : null;

    const croppedBox = getCroppedElementSelectionBox(active);
    const renderedWidth = croppedBox
      ? Math.round(croppedBox.width * Math.abs(active.scaleX || 1))
      : Math.round((active.width || 0) * (active.scaleX || 1));
    const renderedHeight = croppedBox
      ? Math.round(croppedBox.height * Math.abs(active.scaleY || 1))
      : Math.round((active.height || 0) * (active.scaleY || 1));

    const bleedPx = Math.max(0, Number(this.dimensions.bleedPx) || 0);
    active.setCoords();
    const bound = active.getBoundingRect();
    const artworkPageX = Math.round(bound.left - bleedPx);
    const artworkPageY = Math.round(bound.top - bleedPx);

    let qualityInfo;
    let naturalWidth;
    let naturalHeight;
    let fileSizeBytes;
    let originalSrc;
    let cropX;
    let cropY;
    let cropWidth;
    let cropHeight;
    let isFrame = isFrameObject;
    let frameShape = (active.get('frameShape' as any) as string) || undefined;

    if (imageObj) {
      naturalWidth = (imageObj.get('naturalWidth' as any) as number) || imageObj.width || 400;
      naturalHeight = (imageObj.get('naturalHeight' as any) as number) || imageObj.height || 300;
      fileSizeBytes = (imageObj.get('fileSizeBytes' as any) as number) || 0;
      originalSrc = (imageObj.get('originalSrc' as any) as string) || (imageObj.getSrc ? imageObj.getSrc() : '');
      cropX = (imageObj.get('cropX' as any) as number) || imageObj.cropX || 0;
      cropY = (imageObj.get('cropY' as any) as number) || imageObj.cropY || 0;
      cropWidth = (imageObj.get('cropWidth' as any) as number) || imageObj.width;
      cropHeight = (imageObj.get('cropHeight' as any) as number) || imageObj.height;
      isFrame = isFrameObject || Boolean(imageObj.get('isFrame' as any));
      frameShape = frameShape || (imageObj.get('frameShape' as any) as string) || undefined;

      qualityInfo = calculateImageQuality(
        naturalWidth,
        naturalHeight,
        renderedWidth,
        renderedHeight,
        fileSizeBytes,
        this.dimensions.dpi || 300
      );
    } else {
      naturalWidth = (active.get('naturalWidth' as any) as number) || Math.round(active.width || 400);
      naturalHeight = (active.get('naturalHeight' as any) as number) || Math.round(active.height || 300);
      cropX = (active.get('cropX' as any) as number) || 0;
      cropY = (active.get('cropY' as any) as number) || 0;
      cropWidth = (active.get('cropWidth' as any) as number) || naturalWidth;
      cropHeight = (active.get('cropHeight' as any) as number) || naturalHeight;
    }

    const imageDpiCalc = imageObj ? this.calculateImageDpi(imageObj) : null;

    const isBrushPath =
      Boolean(active.get('isBrushPath' as any)) ||
      Boolean(active.get('isPencilStroke' as any)) ||
      (active instanceof Path && Boolean(active.get('brushType' as any)));
    const brushType = (active.get('brushType' as any) as BrushType) || undefined;
    const sourceType = active.get('sourceType' as any) as string | undefined;
    // Classify vector shapes and empty/placeholder frames as colourable shapes.
    const isShapeObject =
      !isBrushPath &&
      (sourceType === 'shape' ||
        Boolean(active.get('isShape' as any)) ||
        (this.isShapeObject(active) && (!imageObj || Boolean(active.get('isCanvaPlaceholder' as any)))));
    const isCanvaPlaceholder = Boolean(active.get('isCanvaPlaceholder' as any)) ||
      Boolean(imageObj?.get('isCanvaPlaceholder' as any));

    const frameOutline = isFrameObject && active instanceof Group
      ? active.getObjects().find((object) => object.get('frameRole' as any) === 'shape-outline')
      : null;

    return {
      id: active.get('id' as any) as string,
      name: active.get('name' as any) as string,
      type: isMultiple
        ? 'activeSelection'
        : isText
          ? 'textbox'
          : isShapeObject
            ? 'shape'
            : isImage || isFrameObject
              ? 'image'
              : isBrushPath
                ? 'brush'
                : (active.type || 'object').toLowerCase(),
      isMultiple,
      count,
      left: artworkPageX,
      top: artworkPageY,
      width: renderedWidth,
      height: renderedHeight,
      scaleX: Number((active.scaleX || 1).toFixed(2)),
      scaleY: Number((active.scaleY || 1).toFixed(2)),
      angle: Math.round(active.angle || 0),
      opacity: Number((isMultiple
        ? active.getObjects().reduce((total, object) => total + (Number(object.opacity) || 0), 0) /
          Math.max(active.getObjects().length, 1)
        : active.opacity !== undefined ? active.opacity : 1
      ).toFixed(2)),
      fill: (() => {
        const rawFill = usesChildStyles ? styleSource.fill : active.fill;
        const designerGrad = fabricGradientToDesignerGradient(rawFill);
        if (designerGrad) return designerGrad;
        return typeof rawFill === 'string' ? rawFill : '#2563eb';
      })(),
      fillGradient: (() => {
        const rawFill = usesChildStyles ? styleSource.fill : active.fill;
        return fabricGradientToDesignerGradient(rawFill) || undefined;
      })(),
      stroke: (() => {
        if (active.get('_userStrokeEnabled' as any) === false) return 'transparent';
        const rawStroke = frameOutline ? frameOutline.stroke : (usesChildStyles ? styleSource.stroke : active.stroke);
        const designerGrad = fabricGradientToDesignerGradient(rawStroke);
        if (designerGrad) return designerGrad;
        if (typeof rawStroke === 'string' && rawStroke !== 'transparent') return rawStroke;
        return typeof active.stroke === 'string' ? active.stroke : 'transparent';
      })(),
      strokeGradient: (() => {
        if (active.get('_userStrokeEnabled' as any) === false) return undefined;
        const rawStroke = frameOutline ? frameOutline.stroke : (usesChildStyles ? styleSource.stroke : active.stroke);
        return fabricGradientToDesignerGradient(rawStroke) || undefined;
      })(),
      strokeWidth: (() => {
        if (active.get('_userStrokeEnabled' as any) === false) return 0;
        if (frameOutline && (frameOutline.strokeWidth || 0) > 0) {
          return frameOutline.strokeWidth || 0;
        }
        if ((active.strokeWidth || 0) > 0) {
          return active.strokeWidth || 0;
        }
        const rawW = usesChildStyles
          ? styleSource.strokeWidth || active.strokeWidth || 0
          : active.strokeWidth || 0;
        const storedBaseW = (active.get('baseStrokeWidth' as any) ||
          styleSource.get('baseStrokeWidth' as any)) as number | undefined;
        const storedPos = (active.get('strokePosition' as any) ||
          styleSource.get('strokePosition' as any)) as 'inside' | 'outside' | undefined;
        if (typeof storedBaseW === 'number') return storedBaseW;
        if (storedPos === 'outside' && rawW > 0) return Math.round(rawW / 2);
        return rawW;
      })(),
      strokePosition: 'inside',
      strokeDashArray: frameOutline?.strokeDashArray || active.strokeDashArray || styleSource.strokeDashArray || undefined,
      baseStrokeWidth: (() => {
        if (active.get('_userStrokeEnabled' as any) === false) return 0;
        if (frameOutline && (frameOutline.strokeWidth || 0) > 0) {
          return frameOutline.strokeWidth || 0;
        }
        const storedBaseW = (active.get('baseStrokeWidth' as any) ||
          styleSource.get('baseStrokeWidth' as any)) as number | undefined;
        if (typeof storedBaseW === 'number') return storedBaseW;
        const rawW = usesChildStyles
          ? styleSource.strokeWidth || active.strokeWidth || 0
          : active.strokeWidth || 0;
        return rawW;
      })(),
      strokeLineCap:
        (active.strokeLineCap as 'round' | 'square' | 'butt') ||
        (styleSource.strokeLineCap as 'round' | 'square' | 'butt') ||
        undefined,
      strokeLineJoin:
        (active.strokeLineJoin as 'round' | 'bevel' | 'miter') ||
        (styleSource.strokeLineJoin as 'round' | 'bevel' | 'miter') ||
        undefined,
      flipX: Boolean(active.flipX),
      flipY: Boolean(active.flipY),
      isLocked: active.get('isLocked' as any) === true,
      isVisible: active.visible !== false,
      isFrame,
      frameShape,
      isShape: isShapeObject,
      shapeType: isShapeObject ? this.getShapeTypeFromObject(active) : undefined,
      photoFit: isFrame ? ((active.get('photoFit' as any) as 'cover' | 'contain') || 'cover') : undefined,
      isCanvaPlaceholder,
      isBrushPath,
      brushType,
      rx:
        typeof (active as any).cornerRadius === 'number'
          ? (active as any).cornerRadius
          : typeof (active as any)._requestedRadius === 'number'
            ? (active as any)._requestedRadius
            : (active as any).rx || (styleSource as any).rx || 0,
      ry: (active as any).ry || (styleSource as any).ry || 0,
      curve: (active as any).curve || 0,
      paintFirst: (active.paintFirst as 'fill' | 'stroke') || 'fill',
      // Text
      containsText: selectedTextObjects.length > 0,
      hasMixedFonts: normalizedFontFamilies.size > 1,
      text: textObj ? textObj.text : undefined,
      fontSize: textObj
        ? Math.round((textObj.fontSize || 16) * Math.abs(textObj.scaleX || 1))
        : undefined,
      fontFamily: textObj ? textObj.fontFamily : undefined,
      textAlign: textObj ? (textObj.textAlign as 'left' | 'center' | 'right' | 'justify') : undefined,
      fontWeight: textObj ? textObj.fontWeight : undefined,
      fontStyle: textObj ? textObj.fontStyle : undefined,
      underline: textObj ? textObj.underline : undefined,
      linethrough: textObj ? textObj.linethrough : undefined,
      charSpacing: textObj ? textObj.charSpacing : undefined,
      lineHeight: textObj ? textObj.lineHeight : undefined,
      // Image
      src: imageObj && imageObj.getSrc ? imageObj.getSrc() : undefined,
      originalSrc,
      naturalWidth,
      naturalHeight,
      fileSizeBytes,
      cropX,
      cropY,
      cropWidth,
      cropHeight,
      isElementCropped: Boolean(active.get('isElementCropped' as any) || (active.clipPath && !isFrame)),
      qualityInfo,
      backgroundRemoved: imageObj ? Boolean(imageObj.get('backgroundRemoved' as any)) : undefined,
      originalUrl: imageObj ? (imageObj.get('originalUrl' as any) as string) : undefined,
      processedUrl: imageObj ? (imageObj.get('processedUrl' as any) as string) : undefined,
      processedFileId: imageObj ? (imageObj.get('processedFileId' as any) as string) : undefined,
      processingType: imageObj ? (imageObj.get('processingType' as any) as string) : undefined,
      effectiveDpi: imageDpiCalc ? imageDpiCalc.effectiveDpi : undefined,
      qualityLevel: imageDpiCalc ? imageDpiCalc.qualityLevel : undefined,
      upscaleStatus: imageObj ? ((imageObj.get('upscaleStatus' as any) as any) || 'not_required') : undefined,
      upscaleFactor: imageObj ? ((imageObj.get('upscaleFactor' as any) as any) || 1) : undefined,
      upscaledSrc: imageObj ? ((imageObj.get('upscaledSrc' as any) as string) || undefined) : undefined,
      imageId: imageObj ? ((imageObj.get('imageId' as any) as string) || undefined) : undefined,
      editableColors: this.getSelectedEditableColors(),
      activeColorIndex: this.getActiveEditableColorIndex(),
    };
  }

  // --- Internal Event Handlers ---

  /**
   * Checks the selected object's visible bounding box against the print areas.
   *
   * Coordinate model:
   *   RED outer edge  = 0 .. artworkWidth / artworkHeight
   *   BLACK trim edge = bleedPx .. bleedPx + trimWidth/trimHeight
   *   SAFE area       = black trim + safeInset
   *
   * Returns:
   *   outsideArtwork -> crossed the RED bleed/artwork edge
   *   outsideTrim    -> crossed the BLACK trim/cut line
   *   outsideSafe    -> crossed the SAFE line
   */
  private getObjectPrintBoundaryStatus(target: FabricObject): {
    outsideArtwork: boolean;
    outsideTrim: boolean;
    outsideSafe: boolean;
  } {
    const bleedPx = Math.max(0, Number(this.dimensions.bleedPx) || 0);
    const trimWidth = this.dimensions.widthPx || 1063;
    const trimHeight = this.dimensions.heightPx || 591;
    const artworkWidth = trimWidth + bleedPx * 2;
    const artworkHeight = trimHeight + bleedPx * 2;

    // marginPx === 0 is valid. Never fall back to safeZonePx just because
    // the user intentionally set the editable margin to zero.
    const configuredMargin =
      this.dimensions.marginPx !== undefined
        ? this.dimensions.marginPx
        : this.dimensions.safeZonePx ?? 0;
    const safeInset = Math.max(0, Number(configuredMargin) || 0);

    target.setCoords();

    // Fabric 7 returns the object bounds in canvas/scene coordinates.
    const rect = target.getBoundingRect();

    const left = rect.left;
    const top = rect.top;
    const right = rect.left + rect.width;
    const bottom = rect.top + rect.height;

    const outsideArtwork =
      left < 0 ||
      top < 0 ||
      right > artworkWidth ||
      bottom > artworkHeight;

    const trimLeft = bleedPx;
    const trimTop = bleedPx;
    const trimRight = bleedPx + trimWidth;
    const trimBottom = bleedPx + trimHeight;

    const outsideTrim =
      left < trimLeft ||
      top < trimTop ||
      right > trimRight ||
      bottom > trimBottom;

    const safeLeft = trimLeft + safeInset;
    const safeTop = trimTop + safeInset;
    const safeRight = trimRight - safeInset;
    const safeBottom = trimBottom - safeInset;

    const outsideSafe =
      safeInset > 0 &&
      (left < safeLeft ||
        top < safeTop ||
        right > safeRight ||
        bottom > safeBottom);

    return {
      outsideArtwork,
      outsideTrim,
      outsideSafe,
    };
  }

  /**
   * Shows one clear warning after a move/resize finishes.
   *
   * Priority:
   * 1. RED artwork/bleed edge
   * 2. BLACK trim/cut line
   * 3. SAFE area
   *
   * Crossing the black trim line is allowed because that is exactly how bleed
   * artwork is created; this is a warning only and never moves/clamps the object.
   */
  private warnIfObjectCrossesPrintBoundary(target: FabricObject): void {
    if (this.isNonInteractiveObject(target)) return;

    const status = this.getObjectPrintBoundaryStatus(target);
    const objectId =
      String(target.get('id' as any) || target.get('name' as any) || target.type || 'object');

    let warningKey: string | null = null;
    let message: string | null = null;

    if (status.outsideArtwork) {
      warningKey = `${objectId}:bleed`;
      message =
        'Artwork warning: this element is outside the RED bleed/artwork boundary. Move it back inside the red line so it is included in the final artwork.';
    } else if (status.outsideTrim) {
      warningKey = `${objectId}:trim`;
      message =
        'Print warning: this element crosses the BLACK trim/cut line into the bleed area. This is okay for background artwork, but important text/logos should stay inside the safe area.';
    } else if (status.outsideSafe) {
      warningKey = `${objectId}:safe`;
      message =
        'Safe area warning: this element crosses the SAFE AREA line. Important text, logos and critical content should stay inside the safe area.';
    }

    if (!warningKey || !message) {
      this.lastBoundaryWarningKey = null;
      return;
    }

    // Avoid immediately repeating the exact same warning.
    if (this.lastBoundaryWarningKey === warningKey) return;
    this.lastBoundaryWarningKey = warningKey;

    // Native browser alert intentionally removed.
    // Existing PreflightBadge / Print Warnings UI handles these issues.
  }

  private bindEvents(): void {
    if (!this.canvas) return;

    this.canvas.on('mouse:down:before', (opt: any) => {
      if (!this.canvas) return;
      this.canvas.calcOffset();

      // New interaction: allow a fresh boundary warning when the transform ends.
      this.lastBoundaryWarningKey = null;

      // Clear stale movement flags before Fabric creates its drag transform.
      // Explicitly locked objects remain locked.
      const rawTarget =
        opt?.target ||
        (opt?.e && typeof (this.canvas as any).findTarget === 'function'
          ? (this.canvas as any).findTarget(opt.e)
          : null) ||
        this.canvas.getActiveObject();
      const target = rawTarget;

      // Canva-like interaction: Auto-exit text editing when clicking on controls
      // or near the bounding border perimeter so the user can immediately drag & move the text box.
      const activeObj = this.canvas.getActiveObject();
      if (activeObj && this.isTextObject(activeObj) && (activeObj as any).isEditing) {
        const corner = opt?.transform?.corner || (activeObj as any).__corner;
        if (corner) {
          (activeObj as any).exitEditing?.();
          (activeObj as any).set?.('hoverCursor', 'move');
          this.canvas.setCursor('move');
          this.canvas.requestRenderAll();
        } else if (opt.e) {
          const pointer = opt.scenePoint || (this.canvas && opt.e ? (this.canvas as any).getScenePoint?.(opt.e) : null);
          const localPoint = pointer && (activeObj as any).toLocalPoint?.(pointer, 'center', 'center');
          if (localPoint) {
            const halfW = (activeObj.width || 0) / 2;
            const halfH = (activeObj.height || 0) / 2;
            const scaleX = Math.abs(activeObj.scaleX || 1);
            const scaleY = Math.abs(activeObj.scaleY || 1);
            const thresholdX = 14 / Math.max(scaleX, 0.01);
            const thresholdY = 14 / Math.max(scaleY, 0.01);

            const isNearBorder =
              Math.abs(localPoint.x) >= halfW - thresholdX ||
              Math.abs(localPoint.y) >= halfH - thresholdY;

            if (isNearBorder) {
              (activeObj as any).exitEditing?.();
              (activeObj as any).set?.('hoverCursor', 'move');
              this.canvas.setCursor('move');
              this.canvas.requestRenderAll();
            }
          }
        }
      }

      // Canva-style Alt-click and Alt-drag duplicate feature for text and elements
      this.altDragState = null;
      const corner =
        opt?.transform?.corner ||
        (rawTarget as any)?.__corner ||
        (this.canvas.getActiveObject() as any)?.__corner;

      if (
        opt.e?.altKey &&
        !corner &&
        !this.isPanMode &&
        !this.isDrawing &&
        !this.isFrameCropping() &&
        target &&
        !this.isNonInteractiveObject(target) &&
        !target.get('isGuide' as any) &&
        !target.get('isPrintGuide' as any) &&
        !target.get('isRulerGuide' as any) &&
        !target.get('isBackground' as any) &&
        !(target as any).isEditing &&
        !(target.lockMovementX && target.lockMovementY)
      ) {
        if (opt.e && typeof opt.e.preventDefault === 'function') {
          opt.e.preventDefault();
        }

        const currentActive = this.canvas.getActiveObject();
        const effectiveTarget =
          currentActive instanceof ActiveSelection && currentActive.contains(target)
            ? currentActive
            : target;

        if (this.canvas.getActiveObject() !== effectiveTarget) {
          this.canvas.setActiveObject(effectiveTarget);
          this.canvas.requestRenderAll();
        }

        const initialLeft = effectiveTarget.left || 0;
        const initialTop = effectiveTarget.top || 0;
        const initialIndex = this.canvas.getObjects().indexOf(effectiveTarget);
        const clonePromise = this.cloneCanvasObject(effectiveTarget);

        this.altDragState = {
          target: effectiveTarget,
          startX: opt.e.clientX,
          startY: opt.e.clientY,
          initialLeft,
          initialTop,
          initialIndex: initialIndex >= 0 ? initialIndex : this.canvas.getObjects().length,
          clonePromise,
          clonedPlaced: false,
          hasMoved: false,
          altKeyDownAtStart: true,
          clonedObject: null,
        };

        this.canvas.setCursor('copy');

        void clonePromise.then((cloned) => {
          if (this.altDragState && this.altDragState.target === effectiveTarget) {
            this.altDragState.clonedObject = cloned;
            if (this.altDragState.hasMoved && !this.altDragState.clonedPlaced) {
              this.placeStationaryClone(this.altDragState, cloned);
            }
          }
        });
      }

      if (target && typeof target.get === 'function') {
        const activeCorner =
          opt?.transform?.corner ||
          (target as any).__corner;
        this.rememberFrameResizeState(target, activeCorner);
      }

      if (
        target &&
        typeof target.set === 'function' &&
        typeof target.setCoords === 'function' &&
        !this.isNonInteractiveObject(target)
      ) {
        this.restoreObjectInteractivity(target);
      }
    });

    this.canvas.on('before:transform', (opt: any) => {
      const transform = opt?.transform;
      const target = transform?.target;
      if (!target || this.isNonInteractiveObject(target)) return;

      this.dragStartObjectPos = {
        left: target.left || 0,
        top: target.top || 0,
        index: this.canvas ? this.canvas.getObjects().indexOf(target) : 0,
      };

      this.snapping.beginDrag(target);

      const corner = transform?.corner;
      if (corner) {
        this.rememberFrameResizeState(target, corner);
      }
    });

    this.canvas.on('after:render', (opt) => {
      if (opt.ctx) {
        this.snapping.renderGuides(opt.ctx, this.zoom);
        this.smartSpacingManager.renderMeasurements(opt.ctx, this.zoom);

        // Print guides are editor-only overlays: paint them after every artwork
        // object so opaque images and full-bleed backgrounds cannot hide them.
        // They remain on the canvas render surface (not in the object stack),
        // and can still be hidden by export/preview flows through CanvasGuides.
        const vpt = this.canvas?.viewportTransform || [1, 0, 0, 1, 0, 0];
        opt.ctx.save();
        opt.ctx.transform(vpt[0], vpt[1], vpt[2], vpt[3], vpt[4], vpt[5]);
        this.guides.renderGuides(opt.ctx, this.zoom, true);
        opt.ctx.restore();
      }
    });

    this.canvas.on('path:created', (opt: any) => {
      const path = opt.path as Path;
      if (path) {
        const toolName =
          this.brushSettings.tool.charAt(0).toUpperCase() + this.brushSettings.tool.slice(1);
        this.ensureObjectId(path, `${toolName} Stroke`);
        path.set({
          selectable: true,
          evented: true,
          hasControls: true,
          hasBorders: true,
        });
        path.set('isBrushPath' as any, true);
        path.set('isPencilStroke' as any, true);
        path.set('brushType' as any, this.brushSettings.tool);
        this.canvas?.requestRenderAll();
        this.notifyChange();
        this.notifyLayers();
        this.notifyPreflight();
      }
    });

    this.canvas.on('mouse:down', (opt: any) => {
      let clickedText: (Textbox | IText) | null = null;
      if (opt?.target && this.isTextObject(opt.target)) {
        clickedText = opt.target as (Textbox | IText);
      } else if (opt?.subTargets && Array.isArray(opt.subTargets)) {
        for (const sub of opt.subTargets) {
          if (this.isTextObject(sub)) {
            clickedText = sub as (Textbox | IText);
            break;
          }
        }
      }
      if (clickedText) {
        this.notifyCanvasTextClick(clickedText);
      }

      if (!opt?.target && this.canvas) {
        const pointer =
          opt.scenePoint ||
          (this.canvas as any).getScenePoint?.(opt.e);
        if (pointer) {
          const objects = this.canvas.getObjects();
          for (let i = objects.length - 1; i >= 0; i--) {
            const obj = objects[i];
            if (
              this.isCurveTextObject(obj) &&
              Boolean((obj as any).path) &&
              obj.visible &&
              obj.evented &&
              obj.selectable
            ) {
              const localPoint = (obj as any).toLocalPoint?.(
                pointer,
                'center',
                'center'
              );
              if (localPoint) {
                const box = getCurvedTextSelectionBox(obj);
                if (
                  box &&
                  localPoint.x >= box.left &&
                  localPoint.x <= box.left + box.width &&
                  localPoint.y >= box.top &&
                  localPoint.y <= box.top + box.height
                ) {
                  this.canvas.setActiveObject(obj);
                  this.canvas.requestRenderAll();
                  this.notifySelection();
                  this.notifyCanvasTextClick(obj as (Textbox | IText));
                  break;
                }
              }
            }
          }
        }
      }
      if (this.isFrameCropping()) {
        const clickedTarget = opt?.target;
        if (clickedTarget !== this.cropUnclippedPhoto) {
          this.exitFrameCropMode(true);
        }
      }
      if (this.isDrawing && this.brushSettings.tool === 'eraser') {
        const pointer = opt.scenePoint || (this.canvas && opt.e ? (this.canvas as any).getScenePoint?.(opt.e) : null);
        if (pointer) {
          this.isErasing = true;
          this.lastErasePoint = { x: pointer.x, y: pointer.y };
          const radius = Math.max((this.brushSettings.size || 20) / 2, 2);
          const modified = this.erasePencilStrokesAt(pointer.x, pointer.y, radius);
          if (modified) {
            this.canvas?.requestRenderAll();
            this.hasErasedInCurrentStroke = true;
          }
        }
      }
    });

    this.canvas.on('mouse:move', (opt: any) => {
      // Canva-style dynamic cursor: when editing text, hovering near the border shows 'move' cursor
      const activeText = this.canvas?.getActiveObject();
      if (activeText && this.isTextObject(activeText) && (activeText as any).isEditing && opt.e) {
        const pointer = opt.scenePoint || (this.canvas && opt.e ? (this.canvas as any).getScenePoint?.(opt.e) : null);
        const localPoint = pointer && (activeText as any).toLocalPoint?.(pointer, 'center', 'center');
        if (localPoint) {
          const halfW = (activeText.width || 0) / 2;
          const halfH = (activeText.height || 0) / 2;
          const scaleX = Math.abs(activeText.scaleX || 1);
          const scaleY = Math.abs(activeText.scaleY || 1);
          const thresholdX = 14 / Math.max(scaleX, 0.01);
          const thresholdY = 14 / Math.max(scaleY, 0.01);

          const isNearBorder =
            Math.abs(localPoint.x) >= halfW - thresholdX ||
            Math.abs(localPoint.y) >= halfH - thresholdY;

          this.canvas?.setCursor(isNearBorder ? 'move' : 'text');
        }
      }

      // Canva-style copy cursor when holding Alt over an interactive canvas object
      if (opt.e?.altKey && !this.isPanMode && !this.isDrawing && !this.altDragState && !(this.canvas as any)._currentTransform) {
        const hoverTarget =
          opt.target ||
          (typeof (this.canvas as any).findTarget === 'function'
            ? (this.canvas as any).findTarget(opt.e)
            : null);
        if (
          hoverTarget &&
          !this.isNonInteractiveObject(hoverTarget) &&
          !hoverTarget.get('isGuide' as any) &&
          !hoverTarget.get('isPrintGuide' as any) &&
          !hoverTarget.get('isRulerGuide' as any) &&
          !hoverTarget.get('isBackground' as any) &&
          !(hoverTarget as any).isEditing
        ) {
          this.canvas?.setCursor('copy');
        }
      }

      if (this.isErasing && this.isDrawing && this.brushSettings.tool === 'eraser') {
        const pointer = opt.scenePoint || (this.canvas && opt.e ? (this.canvas as any).getScenePoint?.(opt.e) : null);
        if (pointer && this.lastErasePoint) {
          const radius = Math.max((this.brushSettings.size || 20) / 2, 2);
          const dx = pointer.x - this.lastErasePoint.x;
          const dy = pointer.y - this.lastErasePoint.y;
          const dist = Math.hypot(dx, dy);
          const steps = Math.max(1, Math.ceil(dist / Math.max(radius * 0.4, 2)));
          let anyModified = false;

          for (let i = 1; i <= steps; i++) {
            const ix = this.lastErasePoint.x + (dx * i) / steps;
            const iy = this.lastErasePoint.y + (dy * i) / steps;
            if (this.erasePencilStrokesAt(ix, iy, radius)) {
              anyModified = true;
              this.hasErasedInCurrentStroke = true;
            }
          }

          this.lastErasePoint = { x: pointer.x, y: pointer.y };
          if (anyModified) {
            this.canvas?.requestRenderAll();
          }
        }
      }
    });

    this.canvas.on('mouse:up', (opt: any) => {
      if (this.dragMoveRaf !== null) {
        cancelAnimationFrame(this.dragMoveRaf);
        this.dragMoveRaf = null;
      }
      this.pendingMoveTarget = null;
      this.pendingMoveOpt = null;
      this.pendingMovePointer = undefined;
      this.snapping.endDrag();

      if (this.isErasing) {
        this.isErasing = false;
        this.lastErasePoint = null;
        if (this.hasErasedInCurrentStroke) {
          this.hasErasedInCurrentStroke = false;
          this.saveHistoryState();
          this.notifyChange();
          this.notifyLayers();
          this.notifyPreflight();
        }
      }

      // Canva-style Alt-click & Alt-drag completion
      if (this.altDragState) {
        const state = this.altDragState;
        this.altDragState = null;

        // Restore default canvas cursor
        if (this.canvas) {
          this.canvas.defaultCursor = BLACK_ARTWORK_CURSOR;
          this.canvas.setCursor(BLACK_ARTWORK_CURSOR);
        }

        const currentLeft = state.target.left ?? state.initialLeft;
        const currentTop = state.target.top ?? state.initialTop;
        const movedDist = Math.hypot(
          currentLeft - state.initialLeft,
          currentTop - state.initialTop
        );
        const isDrag = state.hasMoved || movedDist >= 3 || state.clonedPlaced;

        if (isDrag) {
          // --- ALT-DRAG COMPLETED ---
          void (async () => {
            try {
              const cloned = state.clonedObject || await state.clonePromise;
              if (!this.canvas) return;

              if (!state.clonedPlaced) {
                this.placeStationaryClone(state, cloned);
              }

              // Make stationary clone fully interactive now that drag transform is complete
              if (cloned instanceof ActiveSelection) {
                cloned.forEachObject((obj) => {
                  obj.set({ evented: true, selectable: true });
                  obj.setCoords();
                });
              } else {
                cloned.set({ evented: true, selectable: true });
                cloned.setCoords();
              }

              // Name the dragged duplicate and keep it active/selected
              this.ensureObjectId(state.target, `${state.target.get('name' as any) || 'Object'} (Copy)`, true);
              this.canvas.setActiveObject(state.target);
              state.target.setCoords();

              this.syncVisualEffectsGeometry(state.target);
              this.syncVisualEffectsGeometry(cloned);
              this.canvas.requestRenderAll();

              this.notifyChange();
              this.notifySelection();
              this.notifyLayers();
              this.saveHistoryState();
            } catch (err) {
              console.error('Failed to finalize Alt-drag duplicate:', err);
            }
          })();
        } else {
          // --- ALT-CLICK COMPLETED (NO DRAG) ---
          // Reset any minor pointer tremble back to exact initial position
          state.target.set({
            left: state.initialLeft,
            top: state.initialTop,
          });
          state.target.setCoords();

          void (async () => {
            try {
              const cloned = state.clonedObject || await state.clonePromise;
              if (!this.canvas) return;

              this.canvas.discardActiveObject();
              this.ensureObjectId(cloned, `${state.target.get('name' as any) || 'Object'} (Copy)`, true);

              const offset = 20;
              cloned.set({
                left: (cloned.left || 0) + offset,
                top: (cloned.top || 0) + offset,
                evented: true,
                selectable: true,
              });

              if (cloned instanceof ActiveSelection) {
                cloned.canvas = this.canvas;
                cloned.forEachObject((obj) => {
                  this.ensureObjectId(obj, `${obj.get('name' as any) || 'Object'} (Copy)`, true);
                  obj.set({
                    left: (obj.left || 0) + offset,
                    top: (obj.top || 0) + offset,
                    evented: true,
                    selectable: true,
                  });
                  applyCanvaControlsToObject(obj);
                  this.restoreObjectInteractivity(obj);
                  obj.setCoords();
                  this.canvas?.add(obj);
                });
                cloned.setCoords();
              } else {
                applyCanvaControlsToObject(cloned);
                this.restoreObjectInteractivity(cloned);
                cloned.setCoords();
                this.canvas.add(cloned);
              }

              this.canvas.setActiveObject(cloned);
              this.syncVisualEffectsGeometry(cloned);
              this.canvas.requestRenderAll();
              this.notifyChange();
              this.notifySelection();
              this.notifyLayers();
              this.saveHistoryState();
            } catch (err) {
              console.error('Failed to duplicate on Alt-click:', err);
            }
          })();
        }
      }

      this.snapping.clearGuides();
      const activeObj = this.canvas?.getActiveObject();
      if (activeObj && !this.isPanMode && !this.isDrawing) {
        this.smartSpacingManager.handleObjectFixed(activeObj);
      } else {
        this.smartSpacingManager.clear();
      }

      if (activeObj && this.isTextObject(activeObj) && (activeObj as any).isEditing) {
        const textarea = (activeObj as any).hiddenTextarea as HTMLTextAreaElement | undefined;
        if (textarea && typeof document !== 'undefined' && document.activeElement !== textarea) {
          try {
            textarea.focus({ preventScroll: true });
          } catch {
            textarea.focus();
          }
        }
      }

      if (this.currentHoverFitTarget || this.pendingDropFrame || this.origMovingObj) {
        const active = this.canvas?.getActiveObject() || opt?.target;
        if (active && (this.currentHoverFitTarget || this.pendingDropFrame)) {
          const pointer =
            (opt as any).scenePoint ||
            ((opt as any).e ? (this.canvas as any).getScenePoint?.((opt as any).e) : undefined);
          void this.handleShapeImageDrop(active, pointer);
        } else {
          this.clearHoverFitHighlight();
        }
      }
    });

    this.canvas.on('mouse:dblclick', (opt: any) => {
      let target = opt?.target;

      // Canva-style group editing: double-clicking text inside a group drills
      // into that text object instead of leaving the group wrapper selected.
      if (Array.isArray(opt?.subTargets)) {
        const nestedText = [...opt.subTargets]
          .reverse()
          .find((subTarget: FabricObject) => this.isTextObject(subTarget));
        if (nestedText) target = nestedText;
      }

      // When text is curved, glyphs may exist outside straight Textbox aCoords.
      // If target hit-test missed, check active object or curved text visual bounds.
      if (!target || !this.isTextObject(target)) {
        const active = this.canvas?.getActiveObject();
        if (
          active &&
          this.isCurveTextObject(active) &&
          Boolean((active as any).path)
        ) {
          target = active;
        } else if (opt?.e && this.canvas) {
          const pointer =
            opt.scenePoint ||
            (this.canvas as any).getScenePoint?.(opt.e);
          if (pointer) {
            const objects = this.canvas.getObjects();
            for (let i = objects.length - 1; i >= 0; i--) {
              const obj = objects[i];
              if (
                this.isCurveTextObject(obj) &&
                Boolean((obj as any).path)
              ) {
                const localPoint = (obj as any).toLocalPoint?.(
                  pointer,
                  'center',
                  'center'
                );
                if (localPoint) {
                  const box = getCurvedTextSelectionBox(obj);
                  if (
                    box &&
                    localPoint.x >= box.left &&
                    localPoint.x <= box.left + box.width &&
                    localPoint.y >= box.top &&
                    localPoint.y <= box.top + box.height
                  ) {
                    target = obj;
                    break;
                  }
                }
              }
            }
          }
        }
      }

      if (
        target &&
        this.isTextObject(target) &&
        !(target as any).isEditing &&
        (target as any).editable !== false
      ) {
        this.notifyCanvasTextClick(target as (Textbox | IText));
        if (this.canvas?.getActiveObject() !== target) {
          this.canvas?.setActiveObject(target);
        }
        (target as any).enterEditing?.(opt?.e);
        try {
          (target as any).setCursorByClick?.(opt?.e);
        } catch {
          // Keep caret
        }
        (target as any).set?.('hoverCursor', 'text');
        this.canvas?.setCursor('text');

        const textarea = (target as any).hiddenTextarea as
          | HTMLTextAreaElement
          | undefined;
        if (textarea) {
          try {
            textarea.focus({ preventScroll: true });
          } catch {
            textarea.focus();
          }
        }

        this.canvas?.requestRenderAll();
        this.notifySelection();
      }
    });

    this.canvas.on('selection:created', () => {
      this.activeEditableColorIndex = 0;
      const active = this.canvas?.getActiveObject();
      if (active) {
        applyCanvaControlsToObject(active);
      }
      this.canvas?.forEachObject((obj) => {
        if (obj !== active && this.isTextObject(obj) && (obj as any).isEditing) {
          (obj as any).exitEditing?.();
          (obj as any).set?.('hoverCursor', 'move');
        }
      });
      this.notifySelection();
      if (!this.isSelectingFromLayers && active && this.isTextObject(active)) {
        this.notifyCanvasTextClick(active as (Textbox | IText));
      }
    });
    this.canvas.on('selection:updated', () => {
      const active = this.canvas?.getActiveObject();
      if (active) {
        applyCanvaControlsToObject(active);
      }
      this.canvas?.forEachObject((obj) => {
        if (obj !== active && this.isTextObject(obj) && (obj as any).isEditing) {
          (obj as any).exitEditing?.();
          (obj as any).set?.('hoverCursor', 'move');
        }
      });
      this.notifySelection();
      if (!this.isSelectingFromLayers && active && this.isTextObject(active)) {
        this.notifyCanvasTextClick(active as (Textbox | IText));
      }
    });
    this.canvas.on('selection:cleared', () => {
      this.activeEditableColorIndex = 0;
      this.clearHoverFitHighlight();
      this.snapping.clearGuides();
      this.smartSpacingManager.clear();
      this.canvas?.forEachObject((obj) => {
        delete (obj as any)._singleLineOriginalWidth;
        if (this.isTextObject(obj) && (obj as any).isEditing) {
          (obj as any).exitEditing?.();
          (obj as any).set?.('hoverCursor', 'move');
        }
      });
      this.canvas?.setCursor(BLACK_ARTWORK_CURSOR);
      this.notifySelection();
    });

    /* Keep the typography toolbar synchronized while entering, editing and
     * leaving a Fabric text object. */
    this.canvas.on('text:editing:entered' as any, (opt: any) => {
      if (opt?.target) {
        opt.target.set?.('hoverCursor', 'text');
      }
      this.canvas?.setCursor('text');
      this.notifySelection();
    });
    this.canvas.on('text:selection:changed' as any, () => {
      if (this.textSelectionThrottleTimer !== null) return;
      this.textSelectionThrottleTimer = setTimeout(() => {
        this.textSelectionThrottleTimer = null;
        this.notifySelection();
      }, 150);
    });
    // Curved text only: keep a long sentence on one path and auto-shrink
    // the font before the editor's existing text:changed logic runs.
    this.canvas.on('text:changed' as any, (opt: any) => {
      const target =
        opt?.target as FabricObject | undefined;

      if (
        target &&
        this.isCurveTextObject(target) &&
        Boolean((target as any).path) &&
        Math.abs(
          Number(
            target.get('curve' as any) ?? 0
          )
        ) > 0.001
      ) {
        const rawText =
          String(
            (target as any).text || ''
          );

        // Fabric text-on-path in this editor is intentionally one line.
        if (/\r?\n/.test(rawText)) {
          (target as any).set(
            'text',
            rawText.replace(
              /\s*\r?\n+\s*/g,
              ' '
            )
          );
        }

        this.autoFitCurvedTextToPath(
          target
        );

        this.canvas?.requestRenderAll();
      }
    });

    this.canvas.on('text:changed' as any, (opt: any) => {
      if (opt?.target) {
        delete (opt.target as any)._singleLineOriginalWidth;
      }
      opt?.target?.set?.('dirty', true);
      opt?.target?.setCoords?.();
      this.canvas?.requestRenderAll();
      this.notifySelection();
      this.notifyChange();
    });
    this.canvas.on('text:editing:exited' as any, (opt: any) => {
      if (opt?.target) {
        opt.target.set?.('hoverCursor', 'move');
        applyCanvaControlsToObject(opt.target);
        opt.target.setCoords?.();
      }
      this.canvas?.setCursor('move');
      this.canvas?.requestRenderAll();
      this.notifySelection();
      this.notifyChange();
      this.saveHistoryState();
      this.notifyLayers();
    });

    this.canvas.on('object:added', (opt: any) => {
      if (opt.target) {
        if (this.isPanMode) {
          opt.target.set({ selectable: false, evented: false });
        } else if (!this.isDrawing) {
          this.restoreObjectInteractivity(opt.target);
        } else {
          applyCanvaControlsToObject(opt.target);
        }
      }
      this.notifyLayers();
    });
    this.canvas.on('object:removed', () => this.notifyLayers());

    this.canvas.on('object:modified', async (opt: any) => {
      if (this.dragMoveRaf !== null) {
        cancelAnimationFrame(this.dragMoveRaf);
        this.dragMoveRaf = null;
      }
      this.pendingMoveTarget = null;
      this.pendingMoveOpt = null;
      this.pendingMovePointer = undefined;
      this.snapping.endDrag();

      this.snapping.clearGuides();
      if (opt?.target) {
        this.smartSpacingManager.handleObjectFixed(opt.target);
      } else {
        this.smartSpacingManager.clear();
      }
      if (opt?.target) {
        // Keep the resize snapshot until normalizeFrameTransform() has consumed
        // it. Deleting it here caused the final crop/size to be rebuilt from
        // stale geometry after the drag ended.
        if (this.isTextObject(opt.target)) {
          const textObj = opt.target as Textbox | IText;
          const sX = Math.abs(textObj.scaleX || 1);
          const sY = Math.abs(textObj.scaleY || 1);
          if (Math.abs(sX - 1) > 0.001 || Math.abs(sY - 1) > 0.001) {
            const scale = (sX + sY) / 2;
            const currentFontSize = textObj.fontSize || 16;
            const nextFontSize = Math.max(1, Math.round(currentFontSize * scale));
            const currentWidth = Math.max(24, textObj.width || 100);
            const nextWidth = Math.max(24, Math.round(currentWidth * sX));
            const artworkDpi = Math.max(72, Number(this.dimensions.dpi) || 96);

            textObj.set({
              fontSize: nextFontSize,
              width: nextWidth,
              scaleX: 1,
              scaleY: 1,
              objectCaching: false,
              noScaleCache: false,
              strokeUniform: true,
              dirty: true,
            });
            textObj.set('fontSizePt' as any, (nextFontSize * 72) / artworkDpi);

            const hasActiveCurve =
              this.isCurveTextObject(textObj) &&
              Boolean((textObj as any).path) &&
              Math.abs(Number(textObj.get('curve' as any) ?? 0)) > 0.001;

            if (hasActiveCurve) {
              textObj.set('curveBaseFontSize' as any, nextFontSize);
              textObj.set('curveOriginalTextboxWidth' as any, nextWidth);
              const curveVal = Number(textObj.get('curve' as any) ?? 0);
              this.applyTextCurve(curveVal);
            } else {
              textObj.initDimensions();
              textObj.setCoords();
            }
          }
        }

        let handled = false;
        if (this.currentHoverFitTarget || this.pendingDropFrame) {
          handled = await this.handleShapeImageDrop(opt.target);
        }
        const normalized = handled
          ? false
          : await this.normalizeFrameTransform(opt.target);
        if (!handled && !normalized) {
          opt.target.setCoords();
        }
      }
      if (opt?.target) {
        this.syncVisualEffectsGeometry(opt.target);
        this.warnIfObjectCrossesPrintBoundary(opt.target);
      }

      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
    });

    this.canvas.on('object:moving', (opt) => {
      if (!opt.target) return;

      if (!this.snapping.getIsDragging()) {
        this.snapping.beginDrag(opt.target);
      }

      // Synchronously mark move distance so fast drags are never misclassified as clicks
      if (this.altDragState && !this.altDragState.hasMoved) {
        const movedDist = Math.hypot(
          (opt.target.left || 0) - this.altDragState.initialLeft,
          (opt.target.top || 0) - this.altDragState.initialTop
        );
        if (movedDist >= 3) {
          this.altDragState.hasMoved = true;
          if (this.altDragState.clonedObject && !this.altDragState.clonedPlaced) {
            this.placeStationaryClone(this.altDragState, this.altDragState.clonedObject);
          }
        }
      }

      this.pendingMoveTarget = opt.target;
      this.pendingMoveOpt = opt;
      this.pendingMovePointer =
        (opt as any).scenePoint ||
        ((opt as any).e ? (this.canvas as any).getScenePoint?.((opt as any).e) : undefined);

      if (this.dragMoveRaf !== null) return;

      this.dragMoveRaf = requestAnimationFrame(() => {
        this.dragMoveRaf = null;
        const target = this.pendingMoveTarget;
        const pointer = this.pendingMovePointer;
        const currentOpt = this.pendingMoveOpt;
        if (!target || !this.canvas) return;

        this.snapping.handleObjectMove(target);
        this.smartSpacingManager.handleObjectMove(target);
        this.handleShapeImageHover(target, pointer);
        if (!(target instanceof ActiveSelection)) target.setCoords();

        // Canva-style Alt-drag duplication: place stationary clone at starting position
        if (this.altDragState && !this.altDragState.clonedPlaced) {
          const dist = Math.hypot(
            (target.left || 0) - this.altDragState.initialLeft,
            (target.top || 0) - this.altDragState.initialTop
          );
          if (dist >= 3) {
            this.altDragState.hasMoved = true;
            if (this.altDragState.clonedObject) {
              this.placeStationaryClone(this.altDragState, this.altDragState.clonedObject);
            } else {
              const state = this.altDragState;
              void state.clonePromise.then((cloned) => {
                if (this.altDragState === state && state.hasMoved && !state.clonedPlaced) {
                  this.placeStationaryClone(state, cloned);
                }
              });
            }
          }
        } else if (
          !this.altDragState &&
          currentOpt?.e?.altKey &&
          target &&
          !this.isNonInteractiveObject(target)
        ) {
          // User pressed Alt mid-drag: initiate duplication from original drag position
          if (
            !target.get('isGuide' as any) &&
            !target.get('isBackground' as any) &&
            !(target as any).isEditing &&
            !this.isPanMode &&
            !this.isDrawing
          ) {
            const initialLeft = this.dragStartObjectPos?.left ?? target.left ?? 0;
            const initialTop = this.dragStartObjectPos?.top ?? target.top ?? 0;
            const initialIndex = this.dragStartObjectPos?.index ?? (this.canvas ? this.canvas.getObjects().indexOf(target) : 0);
            const clonePromise = this.cloneCanvasObject(target);
            this.altDragState = {
              target,
              startX: currentOpt?.e?.clientX || 0,
              startY: currentOpt?.e?.clientY || 0,
              initialLeft,
              initialTop,
              initialIndex: initialIndex >= 0 ? initialIndex : 0,
              clonePromise,
              clonedPlaced: false,
              hasMoved: true,
              altKeyDownAtStart: false,
              clonedObject: null,
            };
            const state = this.altDragState;
            void clonePromise.then((cloned) => {
              if (this.altDragState === state) {
                state.clonedObject = cloned;
                if (!state.clonedPlaced) {
                  this.placeStationaryClone(state, cloned);
                }
              }
            });
          }
        }

        this.canvas.requestRenderAll();
      });
    });
    this.canvas.on('object:scaling', (opt: any) => {
      const target = opt.target;
      if (!target || this.isNonInteractiveObject(target)) return;

      if (this.isTextObject(target)) {
        target.set({
          objectCaching: false,
          noScaleCache: false,
          dirty: true,
        });
      } else if (target.strokeUniform && target.hasStroke()) {
        // Redraw the stroke at the new dimensions instead of stretching the cached outline.
        target.set({ noScaleCache: false, dirty: true });
      }

      const activeCorner =
        opt?.transform?.corner ||
        (target as any).__corner;

      if (this.isPhotoDropFrame(target)) {
        this.rememberFrameResizeState(target, activeCorner);
        this.previewFrameCropDuringScale(target);
        this.keepFrameResizeAnchor(target);
      }

      /*
       * IMPORTANT:
       * Do not call snapping.handleObjectMove() while scaling. That method is
       * intended for object:moving and may update left/top on every pointer
       * event. Repeated position updates cause the visible slow resize drift.
       * Fabric's scale control already keeps the opposite corner anchored.
       */
      target.set({
        lockScalingFlip: true,
        centeredScaling: false,
      });
      target.setCoords();
      this.syncVisualEffectsGeometry(target);

      if (!this.isPhotoDropFrame(target)) {
        this.canvas?.requestRenderAll();
      }
    });
    this.canvas.on('object:rotating', (opt: any) => {
      const target = opt?.target;
      if (!target || this.isNonInteractiveObject(target)) return;
      this.syncVisualEffectsGeometry(target);
    });

    if (process.env.NODE_ENV !== 'production') {
      const logDiag = (eventName: string, target?: any) => {
        const t = target || this.canvas?.getActiveObject();
        console.debug(`[CanvasDiag] ${eventName}:`, {
          id: t?.get?.('id') || (t as any)?.id,
          selectable: t?.selectable,
          evented: t?.evented,
          isLocked: t?.get?.('isLocked') === true,
          lockMovementX: t?.lockMovementX,
          lockMovementY: t?.lockMovementY,
          isPanMode: this.isPanMode,
          isDrawing: this.isDrawing,
        });
      };

      this.canvas.on('mouse:down', (opt: any) => logDiag('mouse:down', opt.target));
      this.canvas.on('selection:created', (opt: any) => logDiag('selection:created', opt.selected?.[0] || opt.target));
      this.canvas.on('object:modified', (opt: any) => logDiag('object:modified', opt.target));
    }

  }

  public setSmartGuidesEnabled(enabled: boolean): void {
    this.snapping.setEnabled(enabled);
    this.smartSpacingManager.setEnabled(enabled);
  }

  public getSmartGuidesEnabled(): boolean {
    return this.snapping.getEnabled();
  }

  public setSmartSpacingEnabled(enabled: boolean): void {
    this.smartSpacingManager.setEnabled(enabled);
  }

  /** Remove editor-only distance labels before saving/publishing an artwork. */
  public clearSmartSpacingMeasurements(): void {
    this.smartSpacingManager.clear();
  }

  public getSmartSpacingEnabled(): boolean {
    return this.smartSpacingManager.getEnabled();
  }

  public async addSvgFromUrl(
    url: string,
    options?: Partial<FabricObject> & { name?: string }
  ): Promise<void> {
    if (!this.canvas) return;
    this.enableSelectionMode();
    let imageUrl = url;
    try {
      imageUrl = await urlToSafeDataUrl(url);
      const res = await loadSVGFromURL(imageUrl);
      const objects = (res?.objects || []).filter(
        (o): o is FabricObject => !!o
      );
      const optionsInfo = res?.options || {};

      if (objects.length > 0) {
        const obj = util.groupSVGElements(objects, optionsInfo);
        this.ensureObjectId(obj, options?.name || 'SVG Shape');

        const canvasW = this.dimensions.widthPx || 1063;
        const canvasH = this.dimensions.heightPx || 591;
        const maxW = Math.min(canvasW * 0.68, 560);
        const maxH = Math.min(canvasH * 0.68, 450);

        const natW = obj.width || 100;
        const natH = obj.height || 100;
        const scale = Math.min(maxW / natW, maxH / natH, 1.0);

        obj.set({
          scaleX: scale,
          scaleY: scale,
        });

        if (options?.left !== undefined) obj.set('left', options.left);
        if (options?.top !== undefined) obj.set('top', options.top);

        this.canvas.add(obj);
        if (options?.left === undefined && options?.top === undefined) {
          this.centerObjectOnCanvas(obj);
        }

        this.canvas.setActiveObject(obj);
        this.canvas.requestRenderAll();
        this.notifyChange();
        this.notifySelection();
        this.notifyLayers();
        return;
      }

    } catch (err) {
      console.error('Failed to load SVG as editable vectors:', err);
    }

    const image = await this.addImageFromUrl(imageUrl, { name: options?.name }, {
      left: options?.left,
      top: options?.top,
      skipFrameSlotting: true,
    });
    if (!image) {
      throw new Error('Could not add this SVG. Check that the file is valid and accessible.');
    }
  }

  private async loadCustomShapeObject(url: string): Promise<FabricObject> {
    // Load the exact SVG saved by admin. We deliberately do NOT replace
    // triangles/rectangles/etc. with generic Fabric primitives.
    const directUrl = formatImageUrl(url);
    const forcedProxyUrl =
      directUrl.startsWith('data:') ||
        directUrl.startsWith('blob:') ||
        directUrl.includes('/api/v1/designer/proxy-image')
        ? directUrl
        : `${CANVAS_API_URL}/designer/proxy-image?url=${encodeURIComponent(directUrl)}`;

    const safeUrl = await urlToSafeDataUrl(forcedProxyUrl);
    const response = await fetch(safeUrl, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
    });

    if (!response.ok) {
      throw new Error(
        `Unable to load custom shape SVG (${response.status} ${response.statusText}).`
      );
    }

    const contentType = response.headers.get('content-type') || '';
    const svgText = await response.text();

    if (!/<svg[\s>]/i.test(svgText)) {
      throw new Error(
        `Shape response is not SVG. Content-Type: ${contentType || 'unknown'}`
      );
    }

    const result = await loadSVGFromString(svgText);
    const parsed = (result?.objects || []).filter(
      (object): object is FabricObject => Boolean(object)
    );

    if (!parsed.length) {
      throw new Error(
        'The admin SVG contains no Fabric-supported drawable vector objects.'
      );
    }

    /*
     * IMPORTANT:
     * util.groupSVGElements(objects, result.options) can preserve the SVG
     * viewBox width/height. If the artwork occupies only a small part of that
     * viewBox, Fabric then gives us a huge selection rectangle with a tiny
     * visible shape inside it.
     *
     * Build a fresh Group from the parsed drawable objects instead. Fabric
     * recalculates the group from the actual children, producing tight bounds
     * while preserving every vector/path exactly.
     */
    let shape: FabricObject;

    if (parsed.length === 1) {
      shape = parsed[0];
    } else {
      parsed.forEach((child) => {
        child.set({
          selectable: false,
          evented: false,
          objectCaching: false,
        } as any);
        child.setCoords();
      });

      shape = new Group(parsed, {
        originX: 'center',
        originY: 'center',
        subTargetCheck: false,
        interactive: false,
        objectCaching: false,
      } as any);
    }

    /*
     * Tighten a single object's own geometry too. For Paths Fabric's width and
     * height are already based on path geometry; for Groups the fresh Group
     * above recalculates from child bounds. Do not copy root SVG viewBox
     * dimensions back onto the object.
     */
    shape.set({
      originX: 'center',
      originY: 'center',
      visible: true,
      opacity: 1,
      selectable: true,
      evented: true,
      hasControls: true,
      hasBorders: true,
      perPixelTargetFind: false,
      objectCaching: false,
      noScaleCache: false,
      centeredScaling: false,
      lockScalingFlip: true,
    } as any);

    shape.setCoords();

    const tightBounds = shape.getBoundingRect();
    if (
      !Number.isFinite(tightBounds.width) ||
      !Number.isFinite(tightBounds.height) ||
      tightBounds.width <= 0 ||
      tightBounds.height <= 0
    ) {
      throw new Error('The admin SVG has invalid visible bounds.');
    }

    return shape;
  }

  /**
   * Adds the exact admin-created SVG from the Shapes panel.
   *
   * The selection rectangle is calculated from actual drawable SVG content,
   * not unused root viewBox whitespace. This prevents the "tiny shape inside
   * a huge purple box" glitch.
   */
  public async addCustomPhotoShape(
    url: string,
    metadata: ShapeAssetMetadata = {}
  ): Promise<FabricObject | null> {
    if (!this.canvas || !url) return null;

    // Older Shapes records can contain raster artwork. Insert those as images.
    if (/\.(?:png|jpe?g|webp|gif)(?:[?#]|$)/i.test(url)) {
      return this.addImageFromUrl(url, {
        name: metadata.name,
        provider: metadata.provider,
        providerAssetId: metadata.assetId,
        sourceType: 'shape',
        originalSrc: metadata.originalSrc || url,
      }, {
        left: metadata.left,
        top: metadata.top,
        skipFrameSlotting: true,
        fitToArtworkInsetMm: 12,
      });
    }

    this.enableSelectionMode();

    try {
      const shape = await this.loadCustomShapeObject(url);

      const canvasW = Math.max(this.dimensions.widthPx || 1063, 1);
      const canvasH = Math.max(this.dimensions.heightPx || 591, 1);

      shape.set({
        scaleX: 1,
        scaleY: 1,
        angle: 0,
      } as any);
      shape.setCoords();

      // Use the ACTUAL visible Fabric bounds after rebuilding the SVG group.
      const visibleBounds = shape.getBoundingRect();
      const naturalW = Math.max(visibleBounds.width || Number(shape.width) || 1, 1);
      const naturalH = Math.max(visibleBounds.height || Number(shape.height) || 1, 1);

      const maxW = Math.min(canvasW * 0.42, 420);
      const maxH = Math.min(canvasH * 0.58, 420);

      const uniformScale = Math.min(
        maxW / naturalW,
        maxH / naturalH
      );

      shape.set({
        originX: 'center',
        originY: 'center',
        scaleX: uniformScale,
        scaleY: uniformScale,
        angle: 0,

        visible: true,
        selectable: true,
        evented: true,
        hasControls: true,
        hasBorders: true,

        lockUniScaling: false,
        lockScalingFlip: true,
        centeredScaling: false,

        cornerColor: '#ffffff',
        cornerStrokeColor: '#8b3dff',
        borderColor: '#8b3dff',
        cornerStyle: 'circle',
        cornerSize: 12,
        transparentCorners: false,

        objectCaching: false,
        noScaleCache: false,
        perPixelTargetFind: false,
      } as any);

      // Shapes-panel assets remain normal editable vectors.
      shape.set('isShape' as any, true);
      shape.set('isFrame' as any, false);
      shape.set('isCanvaPlaceholder' as any, false);
      shape.set('shapeType' as any, 'custom-svg');
      shape.set('frameShape' as any, undefined);
      shape.set('sourceType' as any, 'shape');

      shape.set('customShapeUrl' as any, url);
      shape.set('assetId' as any, metadata.assetId);
      shape.set('provider' as any, metadata.provider || 'admin');
      shape.set('originalSrc' as any, metadata.originalSrc || url);
      shape.set('recolourable' as any, metadata.recolourable !== false);
      shape.set('allowPhotoDrop' as any, false);


      shape.set('sourceWidth' as any, naturalW);
      shape.set('sourceHeight' as any, naturalH);

      this.ensureObjectId(shape, metadata.name || 'Custom Shape');
      applyCanvaControlsToObject(shape);

      this.canvas.add(shape);

      if (
        typeof metadata.left === 'number' &&
        typeof metadata.top === 'number'
      ) {
        shape.set({
          left: metadata.left,
          top: metadata.top,
        });
      } else {
        // Center only after the tight-bounds object is attached to the canvas.
        this.centerObjectOnCanvas(shape);
      }

      shape.setCoords();
      this.canvas.setActiveObject(shape);

      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
      this.saveHistoryState();

      return shape;
    } catch (error) {
      console.error('Failed to add exact admin SVG shape:', error);
      return null;
    }
  }

  public async addFrameAsset(url: string, metadata: FrameAssetMetadata = {}): Promise<void> {
    if (!this.canvas) return;

    const overlayUrl = metadata.overlayUrl || url;

    /*
     * Admin frame = shape-style SVG photo container.
     *
     * A separate mask SVG is optional. When the form stores only one uploaded
     * SVG (the common Shapes-style workflow), use that exact SVG as BOTH the
     * visible frame geometry and its clipping mask. Previously a missing
     * maskUrl made this method add a plain image overlay, so isFrame was never
     * created and hover/drop could never work.
     */
    const maskUrl = metadata.maskUrl || overlayUrl;
    const maskType = metadata.maskType || 'svg_mask';

    if (!overlayUrl || maskType !== 'svg_mask') {
      console.warn('This frame has no usable SVG source/mask.');
      return;
    }

    this.enableSelectionMode();

    try {
      const sourceWidth = Math.max(Number(metadata.width) || 500, 1);
      const sourceHeight = Math.max(Number(metadata.height) || 500, 1);
      const aspectRatio = sourceWidth / sourceHeight;
      const canvasWidth = this.dimensions.widthPx || 1063;
      const canvasHeight = this.dimensions.heightPx || 591;
      const baseDimension = Math.min(canvasWidth * 0.32, canvasHeight * 0.48, 280);
      const frameWidth = aspectRatio >= 1 ? baseDimension : baseDimension * aspectRatio;
      const frameHeight = aspectRatio >= 1 ? baseDimension / aspectRatio : baseDimension;

      const frame = await this.createCustomFrameGroup(
        overlayUrl,
        maskUrl,
        CANVA_FRAME_PLACEHOLDER_SVG,
        {
          ...metadata,
          overlayUrl,
          maskUrl,
          maskType,
          photoFit: metadata.photoFit || 'cover',
          originalSrc: CANVA_FRAME_PLACEHOLDER_SVG,
        },
        frameWidth,
        frameHeight,
        true
      );

      this.canvas.add(frame);
      this.centerObjectOnCanvas(frame);
      frame.setCoords();
      this.canvas.setActiveObject(frame);
      this.canvas.requestRenderAll();
      this.notifyChange();
      this.notifySelection();
      this.notifyLayers();
      this.saveHistoryState();
    } catch (error) {
      console.error('Failed to create custom frame asset:', error);
    }
  }

  /**
   * Calculate effective print DPI for an image object on the canvas.
   */
  public calculateImageDpi(obj: FabricObject): {
    effectiveDpi: number;
    qualityLevel: 'excellent' | 'acceptable' | 'low';
    targetDpi: number;
    printedWidthInches: number;
    printedHeightInches: number;
    recommendedScale: 1 | 2 | 4;
    requiresUpscale: boolean;
  } | null {
    if (!obj || (obj.type !== 'image' && obj.type !== 'fabricImage')) {
      return null;
    }

    const dims = this.dimensions;
    const sourceWidth = Number((obj as any).sourceWidth || (obj as any).width || 100);
    const sourceHeight = Number((obj as any).sourceHeight || (obj as any).height || 100);
    const objW = Number(obj.width || 100);
    const objH = Number(obj.height || 100);
    const scaleX = Number(obj.scaleX || 1.0);
    const scaleY = Number(obj.scaleY || 1.0);

    const crop = {
      cropX: (obj as any).cropX,
      cropY: (obj as any).cropY,
      cropWidth: (obj as any).cropWidth,
      cropHeight: (obj as any).cropHeight,
    };

    return calculateFabricImageEffectiveDpi(
      sourceWidth,
      sourceHeight,
      objW,
      objH,
      scaleX,
      scaleY,
      dims.widthPx || 1063,
      dims.heightPx || 591,
      dims.widthMm || 90,
      dims.heightMm || 50,
      crop,
      dims.dpi || 300
    );
  }

  /**
   * Replace low-res image element with an AI-upscaled version without changing coordinates, scale, or position.
   */
  public async applyUpscaledSourceToObject(
    obj: FabricObject,
    upscaledSrc: string,
    upscaleFactor: 1 | 2 | 4
  ): Promise<boolean> {
    if (!obj || (obj.type !== 'image' && obj.type !== 'fabricImage')) {
      return false;
    }

    try {
      (obj as any).upscaledSrc = upscaledSrc;
      (obj as any).upscaleFactor = upscaleFactor;
      (obj as any).upscaleStatus = 'completed';

      // Load upscaled image HTML element
      const imgEl = new Image();
      imgEl.crossOrigin = 'anonymous';

      await new Promise<void>((resolve, reject) => {
        imgEl.onload = () => resolve();
        imgEl.onerror = () => reject(new Error('Failed to load upscaled image'));
        imgEl.src = upscaledSrc;
      });

      const fabricImg = obj as FabricImage;
      if (typeof fabricImg.setElement === 'function') {
        fabricImg.setElement(imgEl);
      }

      // Preserve on-screen displayed dimensions by dividing scale by upscaleFactor
      if (upscaleFactor > 1) {
        fabricImg.set({
          scaleX: (fabricImg.scaleX || 1) / upscaleFactor,
          scaleY: (fabricImg.scaleY || 1) / upscaleFactor,
        });
      }

      fabricImg.setCoords();
      this.canvas?.requestRenderAll();
      this.notifyChange();
      return true;
    } catch (err) {
      console.error('Failed to apply upscaled image to object:', err);
      return false;
    }
  }

  public dispose(): void {
    this.pageThumbnail = null;
    if (this.zoomAnimationFrame !== null) {
      cancelAnimationFrame(this.zoomAnimationFrame);
      this.zoomAnimationFrame = null;
      this.pendingZoom = null;
      this.pendingZoomPivot = null;
    }

    if (this.shapeCacheRefreshTimer !== null) {
      clearTimeout(this.shapeCacheRefreshTimer);
      this.shapeCacheRefreshTimer = null;
    }

    if (this.zoomNotifyTrailingTimer !== null) {
      clearTimeout(this.zoomNotifyTrailingTimer);
      this.zoomNotifyTrailingTimer = null;
    }

    if (this.historyDebounceTimer !== null) {
      clearTimeout(this.historyDebounceTimer);
      this.historyDebounceTimer = null;
    }

    if (this.preflightDebounceTimer !== null) {
      clearTimeout(this.preflightDebounceTimer);
      this.preflightDebounceTimer = null;
    }

    if (this.textSelectionThrottleTimer !== null) {
      clearTimeout(this.textSelectionThrottleTimer);
      this.textSelectionThrottleTimer = null;
    }

    this.undoStack = [];
    this.redoStack = [];

    if (this.canvas) {
      if (this.canvas.upperCanvasEl && this.preventNativeDragHandler) {
        try {
          this.canvas.upperCanvasEl.removeEventListener('dragstart', this.preventNativeDragHandler, { capture: true } as any);
        } catch {
          // ignore
        }
        this.preventNativeDragHandler = null;
      }
      try {
        this.canvas.dispose();
      } catch {
        // ignore
      }
      this.canvas = null;
    }
    this.guides.detach();
    this.snapping.detach();
    this.smartSpacingManager.detach();
    this.selectionListeners.clear();
    this.canvasTextClickListeners.clear();
    this.zoomListeners.clear();
    this.changeListeners.clear();
    this.guidesListeners.clear();
    this.layersListeners.clear();
    this.preflightListeners.clear();
    this.drawingModeListeners.clear();
    this.panModeListeners.clear();
    this.brushSettingsListeners.clear();
    this.historyListeners.clear();
    this.documentHistoryListeners.clear();
  }
}
