'use client';

import React, { useState, useRef, useCallback, useEffect } from 'react';
import dynamic from 'next/dynamic';
import {
  DocumentSettings,
  SelectedObjectState,
  ActiveSidebarTab,
  CanvasDimensions,
  DesignerTemplate,
  PrintSides,
  PrintSettings,
  ProductAutoResizeConfig,
} from '@/types/designer';
import { calculateCanvasDimensions, calculateFitZoom } from './utils/dimensions';
import { currentFrame, fitTemplatePages } from './utils/templateFrame';
import {
  buildResizedDocumentSettings,
  ResizeMode,
  ResizeTargetSpec,
  ResizeWarning,
  transformCanvasJsonWithResize,
} from './utils/resizeEngine';
import { MissingTemplateImage, relinkPage } from './canvas/templateRestore';
import { CanvasManager, CUSTOM_CANVAS_PROPERTIES, DocumentHistorySnapshot } from './canvas/CanvasManager';
import { DesignerToolbar } from './DesignerToolbar';
import { DesignerSidebar } from './DesignerSidebar';
import { DesignerCanvas } from './DesignerCanvas';
import { DesignerProperties } from './DesignerProperties';
import { DesignerBottomBar } from './DesignerBottomBar';
import { designerService } from './services/designerService';
import { manualOrderService } from '@/services/admin/manualOrderService';
import {
  getArtworkExportGeometry,
  getArtworkExportBounds,
  injectVisibleTrimLineInSvg,
  injectVisibleFoldMarksInSvg,
} from './utils/exportGeometry';
import { PreflightReport } from './utils/preflightCheck';
import { FloatingDrawToolbar } from './toolbar/FloatingDrawToolbar';
import { PageManagerTray, PageData } from './controls/PageManagerTray';
import { AITemplatePromptModal } from './controls/AITemplatePromptModal';

const ArtworkPreviewModal = dynamic(
  () => import('./controls/ArtworkPreviewModal').then((m) => m.ArtworkPreviewModal),
  { ssr: false }
);
const CustomBannerSizeModal = dynamic(
  () => import('./controls/CustomBannerSizeModal').then((m) => m.CustomBannerSizeModal),
  { ssr: false }
);
const ResizeDesignModal = dynamic(
  () => import('./controls/ResizeDesignModal').then((m) => m.ResizeDesignModal),
  { ssr: false }
);
const AddToCartModal = dynamic(
  () => import('./controls/AddToCartModal').then((m) => m.AddToCartModal),
  { ssr: false }
);
const TemplatePreviewDrawer = dynamic(
  () => import('@/components/customer/TemplatePreviewDrawer').then((m) => m.TemplatePreviewDrawer),
  { ssr: false }
);
import {
  updateTemplateDesign,
} from '@/services/designTemplateService';
import { AiTemplateChatMessage, AiTemplateLayout, generateAiTemplate } from '@/services/aiTemplateService';
import { useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/services/api/client';
import { formatImageUrl, isMagnificDownload, isPersistedStorageImageUrl, isR2ImageUrl, normalizeEmbeddedImage, urlToSafeDataUrl } from '@/utils/imageUrl';
import { AlertTriangle } from 'lucide-react';
import {
  getAuthToken,
  safeLocalStorage,
  safeSessionStorage,
  cleanupLegacyArtworkStorage,
} from '@/utils/storageHelper';

const DownloadExportModal = dynamic(
  () => import('./controls/DownloadExportModal').then((module) => module.DownloadExportModal),
  { ssr: false }
);

const API_URL = (
  process.env.NEXT_PUBLIC_API_URL ??
  'http://127.0.0.1:8000/api/v1'
).replace(/\/$/, '');

type EmbeddedImageSource = `data:image/${string}` | `blob:${string}`;

function isEmbeddedImageSource(value: unknown): value is EmbeddedImageSource {
  return (
    typeof value === 'string' &&
    (value.startsWith('data:image/') || value.startsWith('blob:'))
  );
}

interface CanvasImageSourceMetadata {
  provider?: string;
  providerAssetId?: string;
  name?: string;
  sourceUrl?: string;
}

function isRemoteImageSource(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value) &&
    !isPersistedStorageImageUrl(value);
}

function imageSourceMetadata(image: any): CanvasImageSourceMetadata {
  const providerAssetId = image?.providerAssetId ?? image?.provider_asset_id ?? image?.assetId;
  return {
    provider: typeof image?.provider === 'string'
      ? image.provider
      : (typeof image?.sourceProvider === 'string' ? image.sourceProvider : 'designer'),
    providerAssetId: typeof providerAssetId === 'string' || typeof providerAssetId === 'number'
      ? String(providerAssetId)
      : undefined,
    name: typeof image?.name === 'string' ? image.name : undefined,
  };
}

function extensionForImageMimeType(mimeType: string): string {
  const cleanMime = (mimeType || '').split(';')[0].trim().toLowerCase();
  switch (cleanMime) {
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    case 'image/svg+xml':
    case 'image/svg':
      return 'svg';
    case 'image/tiff':
    case 'image/tif':
    case 'image/x-tiff':
      return 'tiff';
    case 'image/bmp':
    case 'image/x-ms-bmp':
      return 'bmp';
    case 'image/avif':
      return 'avif';
    default:
      if (cleanMime.includes('svg')) {
        return 'svg';
      }
      throw new Error(
        `Unsupported embedded image type: ${mimeType || 'unknown'}.`
      );
  }
}

interface DesignerProps {
  loadStudioTemplate?: ReturnType<typeof import('@/hooks/useStudioTemplate').useStudioTemplate>;
  productId?: string;
  templateId?: string;
  artworkId?: string | null;
  orderId?: string;
  orderItemId?: string;
  mode?: string;
  initialSettings?: Partial<DocumentSettings>;
}

const DEFAULT_DOCUMENT: DocumentSettings = {
  name: 'Custom Print Artwork',
  width: 100,
  height: 65,
  unit: 'mm',
  dpi: 300,
  bleed: 3,
  safeArea: 3,
  backgroundColor: '#ffffff',
  showGuides: true,
};

type ArtworkSaveStatus =
  | 'idle'
  | 'unsaved'
  | 'saving'
  | 'saved'
  | 'local-only'
  | 'error';

// Wait for a short idle window after the last edit so a drag or a burst of
// property changes results in one draft save rather than repeated requests.
const AUTOSAVE_DELAY_MS = 2500;

function createArtworkPayloadFingerprint(metadata: unknown, pages: unknown[]): string {
  // Keep only a compact signature in memory; retaining a second full canvas JSON
  // string is expensive for large banners and multi-page designs.
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;
  let totalLength = 0;
  const parts = [JSON.stringify(metadata), ...pages.map((page) => JSON.stringify(page))];

  for (const part of parts) {
    const value = part || 'null';
    totalLength += value.length;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      hashA = Math.imul(hashA ^ code, 0x01000193);
      hashB = Math.imul(hashB ^ code, 0x85ebca6b);
    }
    hashA = Math.imul(hashA ^ 0xff, 0x01000193);
    hashB = Math.imul(hashB ^ 0xff, 0x85ebca6b);
  }

  return `${totalLength}:${hashA >>> 0}:${hashB >>> 0}`;
}

function normalizeAutoResizeConfig(product: any): ProductAutoResizeConfig | null {
  const raw = product?.artwork_module?.auto_resize;
  if (!raw || typeof raw !== 'object' || !raw.enabled) return null;

  const sizes = Array.isArray(raw.sizes)
    ? raw.sizes
        .filter((s: any) => s && Number(s.width_mm) > 0 && Number(s.height_mm) > 0)
        .map((s: any, idx: number) => ({
          id: String(s.id || `size-${idx}`),
          name: String(s.name || `${s.width_mm} × ${s.height_mm} mm`),
          width_mm: Number(s.width_mm),
          height_mm: Number(s.height_mm),
          bleed_mm:
            s.bleed_mm !== undefined && s.bleed_mm !== null && s.bleed_mm !== ''
              ? Number(s.bleed_mm)
              : null,
          safe_area_mm:
            s.safe_area_mm !== undefined && s.safe_area_mm !== null && s.safe_area_mm !== ''
              ? Number(s.safe_area_mm)
              : null,
          is_default: Boolean(s.is_default),
        }))
    : [];

  if (sizes.length === 0 && !raw.allow_custom_size) return null;

  return {
    enabled: true,
    allow_custom_size: Boolean(raw.allow_custom_size),
    sizes,
  };
}

function extractTemplatePages(
  template: any,
  defaultBackgroundColor: string = '#ffffff',
  overridePrintSides?: PrintSides
): { pages: PageData[]; sideNames: string[]; printSides: PrintSides } {
  // Legacy canvases may be JSON strings or a flat array of Fabric layers.
  let canvas = template.canvas_json ?? template.template_json;
  if (typeof canvas === 'string') canvas = JSON.parse(canvas);
  if (Array.isArray(canvas) && (!canvas.length || canvas[0]?.type)) canvas = { objects: canvas };
  template = { ...template, canvas_json: canvas };
  const defaultEmptyCanvas = {
    version: '6.0.0',
    objects: [],
    background: defaultBackgroundColor,
  };

  const pages: PageData[] = [];
  const sideNames: string[] = [];

  // 1. Check if template has an array of pages (e.g. from design_template_pages)
  if (Array.isArray(template.pages) && template.pages.length > 0) {
    template.pages.forEach((p: any, idx: number) => {
      const pJson = p.canvas_json ?? p.template_json ?? p.canvasJson ?? (p.objects ? p : null);
      if (pJson == null) throw new Error('Missing template page.');
      const parsedJson = typeof pJson === 'string' ? JSON.parse(pJson) : pJson;
      const name = p.product_side?.name ?? p.name ?? (template.pages.length === 2 ? (idx === 0 ? 'Front' : 'Back') : `Page ${idx + 1}`);
      pages.push({
        id: String(p.id || `page-${idx}-${Date.now()}`),
        thumbnail: p.preview_image_url || p.thumbnail_url || (idx === 0 ? template.thumbnail_url : null) || null,
        canvasJson: parsedJson || defaultEmptyCanvas,
      });
      sideNames.push(name);
    });
  }
  // 2. Check if canvas_json itself is an array of page objects
  else if (Array.isArray(template.canvas_json) && template.canvas_json.length > 0) {
    template.canvas_json.forEach((cJson: any, idx: number) => {
      const parsedJson = typeof cJson === 'string' ? JSON.parse(cJson) : cJson;
      if (!parsedJson) throw new Error('Missing template page.');
      pages.push({
        id: `page-${idx}-${Date.now()}`,
        thumbnail: idx === 0 ? template.thumbnail_url || null : null,
        canvasJson: parsedJson || defaultEmptyCanvas,
      });
      sideNames.push(template.canvas_json.length === 2 ? (idx === 0 ? 'Front' : 'Back') : `Page ${idx + 1}`);
    });
  }
  // 3. Check if back_canvas_json exists (2 sides: Front & Back)
  else if (template.back_canvas_json && Object.keys(template.back_canvas_json).length > 0) {
    const frontJson = template.canvas_json ?? template.template_json ?? defaultEmptyCanvas;
    const backJson = template.back_canvas_json;
    const parsedFront = typeof frontJson === 'string' ? JSON.parse(frontJson) : frontJson;
    const parsedBack = typeof backJson === 'string' ? JSON.parse(backJson) : backJson;

    pages.push({
      id: `page-front-${Date.now()}`,
      thumbnail: template.thumbnail_url || null,
      canvasJson: parsedFront || defaultEmptyCanvas,
    });
    pages.push({
      id: `page-back-${Date.now() + 1}`,
      thumbnail: null,
      canvasJson: parsedBack || defaultEmptyCanvas,
    });
    sideNames.push('Front', 'Back');
  }
  // 4. Check if print_sides is explicitly 'both' (2 sides: Front & Back)
  else if (overridePrintSides === 'both' || template.print_sides === 'both') {
    const frontJson = template.canvas_json ?? template.template_json ?? defaultEmptyCanvas;
    const backJson = template.back_canvas_json || defaultEmptyCanvas;
    const parsedFront = typeof frontJson === 'string' ? JSON.parse(frontJson) : frontJson;
    const parsedBack = typeof backJson === 'string' ? JSON.parse(backJson) : backJson;

    pages.push({
      id: `page-front-${Date.now()}`,
      thumbnail: template.thumbnail_url || null,
      canvasJson: parsedFront || defaultEmptyCanvas,
    });
    pages.push({
      id: `page-back-${Date.now() + 1}`,
      thumbnail: null,
      canvasJson: parsedBack || defaultEmptyCanvas,
    });
    sideNames.push('Front', 'Back');
  }
  // 5. Default single page (1 side: Front)
  else {
    const frontJson = template.canvas_json ?? template.template_json ?? defaultEmptyCanvas;
    const parsedFront = typeof frontJson === 'string' ? JSON.parse(frontJson) : frontJson;
    pages.push({
      id: `page-front-${Date.now()}`,
      thumbnail: template.thumbnail_url || null,
      canvasJson: parsedFront || defaultEmptyCanvas,
    });
    sideNames.push('Front');
  }

  const printSides: PrintSides = pages.length > 1 ? (template.print_sides === 'back' ? 'back' : 'both') : 'front';

  return { pages, sideNames, printSides };
}

export default function Designer({
  loadStudioTemplate,
  productId,
  templateId,
  artworkId: artworkIdProp,
  orderId,
  orderItemId,
  mode,
  initialSettings,
}: DesignerProps) {
  const [documentSettings, setDocumentSettings] = useState<DocumentSettings>({
    ...DEFAULT_DOCUMENT,
    ...initialSettings,
  });

  const [designName, setDesignName] = useState<string>(
    documentSettings.name || 'Custom Print Artwork'
  );

  const [dimensions, setDimensions] = useState<CanvasDimensions>(() =>
    calculateCanvasDimensions({ ...DEFAULT_DOCUMENT, ...initialSettings })
  );

  const [zoom, setZoom] = useState<number>(1.0);
  const [isPanMode, setIsPanMode] = useState<boolean>(false);
  const [activeSidebarTab, setActiveSidebarTab] = useState<ActiveSidebarTab>(null);
  const [selected, setSelected] = useState<SelectedObjectState | null>(null);
  const [isPropertiesOpen, setIsPropertiesOpen] = useState<boolean>(false);
  const [showGuides, setShowGuides] = useState<boolean>(true);
  const [showRulers, setShowRulers] = useState<boolean>(true);
  const [preflightReport, setPreflightReport] = useState<PreflightReport | null>(null);
  const [isPreviewOpen, setIsPreviewOpen] = useState<boolean>(false);
  const [isCustomSizeOpen, setIsCustomSizeOpen] = useState<boolean>(false);
  const [isResizeModalOpen, setIsResizeModalOpen] = useState<boolean>(false);
  const templateFrame = documentSettings.selectedSizeName
    ? currentFrame(dimensions, documentSettings.selectedSizeName)
    : null;
  const [resizeWarnings, setResizeWarnings] = useState<ResizeWarning[]>([]);
  const [productName, setProductName] = useState<string>('');
  const [productAutoResize, setProductAutoResize] = useState<ProductAutoResizeConfig | null>(null);
  const [isAddToCartOpen, setIsAddToCartOpen] = useState<boolean>(false);
  const [printPanelOpen, setPrintPanelOpen] = useState(false);
  const [printTemplate, setPrintTemplate] = useState<{
    id: string;
    productId: string;
    productName: string;
    thumbnail: string | null;
  } | null>(null);
  const [isExportModalOpen, setIsExportModalOpen] = useState<boolean>(false);
  const [isAiTemplateModalOpen, setIsAiTemplateModalOpen] = useState(false);
  const [previewThumbnailUrl, setPreviewThumbnailUrl] = useState<string | null>(null);
  const [isAutoFit, setIsAutoFit] = useState<boolean>(true);
  const [canUndo, setCanUndo] = useState<boolean>(false);
  const [canRedo, setCanRedo] = useState<boolean>(false);
  const [showPreflightAlert, setShowPreflightAlert] = useState<boolean>(false);
  const [canvasManager, setCanvasManager] = useState<CanvasManager | null>(null);
  const [saveStatus, setSaveStatus] = useState<ArtworkSaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [productArtworkModule, setProductArtworkModule] = useState<any>(null);

  const [pages, setPages] = useState<PageData[]>([
    {
      id: 'page-front-1',
      thumbnail: null,
      canvasJson: {
        version: '6.0.0',
        objects: [],
        background: '#ffffff',
      },
    },
  ]);
  const [activePageIndex, setActivePageIndex] = useState<number>(0);
  const [switchingPage, setSwitchingPage] = useState(false);
  const switchingPageRef = useRef(false);
  const [pageSwitchError, setPageSwitchError] = useState('');
  const [printSides, setPrintSides] = useState<PrintSides>('front');
  const [activeSide, setActiveSide] = useState<'front' | 'back'>('front');
  const [sideNames, setSideNames] = useState<string[]>(['Front']);

  const canvasManagerRef = useRef<CanvasManager | null>(null);
  const dimensionsRef = useRef<CanvasDimensions>(dimensions);
  dimensionsRef.current = dimensions;

  const productIdRef = useRef<string | undefined>(productId);

  useEffect(() => {
    if (productId) {
      productIdRef.current = productId;
    }
  }, [productId]);

  const designNameRef = useRef<string>(designName);
  designNameRef.current = designName;

  const documentSettingsRef = useRef<DocumentSettings>(documentSettings);
  documentSettingsRef.current = documentSettings;

  const artworkIdRef = useRef<string | null>(artworkIdProp || null);
  const linkedOrderArtworkIdRef = useRef<string | null>(null);
  const [currentArtworkId, setCurrentArtworkId] = useState<string | null>(artworkIdProp || null);
  const pagesRef = useRef<PageData[]>(pages);
  pagesRef.current = pages;
  const activePageIndexRef = useRef<number>(activePageIndex);
  activePageIndexRef.current = activePageIndex;
  const designTemplateIdRef = useRef<string | null>(null);
  const repair = useRef({ id: '', sources: new Map<string, string>() });
  const [linkingImage, setLinkingImage] = useState(false);
  const [repairError, setRepairError] = useState('');
  const [reviewRepair, setReviewRepair] = useState(false);
  const readyTemplateIdRef = useRef<string | null>(null);
  const readyArtworkIdRef = useRef<string | null>(null);
  const loadedTemplateKeyRef = useRef<{ key: string; manager: CanvasManager } | null>(null);
  const adminTemplateActiveRef = useRef(false);
  const adminTemplateReadyRef = useRef(false);
  const loadSequenceRef = useRef<number>(0);
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const applyingTemplateRef = useRef(false);
  const scheduleAutosaveRef = useRef<() => void>(() => { });
  const handleSaveDraftRef = useRef<() => Promise<void>>(async () => { });
  const saveInProgressRef = useRef<boolean>(false);
  const saveQueuedRef = useRef<boolean>(false);
  const lastSavedPayloadFingerprintRef = useRef<string | null>(null);
  const metadataAutosaveReadyRef = useRef<boolean>(false);
  const canvasImageUploadCacheRef = useRef<Map<string, string>>(new Map());
  const canvasImageValidationCacheRef = useRef<Map<string, Promise<void>>>(new Map());

  const containerDimensionsRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const isAutoFitRef = useRef<boolean>(true);
  isAutoFitRef.current = isAutoFit;

  // Initialize or update dimensions when settings change
  const handleUpdateDocumentSettings = useCallback(
    (newSettings: Partial<DocumentSettings>) => {
      setDocumentSettings((prev) => {
        const updated = { ...prev, ...newSettings };
        const newDims = calculateCanvasDimensions(updated);
        setDimensions(newDims);
        if (canvasManagerRef.current) {
          canvasManagerRef.current.setDimensions(newDims);
          const { w, h } = containerDimensionsRef.current;
          if (w > 0 && h > 0) {
            canvasManagerRef.current.fitToViewport(w, h, 32, 48);
            setIsAutoFit(true);
          }
        }
        return updated;
      });
    },
    []
  );

  // Zoom handlers
  const handleZoomChange = useCallback((newZoom: number) => {
    setIsAutoFit(false);
    if (!canvasManagerRef.current) return;
    canvasManagerRef.current.setZoom(newZoom);
  }, []);

  const handleZoomIn = useCallback(() => {
    setIsAutoFit(false);
    if (!canvasManagerRef.current) return;
    canvasManagerRef.current.zoomIn();
  }, []);

  const handleZoomOut = useCallback(() => {
    setIsAutoFit(false);
    if (!canvasManagerRef.current) return;
    canvasManagerRef.current.zoomOut();
  }, []);

  const handleResetZoom = useCallback(() => {
    setIsAutoFit(false);
    if (!canvasManagerRef.current) return;
    canvasManagerRef.current.resetZoom();
  }, []);

  const handleFitCanvas = useCallback(() => {
    setIsAutoFit(true);
    if (!canvasManagerRef.current) return;
    const { w, h } = containerDimensionsRef.current;
    if (w > 0 && h > 0) {
      canvasManagerRef.current.fitToViewport(w, h, 32, 48);
    }
  }, []);

  const handleContainerResize = useCallback((width: number, height: number) => {
    containerDimensionsRef.current = { w: width, h: height };
    if (isAutoFitRef.current && canvasManagerRef.current && width > 0 && height > 0) {
      canvasManagerRef.current.fitToViewport(width, height, 32, 48);
    }
  }, []);

  const handleTogglePanMode = useCallback(() => {
    setIsPanMode((prev) => {
      const next = !prev;
      if (canvasManagerRef.current) {
        canvasManagerRef.current.setPanMode(next);
      }
      return next;
    });
  }, []);

  const handlePanMode = useCallback(() => {
    setIsPanMode(true);
    if (canvasManagerRef.current) {
      canvasManagerRef.current.setPanMode(true);
    }
  }, []);

  // Explicit pointer/select action. The pointer and hand buttons must not
  // share the same toggle callback, otherwise clicking Pointer can enable pan.
  const handleSelectMode = useCallback(() => {
    setIsPanMode(false);

    const manager = canvasManagerRef.current;
    if (manager) {
      manager.enableSelectionMode();
    }

    setActiveSidebarTab((currentTab) =>
      currentTab === 'draw' ? null : currentTab
    );
  }, []);


  const handleToggleGuides = useCallback(() => {
    if (!canvasManagerRef.current) return;
    const next = canvasManagerRef.current.toggleGuides();
    setShowGuides(next);
  }, []);

  // Canva shortcut: Shift + R toggles the artwork rulers without changing
  // print guides, safe area, bleed, or trim visibility.
  const handleToggleRulers = useCallback(() => {
    setShowRulers((previous) => {
      const next = !previous;
      safeLocalStorage.setItem(
        'print_designer_show_rulers',
        next ? '1' : '0'
      );
      return next;
    });
  }, []);

  // Restore the user's ruler preference when the designer opens again.
  useEffect(() => {
    cleanupLegacyArtworkStorage();

    const stored = safeLocalStorage.getItem<string>(
      'print_designer_show_rulers'
    );

    if (stored === '0') setShowRulers(false);
    if (stored === '1') setShowRulers(true);
  }, []);

  /**
   * Upload one data: or blob: image to Laravel and return its permanent URL.
   * Repeated sources are cached so multipage saves do not upload duplicates.
   */
  const uploadEmbeddedImageSource = useCallback(async (
    source: string,
    metadata: CanvasImageSourceMetadata = {}
  ): Promise<string> => {
    const cachedUrl = canvasImageUploadCacheRef.current.get(source);
    if (cachedUrl) {
      return cachedUrl;
    }

    let sourceResponse: Response;

    try {
      sourceResponse = await fetch(source);
    } catch {
      throw new Error('Could not read an embedded canvas image.');
    }

    if (!sourceResponse.ok) {
      throw new Error('Could not read an embedded canvas image.');
    }

    const blob = await sourceResponse.blob();
    let detectedType = blob.type;
    if (!detectedType && source.startsWith('data:')) {
      const match = source.match(/^data:([^;,]+)/);
      if (match) {
        detectedType = match[1];
      }
    }
    const extension = extensionForImageMimeType(detectedType || blob.type);
    const file = new File(
      [blob],
      `canvas-image-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}.${extension}`,
      { type: detectedType || blob.type || (extension === 'svg' ? 'image/svg+xml' : 'image/png') }
    );

    const formData = new FormData();
    formData.append('image', file);
    formData.append('source_provider', metadata.provider || 'designer');
    if (metadata.providerAssetId) {
      formData.append('source_provider_asset_id', metadata.providerAssetId);
    }
    if (metadata.name) {
      formData.append('source_asset_name', metadata.name.slice(0, 255));
    }
    const sourceUrl = metadata.sourceUrl || (/^https?:\/\//i.test(source) ? source : '');
    if (sourceUrl) {
      try {
        const parsedSource = new URL(sourceUrl);
        formData.append('source_url', `${parsedSource.origin}${parsedSource.pathname}`);
      } catch {
        // The source URL is optional metadata. File persistence remains mandatory.
      }
    }

    const token = getAuthToken();
    const uploadResponse = await fetch(
      `${API_URL}/designer/uploads/canvas-image`,
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          ...(token
            ? { Authorization: `Bearer ${token}` }
            : {}),
        },
        body: formData,
      }
    );

    const responseText = await uploadResponse.text();
    let responseData: any = null;

    try {
      responseData = responseText
        ? JSON.parse(responseText)
        : null;
    } catch {
      responseData = null;
    }

    if (!uploadResponse.ok) {
      const validationMessage = responseData?.errors
        ? Object.values(responseData.errors)
          .flat()
          .join(' ')
        : null;

      throw new Error(
        validationMessage ||
        responseData?.message ||
        `Canvas image upload failed (${uploadResponse.status}).`
      );
    }

    const storedUrl =
      responseData?.data?.file_url ||
      responseData?.data?.url;

    if (!storedUrl || typeof storedUrl !== 'string') {
      throw new Error(
        'Canvas image upload succeeded but no file URL was returned.'
      );
    }

    canvasImageUploadCacheRef.current.set(source, storedUrl);
    return storedUrl;
  }, []);

  /** Copy embedded and third-party image bytes into our durable storage. */
  const persistCanvasImageSource = useCallback(async (
    source: string,
    metadata: CanvasImageSourceMetadata = {},
    copyR2ToApplicationStorage = false
  ): Promise<string> => {
    const normalized = normalizeEmbeddedImage(source);
    // Reuse the known destination of a prior copy before checking storage.
    // This also prevents repeated template saves from duplicating the same file.
    const cachedUrl = canvasImageUploadCacheRef.current.get(normalized);
    if (cachedUrl) return cachedUrl;

    if (isPersistedStorageImageUrl(normalized) && !copyR2ToApplicationStorage) {
      // A storage-looking URL may point to a deleted or inaccessible file.
      // Verify it now so template saves cannot silently preserve a broken image
      // reference that only fails later when another customer opens the design.
      const storedUrl = formatImageUrl(normalized);
      let validation = canvasImageValidationCacheRef.current.get(storedUrl);
      if (!validation) {
        validation = urlToSafeDataUrl(storedUrl, 15000, true).then(() => undefined);
        canvasImageValidationCacheRef.current.set(storedUrl, validation);
      }
      try {
        await validation;
      } catch {
        canvasImageValidationCacheRef.current.delete(storedUrl);
        throw new Error(
          'A stored image could not be verified. Re-upload or relink that image before saving the template.'
        );
      }
      return storedUrl;
    }

    const imageData = isEmbeddedImageSource(normalized)
      ? normalized
      : await urlToSafeDataUrl(normalized, 15000, true);
    const storedUrl = await uploadEmbeddedImageSource(imageData, {
      ...metadata,
      sourceUrl: isRemoteImageSource(normalized) ? normalized : metadata.sourceUrl,
    });
    canvasImageUploadCacheRef.current.set(normalized, storedUrl);
    canvasImageUploadCacheRef.current.set(normalizeEmbeddedImage(storedUrl), storedUrl);
    canvasImageUploadCacheRef.current.set(formatImageUrl(storedUrl), storedUrl);
    return storedUrl;
  }, [uploadEmbeddedImageSource]);

  /**
   * Replace embedded sources on the active Fabric canvas before serialization.
   */
  const uploadBase64ImagesInCanvas = useCallback(async (
    fabricCanvas: any,
    copyR2ToApplicationStorage = false
  ) => {
    let hasModifications = false;

    const processObject = async (anyObj: any) => {
      if (!anyObj) return;

      // Recurse into groups, active selections and frame contents.
      if (typeof anyObj.getObjects === 'function') {
        const children = anyObj.getObjects();
        for (const child of children) {
          await processObject(child);
        }
      }

      if (anyObj.clipPath) {
        await processObject(anyObj.clipPath);
      }

      const src =
        anyObj.getSrc?.() ||
        anyObj.get?.('src') ||
        anyObj.src;

      if (anyObj.type === 'image' &&
          (isEmbeddedImageSource(src) || isRemoteImageSource(src) ||
            (copyR2ToApplicationStorage && isPersistedStorageImageUrl(src)))) {
        const uploadedUrl = await persistCanvasImageSource(
          src,
          imageSourceMetadata(anyObj),
          copyR2ToApplicationStorage
        );
        const storedUrl = formatImageUrl(uploadedUrl);

        // Keep an existing data URL on the live Fabric object. Reloading the
        // freshly uploaded cross-origin storage URL here caused saving to fail
        // before the PUT request. Blob URLs are converted to data URLs because
        // they do not survive a page reload.
        if (src.startsWith('blob:')) {
          const safeCanvasSrc = await urlToSafeDataUrl(src);
          if (typeof anyObj.setSrc === 'function') {
            await anyObj.setSrc(safeCanvasSrc);
          } else {
            anyObj.set?.('src', safeCanvasSrc);
          }
        }

        const existingOriginal = normalizeEmbeddedImage(anyObj.originalSrc || anyObj.get?.('originalSrc') || '');
        const preserveOriginal =
          !copyR2ToApplicationStorage && existingOriginal && isPersistedStorageImageUrl(existingOriginal)
            ? existingOriginal
            : storedUrl;

        anyObj.set?.({
          originalSrc: preserveOriginal,
          sourceUrl: preserveOriginal,
          dirty: true,
        });
        anyObj.setCoords?.();
        hasModifications = true;
      }
    };

    const canvasObjects = fabricCanvas.getObjects();
    for (const obj of canvasObjects) {
      await processObject(obj);
    }

    if (fabricCanvas.backgroundImage) {
      await processObject(fabricCanvas.backgroundImage);
    }
    if (fabricCanvas.overlayImage) {
      await processObject(fabricCanvas.overlayImage);
    }

    if (hasModifications) {
      fabricCanvas.requestRenderAll();
    }

    return hasModifications;
  }, [persistCanvasImageSource]);

  /**
   * Clean inactive page JSON too. Otherwise an earlier page containing a
   * data: image can still make the complete template request fail with 422.
   */
  const replaceEmbeddedImageSourcesInJson = useCallback(async (
    sourceValue: any,
    copyR2ToApplicationStorage = false
  ): Promise<any> => {
    const clonedValue =
      typeof structuredClone === 'function'
        ? structuredClone(sourceValue)
        : JSON.parse(JSON.stringify(sourceValue));

    const sourceKeys = new Set([
      'src', 'originalSrc', 'sourceUrl', 'processedUrl', 'url', 'source',
    ]);

    const walk = async (value: any, imageContext = false): Promise<any> => {
      if (typeof value === 'string') value = normalizeEmbeddedImage(value);
      if (imageContext && typeof value === 'string' &&
          (isRemoteImageSource(value) || (copyR2ToApplicationStorage && isR2ImageUrl(value)))) {
        return persistCanvasImageSource(value, {}, copyR2ToApplicationStorage);
      }
      if (isEmbeddedImageSource(value)) {
        return persistCanvasImageSource(value);
      }

      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
          value[index] = await walk(value[index], imageContext);
        }
        return value;
      }

      if (value && typeof value === 'object') {
        const type = typeof value.type === 'string' ? value.type.toLowerCase() : '';
        const isImageObject = imageContext || type === 'image';
        const metadata = imageSourceMetadata(value);

        // Fabric may keep the current `src` on application storage while
        // retaining a stale provider URL in originalSrc/sourceUrl. The API
        // validates every one of those fields, so normalize the complete
        // image object around one durable source before serializing it.
        if (isImageObject) {
          const imageSourceKeys = [
            'src', 'originalSrc', 'sourceUrl', 'processedUrl', 'url', 'source',
          ];
          const candidates = imageSourceKeys
            .map((key) => value[key])
            .filter((source): source is string => typeof source === 'string' && source.length > 0);
          const appStoredSource = candidates.find((source) =>
            isPersistedStorageImageUrl(source) &&
            !(copyR2ToApplicationStorage && isR2ImageUrl(source))
          );
          const src = typeof value.src === 'string' ? value.src : '';
          // The visible `src` is authoritative when it is embedded or remote;
          // only fall back to metadata URLs when src is already durable.
          const sourceToPersist = isEmbeddedImageSource(src) || isRemoteImageSource(src) ||
            (copyR2ToApplicationStorage && isR2ImageUrl(src))
            ? src
            : appStoredSource || candidates.find(isEmbeddedImageSource) ||
              candidates.find((source) => isRemoteImageSource(source) ||
                (copyR2ToApplicationStorage && isR2ImageUrl(source)));

          if (sourceToPersist) {
            const durableSource = await persistCanvasImageSource(
              sourceToPersist,
              metadata,
              copyR2ToApplicationStorage
            );
            for (const key of imageSourceKeys) {
              const source = value[key];
              if (typeof source === 'string' && source.length > 0 &&
                  (isEmbeddedImageSource(source) || isRemoteImageSource(source) ||
                    isPersistedStorageImageUrl(source) ||
                    (copyR2ToApplicationStorage && isR2ImageUrl(source)))) {
                value[key] = durableSource;
              }
            }
          }
        }

        // Inactive pages bypass the live Fabric upload. Prefer their actual PNG
        // over a stale provider reference when the original bytes are identical.
        if (typeof value.src === 'string' && value.src === value.originalSrc &&
            isMagnificDownload(value.sourceUrl)) {
          const png = normalizeEmbeddedImage(value.src);
          if (png.startsWith('data:image/png;base64,iVBORw0KGgo')) {
            const storedUrl = await persistCanvasImageSource(png, metadata, copyR2ToApplicationStorage);
            value.sourceUrl = storedUrl;
            value.originalSrc = storedUrl;
          }
        }
        for (const key of Object.keys(value)) {
          const source = value[key];
          // The server validates source URL fields recursively, including in
          // legacy objects that do not retain Fabric's `type: Image` marker.
          // Persist those fields even when this node is not recognized as an
          // image object so one stale URL cannot reject the whole template.
          if (sourceKeys.has(key) && typeof source === 'string' &&
              (isEmbeddedImageSource(source) || isRemoteImageSource(source) ||
                isPersistedStorageImageUrl(source) ||
                (copyR2ToApplicationStorage && isR2ImageUrl(source)))) {
            value[key] = await persistCanvasImageSource(source, metadata, copyR2ToApplicationStorage);
          } else {
            const childIsImage = isImageObject || key === 'backgroundImage' || key === 'overlayImage';
            value[key] = await walk(source, childIsImage);
          }
        }
      }

      return value;
    };

    return walk(clonedValue);
  }, [persistCanvasImageSource]);

  const uploadBase64ImagesInPages = useCallback(async (
    sourcePages: PageData[],
    copyR2ToApplicationStorage = false
  ): Promise<PageData[]> => {
    const cleanedPages: PageData[] = [];

    for (const page of sourcePages) {
      cleanedPages.push({
        ...page,
        canvasJson: await replaceEmbeddedImageSourcesInJson(
          page.canvasJson,
          copyR2ToApplicationStorage
        ),
      });
    }

    setPages(cleanedPages);
    return cleanedPages;
  }, [replaceEmbeddedImageSourcesInJson]);

  // Ensure the current active canvas is saved to the pages array before doing operations
  const getCurrentPagesState = useCallback(async (captureThumbnail = true) => {
    const manager = canvasManagerRef.current;
    if (!manager) return pagesRef.current && pagesRef.current.length > 0 ? pagesRef.current : pages;

    const fabricCanvas = manager.getCanvas();
    if (!fabricCanvas) return pagesRef.current && pagesRef.current.length > 0 ? pagesRef.current : pages;

    const currentIdx = activePageIndexRef.current ?? activePageIndex;
    const rawCanvasJson = manager.getSerializableJson();
    let thumbDataUrl = '';

    try {
      if (captureThumbnail) thumbDataUrl = (await manager.getPageThumbnail()) ?? '';
    } catch (error) {
      // A thumbnail problem must not block saving editable canvas JSON.
      console.warn('Could not create the page thumbnail:', error);
    }

    const currentPages = pagesRef.current && pagesRef.current.length > 0 ? pagesRef.current : pages;

    const updatedPages = [...currentPages];
    if (updatedPages.length === 0) {
      // Very first snapshot: initialize page 0 with the active canvas design!
      updatedPages.push({
        id: `page-front-${Date.now()}`,
        thumbnail: thumbDataUrl || null,
        canvasJson: rawCanvasJson,
      });
    } else if (updatedPages[currentIdx]) {
      updatedPages[currentIdx] = {
        ...updatedPages[currentIdx],
        canvasJson: rawCanvasJson,
        thumbnail: thumbDataUrl || updatedPages[currentIdx].thumbnail,
      };
    } else {
      updatedPages[currentIdx] = {
        id: `page-${currentIdx}-${Date.now()}`,
        thumbnail: thumbDataUrl || null,
        canvasJson: rawCanvasJson,
      };
    }

    pagesRef.current = updatedPages;
    setPages(updatedPages);
    return updatedPages;
  }, [activePageIndex, pages]);

  // Canva-style Product Auto Resize handler (supports active canvas, multi-page Front/Back, and Undo/Redo)
  const handleApplyAutoResize = useCallback(
    async ({
      targetSpec,
      mode: resizeMode,
    }: {
      targetSpec: ResizeTargetSpec;
      mode: ResizeMode;
    }) => {
      const manager = canvasManagerRef.current;
      const canvas = manager?.getCanvas();
      if (!manager || !canvas) return;

      const beforeDoc = { ...documentSettingsRef.current };
      const beforeDims = { ...dimensionsRef.current };
      const beforePages = await getCurrentPagesState(false);
      const currentActiveIdx = activePageIndexRef.current ?? activePageIndex;
      const beforeSideNames = [...sideNames];
      const beforePrintSides = printSides;

      const beforeSnapshot: DocumentHistorySnapshot = {
        documentSettings: beforeDoc,
        dimensions: beforeDims,
        pages: beforePages.map((p) => ({
          ...p,
          canvasJson: JSON.parse(JSON.stringify(p.canvasJson)),
        })),
        activePageIndex: currentActiveIdx,
        sideNames: beforeSideNames,
        printSides: beforePrintSides,
      };

      const { documentSettings: nextDoc, dimensions: nextDims } =
        buildResizedDocumentSettings(beforeDoc, targetSpec);

      const aggregatedWarnings: ResizeWarning[] = [];
      const nextInactivePages = new Map<number, PageData>();

      for (let idx = 0; idx < beforePages.length; idx += 1) {
        if (idx === currentActiveIdx) continue;
        const page = beforePages[idx];
        const hasContent =
          Boolean(page.canvasJson?.objects?.length) ||
          Boolean(page.canvasJson?.backgroundImage) ||
          (typeof page.canvasJson?.background === 'object' && page.canvasJson?.background !== null);

        if (hasContent) {
          const safePageJson = await manager.prepareBackendTemplateJson(page.canvasJson);
          const {
            canvasJson: resizedPageJson,
            analysis,
            previewDataUrl,
          } = await transformCanvasJsonWithResize(
            safePageJson,
            beforeDims,
            nextDims,
            resizeMode,
            CUSTOM_CANVAS_PROPERTIES,
            { renderPreview: true, previewMaxSidePx: 260 }
          );
          aggregatedWarnings.push(...analysis.warnings);
          nextInactivePages.set(idx, {
            ...page,
            canvasJson: resizedPageJson,
            thumbnail: previewDataUrl ?? null,
          });
        } else {
          const nextBleedPx = Math.max(0, Number(nextDims.bleedPx) || 0);
          nextInactivePages.set(idx, {
            ...page,
            thumbnail: null,
            canvasJson: {
              ...(page.canvasJson || { version: '6.0.0', objects: [] }),
              width: nextDims.widthPx + nextBleedPx * 2,
              height: nextDims.heightPx + nextBleedPx * 2,
              background: beforeDoc.backgroundColor || '#ffffff',
            },
          });
        }
      }

      let updatedPagesSnapshot: PageData[] = [];
      const activeAnalysis = await manager.applyCanvasResize({
        newDimensions: nextDims,
        mode: resizeMode,
        beforeSnapshot,
        buildAfterSnapshot: (activeResizedJson) => {
          updatedPagesSnapshot = beforePages.map((p, idx) => {
            if (idx === currentActiveIdx) {
              return {
                ...p,
                canvasJson: JSON.parse(JSON.stringify(activeResizedJson)),
                thumbnail: p.thumbnail,
              };
            }
            return nextInactivePages.get(idx) ?? p;
          });
          return {
            documentSettings: nextDoc,
            dimensions: nextDims,
            pages: updatedPagesSnapshot,
            activePageIndex: currentActiveIdx,
            sideNames: beforeSideNames,
            printSides: beforePrintSides,
          };
        },
      });

      let activeThumb: string | null = null;
      try {
        activeThumb = (await manager.getPageThumbnail()) ?? null;
      } catch {
        activeThumb = null;
      }
      if (activeThumb && updatedPagesSnapshot[currentActiveIdx]) {
        updatedPagesSnapshot[currentActiveIdx] = {
          ...updatedPagesSnapshot[currentActiveIdx],
          thumbnail: activeThumb,
        };
      }

      documentSettingsRef.current = nextDoc;
      dimensionsRef.current = nextDims;
      pagesRef.current = updatedPagesSnapshot;
      setDocumentSettings(nextDoc);
      setDimensions(nextDims);
      setPages(updatedPagesSnapshot);

      requestAnimationFrame(() => {
        const { w, h } = containerDimensionsRef.current;
        if (w > 0 && h > 0 && canvasManagerRef.current) {
          canvasManagerRef.current.fitToViewport(w, h, 32, 48);
          setIsAutoFit(true);
        }
      });

      const allWarnings = [...activeAnalysis.warnings, ...aggregatedWarnings];
      setResizeWarnings(allWarnings);
      if (allWarnings.length === 0) {
        setTemplateSavedMsg(
          `Resized to ${nextDoc.width} × ${nextDoc.height} mm — press Ctrl+Z to undo anytime`
        );
        window.setTimeout(() => setTemplateSavedMsg(null), 3500);
      }

      scheduleAutosaveRef.current();
    },
    [activePageIndex, getCurrentPagesState, printSides, sideNames]
  );
  const handleApplyAutoResizeRef = useRef(handleApplyAutoResize);
  handleApplyAutoResizeRef.current = handleApplyAutoResize;

  const handleApplyDesignToBack = useCallback(async () => {
    if (!canvasManagerRef.current) return;

    // 1. Snapshot the latest current active canvas
    const currentPages = await getCurrentPagesState();
    const sourcePageIndex = activePageIndexRef.current ?? activePageIndex;
    const sourcePage = currentPages[sourcePageIndex] || currentPages[0];
    if (!sourcePage || !sourcePage.canvasJson) return;

    // 2. Deep clone the canvas JSON so changes on back page never affect front page
    const clonedJson = JSON.parse(JSON.stringify(sourcePage.canvasJson));

    // Ensure cloned objects on the back page get completely new unique IDs
    if (Array.isArray(clonedJson.objects)) {
      clonedJson.objects.forEach((obj: any, idx: number) => {
        obj.id = `obj_${Date.now()}_${Math.random().toString(36).substring(2, 9)}_${idx}`;
      });
    }

    const updatedPages = [...currentPages];

    // 3. Determine if back page already exists (index 1)
    if (updatedPages.length < 2) {
      // Create the back page with the cloned design
      const newBackPage: PageData = {
        id: `page-back-${Date.now()}`,
        thumbnail: sourcePage.thumbnail || null,
        canvasJson: clonedJson,
      };
      updatedPages.push(newBackPage);
      setPages(updatedPages);
      pagesRef.current = updatedPages;
      setSideNames((prev) => {
        const names = [...prev];
        if (!names[0]) names[0] = 'Front';
        names[1] = 'Back';
        return names;
      });
    } else {
      // Back page already exists (index 1). Check if it already has a design
      const existingBack = updatedPages[1];
      const hasExistingDesign =
        existingBack?.canvasJson &&
        ((Array.isArray(existingBack.canvasJson.objects) && existingBack.canvasJson.objects.length > 0) ||
          (existingBack.canvasJson.background &&
            existingBack.canvasJson.background !== '#ffffff' &&
            existingBack.canvasJson.background !== documentSettingsRef.current.backgroundColor));

      if (hasExistingDesign) {
        const confirmed = window.confirm(
          'The back page already has a design. Do you want to replace it with this design?'
        );
        if (!confirmed) return;
      }

      updatedPages[1] = {
        ...existingBack,
        canvasJson: clonedJson,
        thumbnail: sourcePage.thumbnail || null,
      };
      setPages(updatedPages);
      pagesRef.current = updatedPages;
    }
    setPrintSides('both');

    // 4. If the user is currently looking at the back page, reload it immediately onto canvas
    if (activePageIndex === 1) {
      await canvasManagerRef.current.loadTemplate({
        canvas_json: clonedJson,
        backgroundColor: documentSettingsRef.current.backgroundColor || '#ffffff',
      } as any);
    }

    // 5. Toast notification & autosave
    setTemplateSavedMsg('Design applied to back page!');
    setTimeout(() => setTemplateSavedMsg(null), 3000);
    scheduleAutosaveRef.current();
  }, [activePageIndex, getCurrentPagesState]);

  const handlePageSelect = useCallback(async (index: number) => {
    const manager = canvasManagerRef.current;
    if (!manager || switchingPageRef.current || index === activePageIndexRef.current) return;

    switchingPageRef.current = true;
    setSwitchingPage(true);
    setPageSwitchError('');
    try {
      const currentPages = await getCurrentPagesState(false);
      const nextPage = currentPages[index];
      if (!nextPage) return;

      await manager.loadTemplate({
        canvas_json: nextPage.canvasJson,
        allowImageRepair: manager.missingImages.size > 0,
        backgroundColor: documentSettingsRef.current.backgroundColor,
      }, true);

      if (index === 0) setActiveSide('front');
      else if (index === 1 && currentPages.length === 2) setActiveSide('back');
      activePageIndexRef.current = index;
      setActivePageIndex(index);

      const { w, h } = containerDimensionsRef.current;
      if (w > 0 && h > 0 && isAutoFitRef.current) {
        manager.fitToViewport(w, h, 32, 48);
      } else {
        manager.centerViewport();
      }
    } catch (error) {
      console.warn('Could not switch artwork page:', error);
      setPageSwitchError('A page image or layer could not be restored. Reload before saving.');
    } finally {
      switchingPageRef.current = false;
      setSwitchingPage(false);
    }
  }, [getCurrentPagesState]);

  const handleAddPage = useCallback(async () => {
    const updatedPages = await getCurrentPagesState();

    const bleedPx = Math.max(0, Number(dimensionsRef.current.bleedPx) || 0);
    const artworkWidth = dimensionsRef.current.widthPx + bleedPx * 2;
    const artworkHeight = dimensionsRef.current.heightPx + bleedPx * 2;

    const newPage: PageData = {
      id: `page-${Date.now()}`,
      thumbnail: null,
      canvasJson: {
        version: '6.0.0',
        width: artworkWidth,
        height: artworkHeight,
        objects: [],
        background: documentSettingsRef.current.backgroundColor || '#ffffff',
      },
    };

    const newPages = [...updatedPages, newPage];
    setPages(newPages);
    pagesRef.current = newPages;

    const newIndex = updatedPages.length;
    let newLabel = `Page ${newIndex + 1}`;
    if (newIndex === 1 && updatedPages.length === 1) {
      newLabel = 'Back';
    }
    setSideNames((prev) => {
      const names = [...prev];
      if (newIndex === 1 && names.length === 1 && names[0] === 'Front') {
        return ['Front', 'Back'];
      }
      return [...names, newLabel];
    });

    activePageIndexRef.current = newIndex;
    setActivePageIndex(newIndex);
    if (newIndex === 1 && newPages.length === 2) {
      setActiveSide('back');
    }
    if (newPages.length > 2) {
      setPrintSides('both');
    }

    if (canvasManagerRef.current) {
      await canvasManagerRef.current.loadTemplate({
        canvas_json: newPage.canvasJson,
        backgroundColor: documentSettingsRef.current.backgroundColor || '#ffffff',
      } as any);

      const { w, h } = containerDimensionsRef.current;
      if (w > 0 && h > 0 && isAutoFitRef.current) {
        canvasManagerRef.current.fitToViewport(w, h, 32, 48);
      } else {
        canvasManagerRef.current.centerViewport();
      }
    }
    scheduleAutosaveRef.current();
  }, [getCurrentPagesState]);

  const handleDuplicatePage = useCallback(async (index: number) => {
    const updatedPages = await getCurrentPagesState();
    const sourcePage = updatedPages[index];
    if (!sourcePage) return;

    // Deep clone to avoid reference issues and assign brand new unique object IDs
    const clonedJson = JSON.parse(JSON.stringify(sourcePage.canvasJson));
    if (Array.isArray(clonedJson.objects)) {
      clonedJson.objects.forEach((obj: any, idx: number) => {
        obj.id = `obj_${Date.now()}_${Math.random().toString(36).substring(2, 9)}_${idx}`;
      });
    }

    const newPage: PageData = {
      id: `page-${Date.now()}`,
      thumbnail: sourcePage.thumbnail,
      canvasJson: clonedJson,
    };

    const newPages = [...updatedPages];
    newPages.splice(index + 1, 0, newPage);
    setPages(newPages);
    pagesRef.current = newPages;
    setSideNames((prev) => {
      const next = [...prev];
      next.splice(index + 1, 0, `Page ${newPages.length}`);
      return next;
    });

    const newIndex = index + 1;
    activePageIndexRef.current = newIndex;
    setActivePageIndex(newIndex);
    if (newPages.length > 2) {
      setPrintSides('both');
    }
    if (canvasManagerRef.current) {
      await canvasManagerRef.current.loadTemplate({
        canvas_json: newPage.canvasJson,
        backgroundColor: documentSettingsRef.current.backgroundColor || '#ffffff',
      } as any);

      const { w, h } = containerDimensionsRef.current;
      if (w > 0 && h > 0 && isAutoFitRef.current) {
        canvasManagerRef.current.fitToViewport(w, h, 32, 48);
      } else {
        canvasManagerRef.current.centerViewport();
      }
    }
    scheduleAutosaveRef.current();
  }, [getCurrentPagesState]);

  const handleDeletePage = useCallback(async (index: number) => {
    if (pages.length <= 1) {
      alert('You cannot delete the only page.');
      return;
    }

    const confirmed = window.confirm(
      'Are you sure you want to delete this page? This action cannot be undone.'
    );
    if (!confirmed) return;

    const updatedPages = await getCurrentPagesState();
    const newPages = updatedPages.filter((_, i) => i !== index);
    setPages(newPages);
    pagesRef.current = newPages;
    setSideNames((prev) => prev.filter((_, i) => i !== index));

    if (newPages.length === 1) {
      setPrintSides('front');
    }

    if (activePageIndex === index) {
      // If we deleted the active page, switch to the previous one (or first one)
      const nextIndex = Math.max(0, index - 1);
      setActivePageIndex(nextIndex);
      if (nextIndex === 0) {
        setActiveSide('front');
      } else if (nextIndex === 1 && newPages.length === 2) {
        setActiveSide('back');
      }
      if (canvasManagerRef.current && newPages[nextIndex]) {
        await canvasManagerRef.current.loadTemplate({
          canvas_json: newPages[nextIndex].canvasJson,
          backgroundColor: documentSettingsRef.current.backgroundColor,
        } as any);
      }
    } else if (activePageIndex > index) {
      // Shift active index if we deleted a page before it
      setActivePageIndex(activePageIndex - 1);
    }
    scheduleAutosaveRef.current();
  }, [activePageIndex, pages.length, getCurrentPagesState]);
  const handleSaveAdminTemplate = useCallback(async (
    publish = false
  ) => {
    if (!canvasManager) {
      throw new Error('Canvas is not ready.');
    }

    // Smart spacing labels are temporary editor overlays. Clear them before
    // taking the template snapshot so they never linger after a save/publish.
    canvasManager.clearSmartSpacingMeasurements();

    const activeTemplateId =
      templateId ||
      designTemplateIdRef.current ||
      (typeof window !== 'undefined'
        ? new URLSearchParams(window.location.search).get('templateId')
        : null);

    if (!activeTemplateId) {
      throw new Error('Template ID is missing.');
    }

    const isAdminTemplateMode = mode === 'admin-template' ||
      (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('mode') === 'admin-template');
    const sequence = loadSequenceRef.current;
    const assertRestored = () => {
      if (canvasManager.missingImages.size) throw new Error('Link missing images before saving.');
      if (isAdminTemplateMode && (!adminTemplateReadyRef.current || readyTemplateIdRef.current !== activeTemplateId ||
          sequence !== loadSequenceRef.current || canvasManager.templateRestoreFailed || canvasManager.templateRestoring ||
          switchingPageRef.current || applyingTemplateRef.current)) {
        throw new Error('Save blocked. Reload the complete template before saving.');
      }
    };
    assertRestored();

    const productIdFromUrl =
      typeof window !== 'undefined'
        ? new URLSearchParams(window.location.search).get('productId')
        : null;

    const prodId =
      productId ||
      productIdRef.current ||
      productIdFromUrl;

    const cleanProdId = prodId && prodId !== 'default' ? prodId : undefined;
    productIdRef.current = cleanProdId;

    const fabricCanvas = canvasManager.getCanvas();
    if (!fabricCanvas) {
      throw new Error('Fabric canvas is not ready.');
    }

    // Copy public R2 images into application storage for admin templates.
    await uploadBase64ImagesInCanvas(fabricCanvas, true);

    // Ensure the current active canvas is synced into the pages array
    const currentPages = await getCurrentPagesState();

    // Clean inactive page JSON as well. One Base64 image on any page would
    // cause Laravel to reject the complete template request with 422.
    const updatedPages = await uploadBase64ImagesInPages(currentPages, true);

    // We get the thumbnail from the active page (or page 1) which was updated in getCurrentPagesState
    const activePage = updatedPages[activePageIndex] || updatedPages[0];
    const thumbnailUrl = activePage ? activePage.thumbnail || '' : '';

    if (!updatedPages[0]?.canvasJson || (printSides === 'both' && !updatedPages[1]?.canvasJson)) {
      throw new Error('Save blocked because a template page is missing.');
    }
    let frontCanvasJson = updatedPages[0].canvasJson;
    let backCanvasJson = null;

    if (printSides === 'both') {
      backCanvasJson = updatedPages[1]?.canvasJson || null;
    } else if (printSides === 'back') {
      backCanvasJson = updatedPages[0]?.canvasJson || null;
    }

    const currentDoc = documentSettingsRef.current;
    const currentDims = dimensionsRef.current;
    const artworkConfig = {
      width: currentDoc.width,
      height: currentDoc.height,
      unit: currentDoc.unit || 'mm',
      dpi: currentDoc.dpi || 300,
      bleed: currentDoc.bleed ?? 0,
      safe_area: currentDoc.safeArea ?? 0,
      safeArea: currentDoc.safeArea ?? 0,
      margin: currentDoc.margin ?? currentDoc.safeArea ?? 0,
      trim: currentDoc.trim ?? true,
      trim_area: {
        width: currentDoc.width,
        height: currentDoc.height,
      },
      trimArea: {
        width: currentDoc.width,
        height: currentDoc.height,
      },
      orientation: currentDoc.orientation || (currentDoc.width >= currentDoc.height ? 'landscape' : 'portrait'),
      print_area: {
        width: currentDims.widthPx,
        height: currentDims.heightPx,
      },
      printArea: {
        width: currentDims.widthPx,
        height: currentDims.heightPx,
      },
      guides: {
        showBleed: canvasManager.getGuidesSettings()?.showBleed ?? true,
        showSafeZone: canvasManager.getGuidesSettings()?.showSafeZone ?? true,
        showTrim: canvasManager.getGuidesSettings()?.showTrim ?? true,
        artworkShape: canvasManager.getGuidesSettings()?.artworkShape || 'rectangle',
        cutLineColor: canvasManager.getGuidesSettings()?.cutLineColor || '#000000',
        bleedColor: canvasManager.getGuidesSettings()?.bleedColor,
        safeZoneColor: canvasManager.getGuidesSettings()?.safeZoneColor,
        trimColor: canvasManager.getGuidesSettings()?.trimColor,
      },
      backgroundColor: typeof frontCanvasJson.background === 'string' ? frontCanvasJson.background : currentDoc.backgroundColor || '#ffffff',
      name: currentDoc.name || designNameRef.current,
      print_layout: currentDoc.printLayout || null,
    };

    const printSettings = {
      print_sides: printSides,
      width_mm: currentDoc.width,
      height_mm: currentDoc.height,
      margin_mm: currentDoc.margin ?? 0,
      bleed_mm: currentDoc.bleed ?? 0,
      safe_area_mm: currentDoc.safeArea ?? 0,
      print_layout: currentDoc.printLayout || null,
    };

    // updateTemplateDesign sanitizes the JSON and stores artwork configuration.
    if (updatedPages.length > 2) {
      frontCanvasJson = updatedPages.map(page => page.canvasJson);
      backCanvasJson = null;
    }
    assertRestored();
    await updateTemplateDesign(
      activeTemplateId,
      frontCanvasJson,
      publish || adminTemplateActiveRef.current,
      thumbnailUrl,
      artworkConfig,
      backCanvasJson,
      printSettings
    );
    if (sequence === loadSequenceRef.current && repair.current.sources.size) {
      repair.current.sources.clear();
      setReviewRepair(false);
    }
    if (publish) adminTemplateActiveRef.current = true;
  }, [canvasManager, templateId, productId, uploadBase64ImagesInCanvas, uploadBase64ImagesInPages, getCurrentPagesState, activePageIndex, printSides]);

  const handleGenerateTemplateWithAI = useCallback(async (
    messages: AiTemplateChatMessage[],
    currentLayout: AiTemplateLayout | null,
  ) => {
    const manager = canvasManagerRef.current;
    const fabricCanvas = manager?.getCanvas();
    if (!manager || !fabricCanvas) throw new Error('Canvas is not ready.');

    const currentSettings = documentSettingsRef.current;
    const unit = String(currentSettings.unit || 'mm').toLowerCase();
    const unitToMm = unit === 'in' || unit === 'inch' || unit === 'inches'
      ? 25.4
      : unit === 'cm' || unit === 'centimeter' || unit === 'centimeters'
        ? 10
        : 1;
    const generatedResult = await generateAiTemplate({
      messages: messages.slice(-20),
      current_layout: currentLayout,
      name: designNameRef.current,
      width_mm: currentSettings.width * unitToMm,
      height_mm: currentSettings.height * unitToMm,
    });
    const generated = generatedResult.layout;

    const canvasWidth = Number(fabricCanvas.getWidth?.()) || dimensionsRef.current.widthPx;
    const canvasHeight = Number(fabricCanvas.getHeight?.()) || dimensionsRef.current.heightPx;
    const pxPerMm = (currentSettings.dpi || 300) / 25.4;
    const shapeObjects: Record<string, any>[] = [];
    const textObjects: Record<string, any>[] = [];
    const generatedImages: Array<{ url: string; left: number; top: number; width: number; height: number; name: string }> = [];
    const placedTextBounds: Array<{ left: number; top: number; width: number; height: number }> = [];
    const idPrefix = `ai_${Date.now()}`;
    const safeMarginX = canvasWidth * 0.04;
    const safeMarginY = canvasHeight * 0.04;
    const textGap = Math.max(8, Math.min(canvasWidth, canvasHeight) * 0.012);
    const maxFontPx = Math.min(canvasWidth, canvasHeight) * 0.14;

    generated.elements.forEach((element, index) => {
      let left = Math.max(safeMarginX, Math.min(canvasWidth - safeMarginX, canvasWidth * element.x / 100));
      let top = Math.max(safeMarginY, Math.min(canvasHeight - safeMarginY, canvasHeight * element.y / 100));
      let width = Math.max(1, Math.min(canvasWidth - safeMarginX - left, canvasWidth * element.width / 100));
      let height = Math.max(1, Math.min(canvasHeight - safeMarginY - top, canvasHeight * element.height / 100));
      const largeSolidPanel = element.type === 'rectangle'
        && (width * height) > canvasWidth * canvasHeight * 0.28
        && element.fill.toLowerCase() !== generated.background.toLowerCase();
      const fill = element.type === 'image_placeholder' || largeSolidPanel
        ? generated.background
        : element.fill;
      const stroke = element.type === 'image_placeholder'
        ? (element.stroke || '#64748b')
        : largeSolidPanel
          ? (element.stroke || element.fill)
          : (element.stroke || null);
      const common = {
        left,
        top,
        width,
        height,
        fill,
        stroke,
        strokeWidth: largeSolidPanel ? Math.max(1, Math.min(element.stroke_width || 1, 2)) : element.stroke_width,
        opacity: 1,
        selectable: true,
        evented: true,
        visible: true,
        originX: 'left',
        originY: 'top',
        id: `${idPrefix}_${index}`,
        name: `AI element ${index + 1}`,
      };

      if (element.type === 'image_placeholder') {
        if (element.generated_image_url) {
          generatedImages.push({
            url: element.generated_image_url,
            left,
            top,
            width,
            height,
            name: element.text.trim() || 'AI generated image',
          });
        }
        // These are image slots from the AI layout schema. Never leave fake
        // placeholder boxes on the canvas when an image was not requested.
        return;
      }

      if (element.type === 'text') {
        const text = element.text.trim();
        if (!text) return;

        let fontSize = Math.max(12, Math.min(maxFontPx, Math.round(element.font_size_mm * pxPerMm)));
        const availableHeight = Math.max(18, Math.min(height, canvasHeight * 0.2));
        const charsPerLine = Math.max(1, Math.floor(width / (fontSize * 0.54)));
        const lineCount = Math.max(1, Math.ceil(text.length / charsPerLine));
        let textHeight = lineCount * fontSize * 1.2;
        if (textHeight > availableHeight) {
          fontSize = Math.max(12, Math.floor(fontSize * availableHeight / textHeight * 0.92));
          const fittedCharsPerLine = Math.max(1, Math.floor(width / (fontSize * 0.54)));
          textHeight = Math.max(fontSize * 1.2, Math.ceil(text.length / fittedCharsPerLine) * fontSize * 1.2);
        }
        textHeight = Math.min(Math.max(fontSize * 1.2, textHeight), canvasHeight * 0.2);

        // Keep the AI's preferred position where it fits; move colliding text boxes
        // into the next free vertical slot and shrink only as a last resort.
        let attempts = 0;
        while (attempts < placedTextBounds.length + 2) {
          const collision = placedTextBounds.find((box) =>
            left < box.left + box.width + textGap
            && left + width + textGap > box.left
            && top < box.top + box.height + textGap
            && top + textHeight + textGap > box.top
          );
          if (!collision) break;
          const nextTop = collision.top + collision.height + textGap;
          if (nextTop + textHeight <= canvasHeight - safeMarginY) {
            top = nextTop;
          } else {
            top = safeMarginY;
            left = collision.left + collision.width + textGap;
            if (left + width > canvasWidth - safeMarginX) {
              left = safeMarginX;
              top = Math.max(...placedTextBounds.map((box) => box.top + box.height + textGap), safeMarginY);
            }
          }
          attempts += 1;
        }

        placedTextBounds.push({ left, top, width, height: textHeight });
        textObjects.push({
          ...common,
          left,
          top,
          height: textHeight,
          type: 'Textbox',
          text,
          fontFamily: element.font_family,
          fontSize,
          fontWeight: element.font_weight,
          textAlign: element.align,
          lineHeight: 1.15,
        });
        return;
      }

      if (element.type === 'ellipse') {
        shapeObjects.push({ ...common, type: 'Ellipse', rx: width / 2, ry: height / 2 });
        return;
      }

      const radius = Math.min(width, height) * Math.min(element.radius, 25) / 100;
      shapeObjects.push({
        ...common,
        type: 'Rect',
        rx: radius,
        ry: radius,
      });
    });

    const canvasJson = {
      version: '7.4.0',
      background: generated.background,
      objects: [...shapeObjects, ...textObjects],
    };
    await manager.loadTemplate({ canvas_json: canvasJson, backgroundColor: generated.background } as any);
    for (const image of generatedImages) {
      const placed = await manager.addImageFromUrl(image.url, {
        name: image.name,
        provider: 'openai',
      } as any, {
        left: image.left,
        top: image.top,
        preserveOriginalSize: true,
        skipFrameSlotting: true,
      } as any);
      if (placed) {
        const imageWidth = placed.width || 1;
        const imageHeight = placed.height || 1;
        const scale = Math.min(image.width / imageWidth, image.height / imageHeight);
        placed.set({
          left: image.left + (image.width - imageWidth * scale) / 2,
          top: image.top + (image.height - imageHeight * scale) / 2,
          scaleX: scale,
          scaleY: scale,
          name: image.name,
        });
        placed.setCoords();
      }
    }
    for (const object of fabricCanvas.getObjects()) {
      if (object.type === 'Textbox' || object.type === 'IText' || object.type === 'Text') {
        fabricCanvas.bringObjectToFront(object);
      }
    }
    fabricCanvas.requestRenderAll();
    const updatedCanvasJson = manager.getSerializableJson();
    const pageIndex = activePageIndexRef.current;
    const nextPages = [...pagesRef.current];
    if (nextPages[pageIndex]) {
      nextPages[pageIndex] = { ...nextPages[pageIndex], canvasJson: updatedCanvasJson, thumbnail: null };
    } else {
      nextPages[pageIndex] = { id: `page-ai-${Date.now()}`, canvasJson: updatedCanvasJson, thumbnail: null };
    }
    pagesRef.current = nextPages;
    setPages(nextPages);
    setSelected(null);
    setSaveError(null);
    setSaveStatus('unsaved');
    setTemplateSavedMsg('AI layout created. Review it, then save the template.');
    setTimeout(() => setTemplateSavedMsg(null), 5000);
    return generatedResult;
  }, []);

  const handleSaveDraft = useCallback(async (forCart = false): Promise<void> => {
    if (artworkIdProp && readyArtworkIdRef.current !== artworkIdProp) {
      if (forCart) throw new Error('Wait for your saved artwork to finish loading.');
      return;
    }
    if (templateId && !artworkIdProp && readyTemplateIdRef.current !== templateId) {
      if (forCart) throw new Error('Wait for the template to finish loading.');
      return;
    }
    if (switchingPageRef.current || applyingTemplateRef.current) {
      if (forCart) throw new Error('Wait for the artwork page to finish loading.');
      scheduleAutosaveRef.current();
      return;
    }
    // If we're in admin-template mode, delegate to the admin template save logic
    const isAdminTemplateMode =
      mode === 'admin-template' ||
      (typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('mode') ===
        'admin-template');

    if (isAdminTemplateMode) {
      if (!adminTemplateReadyRef.current) {
        saveQueuedRef.current = true;
        return;
      }
      if (saveInProgressRef.current) {
        // Do not drop edits made while a template save is in flight.
        saveQueuedRef.current = true;
        return;
      }
      saveInProgressRef.current = true;
      try {
        setSaveStatus('saving');
        await handleSaveAdminTemplate(false);
        setSaveStatus('saved');
        setLastSavedAt(new Date());
      } catch (err: any) {
        console.error('Admin template save failed:', err);
        setSaveStatus('error');
        setSaveError(err.message || 'Could not save admin template.');
      } finally {
        saveInProgressRef.current = false;
        if (saveQueuedRef.current) {
          saveQueuedRef.current = false;
          scheduleAutosaveRef.current();
        }
      }
      return;
    }

    // Never allow two POST requests to race and create duplicate artwork rows.
    if (saveInProgressRef.current) {
      if (forCart) throw new Error('Artwork is still saving. Please try again in a moment.');
      saveQueuedRef.current = true;
      return;
    }

    saveInProgressRef.current = true;

    try {

        const manager = canvasManagerRef.current;
        const canvas = manager?.getCanvas();

        // A previous draft can finish uploading after the customer has
        // navigated to another template. Never attach it to the new URL.
        const sequence = loadSequenceRef.current;
        const path = window.location.pathname;
        const isCurrentDesign = () => {
          const params = new URLSearchParams(window.location.search);
          return manager === canvasManagerRef.current && sequence === loadSequenceRef.current &&
            path === window.location.pathname && (params.get('templateId') || '') === (templateId || '') &&
            (params.get('artworkId') || '') === (artworkIdProp || '') &&
            !manager?.templateRestoring && !manager?.templateRestoreFailed;
        };
        if (!isCurrentDesign()) {
          if (forCart) throw new Error('Wait for the complete design before adding it to the cart.');
          return;
        }
        if (!manager || !canvas) {
          return;
        }

        const currentProductId = productIdRef.current;
        const currentName = designNameRef.current;
        const currentDocument = documentSettingsRef.current;
        const currentDimensions = dimensionsRef.current;

        await uploadBase64ImagesInCanvas(canvas);

        // Use getCurrentPagesState to ensure the active canvas is synced into the pages array
        const currentPages = await getCurrentPagesState();
        const updatedPages = await uploadBase64ImagesInPages(currentPages);
        if (!isCurrentDesign()) throw new Error('Design changed during save.');
        const allPagesJson = updatedPages.map(p => p.canvasJson);

        // CanvasManager also reports some UI-only changes (for example zoom or
        // selection-adjacent updates). Avoid posting an identical artwork again.
        const payloadFingerprint = createArtworkPayloadFingerprint({
          name: currentName,
          dimensions: currentDimensions,
          document: currentDocument,
          templateId: designTemplateIdRef.current,
        }, allPagesJson);

        // Keep lightweight temporary recovery metadata in session storage (never heavy canvas JSON)
        designerService.saveDraftLocally(currentProductId || 'default', {
          version: '1.0',
          product_id: currentProductId,
          name: currentName,
          dimensions: currentDimensions,
          document: currentDocument,
          background_color: currentDocument.backgroundColor || '#ffffff',
          canvas_json: [],
        });

        // Laravel requires a real product UUID. Custom/no-product canvases stay local.
        if (!currentProductId) {
          setSaveStatus('local-only');
          setSaveError(null);
          setLastSavedAt(new Date());
          return;
        }

        if (payloadFingerprint === lastSavedPayloadFingerprintRef.current) {
          // CanvasManager can report UI-only changes (selection/viewport and
          // related events). Keep identical payloads silent: no API write and
          // no repeated "All changes saved" notification.
          setSaveStatus('idle');
          setSaveError(null);
          return;
        }

        setSaveStatus('saving');
        setSaveError(null);

        const activePage = updatedPages[activePageIndex] || updatedPages[0];
        const thumbnailUrl = activePage?.thumbnail || null;

        const savedArtwork = await designerService.saveArtworkDraft(
          artworkIdRef.current,
          {
            product_id: currentProductId,
            template_id: designTemplateIdRef.current,
            design_template_id: designTemplateIdRef.current,
            name: currentName,
            canvas_json: allPagesJson,
            document_settings: currentDocument,
            width_px: currentDimensions.widthPx,
            height_px: currentDimensions.heightPx,
            dpi: currentDocument.dpi || 300,
            unit: currentDocument.unit || 'mm',
            bleed: currentDocument.bleed ?? 3,
            safe_area: currentDocument.safeArea ?? 3,
            thumbnail_url: thumbnailUrl,
          }
        );

        if (!isCurrentDesign()) throw new Error('Design changed during save.');
        artworkIdRef.current = savedArtwork.id;
        readyArtworkIdRef.current = savedArtwork.id;
        setOpeningArtwork({ id: savedArtwork.id, ready: true });
        lastSavedPayloadFingerprintRef.current = payloadFingerprint;
        setCurrentArtworkId(savedArtwork.id);
        designerService.rememberArtworkId(
          currentProductId,
          savedArtwork.id
        );

        if (orderId && orderItemId && linkedOrderArtworkIdRef.current !== savedArtwork.id) {
          await manualOrderService.attachArtwork(
            orderId,
            orderItemId,
            savedArtwork.id
          );
          linkedOrderArtworkIdRef.current = savedArtwork.id;
        }

        // Update URL so reopening/reloading restores this exact artwork
        if (typeof window !== 'undefined' && savedArtwork.id) {
          const currentUrl = new URL(window.location.href);
          if (currentUrl.searchParams.get('artworkId') !== savedArtwork.id) {
            currentUrl.searchParams.set('artworkId', savedArtwork.id);
            window.history.replaceState({}, '', currentUrl.toString());
          }
        }

        setSaveStatus('saved');
        setSaveError(null);
        setLastSavedAt(new Date());
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'Artwork could not be saved.';

      console.error('Artwork autosave failed:', error);
      setSaveStatus('error');
      setSaveError(message);
      if (forCart) throw new Error(message);
    } finally {
      saveInProgressRef.current = false;
      // Changes made while this request was in flight need a follow-up save,
      // but let them settle first instead of immediately posting again.
      if (saveQueuedRef.current) {
        saveQueuedRef.current = false;
        scheduleAutosaveRef.current();
      }
    }
  }, [handleSaveAdminTemplate, mode, templateId, artworkIdProp, orderId, orderItemId, uploadBase64ImagesInCanvas, uploadBase64ImagesInPages, getCurrentPagesState, activePageIndex]);

  useEffect(() => {
    handleSaveDraftRef.current = handleSaveDraft;
  }, [handleSaveDraft]);

  const prepareArtworkForCart = async () => {
    await handleSaveDraft(true);
    if (!artworkIdRef.current) throw new Error('Could not save your artwork. Please try again.');
    return artworkIdRef.current;
  };

  const handleAddToCartClick = useCallback(async () => {
    if (canvasManagerRef.current) {
      try {
        const thumb = await canvasManagerRef.current.getCleanPreviewDataUrl(0.4);
        if (thumb) {
          setPreviewThumbnailUrl(thumb);
        }
      } catch { }
    }
    await handleSaveDraft();
    setIsAddToCartOpen(true);
  }, [handleSaveDraft]);



  const handleSaveVersion = useCallback(async () => {
    const manager = canvasManagerRef.current;
    if (!manager) return;
    const canvas = manager.getCanvas();
    if (!canvas) return;

    await uploadBase64ImagesInCanvas(canvas);
    // Trigger save to backend draft
    await handleSaveDraft();
  }, [handleSaveDraft, uploadBase64ImagesInCanvas]);

  /**
   * Debounce rapid Fabric events (moving, typing, scaling) into one API save.
   */
  const scheduleAutosave = useCallback(() => {
    const manager = canvasManagerRef.current;
    if (manager?.adminTemplateId && (manager.missingImages.size || repair.current.sources.size || !adminTemplateReadyRef.current || manager.templateRestoring ||
        manager.templateRestoreFailed || switchingPageRef.current || applyingTemplateRef.current)) return;
    setSaveStatus('unsaved');
    setSaveError(null);

    if (autosaveTimerRef.current !== null) {
      clearTimeout(autosaveTimerRef.current);
    }

    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      void handleSaveDraftRef.current();
    }, AUTOSAVE_DELAY_MS);
  }, []);

  useEffect(() => {
    scheduleAutosaveRef.current = scheduleAutosave;
  }, [scheduleAutosave]);

  // Reuse the same backend artwork row after page refresh.
  useEffect(() => {
    if (artworkIdProp) {
      artworkIdRef.current = artworkIdProp;
      return;
    }
    artworkIdRef.current = !templateId && !orderId && productId
      ? designerService.loadRememberedArtworkId(productId)
      : null;
  }, [productId, artworkIdProp, templateId, orderId]);

  // Autosave every meaningful CanvasManager mutation, including template loads.
  useEffect(() => {
    if (!canvasManager) return;

    const unsubscribe = canvasManager.onChange(() => scheduleAutosaveRef.current());

    return () => {
      unsubscribe();
    };
  }, [canvasManager]);

  // Canvas events do not cover document-name edits, so save metadata too.
  useEffect(() => {
    if (!canvasManager) return;

    if (!metadataAutosaveReadyRef.current) {
      metadataAutosaveReadyRef.current = true;
      return;
    }

    scheduleAutosave();
  }, [canvasManager, designName, documentSettings, scheduleAutosave]);

  useEffect(() => () => {
    if (autosaveTimerRef.current !== null) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
      // Flush the final debounced change when leaving the designer.
      void handleSaveDraftRef.current();
    }
  }, []);

  const queryClient = useQueryClient();
  const [openingTemplate, setOpeningTemplate] = useState<{ id: string; thumbnail?: string; missing?: MissingTemplateImage; checking?: boolean; ready?: boolean; failed?: boolean } | null>(null);
  const [openingArtwork, setOpeningArtwork] = useState<{ id: string; ready?: boolean; failed?: boolean } | null>(null);
  const [blankSavedFront, setBlankSavedFront] = useState<{ artworkId: string; templateId: string } | null>(null);
  const [templateSavedMsg, setTemplateSavedMsg] = useState<string | null>(null);

  // Load template from DB if templateId is provided (and not editing an existing artwork)
  useEffect(() => {
    // When editing an existing artwork, never fetch and overwrite with raw template!
    if (artworkIdProp) return;

    const activeTmplId =
      templateId ||
      (typeof window !== 'undefined'
        ? new URLSearchParams(window.location.search).get('templateId')
        : null);

    if (!activeTmplId || !canvasManager) return;

    const prodId = productId || productIdRef.current || 'default';
    const currentMode = mode || '';
    if (repair.current.id !== activeTmplId) {
      repair.current = { id: activeTmplId, sources: new Map() };
      setReviewRepair(false);
      setRepairError('');
    }
    const loadKey = `${activeTmplId}:${prodId}:${currentMode}`;

    if (loadedTemplateKeyRef.current?.key === loadKey && loadedTemplateKeyRef.current.manager === canvasManager) {
      return;
    }

    let isMounted = true;
    const currentSequence = ++loadSequenceRef.current;
    readyTemplateIdRef.current = null;
    loadedTemplateKeyRef.current = null;
    adminTemplateReadyRef.current = false;
    canvasManager.adminTemplateId = mode === 'admin-template' ? activeTmplId : undefined;
    canvasManager.templateRestoreFailed = false;
    canvasManager.missingImages.clear();
    saveQueuedRef.current = false;
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    autosaveTimerRef.current = null;
    setOpeningTemplate({ id: activeTmplId });
    const releaseImages = canvasManager.beginTemplateOpening();

    const fetchTemplate = async () => {
      try {
        const authToken = getAuthToken();
        const isAdminMode =
          mode === 'admin-template' ||
          mode === 'order-artwork' ||
          (typeof window !== 'undefined' &&
            ['admin-template', 'order-artwork'].includes(
              new URLSearchParams(window.location.search).get('mode') || ''
            ));

        let result;
        if (isAdminMode && loadStudioTemplate) {
          const response = await loadStudioTemplate();
          if (!response.ok) throw new Error('Template request failed.');
          result = response.result;
        } else {
          let res: Response;
          if (isAdminMode) {
            res = await fetch(`${API_URL}/admin/templates/${activeTmplId}`, {
              cache: "no-store",
              headers: {
                Accept: 'application/json',
                ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
              },
            });
          } else {
            // Public customer endpoint
            res = await fetch(
              `${API_URL}/designer/templates/${prodId}/${activeTmplId}`,
              {
                headers: {
                  Accept: 'application/json',
                  ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
                },
              }
            );

            // If product template not found and user has auth token, fallback to admin template route
            if (!res.ok && authToken) {
              res = await fetch(`${API_URL}/admin/templates/${activeTmplId}`, {
                headers: {
                  Accept: 'application/json',
                  Authorization: `Bearer ${authToken}`,
                },
              });
            }
          }
          if (!res.ok) throw new Error('Template request failed.');
          result = await res.json();
        }
        if (!result?.success || !result.data) throw new Error('Template is unavailable.');
        if (result.success && result.data && isMounted) {
          if (currentSequence !== loadSequenceRef.current) return;
          designTemplateIdRef.current = String(result.data.id);
          adminTemplateActiveRef.current = Boolean(result.data.is_active);

          const loadedProductId =
            result.data.product_id ??
            result.data.product?.id;

          if (loadedProductId) {
            productIdRef.current = String(loadedProductId);
          }
          if (result.data.name) {
            setDesignName(result.data.name);
          }

          const t = result.data;
          if (t.thumbnail_url) {
            setOpeningTemplate({ id: activeTmplId, thumbnail: t.thumbnail_url });
          }
          let p = t.product || null;

          if (!p && loadedProductId && loadedProductId !== 'default') {
            try {
              const prodRes = await fetch(`${API_URL}/products/${encodeURIComponent(String(loadedProductId))}`, {
                headers: { Accept: 'application/json' },
              });
              if (prodRes.ok) {
                const prodJson = await prodRes.json();
                p = prodJson.data || null;
              }
            } catch (err) {
              console.warn('Could not fetch template product:', err);
            }
          }

          if (!isMounted || currentSequence !== loadSequenceRef.current) return;
          const saved = t.artwork_config || {};
          const measure = (field: string, fallback: number) => {
            const value = isAdminMode
              ? t[field + '_mm'] ?? saved[field] ?? (field === 'safe_area' ? saved.safeArea : undefined) ?? p?.[field + '_mm']
              : saved[field] ?? t[field + '_mm'] ?? p?.[field + '_mm'];
            return value == null || value === '' ? fallback : Number(value);
          };
          const resolvedSides = ((isAdminMode && t.print_sides) || p?.print_sides || t.print_sides || 'front') as PrintSides;
          const resolvedWidth = measure('width', t.widthMm || 90);
          const resolvedHeight = measure('height', t.heightMm || 50);
          const resolvedMargin = measure('margin', 2);
          const resolvedBleed = measure('bleed', 3);
          const resolvedSafeArea = measure('safe_area', saved.safeArea ?? 3);

          setPrintSides(resolvedSides);
          if (resolvedSides === 'back') {
            setActiveSide('back');
          } else {
            setActiveSide('front');
          }

          // 1. Dynamically initialize artwork canvas using resolved settings
          // A saved template carries its own production layout. Product defaults
          // are only a fallback; applying them first can change the template's
          // canvas when it is opened from the customer storefront.
          const resolvedPrintLayout =
            saved.print_layout ||
            saved.printLayout ||
            t.print_layout ||
            t.artwork_config?.print_layout ||
            t.artwork_config?.printLayout ||
            p?.print_layout ||
            null;
          const artworkModule = p?.artwork_module?.enabled ? p.artwork_module : null;
          setProductArtworkModule(artworkModule);
          setProductName(p?.name || '');
          setProductAutoResize(normalizeAutoResizeConfig(p));

          const templateArtworkConfig = {
            width: resolvedWidth,
            height: resolvedHeight,
            unit: (isAdminMode && saved.unit) || 'mm',
            restoringTemplate: true,
            bleed: resolvedBleed,
            safeArea: resolvedSafeArea,
            safe_area: resolvedSafeArea,
            margin: resolvedMargin,
            dpi: t.artwork_config?.dpi || 300,
            backgroundColor: saved.backgroundColor ?? t.backgroundColor ?? t.background_color ?? '#ffffff',
            name: t.name || designNameRef.current,
            print_layout: resolvedPrintLayout,
            printLayout: resolvedPrintLayout,
            guides: {
              ...(t.artwork_config?.guides || {}),
              artworkShape: artworkModule?.shape === 'custom_die_cut' ? 'rectangle' : (artworkModule?.shape || t.artwork_config?.guides?.artworkShape || 'rectangle'),
              cutLineColor: artworkModule?.cut_line_color || t.artwork_config?.guides?.cutLineColor || '#000000',
            },
          };

          const newDocSettings = canvasManager.initializeArtwork(templateArtworkConfig);
          canvasManager.updateGuidesSettings({
            artworkShape: templateArtworkConfig.guides?.artworkShape || 'rectangle',
            cutLineColor: templateArtworkConfig.guides?.cutLineColor || '#000000',
          });
          if (resolvedPrintLayout) {
            newDocSettings.printLayout = resolvedPrintLayout;
            canvasManager.setPrintLayout(resolvedPrintLayout);
          }
          setDocumentSettings((prev) => ({ ...prev, ...newDocSettings, printLayout: resolvedPrintLayout }));
          const newDims = calculateCanvasDimensions(newDocSettings);
          if (resolvedPrintLayout) {
            newDims.printLayout = resolvedPrintLayout;
          }
          setDimensions(newDims);
          dimensionsRef.current = newDims;
          documentSettingsRef.current = { ...documentSettingsRef.current, ...newDocSettings, printLayout: resolvedPrintLayout };

          const { w, h } = containerDimensionsRef.current;
          if (w > 0 && h > 0) {
            canvasManager.fitToViewport(w, h, 32, 48);
            setIsAutoFit(true);
          }

          // 2. Load template pages dynamically using extractTemplatePages
          const extracted = extractTemplatePages(
            t,
            templateArtworkConfig.backgroundColor,
            resolvedSides
          );
          if (isAdminMode && t.canvas_json == null && t.template_json == null && !t.pages?.length) {
            throw new Error('Missing template data.');
          }
          if (isAdminMode && repair.current.sources.size) {
            for (const page of extracted.pages) page.canvasJson = relinkPage(page.canvasJson, repair.current.sources);
          }
          setPages(extracted.pages);
          pagesRef.current = extracted.pages;
          setSideNames(extracted.sideNames);
          setActivePageIndex(0);
          setActiveSide('front');
          setPrintSides(extracted.printSides);


          const firstPage = extracted.pages[0];
          if (firstPage) {
            const front = canvasManager.loadTemplate({
              allowImageRepair: mode === 'admin-template',
              id: String(t.id),
              title: t.name,
              category: t.category || 'Corporate',
              template_json: firstPage.canvasJson,
              canvas_json: firstPage.canvasJson,
              backgroundColor: templateArtworkConfig.backgroundColor,
            }, true);
            // Start the back alongside the front. Limit large documents to
            // one secondary canvas at a time, and never save until all pass.
            const remaining = async () => {
              for (const page of extracted.pages.slice(1)) {
                if (!isMounted || currentSequence !== loadSequenceRef.current) return;
                await canvasManager.validateTemplatePage(page.canvasJson);
              }
            };
            await Promise.all([front.then(() => {
              if (isMounted && currentSequence === loadSequenceRef.current) {
                setOpeningTemplate({ id: activeTmplId, thumbnail: t.thumbnail_url, ready: true, checking: extracted.pages.length > 1 });
              }
            }), remaining()]);
            if (!isMounted || currentSequence !== loadSequenceRef.current) return;
            loadedTemplateKeyRef.current = { key: loadKey, manager: canvasManager };
            readyTemplateIdRef.current = activeTmplId;
            setOpeningTemplate({ id: activeTmplId, ready: true, missing: canvasManager.missingImages.values().next().value?.image });
          }
          if (!isAdminMode && firstPage && p?.artwork_module?.customer_size?.enabled) {
            const params = new URLSearchParams(window.location.search);
            const targetWidth = Number(params.get('widthMm'));
            const targetHeight = Number(params.get('heightMm'));
            const limits = p.artwork_module.customer_size;
            const withinLimits = targetWidth >= Number(limits.min_width_mm) && targetWidth <= Number(limits.max_width_mm)
              && targetHeight >= Number(limits.min_height_mm) && targetHeight <= Number(limits.max_height_mm);
            if (withinLimits && (Math.abs(targetWidth - resolvedWidth) > 0.01 || Math.abs(targetHeight - resolvedHeight) > 0.01)) {
              await handleApplyAutoResizeRef.current({
                targetSpec: {
                  widthMm: targetWidth,
                  heightMm: targetHeight,
                  dpi: Number(newDocSettings.dpi) || 300,
                  bleedMm: resolvedBleed,
                  safeAreaMm: resolvedSafeArea,
                  marginMm: resolvedMargin,
                },
                mode: 'normal',
              });
            }
          }
          if (isMounted && firstPage && p?.id && !isAdminMode) {
            setPrintTemplate({
              id: String(t.id),
              productId: String(p.id),
              productName: p.name || t.name,
              thumbnail: t.thumbnail_url ?? null,
            });
            setPrintPanelOpen(true);
          }
          if (mode === 'admin-template') {
            adminTemplateReadyRef.current = true;
            setReviewRepair(repair.current.sources.size > 0);
            if (saveQueuedRef.current) {
              saveQueuedRef.current = false;
              scheduleAutosaveRef.current();
            }
          }
        }
      } catch (err) {
        if (!isMounted || currentSequence !== loadSequenceRef.current) return;
        canvasManager.cancelTemplateRestore();
        canvasManager.templateRestoreFailed = true;
        adminTemplateReadyRef.current = false;
        readyTemplateIdRef.current = null;
        setOpeningTemplate(prev => ({
          id: activeTmplId, failed: true,
          thumbnail: prev?.id === activeTmplId ? prev.thumbnail : undefined,
          missing: err instanceof MissingTemplateImage ? err : undefined,
        }));
        console.warn('Could not pre-load template:', err);
      } finally {
        releaseImages();
      }
    };

    void fetchTemplate();

    return () => {
      isMounted = false;
      releaseImages();
      canvasManager.cancelTemplateRestore();
    };
  }, [templateId, canvasManager, mode, productId, artworkIdProp, loadStudioTemplate]);

  // Load artwork from DB if artworkIdProp is provided
  useEffect(() => {
    if (!artworkIdProp || !canvasManager || readyArtworkIdRef.current === artworkIdProp) return;

    let isMounted = true;
    const currentSequence = ++loadSequenceRef.current;

    const loadArtwork = async () => {
      try {
        const artwork = await designerService.fetchArtwork(artworkIdProp);
        if (!isMounted || currentSequence !== loadSequenceRef.current) return;

        // Restore design name
        if (artwork.name) {
          setDesignName(artwork.name);
        }

        // Restore document settings
        if (artwork.document_settings) {
          const layout = artwork.document_settings.printLayout || (artwork.document_settings as any).print_layout || null;
          setDocumentSettings(artwork.document_settings);
          const newDims = calculateCanvasDimensions(artwork.document_settings);
          if (layout) {
            newDims.printLayout = layout;
            canvasManager.setPrintLayout(layout);
          }
          setDimensions(newDims);
          canvasManager.setDimensions(newDims);
          const { w, h } = containerDimensionsRef.current;
          if (w > 0 && h > 0) {
            canvasManager.fitToViewport(w, h, 32, 48);
          }
        }

        // Load fully editable JSON into CanvasManager
        if (!artwork.canvas_json) throw new Error('Saved artwork has no canvas data.');
        {
          let rawJson = artwork.canvas_json;
          if (typeof rawJson === 'string') {
            try {
              rawJson = JSON.parse(rawJson);
            } catch (e) {
              console.warn('Failed to parse artwork.canvas_json string:', e);
            }
          }

          let loadedPages: any[] = Array.isArray(rawJson) ? rawJson : [rawJson];
          // Ensure each page json is parsed if stored as string
          loadedPages = loadedPages.map((p) => {
            if (typeof p === 'string') {
              try { return JSON.parse(p); } catch { return p; }
            }
            return p;
          });

          const front = loadedPages[0];
          if (!front || typeof front !== 'object' || !Array.isArray(front.objects)) {
            throw new Error('Saved artwork Front has invalid canvas data.');
          }
          const sourceTemplateId = artwork.design_template_id || artwork.template_id || templateId;
          if (sourceTemplateId && front.objects.length === 0 && !front.backgroundImage && !front.overlayImage) {
            setBlankSavedFront({ artworkId: artworkIdProp, templateId: sourceTemplateId });
          }

          const detectedSides = (artwork.print_sides || (loadedPages.length > 1 ? 'both' : 'front')) as PrintSides;
          setPrintSides(detectedSides);

          if (loadedPages.length === 2) {
            setSideNames(['Front', 'Back']);
          } else if (loadedPages.length > 2) {
            setSideNames(loadedPages.map((_, i) => (i === 0 ? 'Front' : `Page ${i + 1}`)));
          }

          // Set pages state
          const newPages = loadedPages.map((json: any, idx: number) => ({
            id: `page-${idx}-${Date.now()}`,
            thumbnail: null,
            canvasJson: json,
          }));
          pagesRef.current = newPages;
          setPages(newPages);
          setActivePageIndex(0);
          setActiveSide('front');

          await canvasManager.loadTemplate({
            canvas_json: loadedPages[0],
            backgroundColor: artwork.document_settings?.backgroundColor || undefined,
          }, true);
          for (const page of loadedPages.slice(1)) {
            if (!isMounted || currentSequence !== loadSequenceRef.current) return;
            await canvasManager.validateTemplatePage(page);
          }

          canvasManager.refreshCanvasInteractivity();

          if (!isMounted || currentSequence !== loadSequenceRef.current) return;


        }

        readyArtworkIdRef.current = artworkIdProp;
        setOpeningArtwork({ id: artworkIdProp, ready: true });

        // Keep track of IDs so saves update the same row
        artworkIdRef.current = artwork.id;
        if (artwork.design_template_id) {
          designTemplateIdRef.current = String(artwork.design_template_id);
        }
        if (artwork.product_id) {
          productIdRef.current = String(artwork.product_id);
        }
        if ((artwork as any).product) {
          setProductName((artwork as any).product.name || '');
          setProductAutoResize(normalizeAutoResizeConfig((artwork as any).product));
        }
      } catch (err) {
        if (isMounted && currentSequence === loadSequenceRef.current) setOpeningArtwork({ id: artworkIdProp, failed: true });
        console.warn('Could not pre-load artwork:', err);
      }
    };

    void loadArtwork();

    return () => {
      isMounted = false;
    };
  }, [artworkIdProp, canvasManager, templateId]);

  const restoreTemplateFront = async () => {
    const manager = canvasManagerRef.current;
    const prodId = productIdRef.current;
    if (!manager || !blankSavedFront || !prodId || switchingPageRef.current || activePageIndexRef.current !== 0) return;
    const currentFront = manager.getSerializableJson();
    if (currentFront.objects?.length || currentFront.backgroundImage || currentFront.overlayImage) {
      setBlankSavedFront(null);
      return;
    }

    switchingPageRef.current = true;
    setSwitchingPage(true);
    setPageSwitchError('');
    try {
      const { data } = await apiClient.get(`/designer/templates/${encodeURIComponent(prodId)}/${encodeURIComponent(blankSavedFront.templateId)}`);
      const front = data.success && data.data ? extractTemplatePages(data.data).pages[0] : null;
      if (!front || (!front.canvasJson.objects?.length && !front.canvasJson.backgroundImage)) {
        throw new Error('Template Front is unavailable.');
      }
      await manager.loadTemplate({ canvas_json: front.canvasJson }, true);
      const updated = pagesRef.current.map((page, index) => index === 0
        ? { ...page, canvasJson: manager.getSerializableJson(), thumbnail: front.thumbnail }
        : page);
      pagesRef.current = updated;
      setPages(updated);
      setBlankSavedFront(null);
    } catch (error) {
      console.warn('Could not restore template Front:', error);
      setPageSwitchError('Could not restore the template Front. Please try again.');
    } finally {
      switchingPageRef.current = false;
      setSwitchingPage(false);
    }
  };

  // Synchronize active canvas side with CanvasGuides
  useEffect(() => {
    if (canvasManager) {
      canvasManager.setActiveSide(activeSide);
    }
  }, [canvasManager, activeSide]);

  // Load product print & folding settings when opening a product without a pre-saved template or artwork
  useEffect(() => {
    if (!productId || !canvasManager) return;
    if (productId === 'default' || (templateId && mode === 'admin-template' && !artworkIdProp)) return;

    let isMounted = true;
    const fetchProductDetails = async () => {
      try {
        const authToken = getAuthToken();
        const res = await fetch(`${API_URL}/products/${encodeURIComponent(productId)}`, {
          headers: {
            Accept: 'application/json',
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          },
        });

        if (!res.ok) return;
        const json = await res.json();
        const prod = json?.data || json;
        if (!prod || !isMounted) return;

        const requestedWidth = Number(new URLSearchParams(window.location.search).get('widthMm'));
        const requestedHeight = Number(new URLSearchParams(window.location.search).get('heightMm'));
        const sizeConfig = prod.artwork_module?.customer_size;
        const customSizeAllowed = Boolean(sizeConfig?.enabled
          && requestedWidth >= Number(sizeConfig.min_width_mm) && requestedWidth <= Number(sizeConfig.max_width_mm)
          && requestedHeight >= Number(sizeConfig.min_height_mm) && requestedHeight <= Number(sizeConfig.max_height_mm));
        const resolvedWidth = customSizeAllowed ? requestedWidth : (prod.width_mm ? Number(prod.width_mm) : (prod.print_layout?.width || 90));
        const resolvedHeight = customSizeAllowed ? requestedHeight : (prod.height_mm ? Number(prod.height_mm) : (prod.print_layout?.height || 50));
        const resolvedBleed = prod.bleed_mm !== undefined ? Number(prod.bleed_mm) : (prod.print_layout?.outerBleed?.top ?? 3);
        const resolvedSafe = prod.safe_area_mm !== undefined ? Number(prod.safe_area_mm) : (prod.print_layout?.safeMargin?.top ?? 3);
        const resolvedMargin = prod.margin_mm !== undefined ? Number(prod.margin_mm) : resolvedSafe;
        const resolvedSides = (prod.print_sides || 'front') as PrintSides;
        const resolvedPrintLayout = prod.print_layout
          ? (customSizeAllowed ? { ...prod.print_layout, width: resolvedWidth, height: resolvedHeight } : prod.print_layout)
          : null;
        const artworkModule = prod.artwork_module?.enabled ? prod.artwork_module : null;
        setProductArtworkModule(artworkModule);
        setProductName(prod.name || '');
        setProductAutoResize(normalizeAutoResizeConfig(prod));
        canvasManager.updateGuidesSettings({
          artworkShape: artworkModule?.shape === 'custom_die_cut' ? 'rectangle' : (artworkModule?.shape || 'rectangle'),
          cutLineColor: artworkModule?.cut_line_color || '#000000',
        });
        // Existing artwork/template dimensions and content remain authoritative;
        // the product configuration still supplies its customer-facing cut guide.
        if (templateId || artworkIdProp) return;

        const docConfig = {
          width: resolvedWidth,
          height: resolvedHeight,
          unit: 'mm' as const,
          bleed: resolvedBleed,
          safeArea: resolvedSafe,
          safe_area: resolvedSafe,
          margin: resolvedMargin,
          dpi: 300,
          backgroundColor: '#ffffff',
          name: prod.name || designNameRef.current,
          print_layout: resolvedPrintLayout,
          printLayout: resolvedPrintLayout,
          guides: artworkModule ? {
            artworkShape: artworkModule.shape === 'custom_die_cut' ? 'rectangle' : artworkModule.shape,
            cutLineColor: artworkModule.cut_line_color || '#ef4444',
          } : undefined,
        };

        const newDoc = canvasManager.initializeArtwork(docConfig);
        if (resolvedPrintLayout) {
          newDoc.printLayout = resolvedPrintLayout;
          canvasManager.setPrintLayout(resolvedPrintLayout);
        }
        setDocumentSettings((prev) => ({ ...prev, ...newDoc, printLayout: resolvedPrintLayout }));
        const newDims = calculateCanvasDimensions(newDoc);
        if (resolvedPrintLayout) {
          newDims.printLayout = resolvedPrintLayout;
        }
        setDimensions(newDims);
        dimensionsRef.current = newDims;
        documentSettingsRef.current = { ...documentSettingsRef.current, ...newDoc, printLayout: resolvedPrintLayout };

        if (resolvedSides === 'both' && pagesRef.current.length < 2) {
          setPages([
            {
              id: 'page-front-1',
              thumbnail: null,
              canvasJson: { version: '6.0.0', objects: [], background: '#ffffff' },
            },
            {
              id: 'page-back-2',
              thumbnail: null,
              canvasJson: { version: '6.0.0', objects: [], background: '#ffffff' },
            },
          ]);
          setSideNames(['Front', 'Back']);
          setPrintSides('both');
        } else {
          setPrintSides(resolvedSides);
        }

        const { w, h } = containerDimensionsRef.current;
        if (w > 0 && h > 0) {
          canvasManager.fitToViewport(w, h, 32, 48);
          setIsAutoFit(true);
        }
      } catch (err) {
        console.warn('Could not load product layout settings:', err);
      }
    };

    void fetchProductDetails();

    return () => {
      isMounted = false;
    };
  }, [productId, templateId, artworkIdProp, canvasManager, mode]);

  const handleSaveAsTemplate = useCallback(async () => {
    // If we're in admin-template mode, delegate to the admin template publish logic
    const isAdminTemplateMode =
      mode === 'admin-template' ||
      (typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('mode') ===
        'admin-template');
    if (isAdminTemplateMode) {
      if (saveInProgressRef.current) return;
      saveInProgressRef.current = true;
      try {
        setSaveStatus('saving');
        await handleSaveAdminTemplate(true); // is_active: true
        setSaveStatus('saved');
        setLastSavedAt(new Date());
        setTemplateSavedMsg('Template published successfully!');
        setTimeout(() => setTemplateSavedMsg(null), 4500);
      } catch (err: any) {
        console.error('Publish template failed:', err);
        setSaveStatus('error');
        setSaveError(err.message || 'Could not publish template.');
      } finally {
        saveInProgressRef.current = false;
        if (saveQueuedRef.current) {
          saveQueuedRef.current = false;
          scheduleAutosaveRef.current();
        }
      }
      return;
    }

    const manager = canvasManagerRef.current;
    const canvas = manager?.getCanvas();
    if (!manager || !canvas) return;

    try {
      setSaveStatus('saving');

      // This must happen before thumbnail generation and canvas JSON creation.
      await uploadBase64ImagesInCanvas(canvas);

      let thumbDataUrl = '';

      try {
        thumbDataUrl =
          (await manager.getCleanPreviewDataUrl(0.8)) ?? '';
        if (!thumbDataUrl.startsWith('data:image/')) thumbDataUrl = '';
      } catch (error) {
        // Keep saving the editable template even if an external CORS image
        // prevents thumbnail generation.
        console.warn('Could not create template thumbnail:', error);
      }

      const activeTemplateId = designTemplateIdRef.current;
      const isProductTemplate = activeTemplateId?.startsWith('prod_');
      const targetTemplateId = isProductTemplate ? null : activeTemplateId;

      let activeProductId: string | null = productIdRef.current || null;
      if (!activeProductId || activeProductId === 'default') {
        if (isProductTemplate && activeTemplateId) {
          activeProductId = activeTemplateId.replace('prod_', '');
        } else {
          activeProductId = null;
        }
      }

      const canvasJson = await replaceEmbeddedImageSourcesInJson(
        manager.getSerializableJson()
      );

      const currentDoc = documentSettingsRef.current;
      const currentDims = dimensionsRef.current;
      const artworkConfig = {
        width: currentDoc.width,
        height: currentDoc.height,
        unit: currentDoc.unit || 'mm',
        dpi: currentDoc.dpi || 300,
        bleed: currentDoc.bleed ?? 0,
        safe_area: currentDoc.safeArea ?? 0,
        safeArea: currentDoc.safeArea ?? 0,
        margin: currentDoc.margin ?? currentDoc.safeArea ?? 0,
        trim: currentDoc.trim ?? true,
        trim_area: {
          width: currentDoc.width,
          height: currentDoc.height,
        },
        trimArea: {
          width: currentDoc.width,
          height: currentDoc.height,
        },
        orientation: currentDoc.orientation || (currentDoc.width >= currentDoc.height ? 'landscape' : 'portrait'),
        print_area: {
          width: currentDims.widthPx,
          height: currentDims.heightPx,
        },
        printArea: {
          width: currentDims.widthPx,
          height: currentDims.heightPx,
        },
        guides: {
          showBleed: manager.getGuidesSettings()?.showBleed ?? true,
          showSafeZone: manager.getGuidesSettings()?.showSafeZone ?? true,
          showTrim: manager.getGuidesSettings()?.showTrim ?? true,
          bleedColor: manager.getGuidesSettings()?.bleedColor,
          safeZoneColor: manager.getGuidesSettings()?.safeZoneColor,
          trimColor: manager.getGuidesSettings()?.trimColor,
          artworkShape: manager.getGuidesSettings()?.artworkShape || 'rectangle',
          cutLineColor: manager.getGuidesSettings()?.cutLineColor || '#000000',
        },
        backgroundColor: currentDoc.backgroundColor || '#ffffff',
        name: currentDoc.name || designNameRef.current,
      };

      const saved = await designerService.saveAsDesignTemplate({
        template_id: targetTemplateId,
        product_id: activeProductId,
        name: designNameRef.current || 'Custom Design Template',
        category: 'Corporate',
        canvas_json: canvasJson,
        template_json: canvasJson,
        artwork_config: artworkConfig,
        thumbnail_url: thumbDataUrl,
        is_active: true,
      });

      if (saved?.id) {
        designTemplateIdRef.current = String(saved.id);
      }

      setSaveStatus('saved');
      setLastSavedAt(new Date());
      setTemplateSavedMsg(
        `Template "${saved?.name || designNameRef.current}" saved successfully to design_templates table!`
      );
      setTimeout(() => setTemplateSavedMsg(null), 4500);
    } catch (err: any) {
      console.error('Save template failed:', err);
      setSaveStatus('error');
      setSaveError(err.message || 'Could not save template to database.');
    }
  }, [handleSaveAdminTemplate, mode, uploadBase64ImagesInCanvas, replaceEmbeddedImageSourcesInJson]);

  // Template apply handler (tracks design_template_id, applies dynamic artwork configuration, updates pages, and triggers autosave)
  const loadSelectedTemplate = useCallback(async (template: DesignerTemplate | any, frame: ResizeTargetSpec | null) => {
    const manager = canvasManagerRef.current;
    if (!manager) throw new Error('Canvas is not ready.');
    const templateTitle = template.title || template.name;

    const product = template.product || {};
    const savedDocument = template.document_settings || {};
    const savedArtwork = template.artwork_config || {};
    const numberOr = (value: unknown, fallback: number, allowZero = false) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && (allowZero ? parsed >= 0 : parsed > 0)
        ? parsed
        : fallback;
    };

    const templateArtworkConfig = {
      ...savedArtwork,
      ...savedDocument,
      name: templateTitle || savedDocument.name || designNameRef.current,
      width: numberOr(
        template.width_mm ?? savedDocument.width ?? savedArtwork.width ?? product.width_mm ?? template.widthMm,
        documentSettingsRef.current.width
      ),
      height: numberOr(
        template.height_mm ?? savedDocument.height ?? savedArtwork.height ?? product.height_mm ?? template.heightMm,
        documentSettingsRef.current.height
      ),
      unit: template.width_mm && template.height_mm ? 'mm' : savedDocument.unit ?? savedArtwork.unit ?? 'mm',
      dpi: numberOr(savedDocument.dpi ?? savedArtwork.dpi, 300),
      bleed: numberOr(
        template.bleed_mm ?? savedDocument.bleed ?? savedArtwork.bleed ?? product.bleed_mm,
        3,
        true
      ),
      safeArea: numberOr(
        template.safe_area_mm ?? savedDocument.safeArea ?? savedArtwork.safeArea ?? savedArtwork.safe_area ?? product.safe_area_mm,
        3,
        true
      ),
      margin: numberOr(
        template.margin_mm ?? savedDocument.margin ?? savedArtwork.margin ?? product.margin_mm,
        0,
        true
      ),
      backgroundColor:
        savedDocument.backgroundColor ??
        savedArtwork.backgroundColor ??
        template.backgroundColor ??
        '#ffffff',
      guides: {
        ...(savedArtwork.guides || {}),
        artworkShape: product?.artwork_module?.enabled
          ? (product.artwork_module.shape === 'custom_die_cut' ? 'rectangle' : product.artwork_module.shape)
          : (savedArtwork.guides?.artworkShape || 'rectangle'),
        cutLineColor: product?.artwork_module?.enabled
          ? (product.artwork_module.cut_line_color || '#ef4444')
          : (savedArtwork.guides?.cutLineColor || '#000000'),
      },
    };
    // Extract pages from the selected template (1 page -> 1, 2 pages -> 2, 3 pages -> 3, etc.)
    const extracted = extractTemplatePages(
      template,
      templateArtworkConfig.backgroundColor
    );

    let resolvedPrintLayout =
      product?.print_layout ||
      template.print_layout ||
      template.artwork_config?.print_layout ||
      template.artwork_config?.printLayout ||
      null;

    if (frame) {
      const fitted = await fitTemplatePages(extracted.pages,
        { ...templateArtworkConfig, printLayout: resolvedPrintLayout }, frame,
        json => manager.prepareBackendTemplateJson(json), CUSTOM_CANVAS_PROPERTIES);
      extracted.pages = fitted.pages;
      resolvedPrintLayout = fitted.documentSettings.printLayout ?? null;
      Object.assign(templateArtworkConfig, fitted.documentSettings, { print_layout: resolvedPrintLayout });
    }
    if (canvasManagerRef.current !== manager) return;
    designTemplateIdRef.current = String(template.id);
    if (templateTitle) {
      setDesignName(prev => !prev || prev === 'Untitled Design' ? templateTitle : prev);
    }
    setProductArtworkModule(product?.artwork_module?.enabled ? product.artwork_module : null);
    if (product?.name) setProductName(product.name);
    if (product?.artwork_module) setProductAutoResize(normalizeAutoResizeConfig(product));
    pagesRef.current = extracted.pages;
    activePageIndexRef.current = 0;
    setPages(extracted.pages);
    setSideNames(extracted.sideNames);
    setActivePageIndex(0);
    setActiveSide('front');
    setPrintSides(extracted.printSides);
    setResizeWarnings([]);

    if (canvasManagerRef.current) {
      if (resolvedPrintLayout) {
        templateArtworkConfig.print_layout = resolvedPrintLayout;
        templateArtworkConfig.printLayout = resolvedPrintLayout;
        canvasManagerRef.current.setPrintLayout(resolvedPrintLayout);
      }
      const newDocSettings = canvasManagerRef.current.initializeArtwork({ ...templateArtworkConfig, restoringTemplate: true });
      newDocSettings.selectedSizeName = frame?.name;
      canvasManagerRef.current.updateGuidesSettings({
        artworkShape: templateArtworkConfig.guides?.artworkShape || 'rectangle',
        cutLineColor: templateArtworkConfig.guides?.cutLineColor || '#000000',
      });
      if (resolvedPrintLayout) {
        newDocSettings.printLayout = resolvedPrintLayout;
      }
      setDocumentSettings((prev) => ({ ...prev, ...newDocSettings, printLayout: resolvedPrintLayout }));
      const newDims = calculateCanvasDimensions(newDocSettings);
      if (resolvedPrintLayout) {
        newDims.printLayout = resolvedPrintLayout;
      }
      setDimensions(newDims);
      dimensionsRef.current = newDims;
      documentSettingsRef.current = { ...documentSettingsRef.current, ...newDocSettings };

      const { w, h } = containerDimensionsRef.current;
      if (w > 0 && h > 0) {
        canvasManagerRef.current.fitToViewport(w, h, 32, 48);
        setIsAutoFit(true);
      }

      // Load first page of the template onto canvas
      const firstPage = extracted.pages[0];
      if (firstPage) {
        await canvasManagerRef.current.loadTemplate({
          id: String(template.id),
          title: templateTitle,
          category: template.category || 'Corporate',
          template_json: firstPage.canvasJson,
          canvas_json: firstPage.canvasJson,
          backgroundColor: templateArtworkConfig.backgroundColor,
        } as any);
        // Generate first page thumbnail immediately
        const frontThumb = await canvasManagerRef.current.getPageThumbnail();
        if (frontThumb) {
          setPages((prev) => {
            const next = [...prev];
            if (next[0]) {
              next[0] = { ...next[0], thumbnail: frontThumb };
            }
            return next;
          });
        }
      }
    }

  }, []);

  const handleApplyTemplate = useCallback(async (template: DesignerTemplate) => {
    if (mode !== 'admin-template' && !artworkIdProp && templateId && openingTemplate?.failed) {
      const url = new URL(window.location.href);
      url.searchParams.set('templateId', String(template.id));
      url.searchParams.delete('artworkId');
      window.location.assign(url);
      return;
    }
    if (switchingPageRef.current || applyingTemplateRef.current) {
      throw new Error('Wait for the current page to finish loading.');
    }
    applyingTemplateRef.current = true;
    try {
      await loadSelectedTemplate(template, templateFrame);
      if (mode !== 'admin-template' && canvasManagerRef.current) {
        canvasManagerRef.current.templateRestoreFailed = false;
      }
    } catch (error) {
      if (mode === 'admin-template' && canvasManagerRef.current) {
        canvasManagerRef.current.templateRestoreFailed = true;
        setPageSwitchError('Template incomplete. Reload before saving.');
      }
      throw error;
    } finally {
      applyingTemplateRef.current = false;
    }
    scheduleAutosave();
  }, [loadSelectedTemplate, scheduleAutosave, templateFrame, mode, artworkIdProp, templateId, openingTemplate?.failed]);

  // Export handlers
  const handleExportPdf = useCallback(async () => {
    if (canvasManagerRef.current?.missingImages.size) return alert('Link missing images before exporting.');
    const manager = canvasManagerRef.current;
    if (!manager) return;
    const canvas = manager.getCanvas();
    if (!canvas) return;

    const {
      collectFabricObjectsRecursively,
      rasterizeHollowTextForExport,
      rasterizeFramesForVectorPdf,
      processCroppedElementsForSvgExport,
      embedFontsInSvgDefs,
      preserveHollowTextInSvg,
      normalizeSvgStrokeWeightsForPdf,
    } = await import('./utils/svgExportHelpers');

    const wasGuidesVisible = manager.getGuidesVisible();
    const prevZoom = manager.getZoom();
    const prevVpt = canvas.viewportTransform
      ? ([...canvas.viewportTransform] as [number, number, number, number, number, number])
      : null;

    const allCanvasObjs = collectFabricObjectsRecursively(canvas);
    const originalIds = new Map<any, string | undefined>();
    allCanvasObjs.forEach((obj, idx) => {
      originalIds.set(obj, obj.id);
      if (!obj.id) {
        obj.id = `export_obj_${idx}_${Date.now()}`;
      }
      (obj as any)._svgExportId = obj.id;
    });

    try {
      manager.setGuidesVisible(false);
      canvas.discardActiveObject();
      manager.setZoom(1.0);
      if (canvas.viewportTransform) {
        canvas.viewportTransform = [1, 0, 0, 1, 0, 0];
      }
      canvas.requestRenderAll();

      await manager.waitForAllImagesToLoad(15000);
      if (typeof document !== 'undefined' && document.fonts) {
        await document.fonts.ready;
      }

      const bounds = getArtworkExportBounds(dimensionsRef.current, 300);
      const canvasWidth = bounds.widthPx;
      const canvasHeight = bounds.heightPx;
      const widthMm = bounds.widthMm;
      const heightMm = bounds.heightMm;
      const widthPt = bounds.widthPt;
      const heightPt = bounds.heightPt;

      let svg = canvas.toSVG({
        suppressPreamble: true,
        width: `${widthMm}mm`,
        height: `${heightMm}mm`,
        viewBox: {
          x: 0,
          y: 0,
          width: canvasWidth,
          height: canvasHeight,
        },
      });

      // Process SVG for faithful text, photo frames, and visible BLACK trim line
      const parser = new DOMParser();
      let svgDoc = parser.parseFromString(svg, 'image/svg+xml');
      if (!svgDoc.querySelector('parsererror')) {
        await rasterizeHollowTextForExport(svgDoc, manager, { preferredMultiplier: 4, maxLongEdgePx: 8192 });
        preserveHollowTextInSvg(svgDoc, manager);
        await embedFontsInSvgDefs(svgDoc, manager);
        await processCroppedElementsForSvgExport(svgDoc, manager, { preferredMultiplier: 4, maxLongEdgePx: 8192 });
        await rasterizeFramesForVectorPdf(svgDoc, manager, { preferredMultiplier: 4, maxLongEdgePx: 8192 });
        normalizeSvgStrokeWeightsForPdf(svgDoc, manager);
        const guides = manager.getGuidesSettings();
        injectVisibleTrimLineInSvg(svgDoc, bounds, guides.artworkShape || 'rectangle', guides.cutLineColor || '#000000');
        const foldingConfig = dimensionsRef.current.printLayout?.folding || documentSettings.printLayout?.folding || manager.getPrintLayout()?.folding;
        if (foldingConfig?.enabled) {
          injectVisibleFoldMarksInSvg(svgDoc, bounds, foldingConfig, 'front');
        }
        svg = new XMLSerializer().serializeToString(svgDoc);
      }

      // Strictly clip all artwork inside the RED outer export boundary [0, 0, canvasWidth, canvasHeight]
      const svgOpenMatch = svg.match(/<svg[^>]*>/);
      if (svgOpenMatch) {
        const openTag = svgOpenMatch[0];
        const innerContent = svg.slice(openTag.length, svg.lastIndexOf('</svg>'));
        const clipId = `artwork-redline-clip-${Date.now()}`;
        const newOpenTag = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1" width="${widthMm}mm" height="${heightMm}mm" viewBox="0 0 ${canvasWidth} ${canvasHeight}">`;
        svg = `${newOpenTag}
  <defs>
    <clipPath id="${clipId}">
      <rect x="0" y="0" width="${canvasWidth}" height="${canvasHeight}" />
    </clipPath>
  </defs>
  <g clip-path="url(#${clipId})">
    ${innerContent}
  </g>
</svg>`;
      }

      manager.setZoom(prevZoom);
      manager.setGuidesVisible(wasGuidesVisible);
      canvas.requestRenderAll();

      const { exportVectorPdf } = await import('./services/exportService');
      await exportVectorPdf(
        [svg],
        documentSettings,
        widthPt,
        heightPt,
        {
          filename: `${(documentSettings.name || 'artwork').toLowerCase().replace(/[^a-z0-9_-]/g, '_')}_vector.pdf`,
          canvasManager: manager,
          geometry: getArtworkExportGeometry(dimensionsRef.current, 300, 0),
          includeTrimMarks: false,
        }
      );
    } catch (err) {
      console.error('Vector PDF Export failed:', err);
      alert(`Could not export Vector PDF file: ${err instanceof Error ? err.message : 'Unknown error'}`);
    } finally {
      allCanvasObjs.forEach((obj) => {
        const orig = originalIds.get(obj);
        if (orig === undefined) {
          delete obj.id;
        } else {
          obj.id = orig;
        }
      });
      if (prevVpt) {
        canvas.viewportTransform = prevVpt;
      }
      manager.setZoom(prevZoom);
      manager.setGuidesVisible(wasGuidesVisible);
      canvas.requestRenderAll();
    }
  }, [documentSettings]);

  const handleExportPng = useCallback(async () => {
    if (canvasManagerRef.current?.missingImages.size) return alert('Link missing images before exporting.');
    if (!canvasManagerRef.current) return;
    try {
      const { exportHighResolutionImage } = await import('./services/exportService');
      await exportHighResolutionImage(
        canvasManagerRef.current,
        documentSettings,
        dimensionsRef.current,
        { format: 'png', dpi: 300 }
      );
    } catch (err) {
      console.error('PNG Export failed:', err);
      alert('Could not export PNG file.');
    }
  }, [documentSettings]);

  const handleExportJpg = useCallback(async () => {
    if (canvasManagerRef.current?.missingImages.size) return alert('Link missing images before exporting.');
    if (!canvasManagerRef.current) return;
    try {
      const { exportHighResolutionImage } = await import('./services/exportService');
      await exportHighResolutionImage(
        canvasManagerRef.current,
        documentSettings,
        dimensionsRef.current,
        { format: 'jpeg', dpi: 300, quality: 0.98 }
      );
    } catch (err) {
      console.error('JPG Export failed:', err);
      alert('Could not export JPG file.');
    }
  }, [documentSettings]);

  const handleExportPsd = useCallback(async () => {
    if (canvasManagerRef.current?.missingImages.size) return alert('Link missing images before exporting.');
    if (!canvasManagerRef.current) return;
    try {
      const { exportLayeredPsd } = await import('./services/psdExportService');
      await exportLayeredPsd(
        canvasManagerRef.current,
        documentSettings,
        dimensionsRef.current
      );
    } catch (err) {
      console.error('PSD Export failed:', err);
      alert('Could not generate layered PSD file.');
    }
  }, [documentSettings]);

  // Lifecycle for Fabric Canvas initialization
  const handleCanvasReady = useCallback(
    (canvasEl: HTMLCanvasElement, containerW: number, containerH: number) => {
      const currentDims = dimensionsRef.current;
      containerDimensionsRef.current = { w: containerW, h: containerH };

      const manager = new CanvasManager(currentDims, {
        showBleed: true,
        showSafeZone: true,
        showTrim: true,
      });

      canvasManagerRef.current = manager;
      setCanvasManager(manager);
      manager.initialize(canvasEl, containerW, containerH);

      // Listen for selection events
      const unsubscribeSelection = manager.onSelectionChange((state) => {
        setSelected(state);
        setIsPropertiesOpen(Boolean(state));
      });

      // Listen for zoom events
      const unsubscribeZoom = manager.onZoomChange((z) => {
        setZoom(z);
      });

      // Listen for guides events
      const unsubscribeGuides = manager.onGuidesChange((visible) => {
        setShowGuides(visible);
      });

      // Listen for preflight report events
      const unsubscribePreflight = manager.onPreflightChange((report) => {
        setPreflightReport(report);
      });

      // Listen for history events (Undo / Redo status)
      const unsubscribeHistory = manager.onHistoryChange((u, r) => {
        setCanUndo(u);
        setCanRedo(r);
      });

      // Restore document dimensions & multi-page state when Undo/Redo crosses a resize boundary
      const unsubscribeDocumentHistory = manager.onDocumentHistoryRestore((snapshot) => {
        documentSettingsRef.current = snapshot.documentSettings;
        dimensionsRef.current = snapshot.dimensions;
        pagesRef.current = snapshot.pages;
        activePageIndexRef.current = snapshot.activePageIndex;

        setDocumentSettings(snapshot.documentSettings);
        setDimensions(snapshot.dimensions);
        setPages(snapshot.pages);
        setActivePageIndex(snapshot.activePageIndex);
        setSideNames(snapshot.sideNames);
        setPrintSides(snapshot.printSides);
        setActiveSide(
          snapshot.activePageIndex === 1 && snapshot.pages.length === 2 ? 'back' : 'front'
        );
        setResizeWarnings([]);

        requestAnimationFrame(() => {
          const { w, h } = containerDimensionsRef.current;
          if (w > 0 && h > 0 && canvasManagerRef.current) {
            canvasManagerRef.current.fitToViewport(w, h, 32, 48);
            setIsAutoFit(true);
          }
        });
      });

      // Listen for pan mode events
      const unsubscribePanMode = manager.onPanModeChange((isPan) => {
        setIsPanMode(isPan);
      });

      // Initial fit to screen with full visible canvas
      const fitZ = calculateFitZoom(currentDims.widthPx, currentDims.heightPx, containerW, containerH, 32, 48);
      manager.setZoom(fitZ);

      return () => {
        unsubscribeSelection();
        unsubscribeZoom();
        unsubscribeGuides();
        unsubscribePreflight();
        unsubscribeHistory();
        unsubscribeDocumentHistory();
        unsubscribePanMode();
        manager.dispose();
        canvasManagerRef.current = null;
        setCanvasManager(null);
      };
    },
    []
  );

  // Global Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const manager = canvasManagerRef.current;
      if (!manager) return;

      const canvas = manager.getCanvas();
      const active = canvas?.getActiveObject() as any;
      const isFabricTextEditing = Boolean(active?.isEditing);

      if (
        (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || (target as any).isContentEditable)) ||
        isFabricTextEditing
      ) {
        if ((e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) && isFabricTextEditing) {
          e.preventDefault();
          e.stopPropagation();
          active.exitEditing?.();
          active.hiddenTextarea?.blur?.();
          active.set?.('hoverCursor', 'move');
          canvas?.setCursor('move');
          canvas?.requestRenderAll();
          manager.notifySelection();
        }
        return;
      }

      if (e.key === 'Escape') {
        if (isResizeModalOpen) setIsResizeModalOpen(false);
        else if (isPreviewOpen) setIsPreviewOpen(false);
        else if (isCustomSizeOpen) setIsCustomSizeOpen(false);
        else manager.deselectAll();
      } else if (e.key === 'v' || e.key === 'V') {
        handleSelectMode();
      } else if (e.key === 'h' || e.key === 'H') {
        handlePanMode();
      } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        handleFitCanvas();
      } else if ((e.ctrlKey || e.metaKey) && e.key === '1') {
        e.preventDefault();
        manager.resetZoom();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === ';' || e.key === ':')) {
        e.preventDefault();
        handleToggleGuides();
      } else if (
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        e.key.toLowerCase() === 'r'
      ) {
        e.preventDefault();
        handleToggleRulers();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        manager.redo();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'P')) {
        e.preventDefault();
        setIsPreviewOpen((prev) => !prev);
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        handleSaveDraft();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleFitCanvas, handleSaveDraft, handleSelectMode, handlePanMode, handleToggleGuides, handleToggleRulers, handleTogglePanMode, isPanMode, isPreviewOpen, isCustomSizeOpen, isResizeModalOpen]);

  useEffect(() => {
    const hasAlert =
      !!preflightReport?.hasBleedViolation ||
      !!preflightReport?.hasTrimLineViolation ||
      !!preflightReport?.hasSafeZoneViolation;

    if (!hasAlert) {
      setShowPreflightAlert(false);
      return;
    }

    // Show alert immediately
    setShowPreflightAlert(true);

    // Hide after 2 seconds
    const timer = window.setTimeout(() => {
      setShowPreflightAlert(false);
    }, 2000);

    return () => {
      window.clearTimeout(timer);
    };
  }, [
    preflightReport?.hasBleedViolation,
    preflightReport?.hasTrimLineViolation,
    preflightReport?.hasSafeZoneViolation,
  ]);


  const openingDesignTemplate = Boolean(templateId && !artworkIdProp && mode !== 'order-artwork'
    && (openingTemplate?.id !== templateId || !openingTemplate?.ready));
  const openingSavedArtwork = Boolean(artworkIdProp && (openingArtwork?.id !== artworkIdProp || !openingArtwork?.ready));
  const missing = openingTemplate?.id === templateId ? openingTemplate?.missing : undefined;
  const selectReplacement = async (file: File) => {
    if (!missing || !templateId || !missing.source || !canvasManager || linkingImage) return;
    const entry = canvasManager.missingImages.get(missing.source);
    if (!entry) return;
    setLinkingImage(true);
    const sequence = loadSequenceRef.current;
    setRepairError('');
    try {
      const png = isMagnificDownload(missing.source);
      if (png && file.type !== 'image/png') throw new Error('Choose the original transparent PNG.');
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('File could not be read.'));
        reader.readAsDataURL(file);
      });
      const image = new Image();
      image.src = data;
      await image.decode();
      if (sequence !== loadSequenceRef.current) return;
      if (missing.width && missing.height && (image.naturalWidth !== missing.width || image.naturalHeight !== missing.height)) {
        throw new Error('Choose an image sized ' + missing.width + ' × ' + missing.height + ' px to preserve the layout.');
      }
      // Relink the current editor snapshot, retaining any edits made while
      // the original file was missing. Never reload a stale server snapshot.
      const current = await getCurrentPagesState(false);
      const replacements = new Map([[missing.source, data], [entry.marker, data]]);
      const linked = current.map(page => ({ ...page, canvasJson: relinkPage(page.canvasJson, replacements), thumbnail: null }));
      if (sequence !== loadSequenceRef.current) return;
      await canvasManager.loadTemplate({
        canvas_json: linked[activePageIndexRef.current].canvasJson,
        backgroundColor: documentSettingsRef.current.backgroundColor,
        allowImageRepair: true,
      }, true);
      if (sequence !== loadSequenceRef.current) return;
      pagesRef.current = linked;
      setPages(linked);
      canvasManager.missingImages.delete(missing.source);
      canvasManager.resetRepairedHistory();
      repair.current.sources.set(missing.source, data);
      const next = canvasManager.missingImages.values().next().value?.image;
      setOpeningTemplate({ id: templateId, ready: true, missing: next });
      setReviewRepair(!next);
      setSaveError(null);
      setSaveStatus('unsaved');
    } catch (error) {
      setRepairError(error instanceof Error ? error.message : 'Cannot read this image.');
    } finally {
      setLinkingImage(false);
    }
  };
  const openingFailed = openingSavedArtwork
    ? openingArtwork?.id === artworkIdProp && openingArtwork?.failed
    : openingTemplate?.id === templateId && openingTemplate?.failed;
  const openingThumbnail = formatImageUrl(
    (openingTemplate?.id === templateId ? openingTemplate?.thumbnail : undefined)
    || queryClient.getQueryData<string>(['template-opening-preview', templateId])
  );

  const activePrintTemplate = printTemplate?.id === templateId ? printTemplate : null;
  const showPrintPanel = Boolean(activePrintTemplate && printPanelOpen);

  return (
    <div className="fixed inset-0 z-50 flex flex-col h-screen w-screen max-h-screen max-w-screen overflow-hidden bg-white text-gray-900 font-sans select-none">
      {/* Top Toolbar */}
      <DesignerToolbar
        designName={designName}
        onDesignNameChange={setDesignName}
        documentSettings={documentSettings}
        isPanMode={isPanMode}
        onSelectMode={handleSelectMode}
        onTogglePanMode={handleTogglePanMode}
        zoom={zoom}
        onZoomChange={handleZoomChange}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onResetZoom={handleResetZoom}
        onFitCanvas={handleFitCanvas}
        canUndo={canUndo}
        canRedo={canRedo}
        onUndo={() => canvasManagerRef.current?.undo()}
        onRedo={() => canvasManagerRef.current?.redo()}
        isPropertiesOpen={isPropertiesOpen}
        onToggleProperties={() => setIsPropertiesOpen((prev) => !prev)}
        showGuides={showGuides}
        onToggleGuides={handleToggleGuides}
        onSave={handleSaveDraft}
        onSaveAsTemplate={handleSaveAsTemplate}
        onGenerateTemplateWithAI={() => setIsAiTemplateModalOpen(true)}
        onSaveVersion={handleSaveVersion}
        onOpenPreview={() => setIsPreviewOpen(true)}
        onOpenCustomSize={() => setIsCustomSizeOpen(true)}
        autoResizeEnabled
        onOpenAutoResize={() => setIsResizeModalOpen(true)}
        onExportPdf={handleExportPdf}
        onExportPng={handleExportPng}
        onExportJpg={handleExportJpg}
        onExportPsd={handleExportPsd}
        onOpenExportModal={() => setIsExportModalOpen(true)}
        canvasManager={canvasManager}
        preflightReport={preflightReport}
        onAddToCart={activePrintTemplate ? () => setPrintPanelOpen(true) : handleAddToCartClick}
        printOptionsLabel={activePrintTemplate ? 'Review & print' : undefined}
        isAdminTemplateMode={
          mode === 'admin-template' ||
          (typeof window !== 'undefined'
            ? new URLSearchParams(window.location.search).get('mode') ===
            'admin-template'
            : false)
        }
      />

      <AITemplatePromptModal
        isOpen={isAiTemplateModalOpen}
        onClose={() => setIsAiTemplateModalOpen(false)}
        onGenerate={handleGenerateTemplateWithAI}
      />

      {/* Template Saved Toast Notification */}
      {templateSavedMsg && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[80] bg-emerald-600 text-white px-4 py-2 rounded-xl text-xs font-bold shadow-xl flex items-center gap-2 animate-in fade-in slide-in-from-top-2 duration-150">
          <span>✓</span>
          <span>{templateSavedMsg}</span>
        </div>
      )}

      {/* Resize Warnings Banner (non-destructive review notice) */}
      {resizeWarnings.length > 0 && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[75] max-w-lg rounded-xl border border-amber-200 bg-amber-50/95 px-4 py-2.5 text-xs text-amber-900 shadow-lg backdrop-blur-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div>
                <p className="font-bold">Resized with {resizeWarnings.length} layout review notice{resizeWarnings.length > 1 ? 's' : ''}</p>
                <p className="mt-0.5 text-[11px] text-amber-800">{resizeWarnings[0].message}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setResizeWarnings([])}
              className="rounded px-1.5 py-0.5 text-[11px] font-semibold text-amber-700 hover:bg-amber-100"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Keep routine autosave quiet; only surface a problem or local-only limitation. */}
      {(saveStatus === 'error' || saveStatus === 'local-only') && (
        <div
          className={`fixed right-4 top-16 z-[70] max-w-sm rounded-lg border px-3 py-1.5 text-xs font-medium shadow-lg backdrop-blur-sm ${saveStatus === 'error' ? 'border-red-200 bg-red-50/95 text-red-700' : 'border-blue-200 bg-blue-50/95 text-blue-700'}`}
          title={saveError ?? undefined}
        >
          {saveStatus === 'local-only' && 'Saved locally — product ID required for cloud save'}
          {saveStatus === 'error' &&
            `Save failed: ${saveError ?? 'Unknown error'}`}
        </div>
      )}

      {/* Main Workspace Area (Sidebar + Canvas + Properties) */}
      <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden relative w-full h-full">
        {/* Left Sidebar */}
        <DesignerSidebar
          activeTab={activeSidebarTab}
          onSelectTab={setActiveSidebarTab}
          canvasManager={canvasManager}
          selected={selected}
          productId={productId ?? ''}
          onApplyTemplate={handleApplyTemplate}
          frame={templateFrame}
        />

        {/* Center Canvas Area with Live Zone Alert Banners */}
        <div className="relative flex-1 h-full w-full min-h-0 min-w-0 overflow-hidden flex flex-col">

          {productArtworkModule && (productArtworkModule.type !== 'generic' || productArtworkModule.customer_note || productArtworkModule.shape === 'custom_die_cut') && (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 max-w-[min(90%,42rem)] rounded-xl border border-violet-200 bg-white/95 px-4 py-2 text-center text-xs text-violet-950 shadow-md backdrop-blur-sm">
              {productArtworkModule.type !== 'generic' && (
                <span className="font-bold capitalize">{productArtworkModule.type} artwork · Follow the cut line when positioning artwork.</span>
              )}
              {productArtworkModule.customer_note && <span className="block mt-0.5 text-violet-800">{productArtworkModule.customer_note}</span>}
              {productArtworkModule.shape === 'custom_die_cut' && <span className="block mt-0.5 text-amber-700">Custom die-cut contour preview has not been supplied; rectangular guide is shown.</span>}
            </div>
          )}

          {/* Floating Draw Toolbar */}
          {activeSidebarTab === 'draw' && (
            <FloatingDrawToolbar
              canvasManager={canvasManager}
              onClose={() => setActiveSidebarTab(null)}
              onSelectTab={setActiveSidebarTab}
            />
          )}

          {/* Safe Zone Alert (Only for text extending outside the green safe margin line) */}
          {showPreflightAlert && (preflightReport?.hasSafeZoneViolation || preflightReport?.hasTrimLineViolation || preflightReport?.hasBleedViolation) && (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 z-50 bg-amber-500/95 text-white px-4 py-1.5 rounded-xl shadow-lg flex items-center gap-2 text-xs font-semibold backdrop-blur-xs border border-amber-400 animate-in fade-in slide-in-from-top-2 duration-200 max-w-xl">
              <AlertTriangle className="w-4 h-4 text-amber-100 flex-shrink-0" />
              <span>Safe Zone Alert: Text extends outside the green line and may be cut off during trimming.</span>
            </div>
          )}

          {openingTemplate?.checking && openingTemplate.id === templateId && (
            <div className="absolute inset-0 z-[60] flex items-start justify-center pt-3" role="status">
              <span className="rounded-full bg-slate-900/90 px-3 py-1.5 text-xs text-white">Checking remaining pages…</span>
            </div>
          )}
          {missing && !openingDesignTemplate && mode === 'admin-template' && (
            <div role="status" className="absolute bottom-2 left-1/2 z-50 flex max-w-[96%] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-lg border border-amber-200 bg-white px-3 py-1.5 text-xs shadow-sm">
              <span className="text-amber-900" title={missing.message}>Missing image · Save paused</span>
              <label className="cursor-pointer font-semibold text-violet-700 hover:underline focus-within:ring">
                {linkingImage ? 'Linking…' : 'Link image'}
                <input type="file" className="sr-only" disabled={linkingImage} accept={isMagnificDownload(missing.source) ? 'image/png' : 'image/png,image/jpeg,image/webp'}
                  onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void selectReplacement(file); }} />
              </label>
              {repairError && <span className="text-red-700">{repairError}</span>}
            </div>
          )}
          {linkingImage && <div className="absolute inset-0 z-40 cursor-wait" />}
          {reviewRepair && !openingDesignTemplate && !missing && (
            <p role="status" className="absolute left-1/2 top-3 z-50 -translate-x-1/2 rounded-lg bg-amber-50 px-3 py-2 text-center text-xs text-amber-900">
              Review the linked images. Autosave is paused until you choose Save.
            </p>
          )}
          {(openingDesignTemplate || openingSavedArtwork) && (
            <div className="absolute inset-0 z-[60] flex flex-col items-center justify-center gap-4 bg-[#f0f2f5] p-6">
              {openingDesignTemplate && openingThumbnail && (
                <img src={openingThumbnail} alt="Selected template preview" className={openingFailed ? "max-h-[42%] max-w-[85%] object-contain shadow-md" : "max-h-[75%] max-w-[90%] rounded-sm object-contain shadow-md"} />
              )}
              {openingFailed ? (
                <div role="alert" className="text-center text-sm text-slate-700">
                  <p>{openingSavedArtwork ? 'This saved artwork could not be opened.' : missing && mode !== 'admin-template'
                    ? 'Preview only. An image is unavailable, so this template cannot be edited or printed yet.'
                    : 'This template could not be opened.'}</p>
                  {mode !== 'admin-template' && !openingSavedArtwork && (
                    <a href="/templates" className="mr-4 inline-block font-semibold text-violet-700 underline">Choose another template</a>
                  )}
                  {openingSavedArtwork && templateId && mode !== 'admin-template' && mode !== 'order-artwork' && (
                    <a href={`?templateId=${encodeURIComponent(templateId)}`} target="_blank" rel="noopener noreferrer" className="mr-4 inline-block font-semibold text-violet-700 underline">Open original template separately</a>
                  )}
                  {mode === 'admin-template' && <p>Check missing images, layer data or access permissions. Saving is blocked to protect the original.</p>}
                  <button type="button" onClick={() => window.location.reload()} className="mt-2 font-semibold text-violet-700 underline">Try again</button>
                </div>
              ) : (
                <p role="status" className="text-sm font-medium text-slate-600">{openingSavedArtwork ? 'Opening saved artwork…' : 'Opening template…'}</p>
              )}
            </div>
          )}
          {!openingSavedArtwork && blankSavedFront && blankSavedFront.artworkId === artworkIdProp && activePageIndex === 0 && !switchingPage && (
            <div className="absolute left-1/2 top-3 z-40 flex -translate-x-1/2 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs text-slate-700 shadow-sm">
              Saved Front is empty.
              <button type="button" onClick={() => void restoreTemplateFront()} className="font-semibold text-violet-700 underline">Restore Front from template</button>
              <button type="button" onClick={() => setBlankSavedFront(null)} className="font-medium text-slate-600">Dismiss</button>
            </div>
          )}
          {switchingPage && (
            <div className="absolute inset-0 z-50 flex items-start justify-center pt-3 cursor-wait">
              <span role="status" className="rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs text-slate-700 shadow-sm">Loading page…</span>
            </div>
          )}
          {pageSwitchError && (
            <p role="alert" className="absolute left-1/2 top-12 z-50 -translate-x-1/2 rounded-lg bg-red-50 px-3 py-1 text-xs text-red-700">{pageSwitchError}</p>
          )}
          <DesignerCanvas
            zoom={zoom}
            setZoom={handleZoomChange}
            dimensions={dimensions}
            canvasManager={canvasManager}
            onCanvasReady={handleCanvasReady}
            onContainerResize={handleContainerResize}
            showRulers={showRulers}
            selected={selected}
            onSelectSidebarTab={setActiveSidebarTab}
            activeSidebarTab={activeSidebarTab}
            onUpdateDocumentSettings={handleUpdateDocumentSettings}
            isPanMode={isPanMode}
          />

        </div>

        {/* Right Properties Panel */}
        {isPropertiesOpen && !showPrintPanel && (
          <DesignerProperties
            selected={selected}
            documentSettings={documentSettings}
            dimensions={dimensions}
            onUpdateDocumentSettings={handleUpdateDocumentSettings}
            canvasManager={canvasManager}
            onOpenPreview={() => setIsPreviewOpen(true)}
            onClose={() => setIsPropertiesOpen(false)}
          />
        )}
        {showPrintPanel && activePrintTemplate && (
          <TemplatePreviewDrawer
            key={activePrintTemplate.id}
            template={{
              name: designName,
              thumbnail_url: pages[activePageIndex]?.thumbnail || activePrintTemplate.thumbnail,
              artwork_config: documentSettings,
            }}
            product={{ id: activePrintTemplate.productId, name: activePrintTemplate.productName }}
            artworkShape={canvasManagerRef.current?.getGuidesSettings().artworkShape}
            onClose={() => setPrintPanelOpen(false)}
            prepareArtwork={prepareArtworkForCart}
            printSides={printSides}
            pageCount={pages.length}
          />
        )}
      </div>

      {/* Bottom Bar */}
      <DesignerBottomBar
        selected={selected}
        documentSettings={documentSettings}
        dimensions={dimensions}
        zoom={zoom}
        onZoomChange={handleZoomChange}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onResetZoom={handleResetZoom}
        onFitCanvas={handleFitCanvas}
        showGuides={showGuides}
        onToggleGuides={handleToggleGuides}
        preflightReport={preflightReport}
        canvasManager={canvasManager}
      >
        <PageManagerTray
          pages={pages}
          dimensions={dimensions}
          activePageIndex={activePageIndex}
          onPageSelect={handlePageSelect}
          disabled={switchingPage}
          onAddPage={handleAddPage}
          onDuplicatePage={handleDuplicatePage}
          onDeletePage={handleDeletePage}
          onApplyDesignToBack={handleApplyDesignToBack}
          onUpdatePageThumbnail={(idx, thumb) => {
            setPages((prev) => {
              if (prev[idx]?.thumbnail === thumb) return prev;
              const next = [...prev];
              if (next[idx]) {
                next[idx] = { ...next[idx], thumbnail: thumb };
              }
              return next;
            });
          }}
          canvasManager={canvasManager}
          printSides={printSides}
          sideNames={sideNames}
        />
      </DesignerBottomBar>

      {/* Print Preview Modal */}
      <ArtworkPreviewModal
        isOpen={isPreviewOpen}
        onClose={() => setIsPreviewOpen(false)}
        documentSettings={documentSettings}
        dimensions={dimensions}
        canvasManager={canvasManager}
        preflightReport={preflightReport}
        pages={pages}
        activePageIndex={activePageIndex}
        printSides={printSides}
        onExportPdf={handleExportPdf}
        onExportPng={handleExportPng}
        onExportJpg={handleExportJpg}
        onExportPsd={handleExportPsd}
      />

      {/* Custom Banner & Artwork Size Modal */}
      <CustomBannerSizeModal
        isOpen={isCustomSizeOpen}
        onClose={() => setIsCustomSizeOpen(false)}
        currentSettings={documentSettings}
        onApply={settings => {
          handleUpdateDocumentSettings({ ...settings, selectedSizeName: 'Custom' });
        }}
      />

      {/* Product-Specific Canva-Style Auto Resize Modal */}
      {isResizeModalOpen && (
        <ResizeDesignModal
          isOpen={isResizeModalOpen}
          onClose={() => setIsResizeModalOpen(false)}
          productName={productName}
          autoResizeConfig={productAutoResize}
          onCustomSize={!productAutoResize?.enabled ? () => {
            setIsResizeModalOpen(false);
            setIsCustomSizeOpen(true);
          } : undefined}
          currentSettings={documentSettings}
          currentDimensions={dimensions}
          canvasManager={canvasManager}
          onApplyResize={handleApplyAutoResize}
        />
      )}

      {/* Add to Cart Modal */}
      <AddToCartModal
        isOpen={isAddToCartOpen}
        onClose={() => setIsAddToCartOpen(false)}
        productId={productId || 'default'}
        artworkId={currentArtworkId || artworkIdRef.current}
        artworkName={designName}
        previewDataUrl={previewThumbnailUrl}
        dimensionsText={`${documentSettings.width} × ${documentSettings.height} ${documentSettings.unit || 'mm'} (${documentSettings.dpi || 300} DPI)`}
        printSides={printSides}
        pageCount={pages.length}
      />

      {/* AI Upscaling & Multi-Format Download Modal */}
      {isExportModalOpen && <DownloadExportModal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        canvasManager={canvasManager}
        dimensions={dimensions}
        documentSettings={documentSettings}
        pages={pages}
        activePageIndex={activePageIndex}
        designName={designName}
      />}
    </div>
  );
}
