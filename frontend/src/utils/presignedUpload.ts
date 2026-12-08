import { apiClient } from '@/services/api/client';
import { safeLocalStorage } from '@/utils/storageHelper';

const GUEST_SESSION_KEY = 'print_ec_guest_session_id';

function ensureClientSessionId(): string {
  if (typeof window === 'undefined') return '';
  let existing = safeLocalStorage.getItem(GUEST_SESSION_KEY);
  if (!existing) {
    existing = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `sess-${crypto.randomUUID()}`
      : `sess-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    safeLocalStorage.setItem(GUEST_SESSION_KEY, existing);
  }
  return existing;
}

export interface PresignedR2UploadResult {
  objectId: string;
  key: string;
  disk: string;
  url: string;
}

/**
 * Upload large/private customer artwork directly to Cloudflare R2 via presigned PUT URL,
 * bypassing Laravel server memory/bandwidth while validating ownership in MySQL.
 */
export async function uploadFileViaPresignedR2(
  file: File,
  category: string = 'customer_artwork',
  metadata?: { ownerType?: string; ownerId?: string }
): Promise<PresignedR2UploadResult> {
  const sessionId = ensureClientSessionId();
  const mimeType = file.type || 'application/octet-stream';

  const presignRes = await apiClient.post(
    '/storage-objects/presign-upload',
    {
      file_name: file.name,
      mime_type: mimeType,
      size_bytes: file.size,
      category,
      session_id: sessionId,
      ...(metadata?.ownerType ? { owner_type: metadata.ownerType } : {}),
      ...(metadata?.ownerId ? { owner_id: metadata.ownerId } : {}),
    },
    {
      headers: sessionId ? { 'X-Session-ID': sessionId } : undefined,
    }
  );

  const presign = presignRes?.data?.data;
  if (!presign?.upload_url || !presign?.object_id) {
    throw new Error('Presign upload endpoint did not return a valid upload URL.');
  }

  const putHeaders: Record<string, string> = {
    ...(presign.headers || {}),
    'Content-Type': mimeType,
  };

  const putRes = await fetch(presign.upload_url, {
    method: presign.method || 'PUT',
    headers: putHeaders,
    body: file,
    credentials: 'omit',
  });

  if (!putRes.ok) {
    throw new Error(`Direct R2 upload failed with HTTP ${putRes.status}.`);
  }

  const completeRes = await apiClient.post(
    '/storage-objects/complete-upload',
    {
      object_id: presign.object_id,
      session_id: sessionId,
    },
    {
      headers: sessionId ? { 'X-Session-ID': sessionId } : undefined,
    }
  );

  const completed = completeRes?.data?.data;
  const url = completed?.url || presign.public_url;
  if (!url) {
    throw new Error('Upload completed, but no object URL was returned.');
  }

  return {
    objectId: completed?.id || presign.object_id,
    key: completed?.object_key || presign.key,
    disk: completed?.disk || presign.disk,
    url,
  };
}
