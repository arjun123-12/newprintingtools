'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
} from 'react';

import {
  CanvasDimensions,
  DocumentSettings,
  SelectedObjectState,
  ActiveSidebarTab,
} from '@/types/designer';

import { CanvasManager } from './canvas/CanvasManager';
import { Ruler } from './canvas/Ruler';
import { ContextualToolbar } from './toolbar/ContextualToolbar';
import { ElementActionBar } from './toolbar/ElementActionBar';
import { RotationBadge } from './toolbar/RotationBadge';
import { ResizeBadge } from './toolbar/ResizeBadge';
import { BLACK_ARTWORK_CURSOR } from './canvas/CanvaControls';
import { getAuthToken } from '@/utils/storageHelper';

const API_URL = (
  process.env.NEXT_PUBLIC_API_URL ??
  'http://127.0.0.1:8000/api/v1'
).replace(/\/$/, '');

const BACKEND_URL = API_URL.replace(/\/api\/v1$/, '');

export interface DesignerCanvasProps {
  zoom: number;
  productId?: string;
  setZoom?: (zoom: number) => void;
  dimensions?: CanvasDimensions;
  canvasManager?: CanvasManager | null;
  selected?: SelectedObjectState | null;

  onCanvasReady?: (
    canvasEl: HTMLCanvasElement,
    containerW: number,
    containerH: number
  ) => (() => void) | void;

  onContainerResize?: (width: number, height: number) => void;
  showRulers?: boolean;
  onSelectSidebarTab?: (tab: ActiveSidebarTab) => void;
  activeSidebarTab?: ActiveSidebarTab;

  onUpdateDocumentSettings?: (
    settings: Partial<DocumentSettings>
  ) => void;

  isPanMode?: boolean;
}

function makeAbsoluteStorageUrl(url: string): string {
  try {
    return new URL(url, `${BACKEND_URL}/`).toString();
  } catch {
    return url;
  }
}

export function DesignerCanvas({
  zoom,
  productId,
  dimensions,
  canvasManager,
  selected = null,
  onCanvasReady,
  onContainerResize,
  showRulers = true,
  onSelectSidebarTab,
  activeSidebarTab,
  onUpdateDocumentSettings,
  isPanMode = false,
}: DesignerCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const paperRef = useRef<HTMLDivElement | null>(null);
  const scrollUpdateFrameRef = useRef<number | null>(null);
  const isSpacePressedRef = useRef(false);
  const isViewportPanningRef = useRef(false);
  const panStartRef = useRef({
    pointerX: 0,
    pointerY: 0,
    scrollLeft: 0,
    scrollTop: 0,
  });

  /*
   * Fabric manages only the children inside canvasHostRef.
   * React toolbar elements remain separate and will not be removed.
   */
  const canvasHostRef = useRef<HTMLDivElement | null>(null);

  /*
   * Exact Fabric canvas screen bounds used by the ruler.
   * paperRef can include React overlays/shadows; canvasHostRef is the real
   * bleed-inclusive Fabric drawing area, so ruler/guide math must use it.
   */
  const rulerCanvasRef = canvasHostRef;

  const canvasManagerRef = useRef<CanvasManager | null | undefined>(
    canvasManager
  );

  const onCanvasReadyRef = useRef(onCanvasReady);
  const onContainerResizeRef = useRef(onContainerResize);

  const [isEraserActive, setIsEraserActive] = useState(false);
  const [eraserSize, setEraserSize] = useState(20);
  const [dropError, setDropError] = useState<string | null>(null);
  const [isSpacePressed, setIsSpacePressed] = useState(false);
  const [backgroundSelected, setBackgroundSelected] = useState(false);
  const [isViewportPanning, setIsViewportPanning] = useState(false);

  const [mousePos, setMousePos] = useState({
    x: 0,
    y: 0,
    visible: false,
  });

  /*
   * Keep latest callback references without rebuilding the Fabric canvas.
   */
  useEffect(() => {
    onCanvasReadyRef.current = onCanvasReady;
  }, [onCanvasReady]);

  useEffect(() => {
    onContainerResizeRef.current = onContainerResize;
  }, [onContainerResize]);

  useEffect(() => {
    canvasManagerRef.current = canvasManager;
    if (canvasManager && scrollViewportRef.current) {
      canvasManager.setViewportElement(scrollViewportRef.current);
    }
  }, [canvasManager]);

  useEffect(() => {
    const canvas = canvasManager?.getCanvas();
    if (!canvas || !canvasManager || isPanMode) return;

    const unsubscribeClick = canvas.on('mouse:down', ({ e, target }) => {
      if ('button' in e && e.button !== 0) return;
      if (canvasManager.isDrawingMode() || isViewportPanningRef.current) return;
      setBackgroundSelected(!target && !canvas.getActiveObject());
    });
    const unsubscribeDrawing = canvasManager.onDrawingModeChange((drawing) => {
      if (drawing) setBackgroundSelected(false);
    });

    return () => {
      unsubscribeClick();
      unsubscribeDrawing();
    };
  }, [canvasManager, isPanMode]);

  useEffect(() => {
    if (!backgroundSelected) return;
    const dismissBackground = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setBackgroundSelected(false);
    };
    window.addEventListener('keydown', dismissBackground);
    return () => window.removeEventListener('keydown', dismissBackground);
  }, [backgroundSelected]);

  useEffect(() => {
    if (selected || isPanMode) setBackgroundSelected(false);
  }, [selected, isPanMode]);

  /*
   * Initialize Fabric canvas only when this component mounts.
   *
   * Previously paperRef.replaceChildren(canvasEl) removed the React toolbar
   * elements and recreated the canvas when callback references changed.
   */
  useEffect(() => {
    const canvasHost = canvasHostRef.current;
    const containerEl = containerRef.current;

    if (!canvasHost || !containerEl) return;

    const canvasEl = document.createElement('canvas');

    canvasEl.style.display = 'block';
    canvasHost.replaceChildren(canvasEl);

    const containerW = containerEl.clientWidth;
    const containerH = containerEl.clientHeight;

    const cleanup = onCanvasReadyRef.current?.(
      canvasEl,
      containerW,
      containerH
    );

    let resizeFrame: number | null = null;

    const updateCanvasPosition = () => {
      if (resizeFrame !== null) {
        cancelAnimationFrame(resizeFrame);
      }

      resizeFrame = requestAnimationFrame(() => {
        const manager = canvasManagerRef.current;
        const canvas = manager?.getCanvas();

        if (!canvas) return;

        canvas.calcOffset();
        canvas.requestRenderAll();
      });
    };

    const resizeObserver = new ResizeObserver(() => {
      const width = containerEl.clientWidth;
      const height = containerEl.clientHeight;

      if (width <= 0 || height <= 0) return;

      onContainerResizeRef.current?.(width, height);
      updateCanvasPosition();
    });

    resizeObserver.observe(containerEl);

    window.addEventListener('resize', updateCanvasPosition);

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('resize', updateCanvasPosition);

      if (resizeFrame !== null) {
        cancelAnimationFrame(resizeFrame);
      }

      if (scrollUpdateFrameRef.current !== null) {
        cancelAnimationFrame(scrollUpdateFrameRef.current);
        scrollUpdateFrameRef.current = null;
      }

      if (typeof cleanup === 'function') {
        cleanup();
      }

      canvasHost.replaceChildren();
    };
  }, []);

  /*
   * Detect eraser state.
   */
  useEffect(() => {
    if (!canvasManager) return;

    const checkEraser = () => {
      const isDrawing = canvasManager.isDrawingMode();
      const settings = canvasManager.getBrushSettings();

      setIsEraserActive(
        isDrawing && settings.tool === 'eraser'
      );

      setEraserSize(settings.size || 20);
    };

    checkEraser();

    const unsubscribeMode =
      canvasManager.onDrawingModeChange(checkEraser);

    const unsubscribeSettings =
      canvasManager.onBrushSettingsChange((settings) => {
        setIsEraserActive(
          canvasManager.isDrawingMode() &&
          settings.tool === 'eraser'
        );

        setEraserSize(settings.size || 20);
      });

    return () => {
      unsubscribeMode();
      unsubscribeSettings();
    };
  }, [canvasManager]);

  /*
   * Apply zoom without rebuilding the canvas.
   * CanvasManager handles zoom, dimensions, and synchronous viewport scrolling.
   * Only call setZoom if zoom was updated from an external prop change not already applied.
   */
  useEffect(() => {
    if (!canvasManager || typeof zoom !== 'number') return;
    if (Math.abs(canvasManager.getZoom() - zoom) >= 0.005) {
      canvasManager.setZoom(zoom);
    }
  }, [zoom, canvasManager]);

  /*
   * Native active wheel listener for smooth Canva-style zoom (Ctrl + wheel / pinch gesture).
   * Using an active listener with passive: false reliably prevents native browser page zoom.
   */
  useEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport) return;
    if (canvasManagerRef.current) {
      canvasManagerRef.current.setViewportElement(viewport);
    }

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();

        const manager = canvasManagerRef.current;
        if (!manager) return;

        const currentZoom = manager.getTargetZoom();
        const deltaPixels =
          e.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? e.deltaY * 16
            : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
              ? e.deltaY * viewport.clientHeight
              : e.deltaY;
        const boundedDelta = Math.max(-120, Math.min(120, deltaPixels));
        const dimensions = manager.getDimensions();
        const artworkWidth = dimensions.totalWidthPx || dimensions.widthPx || 1063;
        const displayedArtworkWidth = Math.max(artworkWidth * currentZoom, 1);
        // Keep each wheel notch to roughly a small, consistent screen-space
        // movement. A fixed percentage causes huge jumps on wide banners.
        const relativeStep = Math.min(
          0.04,
          Math.max(0.005, 16 / displayedArtworkWidth)
        );
        const zoomFactor = Math.exp(-(boundedDelta / 100) * relativeStep);
        const nextZoom = currentZoom * zoomFactor;

        manager.setZoom(nextZoom, { clientX: e.clientX, clientY: e.clientY });
      }
    };

    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      viewport.removeEventListener('wheel', handleWheel);
    };
  }, []);

  /*
   * Ensure Fabric remains interactive.
   */
  useEffect(() => {
    if (!canvasManager) return;

    // Restore normal pointer mode and enforce non-draggable upper canvas
    canvasManager.enableSelectionMode();
    canvasManager.ensureUpperCanvasNonDraggable();
  }, [canvasManager]);

  /*
   * Keyboard navigation and shortcuts.
   */
  useEffect(() => {
    if (!canvasManager) return;

    let keyDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    let movedViaKeys = false;

    const handleKeyDown = (event: KeyboardEvent) => {
      const targetElement = event.target as HTMLElement | null;

      const canvas = canvasManager.getCanvas();
      if (!canvas) return;

      const activeObject = canvas.getActiveObject();
      const isEditingText = Boolean((activeObject as any)?.isEditing);
      const isFabricHiddenTextarea = Boolean(
        targetElement &&
        activeObject &&
        (activeObject as any).hiddenTextarea === targetElement
      );

      if (
        (targetElement instanceof HTMLInputElement ||
          targetElement instanceof HTMLTextAreaElement ||
          targetElement?.isContentEditable) &&
        !isFabricHiddenTextarea
      ) {
        return;
      }

      /* Hold Space to temporarily pan the zoomed artwork, Canva-style. */
      if (event.code === 'Space' && !isEditingText) {
        event.preventDefault();

        if (!isSpacePressedRef.current) {
          isSpacePressedRef.current = true;
          setIsSpacePressed(true);
        }

        return;
      }

      /*
       * When editing text: handle text shortcuts and forward navigation/selection keys.
       */
      if (
        activeObject &&
        (activeObject as typeof activeObject & {
          isEditing?: boolean;
        }).isEditing
      ) {
        if (event.key === 'Escape' || (event.key === 'Enter' && (event.ctrlKey || event.metaKey))) {
          event.preventDefault();
          event.stopPropagation();
          (activeObject as any).exitEditing?.();
          (activeObject as any).hiddenTextarea?.blur?.();
          activeObject.set?.('hoverCursor', 'move');
          canvas.setCursor('move');
          canvas.requestRenderAll();
          canvasManager.notifySelection();
          return;
        }

        const isNavOrSelectionKey =
          event.key === 'ArrowLeft' ||
          event.key === 'ArrowRight' ||
          event.key === 'ArrowUp' ||
          event.key === 'ArrowDown' ||
          event.key === 'Home' ||
          event.key === 'End' ||
          event.key === 'PageUp' ||
          event.key === 'PageDown' ||
          (event.key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey));

        const textarea = (activeObject as any).hiddenTextarea as HTMLTextAreaElement | undefined;
        if (textarea && document.activeElement !== textarea) {
          try {
            textarea.focus({ preventScroll: true });
          } catch {
            textarea.focus();
          }
        }

        if (isNavOrSelectionKey) {
          event.preventDefault();
          event.stopPropagation();
          if (typeof (activeObject as any).onKeyDown === 'function') {
            (activeObject as any).onKeyDown(event);
          }
          canvas.requestRenderAll();
          return;
        }

        return;
      }

      /*
       * Canva-style: Pressing Alt while an element is active switches cursor to 'copy'
       */
      if (event.key === 'Alt' && canvas) {
        const activeObj = canvas.getActiveObject();
        if (
          activeObj &&
          !activeObj.get?.('isGuide' as any) &&
          !activeObj.get?.('isPrintGuide' as any) &&
          !activeObj.get?.('isRulerGuide' as any) &&
          !activeObj.get?.('isBackground' as any) &&
          !(activeObj as any).isEditing
        ) {
          canvas.setCursor('copy');
        }
      }

      /*
       * Canva-style: Press Enter on a selected text element to enter editing mode.
       */
      if (
        activeObject &&
        event.key === 'Enter' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !event.altKey &&
        canvasManager.isTextObject(activeObject) &&
        !(activeObject as any).isEditing &&
        (activeObject as any).editable !== false &&
        (activeObject as any).get?.('isLocked') !== true
      ) {
        event.preventDefault();
        (activeObject as any).enterEditing?.();
        const textarea = (activeObject as any).hiddenTextarea as HTMLTextAreaElement | undefined;
        if (textarea) {
          try {
            textarea.focus({ preventScroll: true });
          } catch {
            textarea.focus();
          }
        }
        canvas.requestRenderAll();
        return;
      }

      const isMac =
        typeof navigator !== 'undefined' &&
        /Mac|iPod|iPhone|iPad/.test(navigator.platform);

      const isCtrlOrCmd = isMac
        ? event.metaKey
        : event.ctrlKey;

      /*
       * Editing shortcuts. These intentionally run only when the user is not
       * typing in an input/textbox/contentEditable and not editing Fabric text.
       */
      if (isCtrlOrCmd && !event.altKey && event.key.toLowerCase() === 'c') {
        event.preventDefault();
        void canvasManager.copySelected();
        return;
      }

      if (isCtrlOrCmd && !event.altKey && event.key.toLowerCase() === 'v') {
        event.preventDefault();
        void canvasManager.pasteClipboard();
        return;
      }

      if (isCtrlOrCmd && !event.altKey && event.key.toLowerCase() === 'x') {
        event.preventDefault();
        void canvasManager.cutSelected();
        return;
      }

      if (isCtrlOrCmd && !event.altKey && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) {
          canvasManager.redo();
        } else {
          canvasManager.undo();
        }
        return;
      }

      /*
       * Filled frame -> detach its photo while keeping the frame.
       * Ctrl/Cmd + Shift + D is checked before normal duplicate.
       */
      if (
        isCtrlOrCmd &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'd'
      ) {
        event.preventDefault();
        const selectedObject = canvas.getActiveObject();
        if (selectedObject?.get?.('isFrame' as any)) {
          void canvasManager.detachImageFromFrame(selectedObject);
        }
        return;
      }

      /* Lock / unlock selected object: Ctrl/Cmd + L */
      if (
        isCtrlOrCmd &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'l'
      ) {
        event.preventDefault();
        const selectedObject = canvas.getActiveObject();
        if (selectedObject) {
          const locked = selectedObject.get?.('isLocked' as any) === true;
          canvasManager.updateSelectedProperty('isLocked', !locked);
        }
        return;
      }

      /* Layer ordering: Photoshop/Canva-style square-bracket shortcuts. */
      if (isCtrlOrCmd && !event.altKey && event.key === ']') {
        event.preventDefault();
        if (event.shiftKey) {
          canvasManager.bringToFront();
        } else {
          canvasManager.bringForward();
        }
        return;
      }

      if (isCtrlOrCmd && !event.altKey && event.key === '[') {
        event.preventDefault();
        if (event.shiftKey) {
          canvasManager.sendToBack();
        } else {
          canvasManager.sendBackward();
        }
        return;
      }

      /* Flip selected object without changing its geometry. */
      if (!isCtrlOrCmd && event.altKey && event.key.toLowerCase() === 'h') {
        event.preventDefault();
        const selectedObject = canvas.getActiveObject();
        if (selectedObject) {
          canvasManager.updateSelectedProperty('flipX', !Boolean(selectedObject.flipX));
        }
        return;
      }

      if (!isCtrlOrCmd && event.altKey && event.key.toLowerCase() === 'v') {
        event.preventDefault();
        const selectedObject = canvas.getActiveObject();
        if (selectedObject) {
          canvasManager.updateSelectedProperty('flipY', !Boolean(selectedObject.flipY));
        }
        return;
      }

      /* Canva-style zoom keyboard shortcuts. */
      if (
        isCtrlOrCmd &&
        (event.key === '+' || event.key === '=')
      ) {
        event.preventDefault();

        canvasManager.zoomIn();

        return;
      }

      if (
        isCtrlOrCmd &&
        (event.key === '-' || event.key === '_')
      ) {
        event.preventDefault();

        canvasManager.zoomOut();

        return;
      }

      /*
       * Photoshop-style Background shortcut: Ctrl/Cmd + Alt + G
       * Selected Image -> Set image as canvas background
       * Canvas / Background -> Detach background into editable, movable layer
       */
      if (
        isCtrlOrCmd &&
        event.altKey &&
        event.key.toLowerCase() === 'g'
      ) {
        event.preventDefault();
        const activeObj = canvas.getActiveObject();
        if (activeObj && canvasManager.isImageObject(activeObj)) {
          void canvasManager.setImageAsBackground(activeObj);
        } else if (canvas.backgroundImage) {
          canvasManager.convertBackgroundToLayer();
        }
        return;
      }

      /*
       * Group: Ctrl/Cmd + G
       */
      if (
        isCtrlOrCmd &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'g'
      ) {
        event.preventDefault();
        canvasManager.groupSelected();
        return;
      }

      /*
       * Ungroup: Ctrl/Cmd + Shift + G
       */
      if (
        isCtrlOrCmd &&
        event.shiftKey &&
        event.key.toLowerCase() === 'g'
      ) {
        event.preventDefault();
        canvasManager.ungroupSelected();
        return;
      }

      /*
       * Select all: Ctrl/Cmd + A
       */
      if (
        isCtrlOrCmd &&
        event.key.toLowerCase() === 'a'
      ) {
        event.preventDefault();
        canvasManager.selectAll();
        return;
      }

      /*
       * Duplicate: Ctrl/Cmd + D
       */
      if (
        isCtrlOrCmd &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'd'
      ) {
        event.preventDefault();
        canvasManager.duplicateSelected();
        return;
      }

      /*
       * Delete selected object.
       */
      if (
        activeObject &&
        (event.key === 'Delete' || event.key === 'Backspace')
      ) {
        event.preventDefault();
        canvasManager.deleteSelected();
        return;
      }

      const isArrowKey =
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight' ||
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown';

      if (!activeObject || !isArrowKey) return;

      if ((activeObject as any).get?.('isLocked') === true || (activeObject as any).isLocked === true) {
        return;
      }

      event.preventDefault();

      const step = event.shiftKey ? 10 : 1;
      const currentLeft = activeObject.left ?? 0;
      const currentTop = activeObject.top ?? 0;

      if (event.key === 'ArrowLeft') {
        activeObject.set('left', currentLeft - step);
      } else if (event.key === 'ArrowRight') {
        activeObject.set('left', currentLeft + step);
      } else if (event.key === 'ArrowUp') {
        activeObject.set('top', currentTop - step);
      } else if (event.key === 'ArrowDown') {
        activeObject.set('top', currentTop + step);
      }

      activeObject.setCoords();
      if (typeof (activeObject as any).getObjects === 'function') {
        (activeObject as any).getObjects().forEach((o: any) => o.setCoords?.());
      }
      canvas.requestRenderAll();

      movedViaKeys = true;

      if (keyDebounceTimer) {
        clearTimeout(keyDebounceTimer);
      }

      keyDebounceTimer = setTimeout(() => {
        if (!movedViaKeys) return;

        movedViaKeys = false;

        (canvas as any).fire('object:modified', { target: activeObject });
        canvasManager.notifySelection();
        canvasManager.notifyChange();
        canvasManager.saveHistoryState();
      }, 250);
    };

    const stopTemporaryPan = () => {
      isSpacePressedRef.current = false;
      isViewportPanningRef.current = false;
      setIsSpacePressed(false);
      setIsViewportPanning(false);
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      const canvas = canvasManager.getCanvas();
      if (event.key === 'Alt' && canvas) {
        const activeObj = canvas.getActiveObject();
        if (activeObj) {
          canvas.setCursor('move');
        } else {
          canvas.setCursor('default');
        }
      }
      if (event.code !== 'Space') return;
      event.preventDefault();
      stopTemporaryPan();
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', stopTemporaryPan);

    return () => {
      if (keyDebounceTimer) {
        clearTimeout(keyDebounceTimer);
      }

      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', stopTemporaryPan);
    };
  }, [canvasManager]);

  /*
   * Save a Freepik image in Laravel storage.
   */
  const storeFreepikImage = useCallback(
    async (freepikId: string): Promise<string> => {
      const token = getAuthToken();

      const productIdFromUrl =
        typeof window !== 'undefined'
          ? new URLSearchParams(window.location.search).get(
            'productId'
          )
          : null;

      const activeProductId =
        productId || productIdFromUrl;

      const headers: Record<string, string> = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      };

      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }

      const body: Record<string, unknown> = {};

      if (
        activeProductId &&
        activeProductId !== 'default'
      ) {
        body.product_id = activeProductId;
      }

      const response = await fetch(
        `${API_URL}/freepik/resources/${encodeURIComponent(
          freepikId
        )}/use`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }
      );

      const result = await response
        .json()
        .catch(() => null);

      if (!response.ok) {
        throw new Error(
          result?.message ??
          'Could not store the Freepik image.'
        );
      }

      const responseData =
        result?.data?.data ?? result?.data;

      const storedImageUrl =
        responseData?.url ??
        responseData?.image_url ??
        responseData?.public_url ??
        responseData?.storage_url ??
        responseData?.local_url ??
        responseData?.asset?.url;

      if (
        typeof storedImageUrl !== 'string' ||
        !storedImageUrl.trim()
      ) {
        console.error(
          'Unexpected Freepik use response:',
          result
        );

        throw new Error(
          'Laravel did not return the stored Freepik image URL.'
        );
      }

      return makeAbsoluteStorageUrl(storedImageUrl);
    },
    [productId]
  );

  const handleDragOver = (
    event: DragEvent<HTMLDivElement>
  ) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';

    if (canvasManager) {
      const fabricCanvas = canvasManager.getCanvas();
      if (fabricCanvas) {
        const canvasWithPointerMethods = fabricCanvas as typeof fabricCanvas & {
          getScenePoint?: (event: Event) => { x: number; y: number };
          getPointer?: (event: Event) => { x: number; y: number };
        };
        const pointer =
          typeof canvasWithPointerMethods.getScenePoint === 'function'
            ? canvasWithPointerMethods.getScenePoint(event.nativeEvent)
            : canvasWithPointerMethods.getPointer?.(event.nativeEvent);

        if (pointer) {
          canvasManager.handleExternalDragHover(pointer);
        }
      }
    }
  };

  const handleDragLeave = (_event: DragEvent<HTMLDivElement>) => {
    if (canvasManager) {
      canvasManager.clearHoverFitHighlight();
    }
  };

  const handleDrop = async (
    event: DragEvent<HTMLDivElement>
  ) => {
    event.preventDefault();
    setDropError(null);

    if (!canvasManager) return;
    canvasManager.clearHoverFitHighlight();

    try {
      const freepikId =
        event.dataTransfer.getData(
          'application/x-freepik-id'
        );

      const fallbackFreepikUrl =
        event.dataTransfer.getData(
          'application/x-freepik-url'
        );

      let imageUrl =
        event.dataTransfer.getData('text/plain');

      /*
       * Copy Freepik asset into Laravel storage.
       */
      if (freepikId) {
        try {
          imageUrl = await storeFreepikImage(freepikId);
        } catch (storeError) {
          console.warn(
            'Could not store Freepik image. Using fallback URL:',
            storeError
          );

          if (fallbackFreepikUrl) {
            imageUrl = fallbackFreepikUrl;
          }
        }
      }

      /*
       * Support local image file drops.
       */
      if (
        !imageUrl &&
        event.dataTransfer.files?.length > 0
      ) {
        const file = event.dataTransfer.files[0];

        if (file.type.startsWith('image/')) {
          imageUrl = await new Promise<string>(
            (resolve, reject) => {
              const reader = new FileReader();

              reader.onload = () => {
                resolve(String(reader.result));
              };

              reader.onerror = () => {
                reject(
                  new Error(
                    'Could not read the selected image.'
                  )
                );
              };

              reader.readAsDataURL(file);
            }
          );
        }
      }

      const isSupportedImageUrl =
        imageUrl.startsWith('http://') ||
        imageUrl.startsWith('https://') ||
        imageUrl.startsWith('data:image/');

      if (!imageUrl || !isSupportedImageUrl) {
        throw new Error(
          'The dropped item is not a supported image.'
        );
      }

      const fabricCanvas = canvasManager.getCanvas();

      if (!fabricCanvas) {
        throw new Error('Canvas is not ready.');
      }

      const canvasWithPointerMethods =
        fabricCanvas as typeof fabricCanvas & {
          getScenePoint?: (
            event: Event
          ) => { x: number; y: number };

          getPointer?: (
            event: Event
          ) => { x: number; y: number };
        };

      const pointer =
        typeof canvasWithPointerMethods.getScenePoint ===
          'function'
          ? canvasWithPointerMethods.getScenePoint(
            event.nativeEvent
          )
          : canvasWithPointerMethods.getPointer?.(
            event.nativeEvent
          );

      let elementJson: any = null;
      try {
        const rawJson = event.dataTransfer.getData('application/x-element-json');
        if (rawJson) {
          elementJson = JSON.parse(rawJson);
        }
      } catch {
        // ignore
      }

      if (pointer) {
        const targetFrame =
          canvasManager.getFrameUnderPoint(pointer);

        if (
          targetFrame &&
          (!elementJson ||
            elementJson.asset_type === 'photo' ||
            (!elementJson.is_vector &&
              elementJson.asset_type !== 'frame' &&
              elementJson.asset_type !== 'shape'))
        ) {
          await canvasManager.slotImageIntoFrame(
            targetFrame,
            imageUrl,
            {
              originalSrc: imageUrl,
              photoFit: 'cover',
            }
          );

          return;
        }
      }

      // 1. Dropped Canva Frame
      if (
        elementJson &&
        (elementJson.asset_type === 'frame' ||
          elementJson.adminAsset?.asset_type === 'frame')
      ) {
        const adminAsset = elementJson.adminAsset;
        const rawUrl =
          adminAsset?.file_url ||
          adminAsset?.asset_url ||
          elementJson.url ||
          imageUrl;
        const maskUrl =
          adminAsset?.metadata?.maskUrl ||
          adminAsset?.metadata?.frame?.maskUrl ||
          null;
        const photoFit =
          adminAsset?.metadata?.frame?.photoFit ||
          adminAsset?.metadata?.photoFit ||
          'cover';
        const shape =
          adminAsset?.metadata?.shape ||
          adminAsset?.metadata?.frame?.shape ||
          'rounded-rect';

        if (rawUrl) {
          await canvasManager.addFrameAsset(rawUrl, {
            assetId: elementJson.providerAssetId,
            name: elementJson.title,
            provider: elementJson.provider || 'admin',
            maskUrl: maskUrl || undefined,
            photoFit: photoFit as any,
            shape,
            left: pointer?.x,
            top: pointer?.y,
          } as any);
        } else {
          canvasManager.addFrame(shape as any);
        }
        return;
      }

      // 2. Dropped Vector / SVG / Shape
      const isSvgUrl =
        Boolean(elementJson?.is_vector) ||
        elementJson?.format === 'svg' ||
        imageUrl.toLowerCase().split('?')[0].endsWith('.svg');

      if (isSvgUrl) {
        if (
          elementJson?.asset_type === 'shape' ||
          elementJson?.adminAsset?.asset_type === 'shape'
        ) {
          const adminAsset = elementJson.adminAsset;
          const settings = {
            ...(typeof adminAsset?.fabric_json === 'object' ? adminAsset.fabric_json : {}),
            ...(typeof adminAsset?.metadata === 'object' ? adminAsset.metadata : {}),
            ...(typeof adminAsset?.metadata?.shape === 'object' ? adminAsset.metadata.shape : {}),
          };

          const added = await canvasManager.addCustomPhotoShape(imageUrl, {
            assetId: elementJson.providerAssetId || elementJson.id,
            provider: elementJson.provider || 'admin',
            name: elementJson.title || 'Shape',
            originalSrc: imageUrl,
            photoFit: settings.photoFit === 'contain' ? 'contain' : 'cover',
            fill: typeof settings.fill === 'string' ? settings.fill : '#111111',
            recolourable: settings.recolourable !== false,
            allowPhotoDrop: settings.allowPhotoDrop !== false,
            left: pointer?.x,
            top: pointer?.y,
          });

          if (added) {
            if (typeof (fabricCanvas as any).bringObjectToFront === 'function') {
              (fabricCanvas as any).bringObjectToFront(added);
            } else if (typeof (added as any).bringToFront === 'function') {
              (added as any).bringToFront();
            }
            return;
          }
        }

        await canvasManager.addSvgFromUrl(imageUrl, {
          name: elementJson?.title || 'Vector Shape',
          left: pointer?.x,
          top: pointer?.y,
        });
        return;
      }

      // Check if dropped directly over an existing Frame
      if (pointer) {
        const targetFrame = canvasManager.getFrameUnderPoint(pointer);
        if (targetFrame) {
          const slotted = await canvasManager.slotImageIntoFrame(targetFrame, imageUrl, {
            name: elementJson?.title,
            provider: elementJson?.provider,
            providerAssetId: elementJson?.providerAssetId,
            sourceType: elementJson?.asset_type,
            originalSrc: imageUrl,
          });
          if (slotted) {
            return;
          }
        }
      }

      await canvasManager.addImageFromUrl(
        imageUrl,
        {
          name: elementJson?.title,
          provider: elementJson?.provider,
          providerAssetId: elementJson?.providerAssetId,
          sourceType: elementJson?.asset_type,
          originalSrc: imageUrl,
        } as any,
        {
          left: pointer?.x,
          top: pointer?.y,
          skipFrameSlotting: true,
          fitToArtworkInsetMm: 12,
        }
      );

      const addedObject =
        fabricCanvas.getActiveObject() as
        | (ReturnType<
          typeof fabricCanvas.getActiveObject
        > & {
          provider?: string;
          providerAssetId?: string;
          sourceType?: string;
          originalSrc?: string;
          excludeFromExport?: boolean;
        })
        | null;

      if (addedObject) {
        /*
         * Every newly added image must remain selectable.
         */
        addedObject.set({
          selectable: true,
          evented: true,
          hasControls: true,
          hasBorders: true,
        });

        /*
         * Preserve Freepik metadata in Fabric JSON.
         */
        if (freepikId) {
          addedObject.set({
            provider: 'freepik',
            providerAssetId: freepikId,
            sourceType: 'freepik',
            originalSrc: imageUrl,
            excludeFromExport: false,
          });
        }

        addedObject.setCoords();
        fabricCanvas.setActiveObject(addedObject);
        fabricCanvas.requestRenderAll();
      }
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'Could not add the image.';

      console.error('Image drop failed:', error);
      setDropError(message);
    }
  };

  return (
    <div
      ref={containerRef}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onMouseMove={(event) => {
        if (!isEraserActive) return;

        setMousePos({
          x: event.clientX,
          y: event.clientY,
          visible: true,
        });
      }}
      onMouseEnter={(event) => {
        if (!isEraserActive) return;

        setMousePos({
          x: event.clientX,
          y: event.clientY,
          visible: true,
        });
      }}
      onMouseLeave={() => {
        setMousePos((previous) => ({
          ...previous,
          visible: false,
        }));
      }}
      className="relative h-full w-full min-h-0 min-w-0 flex-1 select-none overflow-hidden bg-[#f0f2f5]"
    >
      {dropError && (
        <div className="absolute right-4 top-4 z-[80] max-w-sm rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-medium text-red-700 shadow-lg">
          {dropError}
        </div>
      )}

      <ContextualToolbar
        selected={selected}
        canvasManager={canvasManager ?? null}
        zoom={zoom}
        onSelectSidebarTab={onSelectSidebarTab}
        activeSidebarTab={activeSidebarTab}
        backgroundSelected={backgroundSelected}
      />

      {isEraserActive && mousePos.visible && (
        <div
          className="pointer-events-none fixed z-50 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-blue-600 bg-blue-500/15 shadow-xs"
          style={{
            left: mousePos.x,
            top: mousePos.y,
            width: `${Math.max(
              eraserSize * zoom,
              8
            )}px`,
            height: `${Math.max(
              eraserSize * zoom,
              8
            )}px`,
          }}
        />
      )}

      <div
        ref={scrollViewportRef}
        className={`absolute inset-0 overflow-auto overscroll-contain ${isViewportPanning
          ? 'cursor-grabbing'
          : isSpacePressed
            ? 'cursor-grab'
            : ''
          }`}
        onScroll={() => {
          if (scrollUpdateFrameRef.current !== null) return;

          scrollUpdateFrameRef.current = requestAnimationFrame(() => {
            scrollUpdateFrameRef.current = null;
            canvasManagerRef.current?.getCanvas()?.calcOffset();
          });
        }}
        onWheel={(event) => {
          if (event.ctrlKey || event.metaKey) {
            // Handled with passive: false in native wheel listener
            event.preventDefault();
            return;
          }

          /* Shift + wheel scrolls horizontally, like Canva. */
          if (
            event.shiftKey &&
            Math.abs(event.deltaX) < Math.abs(event.deltaY)
          ) {
            event.preventDefault();
            event.currentTarget.scrollLeft += event.deltaY;
          }
        }}
        onPointerDownCapture={(event) => {
          const shouldPan =
            (isSpacePressedRef.current && event.button === 0) ||
            event.button === 1;

          if (!shouldPan) {
            if (event.button === 0 && !paperRef.current?.contains(event.target as Node)) {
              setBackgroundSelected(false);
              const canvas = canvasManager?.getCanvas();
              canvas?.discardActiveObject();
              canvas?.requestRenderAll();
            }
            return;
          }

          event.preventDefault();
          event.stopPropagation();

          isViewportPanningRef.current = true;
          setIsViewportPanning(true);
          panStartRef.current = {
            pointerX: event.clientX,
            pointerY: event.clientY,
            scrollLeft: event.currentTarget.scrollLeft,
            scrollTop: event.currentTarget.scrollTop,
          };

          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMoveCapture={(event) => {
          if (!isViewportPanningRef.current) return;

          event.preventDefault();
          event.stopPropagation();

          const start = panStartRef.current;
          event.currentTarget.scrollLeft =
            start.scrollLeft - (event.clientX - start.pointerX);
          event.currentTarget.scrollTop =
            start.scrollTop - (event.clientY - start.pointerY);
        }}
        onPointerUpCapture={(event) => {
          if (!isViewportPanningRef.current) return;

          event.preventDefault();
          event.stopPropagation();
          isViewportPanningRef.current = false;
          setIsViewportPanning(false);

          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onPointerCancelCapture={(event) => {
          isViewportPanningRef.current = false;
          setIsViewportPanning(false);

          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
      >
        <div className="flex min-h-full w-max min-w-full items-start justify-center px-4 pb-4 pt-4">
          <div className="relative my-auto shrink-0">
            <div
              ref={paperRef}
              style={{
                cursor: isViewportPanning
                  ? 'grabbing'
                  : isSpacePressed
                    ? 'cursor-grab'
                    : BLACK_ARTWORK_CURSOR,
                padding: '15px',
              }}
              onPointerDown={(e) => {
                if (e.target === paperRef.current) {
                  setBackgroundSelected(false);
                  canvasManager?.getCanvas()?.discardActiveObject();
                  canvasManager?.getCanvas()?.requestRenderAll();
                }
              }}
              className={`relative shrink-0 rounded-sm bg-white shadow-2xl ring-1 ${backgroundSelected ? "ring-violet-500" : "ring-black/15"}`}
            >
              {/* Inner container keeps React overlays aligned to canvasHostRef coordinates */}
              <div className="relative">
                {/* Fabric owns only this container */}
                <div
                  ref={canvasHostRef}
                  className="relative z-0"
                />

                {/* React overlays remain outside the Fabric container */}
                {selected && (
                  <ElementActionBar
                    selected={selected}
                    canvasManager={canvasManager ?? null}
                    zoom={zoom}
                    boundsRef={scrollViewportRef}
                  />
                )}

                <div className="pointer-events-none">
                  <RotationBadge
                    canvasManager={canvasManager ?? null}
                    selected={selected}
                    zoom={zoom}
                  />
                </div>

                <div className="pointer-events-none">
                  <ResizeBadge
                    canvasManager={canvasManager ?? null}
                    selected={selected}
                    zoom={zoom}
                    dimensions={dimensions}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Canva-style rulers stay fixed to the workspace edges. Their zero
          point follows the artwork while the user zooms, pans or scrolls. */}
      {showRulers && dimensions && (
        <Ruler
          zoom={zoom}
          dimensions={dimensions}
          canvasManager={canvasManager ?? null}
          paperRef={rulerCanvasRef}
          containerRef={containerRef}
          viewportRef={scrollViewportRef}
          selected={selected}
          onUpdateDocumentSettings={onUpdateDocumentSettings}
        />
      )}
    </div>
  );
}

export default DesignerCanvas;
