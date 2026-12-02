'use client';

import React, { use } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import {
  Layers,
  ArrowLeft,
  Sparkles,
  Loader2,
  CheckCircle2,
  Truck,
  ShieldCheck,
} from 'lucide-react';
import { apiClient } from '@/services/api/client';

interface CategoryItem {
  id: string;
  name: string;
  slug: string;
  description?: string;
  image_url?: string;
}

interface ProductItem {
  id: string;
  name: string;
  slug: string;
  category_name?: string;
  category?: {
    id: string;
    name: string;
    slug?: string;
  };
  images?: { id: string; url: string; is_primary?: boolean }[];
  featured_image_url?: string;
}

interface CategoryDetailPageProps {
  params: Promise<{
    slug: string;
  }>;
}

export default function CategoryDetailPage({ params }: CategoryDetailPageProps) {
  const { slug } = use(params);

  const { data, isLoading: loading, isError } = useQuery({
    queryKey: ['public-category', slug],
    queryFn: async () => {
      const [catRes, prodRes] = await Promise.all([
        apiClient.get(`/categories/${slug}`).catch(() => null),
        apiClient.get('/products', { params: { category: slug, summary: 1 } }),
      ]);
      const formattedName = slug.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
      const category = catRes?.data?.success && catRes.data.data
        ? catRes.data.data as CategoryItem
        : { id: slug, name: formattedName, slug, description: `Explore premium commercial print options for ${formattedName}.` };
      const allProducts: ProductItem[] = prodRes.data?.success && Array.isArray(prodRes.data.data) ? prodRes.data.data : [];
      const matched = allProducts.filter((product) => {
        const catSlug = product.category?.slug?.toLowerCase();
        const catName = (product.category?.name || product.category_name || '').toLowerCase().replace(/\s+/g, '-');
        const cleanSlug = slug.toLowerCase();
        return catSlug === cleanSlug || catName.includes(cleanSlug) || cleanSlug.includes(catName);
      });
      return { category, products: matched.length > 0 ? matched : allProducts };
    },
    staleTime: 60 * 1000,
    gcTime: 10 * 60 * 1000,
    retry: 1,
  });
  const category = data?.category ?? null;
  const products = data?.products ?? [];
  const error = isError ? 'Could not load category products. Please try again.' : null;

  const categoryTitle =
    category?.name ||
    slug
      .split('-')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');

  return (
    <div className="mx-auto w-full max-w-7xl space-y-7 px-4 py-7 sm:px-6 lg:px-8">
      {/* Navigation / Breadcrumb */}
      <div className="flex items-center justify-between">
        <Link
          href="/products"
          className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-500 hover:text-sky-600 transition"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to All Products</span>
        </Link>

        <div className="hidden sm:flex items-center gap-2 text-xs text-slate-400">
          <Link href="/" className="hover:text-slate-600 transition">
            Home
          </Link>
          <span>/</span>
          <Link href="/products" className="hover:text-slate-600 transition">
            Categories
          </Link>
          <span>/</span>
          <span className="font-semibold text-slate-700">{categoryTitle}</span>
        </div>
      </div>

      {/* Hero Banner */}
      <div className="relative overflow-hidden rounded-2xl border border-violet-100 bg-[#f7f1ff] p-5 text-slate-900 sm:p-7">
        <div className="relative z-10 max-w-2xl space-y-3">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider bg-white/70 text-violet-700 border border-violet-200">
            <Sparkles className="w-3.5 h-3.5 text-sky-400" />
            <span>Category Collection</span>
          </div>

          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            {categoryTitle}
          </h1>

          <p className="text-sm leading-relaxed text-slate-600">
            {category?.description ||
              `High-definition commercial print solutions for ${categoryTitle}. Select from starter templates or design your own in our studio.`}
          </p>

          <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-slate-700">
            <span className="flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              Heavyweight Cardstocks
            </span>
            <span className="flex items-center gap-1.5">
              <Truck className="w-4 h-4 text-sky-400" />
              Fast Dispatch
            </span>
            <span className="flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-amber-400" />
              100% Quality Guaranteed
            </span>
          </div>
        </div>

        {/* Ambient background decoration */}
        <div className="absolute -right-12 -bottom-12 w-80 h-80 bg-violet-400/15 rounded-full blur-3xl pointer-events-none" />
      </div>

      {/* Product Grid / Content */}
      {loading ? (
        <div className="py-24 flex flex-col items-center justify-center gap-3 text-slate-400">
          <Loader2 className="w-8 h-8 animate-spin text-sky-600" />
          <p className="text-sm font-semibold">Loading {categoryTitle} products...</p>
        </div>
      ) : error ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center text-rose-700 space-y-3">
          <p className="font-semibold text-sm">{error}</p>
          <button
            onClick={() => window.location.reload()}
            className="px-4 py-2 bg-rose-600 text-white font-bold text-xs rounded-xl shadow-sm hover:bg-rose-700 transition"
          >
            Retry
          </button>
        </div>
      ) : products.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-12 text-center space-y-4">
          <div className="w-16 h-16 rounded-2xl bg-sky-50 text-sky-600 flex items-center justify-center mx-auto">
            <Layers className="w-8 h-8" />
          </div>
          <h2 className="text-lg font-bold text-slate-800">No Products in this Category Yet</h2>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Products for {categoryTitle} are currently being updated. Browse all commercial print products or launch the online studio.
          </p>
          <div className="flex items-center justify-center gap-3 pt-2">
            <Link
              href="/products"
              className="px-4 py-2.5 rounded-xl border border-slate-300 hover:bg-slate-50 text-slate-700 font-bold text-xs transition"
            >
              Browse All Products
            </Link>
            <Link
              href="/design"
              className="px-4 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-bold text-xs transition shadow-sm"
            >
              Open Design Studio
            </Link>
          </div>
        </div>
      ) : (
        <section aria-labelledby="category-products" className="space-y-4">
          <h2 id="category-products" className="text-xl font-semibold tracking-tight text-slate-900">
            Browse products
          </h2>
          <ul className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4 lg:gap-x-6">
            {products.map((product) => {
              const primaryImage =
                product.images?.find((image) => image.is_primary)?.url || product.images?.[0]?.url || product.featured_image_url;

              return (
                <li key={product.id} className="min-w-0">
                  <Link
                    href={`/products/${encodeURIComponent(product.slug)}`}
                    aria-label={`Browse templates for ${product.name}`}
                    className="group block h-full rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-violet-600"
                  >
                    <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-slate-100 p-3 transition group-hover:border-violet-300 group-hover:shadow-md sm:p-5">
                      {primaryImage ? (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img
                          src={primaryImage}
                          alt=""
                          className="h-full w-full object-contain transition-transform motion-safe:group-hover:scale-105"
                          loading="lazy"
                          decoding="async"
                        />
                      ) : (
                        <Layers aria-hidden="true" className="h-9 w-9 text-slate-400" />
                      )}
                    </div>
                    <h3 className="mt-2.5 break-words text-sm font-semibold text-slate-900 group-hover:text-violet-700">
                      {product.name}
                    </h3>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
