import {
  Circle,
  Group,
  IText,
  Rect,
  StaticCanvas,
  Textbox,
} from 'fabric';
import { DocumentSettings } from '@/types/designer';
import { calculateCanvasDimensions } from '@/components/designer/utils/dimensions';
import {
  buildResizedDocumentSettings,
  resizeFabricCanvasObjects,
  transformCanvasJsonWithResize,
} from '@/components/designer/utils/resizeEngine';
import { CanvasManager, CUSTOM_CANVAS_PROPERTIES } from '@/components/designer/canvas/CanvasManager';

const A3_DOC: DocumentSettings = {
  name: 'Poster Printing',
  width: 297,
  height: 420,
  unit: 'mm',
  dpi: 300,
  bleed: 3,
  safeArea: 5,
  margin: 5,
  orientation: 'portrait',
  backgroundColor: '#ffffff',
  showGuides: true,
};

function makeStaticCanvas(doc: DocumentSettings): {
  canvas: StaticCanvas;
  dims: ReturnType<typeof calculateCanvasDimensions>;
} {
  const dims = calculateCanvasDimensions(doc);
  const canvas = new StaticCanvas(undefined, {
    width: dims.totalWidthPx,
    height: dims.totalHeightPx,
    enableRetinaScaling: false,
    renderOnAddRemove: false,
  });
  return { canvas, dims };
}

describe('Canva-Style Smart Resize & Auto Scaling Engine', () => {
  test('1. A3 to A4 proportional Normal Resize scales positions, dimensions, fonts, and preserves 3mm bleed', () => {
    const { canvas, dims: oldDims } = makeStaticCanvas(A3_DOC);
    const { documentSettings: a4Doc, dimensions: a4Dims } = buildResizedDocumentSettings(A3_DOC, {
      name: 'A4',
      widthMm: 210,
      heightMm: 297,
    });

    const title = new Textbox('SUMMER SALE', {
      left: oldDims.bleedPx + 400,
      top: oldDims.bleedPx + 300,
      width: 1400,
      fontSize: 120,
      id: 'title-1',
    } as any);
    const box = new Rect({
      left: oldDims.bleedPx + 500,
      top: oldDims.bleedPx + 900,
      width: 600,
      height: 400,
      fill: '#2563eb',
      id: 'box-1',
    } as any);
    const guide = new Rect({
      left: oldDims.bleedPx,
      top: oldDims.bleedPx,
      width: oldDims.widthPx,
      height: oldDims.heightPx,
      isGuide: true,
      id: 'guide-1',
    } as any);

    canvas.add(title, box, guide);

    const oldGuideW = guide.width;
    const analysis = resizeFabricCanvasObjects(canvas, oldDims, a4Dims, 'normal');

    const ratio = a4Dims.widthPx / oldDims.widthPx;
    expect(ratio).toBeCloseTo(210 / 297, 2);
    expect(a4Doc.bleed).toBe(3);
    expect(a4Doc.safeArea).toBe(5);
    expect(a4Dims.bleedPx).toBe(oldDims.bleedPx);

    // Font size scaled proportionally
    expect(title.fontSize).toBeCloseTo(120 * ratio, 0);
    // Rect scaled proportionally
    expect((box.width || 0) * (box.scaleX || 1)).toBeCloseTo(600 * ratio, 1);
    expect((box.height || 0) * (box.scaleY || 1)).toBeCloseTo(400 * ratio, 1);
    // Guide objects must NEVER be scaled as ordinary design objects
    expect(guide.width).toBe(oldGuideW);
    expect(guide.scaleX).toBe(1);
    expect(analysis.totalObjects).toBe(2);

    canvas.dispose();
  });

  test('2. A4 to A3 Normal Resize scales upward without losing coordinates', () => {
    const a4Doc: DocumentSettings = { ...A3_DOC, width: 210, height: 297 };
    const { canvas, dims: oldDims } = makeStaticCanvas(a4Doc);
    const { dimensions: a3Dims } = buildResizedDocumentSettings(a4Doc, {
      name: 'A3',
      widthMm: 297,
      heightMm: 420,
    });

    const label = new IText('GRAND OPENING', {
      left: oldDims.bleedPx + 200,
      top: oldDims.bleedPx + 200,
      fontSize: 60,
      id: 'it-1',
    } as any);
    canvas.add(label);

    resizeFabricCanvasObjects(canvas, oldDims, a3Dims, 'normal');
    const ratio = a3Dims.widthPx / oldDims.widthPx;
    expect(label.fontSize).toBeCloseTo(60 * ratio, 0);

    canvas.dispose();
  });

  test('3. A3 to A5 Smart Resize clamps foreground elements inside safe area and scales text', () => {
    const { canvas, dims: oldDims } = makeStaticCanvas(A3_DOC);
    const { dimensions: a5Dims } = buildResizedDocumentSettings(A3_DOC, {
      name: 'A5',
      widthMm: 148,
      heightMm: 210,
    });

    const title = new Textbox('DESIGN STUDIO POSTER', {
      left: oldDims.bleedPx + oldDims.safeZonePx + 100,
      top: oldDims.bleedPx + oldDims.safeZonePx + 100,
      width: 2600,
      fontSize: 160,
      id: 'title-a5',
    } as any);
    canvas.add(title);

    resizeFabricCanvasObjects(canvas, oldDims, a5Dims, 'smart');
    title.setCoords();
    const bounds = title.getBoundingRect();

    const safeMinX = a5Dims.bleedPx + a5Dims.safeZonePx;
    const safeMaxX = a5Dims.bleedPx + a5Dims.widthPx - a5Dims.safeZonePx;
    const safeMinY = a5Dims.bleedPx + a5Dims.safeZonePx;
    const safeMaxY = a5Dims.bleedPx + a5Dims.heightPx - a5Dims.safeZonePx;

    expect(bounds.left).toBeGreaterThanOrEqual(safeMinX - 3);
    expect(bounds.left + bounds.width).toBeLessThanOrEqual(safeMaxX + 3);
    expect(bounds.top).toBeGreaterThanOrEqual(safeMinY - 3);
    expect(bounds.top + bounds.height).toBeLessThanOrEqual(safeMaxY + 3);
    expect(title.fontSize).toBeLessThan(160);

    canvas.dispose();
  });

  test('4 & 5. Portrait <-> Landscape Smart Resize keeps circles un-stretched, expands full-bleed background, and preserves rotated & grouped objects', () => {
    const { canvas, dims: portraitDims } = makeStaticCanvas(A3_DOC);
    const { dimensions: landscapeDims, documentSettings: landscapeDoc } = buildResizedDocumentSettings(
      A3_DOC,
      { name: 'A3 Landscape', widthMm: 420, heightMm: 297 }
    );
    expect(landscapeDoc.orientation).toBe('landscape');

    // Full-bleed background rectangle
    const bgRect = new Rect({
      left: 0,
      top: 0,
      width: portraitDims.totalWidthPx,
      height: portraitDims.totalHeightPx,
      fill: '#0f172a',
      id: 'full-bg',
    } as any);

    // Rotated badge
    const rotatedBadge = new Rect({
      left: portraitDims.bleedPx + 300,
      top: portraitDims.bleedPx + 400,
      width: 400,
      height: 200,
      angle: 27,
      fill: '#f59e0b',
      id: 'rot-badge',
    } as any);

    // Group of shape + text
    const circle = new Circle({ radius: 150, fill: '#10b981', left: 0, top: 0 });
    const groupText = new Textbox('VIP', { left: 60, top: 100, width: 180, fontSize: 64 });
    const badgeGroup = new Group([circle, groupText], {
      left: portraitDims.bleedPx + 1500,
      top: portraitDims.bleedPx + 800,
      id: 'vip-group',
    } as any);

    canvas.add(bgRect, rotatedBadge, badgeGroup);

    resizeFabricCanvasObjects(canvas, portraitDims, landscapeDims, 'smart');

    // Full-bleed background expands to cover entire new landscape bleed canvas
    bgRect.setCoords();
    const bgBounds = bgRect.getBoundingRect();
    expect(bgBounds.width).toBeCloseTo(landscapeDims.totalWidthPx, 0);
    expect(bgBounds.height).toBeCloseTo(landscapeDims.totalHeightPx, 0);

    // Rotation is preserved identically
    expect(rotatedBadge.angle).toBe(27);

    // Group preserves internal alignment and uniform aspect scaling
    expect(badgeGroup.scaleX).toBeCloseTo(badgeGroup.scaleY, 3);
    expect(badgeGroup.getObjects()).toHaveLength(2);

    canvas.dispose();
  });

  test('6. Smart Resize separates non-overlapping stacked text blocks that collide after compression', () => {
    const tallDoc: DocumentSettings = { ...A3_DOC, width: 200, height: 400 };
    const { canvas, dims: oldDims } = makeStaticCanvas(tallDoc);
    const { dimensions: wideDims } = buildResizedDocumentSettings(tallDoc, {
      name: 'Wide',
      widthMm: 400,
      heightMm: 140,
    });

    const heading = new Textbox('ANNUAL DESIGN CONFERENCE', {
      left: oldDims.bleedPx + 200,
      top: oldDims.bleedPx + 1400,
      width: 1800,
      fontSize: 150,
      id: 'heading',
    } as any);
    const subheading = new Textbox('Melbourne Convention Centre', {
      left: oldDims.bleedPx + 200,
      top: oldDims.bleedPx + 1750,
      width: 1800,
      fontSize: 90,
      id: 'subheading',
    } as any);

    canvas.add(heading, subheading);
    const analysis = resizeFabricCanvasObjects(canvas, oldDims, wideDims, 'smart');

    heading.setCoords();
    subheading.setCoords();
    const b1 = heading.getBoundingRect();
    const b2 = subheading.getBoundingRect();

    // Either cleanly separated OR surfaced a transparent overlap warning without deleting any object
    expect(canvas.getObjects()).toHaveLength(2);
    const stillOverlaps = b1.top + b1.height > b2.top + 2;
    if (stillOverlaps) {
      expect(analysis.warnings.some((w) => w.code === 'overlap' || w.code === 'safe-area')).toBe(true);
    } else {
      expect(b1.top + b1.height).toBeLessThanOrEqual(b2.top + 1);
    }

    canvas.dispose();
  });

  test('7. Multi-page (Front & Back) JSON resize transforms inactive page cleanly without touching live canvas', async () => {
    const { canvas, dims: a3Dims } = makeStaticCanvas(A3_DOC);
    const backText = new Textbox('BACK PAGE DETAILS', {
      left: a3Dims.bleedPx + 400,
      top: a3Dims.bleedPx + 600,
      width: 1600,
      fontSize: 100,
      id: 'back-text',
    } as any);
    canvas.add(backText);
    const backJson = canvas.toObject(['id', 'name']);
    canvas.dispose();

    const { dimensions: a4Dims } = buildResizedDocumentSettings(A3_DOC, {
      name: 'A4',
      widthMm: 210,
      heightMm: 297,
    });

    const result = await transformCanvasJsonWithResize(
      backJson,
      a3Dims,
      a4Dims,
      'normal',
      ['id', 'name']
    );

    expect(result.canvasJson.width).toBe(a4Dims.totalWidthPx);
    expect(result.canvasJson.height).toBe(a4Dims.totalHeightPx);
    expect(result.canvasJson.objects).toHaveLength(1);
    expect(result.canvasJson.objects[0].fontSize).toBeCloseTo(100 * (210 / 297), 0);
  });

  test('8. Folding layout spans recalculate proportionally while preserving fold bleed and margin settings', () => {
    const foldedDoc: DocumentSettings = {
      ...A3_DOC,
      width: 300,
      height: 210,
      printLayout: {
        width: 300,
        height: 210,
        orientation: 'landscape',
        outerBleed: { top: 3, right: 3, bottom: 3, left: 3 },
        safeMargin: { top: 4, right: 4, bottom: 4, left: 4 },
        folding: {
          enabled: true,
          type: 'tri-fold',
          panelOrientation: 'vertical',
          panelCount: 3,
          panels: [
            { id: 'p1', index: 0, label: 'Panel 1', width: 100 },
            { id: 'p2', index: 1, label: 'Panel 2', width: 100 },
            { id: 'p3', index: 2, label: 'Logo Panel', width: 100 },
          ],
          folds: [
            {
              id: 'f1',
              index: 0,
              position: 100,
              margin: { top: 3, right: 3, bottom: 3, left: 3 },
              bleed: { top: 2, right: 2, bottom: 2, left: 2 },
            },
            {
              id: 'f2',
              index: 1,
              position: 200,
              margin: { top: 3, right: 3, bottom: 3, left: 3 },
              bleed: { top: 2, right: 2, bottom: 2, left: 2 },
            },
          ],
          sameMarginForAllFolds: true,
          sameBleedForAllFolds: true,
        },
      },
    };

    const { documentSettings: resizedDoc } = buildResizedDocumentSettings(foldedDoc, {
      name: 'Wide Fold',
      widthMm: 600,
      heightMm: 210,
    });

    expect(resizedDoc.printLayout?.width).toBe(600);
    expect(resizedDoc.printLayout?.folding?.panels[0].width).toBe(200);
    expect(resizedDoc.printLayout?.folding?.folds[0].position).toBe(200);
    expect(resizedDoc.printLayout?.folding?.folds[1].position).toBe(400);
    // Physical fold bleed and fold margin tolerances are preserved
    expect(resizedDoc.printLayout?.folding?.folds[0].margin.left).toBe(3);
    expect(resizedDoc.printLayout?.folding?.folds[0].bleed.left).toBe(2);
  });

  test('9. CanvasManager applyCanvasResize creates atomic Undo and Redo restoring dimensions, guides, and Front/Back pages', async () => {
    const a3Dims = calculateCanvasDimensions(A3_DOC);
    const manager = new CanvasManager(a3Dims, {
      showBleed: true,
      showSafeZone: true,
      showTrim: true,
    });
    const canvasEl = document.createElement('canvas');
    manager.initialize(canvasEl, 1200, 900);

    const canvas = manager.getCanvas()!;
    const posterHeading = new Textbox('POSTER EVENT', {
      left: a3Dims.bleedPx + 300,
      top: a3Dims.bleedPx + 300,
      width: 1200,
      fontSize: 120,
      id: 'poster-h1',
    } as any);
    canvas.add(posterHeading);
    manager.saveHistoryState();

    const { documentSettings: a4Doc, dimensions: a4Dims } = buildResizedDocumentSettings(A3_DOC, {
      name: 'A4',
      widthMm: 210,
      heightMm: 297,
    });

    const restoredSnapshots: any[] = [];
    manager.onDocumentHistoryRestore((snap) => {
      restoredSnapshots.push(snap);
    });

    const preFrontJson = manager.getSerializableJson();
    const backPageA3 = { version: '6.0.0', objects: [{ type: 'textbox', text: 'BACK', fontSize: 60 }] };
    const beforePages = [
      { id: 'front', thumbnail: null, canvasJson: preFrontJson },
      { id: 'back', thumbnail: null, canvasJson: backPageA3 },
    ];

    await manager.applyCanvasResize({
      newDimensions: a4Dims,
      mode: 'smart',
      beforeSnapshot: {
        documentSettings: A3_DOC,
        dimensions: a3Dims,
        pages: beforePages,
        activePageIndex: 0,
        sideNames: ['Front', 'Back'],
        printSides: 'both',
      },
      buildAfterSnapshot: (activeJson) => ({
        documentSettings: a4Doc,
        dimensions: a4Dims,
        pages: [
          { id: 'front', thumbnail: null, canvasJson: activeJson },
          { id: 'back', thumbnail: null, canvasJson: { version: '6.0.0', objects: [{ type: 'textbox', text: 'BACK', fontSize: 42 }] } },
        ],
        activePageIndex: 0,
        sideNames: ['Front', 'Back'],
        printSides: 'both',
      }),
    });

    expect(manager.getDimensions().widthMm).toBe(210);
    expect(manager.getDimensions().heightMm).toBe(297);
    expect(manager.canUndo()).toBe(true);
    const resizedText = manager.getCanvas()!.getObjects().find((o: any) => o.id === 'poster-h1') as Textbox;
    expect(resizedText.fontSize).toBeLessThan(120);

    // Undo restores A3 dimensions, A3 front object fontSize, and A3 back page snapshot
    await manager.undo();
    expect(manager.getDimensions().widthMm).toBe(297);
    expect(manager.getDimensions().heightMm).toBe(420);
    expect(restoredSnapshots).toHaveLength(1);
    expect(restoredSnapshots[0].pages[1].canvasJson.objects[0].fontSize).toBe(60);
    const undoneText = manager.getCanvas()!.getObjects().find((o: any) => o.id === 'poster-h1') as Textbox;
    expect(undoneText.fontSize).toBe(120);

    // Redo restores A4 dimensions, resized front object, and A4 back page snapshot
    await manager.redo();
    expect(manager.getDimensions().widthMm).toBe(210);
    expect(manager.getDimensions().heightMm).toBe(297);
    expect(restoredSnapshots).toHaveLength(2);
    expect(restoredSnapshots[1].pages[1].canvasJson.objects[0].fontSize).toBe(42);
    const redoneText = manager.getCanvas()!.getObjects().find((o: any) => o.id === 'poster-h1') as Textbox;
    expect(redoneText.fontSize).toBeLessThan(120);

    manager.dispose();
  });
});
