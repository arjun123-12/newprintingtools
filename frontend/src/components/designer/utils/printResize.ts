import { FabricImage, FabricObject, Group, StaticCanvas } from 'fabric';
import { imageQualityService } from '@/services/imageQualityService';
import { formatImageUrl } from '@/utils/imageUrl';
import type { AutoResizeSizeOption, CanvasDimensions } from '@/types/designer';

export const paperSizes: AutoResizeSizeOption[] = [
  { id: 'iso-a3', name: 'A3', width_mm: 297, height_mm: 420 },
  { id: 'iso-a4', name: 'A4', width_mm: 210, height_mm: 297 },
  { id: 'iso-a5', name: 'A5', width_mm: 148, height_mm: 210 },
];

export function printSizes(productSizes: AutoResizeSizeOption[] = []) {
  const remaining = [...productSizes];
  const presets = paperSizes.map(paper => {
    const index = remaining.findIndex(s =>
      Math.min(s.width_mm, s.height_mm) === paper.width_mm &&
      Math.max(s.width_mm, s.height_mm) === paper.height_mm);
    if (index < 0) return paper;
    const [match] = remaining.splice(index, 1);
    return { ...match, name: match.name.includes(paper.name) ? match.name : paper.name + ' · ' + match.name };
  });
  return [...presets, ...remaining];
}

export function rasterChecks(canvas: StaticCanvas) {
  const images: { image: FabricImage; factor: number }[] = [];
  function visit(obj: FabricObject) {
    if (!obj.visible || obj.excludeFromExport) return;
    if (obj instanceof Group) obj.getObjects().forEach(visit);
    if (!(obj instanceof FabricImage) || /(^data:image\/svg|\.svg($|[?#]))/i.test(obj.getSrc())) return;
    const scale = obj.getObjectScaling();
    const factor = Math.max(Math.abs(scale.x), Math.abs(scale.y));
    if (factor > 1.01) images.push({ image: obj, factor });
  }
  canvas.getObjects().forEach(visit);
  if (canvas.backgroundImage) visit(canvas.backgroundImage);
  return images;
}

function pngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob)
    : reject(new Error('Could not render the print image.')), 'image/png'));
}

// Operate only on the disposable export canvas. The editor keeps its original sources.
export async function enhancePrintImages(canvas: StaticCanvas, dpi: number, signal: AbortSignal) {
  const checks = rasterChecks(canvas);
  for (const { image, factor } of checks) {
    signal.throwIfAborted();
    const source = image.getElement();
    const bitmap = document.createElement('canvas');
    bitmap.width = ('naturalWidth' in source && source.naturalWidth) || source.width;
    bitmap.height = ('naturalHeight' in source && source.naturalHeight) || source.height;
    const ctx = bitmap.getContext('2d');
    if (!ctx) throw new Error('Could not prepare image for upscaling.');
    ctx.drawImage(source, 0, 0, bitmap.width, bitmap.height);
    const file = new File([await pngBlob(bitmap)], 'artwork.png', { type: 'image/png' });
    const registered = await imageQualityService.registerImage(file);
    signal.throwIfAborted();
    let job = await imageQualityService.triggerUpscale(registered.id, factor > 2 ? 4 : 2, dpi);
    for (let attempt = 0; !job.upscaled_url && attempt < 60; attempt++) {
      if (job.upscale_status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 2000));
      signal.throwIfAborted();
      job = await imageQualityService.getUpscaleStatus(registered.id);
    }
    if (!job.upscaled_url) throw new Error('AI enhancement unavailable. Try again or download with AI off.');
    const enhanced = new Image();
    enhanced.crossOrigin = 'anonymous';
    enhanced.src = formatImageUrl(job.upscaled_url);
    await enhanced.decode();
    signal.throwIfAborted();
    // Fabric uses these ratios to sample a higher-resolution filtered bitmap
    // while keeping the original crop, clip paths and group coordinates.
    const original = image.getOriginalSize();
    Object.assign(image, {
      _element: enhanced,
      _filterScalingX: enhanced.naturalWidth / original.width,
      _filterScalingY: enhanced.naturalHeight / original.height,
      resizeFilter: undefined,
    });
    image.set('dirty', true);
  }
}

// Canvas encoders default to 96 DPI. Replace the PNG pHYs chunk with the print density.
export async function withPrintDensity(blob: Blob, dpi: number) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const chunk = new Uint8Array(21);
  const data = new DataView(chunk.buffer);
  data.setUint32(0, 9);
  data.setUint32(4, 0x70485973);
  data.setUint32(8, Math.round(dpi / 0.0254));
  data.setUint32(12, data.getUint32(8));
  chunk[16] = 1;
  let crc = -1;
  for (const byte of chunk.subarray(4, 17)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  data.setUint32(17, ~crc);
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const type = view.getUint32(offset + 4);
    const size = 12 + view.getUint32(offset);
    if (type === 0x70485973 || type === 0x49444154) {
      return new Blob([blob.slice(0, offset), chunk, blob.slice(type === 0x70485973 ? offset + size : offset)], { type: 'image/png' });
    }
    offset += size;
  }
  throw new Error('Unable to encode the print PNG.');
}

export async function printPng(canvas: StaticCanvas, dims: CanvasDimensions) {
  // Render at trim size. Bleed stays available in the editable design.
  const trimmed = canvas.toCanvasElement(1, {
    left: dims.bleedPx, top: dims.bleedPx, width: dims.widthPx, height: dims.heightPx,
  });
  return withPrintDensity(await pngBlob(trimmed), dims.dpi);
}
