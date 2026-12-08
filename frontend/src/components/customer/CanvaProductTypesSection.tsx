'use client';

import React, { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  FileText,
  Image as ImageIcon,
  Layers,
  Megaphone,
  Package,
  Search,
  Shirt,
  Signpost,
  Tag,
} from 'lucide-react';
import { apiClient } from '@/services/api/client';

interface CategoryItem {
  id: string;
  name: string;
  slug: string;
  image_url?: string | null;
}

interface ProductItem {
  id: string;
  name: string;
  slug: string;
  product_type?: string | null;
  category_name?: string | null;
  category?: {
    id: string;
    name: string;
    slug?: string;
  } | null;
  categories?: {
    id: string;
    name: string;
    slug?: string;
  }[];
  images?: { id: string; url: string; is_primary?: boolean; is_featured?: boolean }[];
  featured_image_url?: string | null;
  artwork_module?: { type?: string } | null;
  width_mm?: number | null;
  height_mm?: number | null;
  starting_price?: number | string | null;
  display_price?: number | string | null;
  base_price?: number | string | null;
}

interface ProductTypeBucket {
  key: string;
  name: string;
  slug?: string;
  count: number;
  previewImage?: string | null;
  pastelBg: string;
  artworkTint: string;
}

const PASTEL_PALETTE = [
  { pastelBg: '#ecd4ff', artworkTint: '#d8b4fe' },
  { pastelBg: '#d2f8fb', artworkTint: '#99ecf2' },
  { pastelBg: '#cff9e5', artworkTint: '#8de9be' },
  { pastelBg: '#fff2c7', artworkTint: '#fde08d' },
  { pastelBg: '#ffe1d2', artworkTint: '#ffbfa0' },
  { pastelBg: '#e8d7ff', artworkTint: '#c8a8ff' },
  { pastelBg: '#f4d5fa', artworkTint: '#eab2f6' },
  { pastelBg: '#dedfff', artworkTint: '#b9bcff' },
];

function formatTypeLabel(raw?: string | null): string {
  if (!raw) return 'Print Products';
  const cleaned = raw.trim();
  if (!cleaned || cleaned.toLowerCase() === 'uncategorized') return 'Print Products';
  return cleaned
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function getProductTypeLabels(product: ProductItem): { key: string; name: string; slug?: string }[] {
  const seen = new Map<string, { key: string; name: string; slug?: string }>();

  const addType = (name?: string | null, slug?: string) => {
    const cleanName = name?.trim();
    if (!cleanName || cleanName.toLowerCase() === 'uncategorized') return;
    const key = (slug || cleanName).toLowerCase().replace(/\s+/g, '-');
    if (!seen.has(key)) {
      seen.set(key, { key, name: cleanName, slug });
    }
  };

  if (product.category?.name) {
    addType(product.category.name, product.category.slug);
  }
  if (Array.isArray(product.categories)) {
    for (const cat of product.categories) {
      addType(cat?.name, cat?.slug);
    }
  }
  if (product.category_name) {
    addType(product.category_name);
  }

  if (seen.size === 0) {
    const fallbackRaw =
      (product.artwork_module?.type && product.artwork_module.type !== 'standard'
        ? product.artwork_module.type
        : null) || product.product_type;
    const formatted = formatTypeLabel(fallbackRaw);
    addType(formatted);
  }

  return Array.from(seen.values());
}

function getPrimaryImage(product: ProductItem): string | null {
  return (
    product.images?.find((img) => img.is_primary || img.is_featured)?.url ||
    product.images?.[0]?.url ||
    product.featured_image_url ||
    null
  );
}

function getStartingPrice(product: ProductItem): number {
  const raw = product.starting_price ?? product.display_price ?? product.base_price ?? 0;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function pickTypeIcon(typeName: string) {
  const lower = typeName.toLowerCase();
  if (lower.includes('card')) return CreditCard;
  if (lower.includes('sticker') || lower.includes('label')) return Tag;
  if (lower.includes('flyer') || lower.includes('brochure') || lower.includes('book') || lower.includes('document')) {
    return FileText;
  }
  if (lower.includes('poster')) return ImageIcon;
  if (lower.includes('banner')) return Megaphone;
  if (lower.includes('sign')) return Signpost;
  if (lower.includes('apparel') || lower.includes('shirt') || lower.includes('cloth')) return Shirt;
  if (lower.includes('packag') || lower.includes('box')) return Package;
  return Layers;
}

function SafeProductImage({
  src,
  alt,
  className,
  fallbackIconClass = 'h-9 w-9 text-slate-400',
  FallbackIcon = Layers,
}: {
  src?: string | null;
  alt: string;
  className: string;
  fallbackIconClass?: string;
  FallbackIcon?: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const validSrc = src && src !== failedSrc ? src : null;

  if (!validSrc) {
    return <FallbackIcon aria-hidden={true} className={fallbackIconClass} />;
  }

  const isLocalOrDataUrl =
    validSrc.startsWith('data:') ||
    validSrc.startsWith('blob:') ||
    validSrc.includes('127.0.0.1') ||
    validSrc.includes('localhost');

  return (
    <Image
      src={validSrc}
      alt={alt}
      width={240}
      height={180}
      sizes="(max-width: 768px) 50vw, 240px"
      unoptimized={isLocalOrDataUrl}
      className={className}
      onError={() => setFailedSrc(src || null)}
    />
  );
}

export function CanvaProductTypesSection({
  initialProducts,
  initialCategories,
}: {
  initialProducts?: ProductItem[];
  initialCategories?: CategoryItem[];
} = {}) {
  const [selectedType, setSelectedType] = useState<string>('all');
  const [search, setSearch] = useState('');
  const stripRef = useRef<HTMLDivElement>(null);

  const {
    data: products = [],
    isLoading: productsLoading,
    isError: productsError,
    refetch,
  } = useQuery<ProductItem[]>({
    queryKey: ['home-public-products'],
    queryFn: async () => {
      const response = await apiClient.get('/products', { params: { summary: 1 } });
      return response.data?.success && Array.isArray(response.data?.data)
        ? (response.data.data as ProductItem[])
        : [];
    },
    ...(initialProducts && initialProducts.length > 0 ? { initialData: initialProducts } : {}),
    staleTime: 60 * 1000,
    gcTime: 10 * 60 * 1000,
    retry: 1,
  });

  const { data: categories = [] } = useQuery<CategoryItem[]>({
    queryKey: ['home-public-categories'],
    queryFn: async () => {
      const response = await apiClient.get('/categories');
      return response.data?.success && Array.isArray(response.data?.data)
        ? (response.data.data as CategoryItem[])
        : [];
    },
    ...(initialCategories && initialCategories.length > 0 ? { initialData: initialCategories } : {}),
    staleTime: 60 * 1000,
    gcTime: 10 * 60 * 1000,
    retry: 1,
  });

  const productTypes = useMemo<ProductTypeBucket[]>(() => {
    const map = new Map<
      string,
      { key: string; name: string; slug?: string; count: number; previewImage?: string | null }
    >();

    for (const cat of categories) {
      const key = (cat.slug || cat.name).toLowerCase().replace(/\s+/g, '-');
      if (!map.has(key)) {
        map.set(key, {
          key,
          name: cat.name,
          slug: cat.slug,
          count: 0,
          previewImage: cat.image_url || null,
        });
      }
    }

    for (const product of products) {
      const types = getProductTypeLabels(product);
      const image = getPrimaryImage(product);
      for (const t of types) {
        const existing = map.get(t.key);
        if (existing) {
          existing.count += 1;
          if (!existing.previewImage && image) {
            existing.previewImage = image;
          }
        } else {
          map.set(t.key, {
            key: t.key,
            name: t.name,
            slug: t.slug,
            count: 1,
            previewImage: image,
          });
        }
      }
    }

    return Array.from(map.values())
      .filter((bucket) => bucket.count > 0 || categories.some((c) => (c.slug || c.name).toLowerCase().replace(/\s+/g, '-') === bucket.key))
      .map((bucket, idx) => ({
        ...bucket,
        ...PASTEL_PALETTE[idx % PASTEL_PALETTE.length],
      }));
  }, [categories, products]);

  const filteredProducts = useMemo(() => {
    const query = search.trim().toLowerCase();
    return products.filter((product) => {
      const types = getProductTypeLabels(product);
      const matchesType =
        selectedType === 'all' || types.some((t) => t.key === selectedType);
      const matchesQuery =
        !query ||
        product.name.toLowerCase().includes(query) ||
        types.some((t) => t.name.toLowerCase().includes(query));
      return matchesType && matchesQuery;
    });
  }, [products, selectedType, search]);

  const activeTypeBucket = useMemo(
    () => productTypes.find((t) => t.key === selectedType) ?? null,
    [productTypes, selectedType]
  );

  const scrollStrip = (direction: 'left' | 'right') => {
    if (!stripRef.current) return;
    stripRef.current.scrollBy({
      left: direction === 'right' ? 420 : -420,
      behavior: 'smooth',
    });
  };

  return (
    <section
      aria-labelledby="home-product-types-heading"
      className="border-b border-slate-100 bg-white py-10 sm:py-12"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        {/* Canva Pastel Product Types Strip */}
        {productTypes.length > 0 && (
          <div className="mb-10">
            <div className="mb-4 flex items-center justify-between gap-4">
              <div>
                <h2
                  id="home-product-types-heading"
                  className="text-xl font-semibold tracking-tight text-slate-900 sm:text-2xl"
                >
                  Browse all product types
                </h2>
                <p className="mt-1 text-xs text-slate-500 sm:text-sm">
                  Pick a print product type to explore templates or design your own.
                </p>
              </div>
              <Link
                href="/products"
                className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-violet-700 hover:text-violet-800 hover:underline sm:text-sm"
              >
                <span>See all products</span>
                <ArrowRight className="h-4 w-4" />
              </Link>
            </div>

            <div className="relative">
              <div
                ref={stripRef}
                className="flex gap-3.5 overflow-x-auto scroll-smooth pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {productTypes.map((bucket) => {
                  const Icon = pickTypeIcon(bucket.name);
                  const isActive = selectedType === bucket.key;
                  return (
                    <button
                      key={bucket.key}
                      type="button"
                      onClick={() =>
                        setSelectedType((prev) =>
                          prev === bucket.key ? 'all' : bucket.key
                        )
                      }
                      style={{ backgroundColor: bucket.pastelBg }}
                      className={`group relative flex h-[78px] w-[210px] shrink-0 items-center overflow-hidden rounded-[17px] px-3.5 text-left transition duration-200 hover:-translate-y-0.5 hover:shadow-md cursor-pointer ${
                        isActive
                          ? 'ring-2 ring-violet-600 ring-offset-2 shadow-md'
                          : ''
                      }`}
                    >
                      <div className="relative z-10 max-w-[56%]">
                        <span className="block truncate text-[13px] font-semibold leading-5 text-slate-900">
                          {bucket.name}
                        </span>
                        <span className="block text-[11px] font-medium text-slate-700/75">
                          {bucket.count} {bucket.count === 1 ? 'product' : 'products'}
                        </span>
                      </div>

                      {/* Canva-style tilted layered preview stack on right */}
                      <span className="absolute -right-1 bottom-[-13px] h-[58px] w-[82px] rotate-[-6deg] rounded-lg bg-white/45 shadow-sm" />
                      <span className="absolute right-[13px] bottom-[-8px] h-[58px] w-[74px] rotate-[5deg] rounded-md border border-white/75 bg-white/80 shadow-md" />
                      <span
                        className="absolute right-[18px] bottom-[6px] flex h-[48px] w-[66px] rotate-[5deg] items-center justify-center overflow-hidden rounded-md border border-white/80 bg-white shadow-md transition-transform duration-200 group-hover:scale-105"
                        style={{ backgroundColor: bucket.previewImage ? '#ffffff' : bucket.artworkTint }}
                      >
                        <SafeProductImage
                          src={bucket.previewImage}
                          alt=""
                          className="h-full w-full object-contain p-1"
                          fallbackIconClass="h-6 w-6 text-slate-800/75"
                          FallbackIcon={Icon}
                        />
                      </span>
                    </button>
                  );
                })}
              </div>

              {productTypes.length > 4 && (
                <>
                  <button
                    type="button"
                    onClick={() => scrollStrip('left')}
                    aria-label="Scroll product types left"
                    className="hidden sm:flex absolute left-1 top-1/2 z-10 h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-white text-slate-700 shadow-[0_3px_14px_rgba(15,23,42,.16)] transition hover:scale-105 cursor-pointer"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => scrollStrip('right')}
                    aria-label="Scroll product types right"
                    className="hidden sm:flex absolute right-1 top-1/2 z-10 h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-white text-slate-700 shadow-[0_3px_14px_rgba(15,23,42,.16)] transition hover:scale-105 cursor-pointer"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {/* Filter Pills + Live Search Bar */}
        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedType('all')}
              className={`rounded-full border px-3.5 py-1.5 text-xs font-medium transition cursor-pointer ${
                selectedType === 'all'
                  ? 'border-violet-300 bg-violet-100 text-violet-800'
                  : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900'
              }`}
            >
              All product types
              {products.length > 0 && (
                <span className="ml-1.5 text-[11px] opacity-75">
                  ({products.length})
                </span>
              )}
            </button>

            {productTypes.map((bucket) => {
              const isActive = selectedType === bucket.key;
              return (
                <button
                  key={bucket.key}
                  type="button"
                  onClick={() => setSelectedType(bucket.key)}
                  className={`rounded-full border px-3.5 py-1.5 text-xs font-medium transition cursor-pointer ${
                    isActive
                      ? 'border-violet-300 bg-violet-100 text-violet-800'
                      : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900'
                  }`}
                >
                  {bucket.name}
                </button>
              );
            })}
          </div>

          <div className="relative w-full shrink-0 sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search products..."
              aria-label="Filter home products"
              className="h-9 w-full rounded-xl border border-violet-200 bg-white pl-9 pr-3 text-xs text-slate-900 shadow-[0_2px_10px_rgba(112,63,245,0.06)] outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-100"
            />
          </div>
        </div>

        {/* Canva Products Grid */}
        {productsLoading ? (
          <div className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4 lg:gap-x-6">
            {Array.from({ length: 8 }, (_, idx) => (
              <div key={`home-prod-skeleton-${idx}`} className="space-y-2.5">
                <div className="aspect-[4/3] w-full animate-pulse rounded-xl bg-[#f1f2f4]" />
                <div className="h-4 w-2/3 animate-pulse rounded bg-slate-100" />
                <div className="h-3 w-1/3 animate-pulse rounded bg-slate-100" />
              </div>
            ))}
          </div>
        ) : productsError ? (
          <div className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center text-rose-700 space-y-3">
            <p className="text-sm font-semibold">
              Could not load print products right now. Please try again.
            </p>
            <button
              type="button"
              onClick={() => void refetch()}
              className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-rose-700"
            >
              Retry
            </button>
          </div>
        ) : filteredProducts.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50/50 py-14 text-center text-slate-500">
            <p className="text-sm font-medium">
              {activeTypeBucket && !search
                ? `No products listed under ${activeTypeBucket.name} yet.`
                : 'No matching print products found.'}
            </p>
            <div className="mt-3 flex items-center justify-center gap-3">
              {(search || selectedType !== 'all') && (
                <button
                  type="button"
                  onClick={() => {
                    setSearch('');
                    setSelectedType('all');
                  }}
                  className="text-xs font-semibold text-violet-700 hover:underline cursor-pointer"
                >
                  Show all product types
                </button>
              )}
              {activeTypeBucket?.slug && (
                <Link
                  href={`/categories/${encodeURIComponent(activeTypeBucket.slug)}`}
                  className="text-xs font-semibold text-slate-700 hover:underline"
                >
                  Open {activeTypeBucket.name} collection
                </Link>
              )}
            </div>
          </div>
        ) : (
          <ul className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4 lg:gap-x-6">
            {filteredProducts.map((product) => {
              const primaryImage = getPrimaryImage(product);
              const productTypesList = getProductTypeLabels(product);
              const categoryLabel =
                productTypesList[0]?.name || 'Print Products';
              const startingPrice = getStartingPrice(product);
              const dims =
                product.width_mm && product.height_mm
                  ? `${product.width_mm} × ${product.height_mm} mm`
                  : null;

              return (
                <li key={product.id} className="min-w-0">
                  <Link
                    href={`/products/${encodeURIComponent(product.slug)}`}
                    aria-label={`Browse templates for ${product.name}`}
                    className="group block rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-violet-600"
                  >
                    <div className="relative flex aspect-[4/3] items-center justify-center overflow-hidden rounded-xl border border-slate-200/80 bg-[#f1f2f4] p-4 transition duration-200 group-hover:-translate-y-0.5 group-hover:border-violet-300 group-hover:shadow-lg sm:p-5">
                      <SafeProductImage
                        src={primaryImage}
                        alt={product.name}
                        className="h-full w-full object-contain transition-transform duration-300 motion-safe:group-hover:scale-105"
                      />

                      {dims && (
                        <span className="absolute right-2.5 top-2.5 rounded-md bg-white/90 px-2 py-0.5 text-[10px] font-semibold text-slate-600 shadow-xs">
                          {dims}
                        </span>
                      )}

                      <span className="absolute inset-x-3 bottom-3 rounded-lg bg-violet-600 py-1.5 text-center text-xs font-semibold text-white opacity-0 shadow-sm transition group-hover:opacity-100 group-focus-visible:opacity-100">
                        Browse templates
                      </span>
                    </div>

                    <h3 className="mt-2.5 truncate text-sm font-semibold text-slate-900 group-hover:text-violet-700">
                      {product.name}
                    </h3>
                    <div className="mt-0.5 flex items-center justify-between gap-2 text-xs text-slate-500">
                      <span className="truncate">{categoryLabel}</span>
                      {startingPrice > 0 && (
                        <span className="shrink-0 font-medium text-slate-600">
                          From ${startingPrice.toFixed(2)}
                        </span>
                      )}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
