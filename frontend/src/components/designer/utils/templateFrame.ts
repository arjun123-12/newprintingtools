import type { DocumentSettings, CanvasDimensions } from '@/types/designer';
import type { PageData } from '../controls/PageManagerTray';
import { calculateCanvasDimensions } from './dimensions';
import { buildResizedDocumentSettings, transformCanvasJsonWithResize, type ResizeTargetSpec } from './resizeEngine';

export interface TemplateFramePicker {
  selected: ResizeTargetSpec | null;
  current: ResizeTargetSpec;
  onChange: (frame: ResizeTargetSpec | null) => void;
}

export function currentFrame(dims: CanvasDimensions, name?: string): ResizeTargetSpec {
  return {
    name: name || 'Current canvas',
    widthMm: dims.widthMm, heightMm: dims.heightMm, dpi: dims.dpi,
    bleedMm: dims.bleedMm, safeAreaMm: dims.safeZoneMm, marginMm: dims.marginMm,
  };
}

// Always start from the incoming template, never from a previously scaled page.
export async function fitTemplatePages(
  pages: PageData[],
  source: DocumentSettings,
  frame: ResizeTargetSpec,
  prepare: (json: PageData['canvasJson']) => Promise<PageData['canvasJson']>,
  properties: string[],
) {
  const before = calculateCanvasDimensions(source);
  const { documentSettings, dimensions } = buildResizedDocumentSettings(source, frame);
  const fitted: PageData[] = [];
  const unchanged = before.widthPx === dimensions.widthPx && before.heightPx === dimensions.heightPx &&
    before.bleedPx === dimensions.bleedPx;
  if (unchanged) return { pages, documentSettings };

  // Render sequentially so only one large print canvas is allocated at a time.
  for (const page of pages) {
    const json = await prepare(page.canvasJson);
    const result = await transformCanvasJsonWithResize(json, before, dimensions, 'normal', properties,
      { renderPreview: fitted.length > 0, previewMaxSidePx: 260 });
    fitted.push({ ...page, canvasJson: result.canvasJson, thumbnail: result.previewDataUrl ?? null });
  }
  return { pages: fitted, documentSettings };
}
