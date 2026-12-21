/**
 * Image URL normalization, CORS proxy routing, and canvas export-safe data URL conversion.
 */

const API_URL = (
  process.env.NEXT_PUBLIC_API_URL ||
  'http://127.0.0.1:8000/api/v1'
).replace(/\/$/, '');

const BACKEND_BASE_URL = API_URL.replace(/\/api\/v1\/?$/, '');
const R2_PUBLIC_URL = (process.env.NEXT_PUBLIC_R2_PUBLIC_URL || '').replace(/\/$/, '');

export function isMagnificDownload(value: unknown): boolean {
  return typeof value === 'string' &&
    /^https:\/\/api\.magnific\.com\/v1\/ai\/beta\/images\/download\/[a-f\d-]{36}\/(?:high|low|preview)\.png(?:\?.*)?$/i.test(value);
}

/** True when an image URL is already backed by durable first-party/R2 storage. */
export function isPersistedStorageImageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || isDataOrBlobUrl(value)) return false;

  const formatted = formatImageUrl(value);
  try {
    const parsed = new URL(formatted, `${BACKEND_BASE_URL}/`);
    const backendOrigin = new URL(BACKEND_BASE_URL).origin;
    const isFirstPartyHost = parsed.origin === backendOrigin ||
      /(^|\.)(erryimprints|printecommerce)\.com\.au$/i.test(parsed.hostname) ||
      parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    const isR2Host = parsed.hostname.endsWith('.r2.dev') ||
      (!!R2_PUBLIC_URL && parsed.origin === new URL(R2_PUBLIC_URL).origin);

    if (isR2Host) return true;
    if (!isFirstPartyHost) return false;

    if (/^\/(?:api\/v1\/)?storage\//i.test(parsed.pathname) ||
        /^\/public\/storage\//i.test(parsed.pathname) ||
        /^\/(?:api\/v1\/)?designer\/removed-backgrounds\/[^/]+$/i.test(parsed.pathname)) {
      return true;
    }

    if (parsed.pathname.endsWith('/designer/proxy-image')) {
      const path = parsed.searchParams.get('path') || '';
      return /^\/(?:api\/v1\/)?storage\//i.test(path) ||
        /^\/public\/storage\//i.test(path);
    }
  } catch {
    return false;
  }

  return false;
}

/** Public R2 URLs are durable, but admin template saves copy them into app storage. */
export function isR2ImageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(formatImageUrl(value));
    return parsed.hostname.endsWith('.r2.dev') ||
      (!!R2_PUBLIC_URL && parsed.origin === new URL(R2_PUBLIC_URL).origin);
  } catch {
    return false;
  }
}

// Legacy assets sometimes retained the generic response MIME. Preserve the bytes.
export function normalizeEmbeddedImage(value: string): string {
  return value.replace(/^data:(?:application|binary)\/octet-stream;base64,(?=iVBORw0KGgo)/i, 'data:image/png;base64,')
    .replace(/^data:(?:application|binary)\/octet-stream;base64,(?=\/9j\/)/i, 'data:image/jpeg;base64,');
}

function isDirectCorsCdnUrl(value: string): boolean {
  if (!value.startsWith('http://') && !value.startsWith('https://')) {
    return false;
  }
  try {
    const parsed = new URL(value);
    if (R2_PUBLIC_URL && value.startsWith(R2_PUBLIC_URL)) {
      return true;
    }
    return parsed.hostname.endsWith('.r2.dev');
  } catch {
    return false;
  }
}

function isDataOrBlobUrl(value: string): boolean {
  return value.startsWith('data:') || value.startsWith('blob:');
}

function isProxyUrl(value: string): boolean {
  return value.includes('/api/v1/designer/proxy-image');
}

function containsSvgMarkup(value: string): boolean {
  return /<svg[\s>]/i.test(value) && !/<(?:html|body)[\s>]/i.test(value);
}

/**
 * Clean and normalize Laravel relative storage paths.
 */
export function normalizeLaravelStoragePath(path: string): string {
  if (!path) return '';

  let normalizedPath = path.trim().replace(/\\/g, '/');

  if (!normalizedPath.startsWith('/')) {
    normalizedPath = `/${normalizedPath}`;
  }

  normalizedPath = normalizedPath.replace(/\/{2,}/g, '/');

  normalizedPath = normalizedPath
    .replace(/^\/storage\/app\/public\//, '/storage/')
    .replace(/^\/public\/storage\//, '/storage/')
    .replace(/^\/(?:api\/v1\/)?storage\//, '/storage/');

  if (normalizedPath.startsWith('/products/')) {
    normalizedPath = `/storage${normalizedPath}`;
  }

  return normalizedPath;
}

/**
 * Format a template/product image URL into a canonical backend URL.
 */
export function formatImageUrl(url?: string | null): string {
  const value = url?.trim();
  if (!value) return '';

  if (isDataOrBlobUrl(value)) {
    return value;
  }

  if (value.startsWith('http://') || value.startsWith('https://')) {
    try {
      const parsed = new URL(value);
      const backend = new URL(`${BACKEND_BASE_URL}/`);
      const isLaravelStoragePath = /^\/(?:api\/v1\/)?storage\//i.test(parsed.pathname);
      const shouldUseConfiguredBackend =
        parsed.origin === backend.origin ||
        (isLaravelStoragePath && (
          parsed.hostname === 'localhost' ||
          parsed.hostname === '127.0.0.1' ||
          parsed.hostname.includes('erryimprints.com.au') ||
          parsed.hostname.includes('printecommerce.com.au')
        ));

      if (shouldUseConfiguredBackend && isLaravelStoragePath) {
        const normalizedPath = normalizeLaravelStoragePath(parsed.pathname);
        return `${BACKEND_BASE_URL}${normalizedPath}${parsed.search}${parsed.hash}`;
      }

      return value;
    } catch {
      return value;
    }
  }

  return `${BACKEND_BASE_URL}${normalizeLaravelStoragePath(value)}`;
}

/**
 * Return a URL that Fabric/canvas can fetch without tainting the canvas.
 *
 * Laravel's public /storage files are on a different origin when Next.js runs
 * on port 3000. Those static files do not necessarily receive API CORS headers,
 * so every HTTP asset must pass through the API proxy.
 */
export function getProxiedImageUrl(url?: string | null): string {
  const value = url?.trim();
  if (!value) return '';

  if (isDataOrBlobUrl(value) || isProxyUrl(value)) {
    return value;
  }

  const formattedUrl = formatImageUrl(value);
  if (!formattedUrl) return '';

  // A storage path invokes Laravel's disk lookup. An absolute URL instead
  // sends Laravel back through the web server, which may only see local files.
  try {
    const parsed = new URL(formattedUrl);
    if (parsed.origin === new URL(BACKEND_BASE_URL).origin &&
        /^\/(?:api\/v1\/)?storage\//i.test(parsed.pathname) && !parsed.searchParams.has('signature')) {
      return API_URL + '/designer/proxy-image?path=' + encodeURIComponent(parsed.pathname);
    }
  } catch {
    // Keep the normal proxy fallback for relative API deployments.
  }

  return `${API_URL}/designer/proxy-image?url=${encodeURIComponent(formattedUrl)}`;
}

/**
 * Convert any image URL into an export-safe data URL. The proxy is always
 * attempted first so expected browser CORS failures do not appear for every
 * element click. The original URL remains a compatibility fallback.
 */
export async function urlToSafeDataUrl(
  url: string,
  timeoutMs: number = 10000,
  strict = false,
  adminTemplateId?: string
): Promise<string> {
  if (!url) return '';
  const trimmed = url.trim();

  if (trimmed.startsWith('data:image/svg+xml')) {
    try {
      const { normalizeSvgDataUrl } = await import('./svgNormalizer');
      return normalizeSvgDataUrl(trimmed).dataUrl;
    } catch {
      return trimmed;
    }
  }

  if (trimmed.startsWith('data:')) {
    return normalizeEmbeddedImage(trimmed);
  }

  const candidateUrls: string[] = [];
  const addCandidate = (candidate: string) => {
    if (candidate && !candidateUrls.includes(candidate)) {
      candidateUrls.push(candidate);
    }
  };

  const signed = /[?&](X-Amz-Signature|signature)=/i.test(trimmed);
  // First-party storage-signed-download URLs already carry a Laravel HMAC
  // authorizing this exact object. Fetch them directly; the recovery endpoint
  // is only for external provider presigned URLs and cannot match the
  // transient first-party URL against the durable key stored in template JSON.
  const firstPartySignedDownload = /\/storage-signed-download\b/i.test(
    (trimmed.match(/^https?:\/\/[^/]+([^?#]*)/)?.[1] || trimmed.split(/[?#]/, 1)[0])
  );
  const recoveryUrl = adminTemplateId && signed && !firstPartySignedDownload
    ? API_URL + '/admin/templates/' + encodeURIComponent(adminTemplateId) + '/recover-image' : '';
  if (recoveryUrl) addCandidate(recoveryUrl);
  if (trimmed.startsWith('blob:')) {
    addCandidate(trimmed);
  } else if (isProxyUrl(trimmed)) {
    addCandidate(trimmed);
  } else {
    const formatted = formatImageUrl(trimmed);

    if (isMagnificDownload(trimmed)) {
      // Laravel checks the archived R2 PNG before trying the temporary URL.
      addCandidate(getProxiedImageUrl(trimmed));
      addCandidate(trimmed);
    } else if (signed && recoveryUrl) {
      addCandidate(formatted);
    } else if (firstPartySignedDownload) {
      // It is already an authorized same-origin API URL. Avoid sending it
      // through proxy-image, which correctly rejects private storage paths.
      addCandidate(formatted);
    } else if (isDirectCorsCdnUrl(formatted)) {
      // Public R2 URLs may not send CORS headers; try the same-origin proxy first.
      addCandidate(getProxiedImageUrl(formatted));
      addCandidate(formatted);
    } else {
      // Proxy first for backend storage and third-party assets.
      addCandidate(getProxiedImageUrl(formatted));
      // Direct loading is retained only for servers that already allow CORS.
      addCandidate(formatted);
    }
    addCandidate(trimmed);
  }

  const isSvgFile =
    trimmed.toLowerCase().includes('.svg') ||
    candidateUrls.some((candidate) => candidate.toLowerCase().includes('.svg'));

  for (const fetchUrl of candidateUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const recovery = fetchUrl === recoveryUrl;
      const token = recovery ? (await import('./storageHelper')).getAuthToken() : null;
      const res = await fetch(fetchUrl, {
        mode: 'cors',
        credentials: recovery ? 'include' : 'omit',
        ...(recovery ? {
          method: 'POST',
          redirect: 'error' as const,
          headers: { 'Content-Type': 'application/json', Accept: 'application/json',
            ...(token ? { Authorization: 'Bearer ' + token } : {}) },
          body: JSON.stringify({ source: trimmed }),
        } : {}),
        signal: controller.signal,
      });

      if (!res.ok) continue;

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (strict && /text\/html|application\/json/.test(contentType)) continue;
      const responseLooksLikeSvg =
        isSvgFile ||
        contentType.includes('image/svg+xml');

      if (responseLooksLikeSvg) {
        const text = await res.text();

        if (!containsSvgMarkup(text)) continue;

        const { normalizeSvgString } = await import('./svgNormalizer');
        return normalizeSvgString(text).dataUrl;
      }

      let blob = await res.blob();
      if (!blob || blob.size === 0) continue;
      if (isMagnificDownload(trimmed)) {
        const bytes = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
        if (![137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) continue;
        blob = blob.slice(0, blob.size, 'image/png');
      }

      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          if (typeof reader.result === 'string') {
            resolve(reader.result);
          } else {
            reject(new Error('FileReader did not return a string'));
          }
        };
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });

      if (strict) {
        const probe = new Image();
        probe.src = dataUrl;
        await probe.decode();
      }
      if (dataUrl.startsWith('data:')) {
        return dataUrl;
      }
    } catch {
      // Continue to the next proxy/direct candidate.
    } finally {
      clearTimeout(timer);
    }
  }

  if (strict) throw new Error('Image unavailable, expired or invalid.');
  if (isSvgFile) {
    return (
      candidateUrls.find((candidate) => !isProxyUrl(candidate)) ||
      trimmed
    );
  }

  for (const imgUrl of candidateUrls) {
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';

        const timer = setTimeout(() => {
          img.onload = null;
          img.onerror = null;
          reject(new Error('Image load timeout'));
        }, timeoutMs);

        img.onload = () => {
          clearTimeout(timer);

          try {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth || img.width || 400;
            canvas.height = img.naturalHeight || img.height || 400;
            const ctx = canvas.getContext('2d');

            if (!ctx) {
              reject(new Error('Could not get canvas 2D context'));
              return;
            }

            ctx.drawImage(img, 0, 0);
            resolve(canvas.toDataURL('image/png'));
          } catch (canvasError) {
            reject(canvasError);
          }
        };

        img.onerror = (event) => {
          clearTimeout(timer);
          reject(event);
        };

        img.src = imgUrl;
      });

      if (dataUrl.startsWith('data:')) {
        return dataUrl;
      }
    } catch {
      // Continue to the next candidate.
    }
  }

  return candidateUrls[0] || trimmed;
}
