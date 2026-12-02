'use client';

import { useState, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import ProductForm from '@/components/admin/products/ProductForm';
import type { ProductPricingMode } from '@/components/admin/products/productForm/types';
import { apiClient } from '@/services/api/client';
import { API_ENDPOINTS } from '@/services/api/endpoints';
import type { PricingCalculationResult } from '@/types/pricing';

interface PricingProduct {
  id: string;
  name: string;
  sku?: string;
  min_quantity?: number;
  is_active?: boolean;
  width_mm?: number | null;
  height_mm?: number | null;
  printing_pricing?: { mode?: ProductPricingMode } | null;
}

const money = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });
const inputClass = 'mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-sky-600';
const optionFields = [
  { name: 'gsm', label: 'Paper GSM' },
  { name: 'printing_sides', label: 'Printing configuration' },
  { name: 'folding_style', label: 'Folding style' },
];

function QuoteForm({ product }: { product: PricingProduct }) {
  const mode = product.printing_pricing?.mode;
  const fields = mode === 'square_metre'
    ? [
        { name: 'width_mm', label: 'Width (mm)', defaultValue: product.width_mm },
        { name: 'height_mm', label: 'Height (mm)', defaultValue: product.height_mm },
      ]
    : (mode === 'quantity' ? [] : optionFields);
  const quote = useMutation({
    mutationFn: async (form: FormData) => {
      const selectedOptions = Object.fromEntries(
        fields.map(({ name }) => [name, String(form.get(name) ?? '').trim()]).filter(([, value]) => value)
      );
      const { data } = await apiClient.post<{ data: PricingCalculationResult }>(API_ENDPOINTS.PRICING_CALCULATE, {
        product_id: product.id,
        quantity: Number(form.get('quantity')),
        selected_options: selectedOptions,
      });
      return data.data;
    },
  });

  function calculate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    quote.mutate(new FormData(event.currentTarget));
  }

  const errorData = isAxiosError(quote.error) ? quote.error.response?.data : undefined;
  const result = quote.data;

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <h2 className="text-lg font-semibold text-slate-900">Test a product price</h2>
      <p className="mt-1 text-sm text-slate-600">{product.name} · AUD · Delivery calculated separately</p>
      <form onSubmit={calculate} onChange={() => { if (!quote.isPending) quote.reset(); }} className="mt-4 space-y-4">
        <fieldset disabled={quote.isPending} className="grid gap-4 sm:grid-cols-2">
          <label className="text-sm font-medium text-slate-700">
            Quantity
            <input className={inputClass} type="number" name="quantity" min={product.min_quantity || 1} step={1} placeholder={String(product.min_quantity || 1)} required />
          </label>
          {fields.map(({ name, label, ...field }) => (
            <label key={name} className="text-sm font-medium text-slate-700">
              {label}
              {mode === 'square_metre' ? (
                <input className={inputClass} name={name} type="number" min="0.01" step="any"
                  defaultValue={'defaultValue' in field ? field.defaultValue ?? undefined : undefined} required />
              ) : (
                <input className={inputClass} name={name} placeholder="Product default" />
              )}
            </label>
          ))}
        </fieldset>
        <button type="submit" disabled={quote.isPending} className="rounded-lg bg-sky-700 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-60">
          {quote.isPending ? 'Calculating…' : 'Calculate price'}
        </button>
      </form>
      {quote.isError && (
        <p role="alert" className="mt-4 text-sm text-rose-700">
          {errorData?.errors?.pricing?.[0] || errorData?.message || 'Could not calculate this price. Please try again.'}
        </p>
      )}
      {result && (
        <dl aria-live="polite" className="mt-5 space-y-2 border-t border-slate-200 pt-4 text-sm text-slate-700">
          <div className="flex justify-between"><dt>Subtotal excl. GST</dt><dd>{money.format(result.subtotal_ex_gst)}</dd></div>
          <div className="flex justify-between"><dt>GST</dt><dd>{money.format(result.gst_amount)}</dd></div>
          <div className="flex justify-between font-bold text-slate-900"><dt>Total incl. GST</dt><dd>{money.format(result.total_inc_gst)}</dd></div>
        </dl>
      )}
    </section>
  );
}

export default function AdminPricingPage() {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [editing, setEditing] = useState(false);
  const [savedProductName, setSavedProductName] = useState('');
  const products = useQuery({
    queryKey: ['admin-pricing-products'],
    queryFn: async () => {
      const { data } = await apiClient.get<{ data: PricingProduct[] }>(API_ENDPOINTS.ADMIN_PRODUCTS, { params: { summary: 1 } });
      return data.data;
    },
  });

  const searchTerm = search.trim().toLowerCase();
  const visibleProducts = (products.data ?? []).filter((product) =>
    [product.name, product.sku].some((value) => value?.toLowerCase().includes(searchTerm))
  );
  const selectedProduct = products.data?.find((product) => product.id === selectedId) ?? visibleProducts[0];

  if (editing && selectedProduct) {
    return (
      <main className="p-5 md:p-8">
        <button type="button" onClick={() => setEditing(false)} className="mb-4 text-sm font-semibold text-sky-700 hover:underline">
          Back to Pricing Rules
        </button>
        <ProductForm
          key={selectedProduct.id}
          mode="edit"
          productId={selectedProduct.id}
          initialTab="pricing"
          onCancel={() => setEditing(false)}
          onSuccess={() => {
            setSavedProductName(selectedProduct.name);
            setEditing(false);
            void products.refetch();
          }}
        />
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-6xl space-y-6 p-5 md:p-8">
      <header>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Pricing Rules &amp; Matrix</h1>
        <p className="mt-1 text-sm text-slate-600">Edit product pricing and test the rates used at checkout.</p>
      </header>

      {savedProductName && (
        <p role="status" className="rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          Pricing saved for {savedProductName}.
        </p>
      )}

      <div className="grid items-start gap-5 lg:grid-cols-2">
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-lg font-semibold text-slate-900">Product pricing</h2>
          {products.isLoading ? (
            <p role="status" className="mt-4 text-sm text-slate-600">Loading products…</p>
          ) : products.isError ? (
            <div role="alert" className="mt-4 space-y-2 text-sm text-rose-700">
              <p>{isAxiosError(products.error) && products.error.response?.status === 403 ? 'Your account needs Products access to manage product pricing.' : 'Could not load products.'}</p>
              <button type="button" onClick={() => void products.refetch()} className="font-semibold underline">Retry</button>
            </div>
          ) : (
            <div className="mt-4 space-y-4">
              <label className="block text-sm font-medium text-slate-700">
                Search products
                <input type="search" className={inputClass} value={search} onChange={(event) => { setSearch(event.target.value); setSelectedId(''); }} placeholder="Product name or SKU" />
              </label>
              {selectedProduct ? (
                <>
                  <label className="block text-sm font-medium text-slate-700">
                    Product
                    <select className={inputClass} value={selectedProduct.id} onChange={(event) => setSelectedId(event.target.value)}>
                      {visibleProducts.map((product) => (
                        <option key={product.id} value={product.id}>
                          {product.name}{product.sku ? ' · ' + product.sku : ''}{product.is_active === false ? ' (inactive)' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="button" onClick={() => { setSavedProductName(''); setEditing(true); }} className="rounded-lg border border-sky-700 px-4 py-2 text-sm font-semibold text-sky-700 hover:bg-sky-50">
                    Edit pricing rules
                  </button>
                </>
              ) : <p className="text-sm text-slate-600">No matching products.</p>}
            </div>
          )}
        </section>

        {selectedProduct && <QuoteForm key={selectedProduct.id} product={selectedProduct} />}
      </div>
    </main>
  );
}
