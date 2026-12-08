const API_URL = (
  process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:8000/api/v1'
).replace(/\/$/, '');

async function fetchJsonWithRevalidate<T>(path: string, revalidateSeconds: number = 60): Promise<T | null> {
  try {
    const res = await fetch(`${API_URL}${path}`, {
      headers: { Accept: 'application/json' },
      next: { revalidate: revalidateSeconds },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return (json?.success && json?.data !== undefined ? json.data : null) as T | null;
  } catch {
    return null;
  }
}

export async function fetchPublicProducts(): Promise<any[]> {
  const data = await fetchJsonWithRevalidate<any[]>('/products?summary=1', 60);
  return Array.isArray(data) ? data : [];
}

export async function fetchPublicCategories(): Promise<any[]> {
  const data = await fetchJsonWithRevalidate<any[]>('/categories', 120);
  return Array.isArray(data) ? data : [];
}
