'use client';

import { useEffect, useMemo } from 'react';
import { getAuthToken } from '@/utils/storageHelper';

const api = (process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:8000/api/v1').replace(/\/$/, '');

async function readTemplate(id: string) {
  const token = getAuthToken();
  const response = await fetch(api + '/admin/templates/' + encodeURIComponent(id), {
    cache: 'no-store',
    headers: { Accept: 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  });
  return { ok: response.ok, status: response.status, result: await response.json().catch(() => null) };
}

// One request per Studio opening. Start alongside the editor chunk and share
// the result with product resolution and the canvas, never across visits.
export function useStudioTemplate(id?: string) {
  const load = useMemo(() => {
    if (!id) return undefined;
    let pending: ReturnType<typeof readTemplate> | undefined;
    return () => pending ??= readTemplate(id);
  }, [id]);

  useEffect(() => {
    void load?.().catch(() => { /* The editor handles the failed request. */ });
  }, [load]);
  return load;
}
