import { StaticCanvas } from 'fabric';

type Json = Record<string, any>;

export class MissingTemplateImage extends Error {
  readonly source: string;
  readonly assetId: string;
  readonly width: number;
  readonly height: number;

  constructor(node: Json, source: string) {
    super(typeof node.name === 'string' && !/https?:|data:|blob:/i.test(node.name)
      ? node.name.slice(0, 110) : 'Image layer');
    this.source = source;
    this.assetId = /^\d+$/.test(node.providerAssetId) ? String(node.providerAssetId) : '';
    this.width = Number(node.naturalWidth) || 0;
    this.height = Number(node.naturalHeight) || 0;
  }
}

// Keep a missing layer's geometry intact for Studio editing. This source is
// temporary and must never be uploaded as customer artwork.
export function missingImageMarker(image: MissingTemplateImage, index: number) {
  const w = Math.min(4096, Math.max(1, Math.round(image.width || 512)));
  const h = Math.min(4096, Math.max(1, Math.round(image.height || 512)));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" id="missing-${index}" width="${w}" height="${h}" viewBox="0 0 100 100" preserveAspectRatio="none">
    <rect x="1" y="1" width="98" height="98" rx="4" fill="#fff7ed" fill-opacity=".6" stroke="#b45309" stroke-dasharray="4 3"/>
    <path d="M35 63l11-13 8 8 5-6 6 8M35 37h30v26H35z" fill="none" stroke="#b45309" stroke-width="2"/>
  </svg>`;
  return 'data:image/svg+xml;base64,' + btoa(svg);
}

// Work on a copy. The response stays unchanged until the reviewer explicitly saves.
export function relinkPage(page: Json, replacements: Map<string, string>) {
  if (!replacements.size) return page;
  return JSON.parse(JSON.stringify(page, (key, value) =>
    ['src', 'originalSrc', 'sourceUrl', 'url', 'processedUrl', 'backgroundImage', 'overlayImage', 'source'].includes(key)
      ? replacements.get(value) ?? value : value));
}

export function normalizePage(raw: unknown, fallback?: string): Json {
  let page = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (Array.isArray(page)) {
    if (page.length > 1 && page[0]?.objects && !page[0]?.type) throw new Error('Expected one canvas page.');
    page = page[0]?.objects && !page[0]?.type ? page[0] : { objects: page };
  }
  if (!page?.objects && Array.isArray(page?._objects)) page = { ...page, objects: page._objects };
  if (!page || typeof page !== 'object' || (page.objects == null &&
    !('background_color' in page || 'background' in page || 'backgroundColor' in page || 'backgroundImage' in page))) {
    throw new Error('Missing template canvas data.');
  }
  if (page.objects != null && !Array.isArray(page.objects)) throw new Error('Invalid template layers.');
  const json = { ...page, objects: page.objects ?? [],
    background: page.background ?? page.backgroundColor ?? page.background_color ?? fallback ?? '#ffffff' };
  const normalizeTextObjects = (nodes: unknown) => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const object = node as Json;
      if (/^(?:textbox|itext|text)$/i.test(String(object.type || ''))) {
        // Fabric 7 serializes an intentionally blank Textbox with text:null,
        // then throws in fromObject while calling null.split() on reopen.
        // Keep it visually blank but restore a valid string value.
        if (typeof object.text !== 'string') object.text = '';
        if (typeof object.fontFamily !== 'string' || object.fontFamily.trim() === '') {
          object.fontFamily = 'Arial';
        }
      }
      normalizeTextObjects(object.objects);
    }
  };
  normalizeTextObjects(json.objects);
  delete json.backgroundColor;
  delete json.background_color;
  for (const field of ['backgroundImage', 'overlayImage']) {
    if (typeof json[field] === 'string' && json[field]) json[field] = { type: 'Image', src: json[field] };
    if (!json[field]?.type && json[field]?.src) json[field] = { ...json[field], type: 'Image' };
  }
  return json;
}

// Fabric 7 resolves loadFromJSON even when a nested image fails. Check the
// entire tree before letting a single object reach the editable canvas.
function verify(expected: Json, actual: any, path: string) {
  if (!actual) throw new Error('Missing template object at ' + path);
  if (/^(fabric)?image$/i.test(expected.type)) {
    const element = actual.getElement?.();
    if (!element || !(element.naturalWidth || element.width) || !actual.height) {
      throw new Error('Unreadable image at ' + path);
    }
  }
  if (expected.objects) {
    const children = actual.getObjects?.();
    if (children?.length !== expected.objects.length) throw new Error('Incomplete layers at ' + path);
    expected.objects.forEach((child: Json, index: number) => verify(child, children[index], path + '/' + index));
  }
  for (const field of ['backgroundImage', 'overlayImage', 'clipPath']) {
    if (expected[field]) verify(expected[field], actual[field], path + '/' + field);
  }
  for (const field of ['fill', 'stroke', 'background', 'overlay']) {
    const value = expected[field];
    const key = field === 'background' || field === 'overlay' ? field + 'Color' : field;
    if (value && typeof value === 'object' && (!actual[key] || (value.source && !actual[key].source))) {
      throw new Error('Missing paint at ' + path);
    }
  }
}

export async function loadVerified(canvas: StaticCanvas, raw: Json) {
  const json = normalizePage(raw);
  // Keep saved artwork separate from the receiving editor's viewport and methods.
  const { objects, background, backgroundImage, overlay, overlayImage, clipPath } = json;
  await canvas.loadFromJSON({ objects, background, backgroundImage, overlay, overlayImage, clipPath }, (_source, object, error) => {
    if (error || !object) throw new Error('A template layer or image could not be loaded.');
  });
  verify(json, canvas, 'page');
}

export async function stagePage(json: Json) {
  const stage = new StaticCanvas(undefined, { renderOnAddRemove: false, enableRetinaScaling: false });
  try {
    await loadVerified(stage, json);
    return stage;
  } catch (error) {
    await stage.dispose();
    throw error;
  }
}

export function commitPage(canvas: StaticCanvas, stage: StaticCanvas) {
  const render = canvas.renderOnAddRemove;
  canvas.renderOnAddRemove = false;
  try {
    const objects = stage.remove(...stage.getObjects());
    canvas.clear();
    canvas.add(...objects);
    for (const field of ['backgroundImage', 'overlayImage', 'clipPath'] as const) {
      const obj = stage[field];
      canvas.set(field, obj);
      obj?.set('canvas', canvas);
      stage.set(field, undefined);
    }
    canvas.backgroundColor = stage.backgroundColor;
    canvas.overlayColor = stage.overlayColor;
  } finally {
    canvas.renderOnAddRemove = render;
  }
}
