'use client';

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { useQuery } from '@tanstack/react-query';
import { Layers, Loader2, Search } from 'lucide-react';
import { apiClient } from '@/services/api/client';

export interface CatalogProductItem {
  id: string;
  name: string;
  slug: string;
  category_name?: string;
  category?: {
    id: string;
    name: string;
  };
  images?: { id: string; url: string; is_primary?: boolean }[];
  featured_image_url?: string;
}

export function ProductsCatalogClient({ initialProducts = [] }: { initialProducts?: CatalogProductItem[] }) {
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');

  const {
    data: products = [],
    isLoading: loading,
    isError,
    refetch,
  } = useQuery<CatalogProductItem[]>({
    queryKey: ['public-products'],
    queryFn: async () => {
      const response = await apiClient.get('/products', { params: { summary: 1 } });
      return response.data?.success && Array.isArray(response.data?.data)
        ? response.data.data
        : [];
    },
    ...(initialProducts.length > 0 ? { initialData: initialProducts } : {}),
    staleTime: 60 * 1000,
    gcTime: 10 * 60 * 1000,
    retry: 1,
  });

  const categories = useMemo(() => {
    const names = new Set<string>();
    for (const product of products) {
      const name = (product.category?.name || product.category_name || '').trim();
      if (name) names.add(name);
    }
    return Array.from(names);
  }, [products]);

  const filteredProducts = useMemo(() => {
    const query = search.trim().toLowerCase();
    return products.filter((product) => {
      const categoryName = (product.category?.name || product.category_name || 'Print Products').trim();
      const matchesCategory =
        selectedCategory === 'all' ||
        categoryName.toLowerCase() === selectedCategory.toLowerCase();
      const matchesQuery =
        !query ||
        product.name.toLowerCase().includes(query) ||
        categoryName.toLowerCase().includes(query);
      return matchesCategory && matchesQuery;
    });
  }, [products, search, selectedCategory]);

  return (
    <main className="min-h-[calc(100vh-72px)] bg-white text-slate-900">
      <header className="bg-gradient-to-br from-[#d9f7f7] via-white to-[#eadcff] px-4 pb-8 pt-7 sm:px-6 lg:px-8">
        <div className="mx-auto flex max-w-5xl flex-col items-center text-center">
          <h1 className="text-2xl font-semibold tracking-tight text-violet-700 sm:text-3xl">
            What will you print today?
          </h1>
          <p className="mt-2 max-w-xl text-sm text-slate-600">
            Pick a print product to browse ready-made templates or design from scratch.
          </p>

          <div className="relative mt-5 w-full max-w-[560px]">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search business cards, stickers, flyers..."
              aria-label="Search print products"
              className="h-11 w-full rounded-xl border border-violet-200 bg-white pl-11 pr-4 text-sm shadow-[0_4px_16px_rgba(112,63,245,0.10)] outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-100"
            />
          </div>

          {categories.length > 0 && (
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setSelectedCategory('all')}
                className={`rounded-full border px-3.5 py-1 text-xs font-medium transition ${
                  selectedCategory === 'all'
                    ? 'border-violet-300 bg-violet-100 text-violet-800'
                    : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900'
                }`}
              >
                All products
              </button>
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setSelectedCategory(cat)}
                  className={`rounded-full border px-3.5 py-1 text-xs font-medium transition ${
                    selectedCategory === cat
                      ? 'border-violet-300 bg-violet-100 text-violet-800'
                      : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900'
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>
          )}
        </div>
      </header>

      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        {loading ? (
          <div className="flex flex-col items-center justify-center gap-3 py-20 text-slate-400">
            <Loader2 className="h-8 w-8 animate-spin text-violet-600" />
            <p className="text-sm font-medium text-slate-500">Loading print products...</p>
          </div>
        ) : isError ? (
          <div className="space-y-3 rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center text-rose-700">
            <p className="text-sm font-semibold">Could not load products. Please check connection and try again.</p>
            <button
              type="button"
              onClick={() => void refetch()}
              className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-rose-700"
            >
              Retry
            </button>
          </div>
        ) : filteredProducts.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 py-14 text-center text-slate-500">
            <p className="text-sm font-medium">No matching products found.</p>
            {(search || selectedCategory !== 'all') && (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setSelectedCategory('all');
                }}
                className="mt-3 text-xs font-semibold text-violet-700 hover:underline"
              >
                Clear filters
              </button>
            )}
          </div>
        ) : (
          <section aria-labelledby="all-products-heading" className="space-y-5">
            <div className="flex items-center justify-between">
              <h2 id="all-products-heading" className="text-xl font-semibold tracking-tight text-slate-900">
                {selectedCategory === 'all' ? 'Browse products' : selectedCategory}
              </h2>
              <span className="text-xs font-medium text-slate-500">
                {filteredProducts.length} {filteredProducts.length === 1 ? 'product' : 'products'}
              </span>
            </div>

            <ul className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4 lg:gap-x-6">
              {filteredProducts.map((product) => {
                const primaryImage =
                  product.images?.find((img) => img.is_primary)?.url ||
                  product.images?.[0]?.url ||
                  product.featured_image_url;
                const categoryName = product.category?.name || product.category_name || 'Print Products';
                const isLocalOrDataUrl =
                  Boolean(primaryImage) &&
                  (primaryImage!.startsWith('data:') ||
                    primaryImage!.startsWith('blob:') ||
                    primaryImage!.includes('127.0.0.1') ||
                    primaryImage!.includes('localhost'));

                return (
                  <li key={product.id} className="min-w-0">
                    <Link
                      href={`/products/${encodeURIComponent(product.slug)}`}
                      aria-label={`Browse templates for ${product.name}`}
                      className="group block rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-violet-600"
                    >
                      <div className="relative flex aspect-[4/3] items-center justify-center overflow-hidden rounded-xl border border-slate-200/80 bg-[#f1f2f4] p-4 transition duration-200 group-hover:-translate-y-0.5 group-hover:border-violet-300 group-hover:shadow-lg sm:p-5">
                        {primaryImage ? (
                          <Image
                            src={primaryImage}
                            alt=""
                            width={320}
                            height={240}
                            sizes="(max-width: 640px) 50vw, (max-width: 1024px) 33vw, 25vw"
                            unoptimized={isLocalOrDataUrl}
                            className="h-full w-full object-contain transition-transform duration-300 motion-safe:group-hover:scale-105"
                          />
                        ) : (
                          <Layers aria-hidden="true" className="h-9 w-9 text-slate-400" />
                        )}
                        <span className="absolute inset-x-3 bottom-3 rounded-lg bg-violet-600 py-1.5 text-center text-xs font-semibold text-white opacity-0 shadow-sm transition group-hover:opacity-100 group-focus-visible:opacity-100">
                          Browse templates
                        </span>
                      </div>
                      <h3 className="mt-2.5 truncate text-sm font-semibold text-slate-900 group-hover:text-violet-700">
                        {product.name}
                      </h3>
                      <p className="mt-0.5 truncate text-xs text-slate-500">{categoryName}</p>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </main>
  );
}
