'use client';

import React, { useEffect, useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { getAuthToken } from '@/utils/storageHelper';
import { FormActions, LoadingState } from '@/components/admin/shared';
import { BasicInformation } from './BasicInformation';
import { ProductContent } from './ProductContent';
import { ProductMedia } from './ProductMedia';
import { ProductConfiguration } from './ProductConfiguration';
import { ProductAttributes } from './ProductAttributes';
import { ProductVariants } from './ProductVariants';
import { ProductPricing } from './ProductPricing';
import { ProductPrintDimensions } from './ProductPrintDimensions';
import { ProductTemplates } from './ProductTemplates';
import { ProductInventory } from './ProductInventory';
import { ProductShipping } from './ProductShipping';
import { ProductSeo } from './ProductSeo';
import { ProductFormData, FormErrors, CategoryOption } from './types';
import {
  ArrowLeft,
  CheckCircle2,
  AlertCircle,
  Eye,
  FileText,
  Sliders,
  Image as ImageIcon,
  Package,
  Search,
  ChevronRight,
  ChevronLeft,
  Save,
} from 'lucide-react';
import Link from 'next/link';

const API_URL =
  process.env.NEXT_PUBLIC_API_URL ??
  'http://127.0.0.1:8000/api/v1';

export interface ProductFormProps {
  mode: 'create' | 'edit';
  productId?: string;
  initialData?: any;
  initialTab?: FormTab;
  onSuccess?: (savedProduct: any) => void;
  onCancel?: () => void;
}

const defaultInitialForm: ProductFormData = {
  name: '',
  slug: '',
  sku: '',
  category_id: '',
  category_ids: [],
  product_type: 'standard_print',
  short_description: '',
  description: '',
  featured_image_url: '',
  media: {
    front: [],
    back: [],
  },
  min_quantity: 1,
  turnaround_days: 5,
  allow_custom_design: true,
  allow_customer_upload: true,
  is_active: true,
  is_featured: false,
  status: 'draft',
  attributes: [],
  variants: [],
  base_price: '',
  sale_price: '',
  cost_price: '',
  pricing_tiers: [],
  sqm_pricing: null,
  weight_pricing: {
    enabled: false,
    unit_weight_kg: '',
    price_per_kg: '',
    min_billable_weight_kg: '',
    tiers: [],
  },
  folding_pricing: null,
  lamination_pricing: { enabled: false, price_per_unit: 0 },
  adhesive_pricing: { enabled: false, price_per_unit: 0 },
  printing_pricing: { mode: 'quantity', enabled: false, options: [] },
  sides_count: 1,
  sides: [
    {
      side_number: 1,
      name: 'Front',
      type: 'front',
      sort_order: 1,
      is_active: true,
      print_areas: [],
    }
  ],
  width_mm: null,
  height_mm: null,
  margin_mm: 0,
  bleed_mm: 0,
  safe_area_mm: 0,
  artwork_module: {
    enabled: false,
    type: 'generic',
    shape: 'rectangle',
    cut_line_color: '#ef4444',
    customer_note: '',
    customer_size: { enabled: false, min_width_mm: 50, max_width_mm: 1000, min_height_mm: 50, max_height_mm: 1000 },
    auto_resize: {
      enabled: false,
      allow_custom_size: false,
      sizes: [],
    },
  },
  print_layout: null,
  design_template_ids: [],
  track_inventory: false,
  stock_quantity: 0,
  low_stock_threshold: 10,
  weight_kg: '',
  packaging: null,
  meta_title: '',
  meta_description: '',
};

type FormTab = 'general' | 'pricing' | 'inventory' | 'seo' | string;

const normalizeProduct = (p: any): ProductFormData => ({
  name: p.name || '',
  slug: p.slug || '',
  sku: p.sku || '',
  category_id: p.category_id || p.category?.id || (Array.isArray(p.categories) && p.categories[0]?.id ? p.categories[0].id : ''),
  category_ids: Array.isArray(p.category_ids) && p.category_ids.length > 0
    ? p.category_ids
    : (Array.isArray(p.categories) && p.categories.length > 0
        ? p.categories.map((c: any) => c.id)
        : (p.category_id ? [p.category_id] : [])),
  product_type: p.product_type || 'standard_print',
  short_description: p.short_description || '',
  description: p.description || '',
  featured_image_url: p.featured_image_url || '',
  media: {
    front: p.media?.front ? p.media.front.map((img: any) => img.url).filter((url: string) => url !== p.featured_image_url) : (Array.isArray(p.images) ? p.images.filter((i: any) => i.side === 'front').map((img: any) => img.url).filter((url: string) => url !== p.featured_image_url) : []),
    back: p.media?.back ? p.media.back.map((img: any) => img.url) : (Array.isArray(p.images) ? p.images.filter((i: any) => i.side === 'back').map((img: any) => img.url) : []),
  },
  min_quantity: typeof p.min_quantity === 'number' ? p.min_quantity : 1,
  turnaround_days: typeof p.turnaround_days === 'number' ? p.turnaround_days : 3,
  allow_custom_design: p.allow_custom_design !== false,
  allow_customer_upload: p.allow_customer_upload !== false,
  is_active: p.is_active !== false,
  is_featured: Boolean(p.is_featured),
  status: p.status || (p.is_active ? 'published' : 'draft'),
  attributes: Array.isArray(p.attributes) ? p.attributes : [],
  variants: Array.isArray(p.variants) ? p.variants : [],
  base_price: (typeof p.base_price === 'number' && p.base_price > 0)
    ? p.base_price
    : (parseFloat(p.base_price) > 0
        ? parseFloat(p.base_price)
        : (p.starting_price ? parseFloat(p.starting_price) : (p.display_price ? parseFloat(p.display_price) : 0))),
  sale_price: p.sale_price !== null && p.sale_price !== undefined && p.sale_price !== '' ? parseFloat(p.sale_price) : '',
  cost_price: p.cost_price !== null && p.cost_price !== undefined && p.cost_price !== '' ? parseFloat(p.cost_price) : '',
  pricing_tiers: Array.isArray(p.pricing_tiers) ? p.pricing_tiers : [],
  sides_count: Array.isArray(p.sides) && p.sides.length > 0 ? p.sides.length : 1,
  sides: Array.isArray(p.sides) && p.sides.length > 0
    ? p.sides.map((side: any) => ({
      id: side.id,
      side_number: side.side_number,
      name: side.name,
      type: side.type,
      sort_order: side.sort_order,
      is_active: side.is_active !== false,
      background_color: side.background_color,
      background_image_url: side.background_image_url,
      preview_image_url: side.preview_image_url,
      mockup_image_url: side.mockup_image_url,
      print_areas: Array.isArray(side.print_areas) ? side.print_areas : [],
    }))
    : [
      {
        side_number: 1,
        name: 'Front',
        type: 'front',
        sort_order: 1,
        is_active: true,
        print_areas: [],
      }
    ],
  width_mm: p.width_mm !== null && p.width_mm !== undefined && p.width_mm !== '' ? parseFloat(p.width_mm) : null,
  height_mm: p.height_mm !== null && p.height_mm !== undefined && p.height_mm !== '' ? parseFloat(p.height_mm) : null,
  margin_mm: p.margin_mm !== null && p.margin_mm !== undefined && p.margin_mm !== '' ? parseFloat(p.margin_mm) : 0,
  bleed_mm: p.bleed_mm !== null && p.bleed_mm !== undefined && p.bleed_mm !== '' ? parseFloat(p.bleed_mm) : 0,
  safe_area_mm: p.safe_area_mm !== null && p.safe_area_mm !== undefined && p.safe_area_mm !== '' ? parseFloat(p.safe_area_mm) : 0,
  artwork_module: {
    enabled: Boolean(p.artwork_module?.enabled),
    type: p.artwork_module?.type || 'generic',
    shape: p.artwork_module?.shape || 'rectangle',
    cut_line_color: p.artwork_module?.cut_line_color || '#ef4444',
    customer_note: p.artwork_module?.customer_note || '',
    customer_size: {
      enabled: Boolean(p.artwork_module?.customer_size?.enabled),
      min_width_mm: Number(p.artwork_module?.customer_size?.min_width_mm) || 50,
      max_width_mm: Number(p.artwork_module?.customer_size?.max_width_mm) || 1000,
      min_height_mm: Number(p.artwork_module?.customer_size?.min_height_mm) || 50,
      max_height_mm: Number(p.artwork_module?.customer_size?.max_height_mm) || 1000,
    },
    auto_resize: {
      enabled: Boolean(p.artwork_module?.auto_resize?.enabled),
      allow_custom_size: Boolean(p.artwork_module?.auto_resize?.allow_custom_size),
      sizes: Array.isArray(p.artwork_module?.auto_resize?.sizes)
        ? p.artwork_module.auto_resize.sizes.map((s: any, idx: number) => ({
            id: String(s.id || `size-${idx}-${Date.now()}`),
            name: String(s.name || `Size ${idx + 1}`),
            width_mm: Number(s.width_mm) || 210,
            height_mm: Number(s.height_mm) || 297,
            bleed_mm: s.bleed_mm !== undefined && s.bleed_mm !== null && s.bleed_mm !== '' ? Number(s.bleed_mm) : null,
            safe_area_mm: s.safe_area_mm !== undefined && s.safe_area_mm !== null && s.safe_area_mm !== '' ? Number(s.safe_area_mm) : null,
            is_default: Boolean(s.is_default),
          }))
        : [],
    },
  },
  print_layout: p.print_layout ?? null,
  folding_pricing: p.folding_pricing ?? null,
  lamination_pricing: p.lamination_pricing ?? { enabled: false, price_per_unit: 0 },
  adhesive_pricing: p.adhesive_pricing ?? { enabled: false, price_per_unit: 0 },
  printing_pricing: p.printing_pricing ?? null,
  sqm_pricing: p.sqm_pricing ?? p.printing_pricing?.sqm_pricing ?? null,
  weight_pricing: p.weight_pricing ?? p.printing_pricing?.weight_pricing ?? {
    enabled: false,
    unit_weight_kg: '',
    price_per_kg: '',
    min_billable_weight_kg: '',
    tiers: [],
  },
  design_template_ids: Array.isArray(p.design_template_ids) ? p.design_template_ids : [],
  track_inventory: Boolean(p.track_inventory),
  stock_quantity: typeof p.stock_quantity === 'number' ? p.stock_quantity : 0,
  low_stock_threshold: typeof p.low_stock_threshold === 'number' ? p.low_stock_threshold : 10,
  weight_kg: p.weight_kg ?? '',
  packaging: p.packaging ? { ...p.packaging, gsm: p.packaging.gsm ?? '', unit_g: p.packaging.unit_g ?? '' } : null,
  meta_title: p.meta_title || '',
  meta_description: p.meta_description || '',
});

export const ProductForm: React.FC<ProductFormProps> = ({
  mode,
  productId,
  initialData,
  initialTab = 'general',
  onSuccess,
  onCancel,
}) => {
  const router = useRouter();

  const [formData, setFormData] = useState<ProductFormData>(defaultInitialForm);
  const [categories, setCategories] = useState<CategoryOption[]>([]);
  const [categoriesLoading, setCategoriesLoading] = useState<boolean>(true);

  const [currentTab, setCurrentTab] = useState<FormTab>(initialTab);
  const [loading, setLoading] = useState<boolean>(Boolean(mode === 'edit' && !initialData));
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isSavingDraft, setIsSavingDraft] = useState<boolean>(false);
  const [errors, setErrors] = useState<FormErrors>({});
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const TABS = useMemo(() => {
    const baseTabs: { id: FormTab; label: string; icon: React.FC<{ className?: string }> }[] = [
      { id: 'general', label: '1. General Details', icon: FileText },
    ];

    formData.sides.forEach((side, index) => {
      baseTabs.push({
        id: `side_${index}`,
        label: `${index + 2}. ${side.name || `Side ${index + 1}`}`,
        icon: ImageIcon,
      });
    });

    const offset = formData.sides.length + 2;
    baseTabs.push(
      { id: 'pricing', label: `${offset}. Attributes & Pricing`, icon: Sliders },
      { id: 'inventory', label: `${offset + 1}. Inventory & Shipping`, icon: Package },
      { id: 'seo', label: `${offset + 2}. SEO & Storefront`, icon: Search }
    );

    return baseTabs;
  }, [formData.sides]);

  // Load categories
  useEffect(() => {
    let isMounted = true;
    const fetchCategories = async () => {
      try {
        setCategoriesLoading(true);
        const token = getAuthToken();
        const res = await fetch(`${API_URL}/admin/categories`, {
          headers: {
            Accept: 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        });
        const json = await res.json();
        if (isMounted) {
          if (json.success && Array.isArray(json.data)) {
            setCategories(json.data);
          } else if (Array.isArray(json)) {
            setCategories(json);
          }
        }
      } catch (err) {
        console.warn('Could not load admin categories, trying fallback:', err);
        try {
          const fallbackRes = await fetch(`${API_URL}/categories`);
          const fallbackJson = await fallbackRes.json();
          if (isMounted && fallbackJson.data) {
            setCategories(fallbackJson.data);
          }
        } catch {
          // ignore
        }
      } finally {
        if (isMounted) setCategoriesLoading(false);
      }
    };

    fetchCategories();
    return () => {
      isMounted = false;
    };
  }, []);

  const handleCreateCategory = async (name: string): Promise<{ id: string; name: string; slug?: string } | null> => {
    try {
      const token = getAuthToken();
      const res = await fetch(`${API_URL}/admin/categories`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        credentials: 'include',
        body: JSON.stringify({ name: name.trim(), is_active: true }),
      });
      const json = await res.json();
      if (!res.ok || !json.data) {
        throw new Error(json.message || 'Failed to create category');
      }
      const newCat = {
        id: json.data.id,
        name: json.data.name,
        slug: json.data.slug,
      };
      setCategories((prev) => [...prev, newCat]);
      setFormData((prev) => {
        const nextIds = [...(prev.category_ids || []), newCat.id];
        return {
          ...prev,
          category_ids: nextIds,
          category_id: prev.category_id || newCat.id,
        };
      });
      setNotice({
        type: 'success',
        text: `Category "${newCat.name}" created and assigned.`,
      });
      return newCat;
    } catch (err: any) {
      console.error('Error creating category:', err);
      throw err;
    }
  };

  // Normalize and load initial data
  useEffect(() => {
    if (initialData) {
      setFormData(normalizeProduct(initialData));
      setLoading(false);
      return;
    }

    if (mode === 'edit') {
      if (!productId) {
        setLoading(false);
        return;
      }

      setLoading(true);
      const token = getAuthToken();

      fetch(`${API_URL}/admin/products/${productId}`, {
        headers: {
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then((json) => {
          if (json.success && json.data) {
            setFormData(normalizeProduct(json.data));
          } else if (json.data) {
            setFormData(normalizeProduct(json.data));
          } else if (json.id) {
            setFormData(normalizeProduct(json));
          }
        })
        .catch((err) => {
          console.error('Failed to fetch product for editing:', err);
          setNotice({ type: 'error', text: 'Could not load product details for editing.' });
        })
        .finally(() => setLoading(false));
    } else {
      setLoading(false);
    }
  }, [mode, productId, initialData]);

  const validate = (): boolean => {
    const errs: FormErrors = {};
    if (!formData.name.trim()) errs.name = 'Product name is required.';
    if (!formData.sku.trim()) errs.sku = 'SKU is required.';
    const effectiveCategoryIds = formData.category_ids?.length ? formData.category_ids : (formData.category_id ? [formData.category_id] : []);
    if (effectiveCategoryIds.length === 0) {
      errs.category_id = 'At least one category must be assigned.';
    }
    if (formData.base_price !== '' && (formData.base_price < 0 || !Number.isFinite(formData.base_price))) {
      errs.base_price = 'Base price must be zero or greater.';
    }
    if (formData.printing_pricing?.mode === 'square_metre'
      && !(Number(formData.sqm_pricing?.price_per_sqm) > 0)
      && !(formData.sqm_pricing?.material_rates?.some((rate) => rate.name.trim() && Number(rate.price_per_sqm) > 0))) {
      errs.base_price = 'Enter a rate greater than zero per square metre.';
    }
    if (formData.sqm_pricing?.sizes?.some((size) => !size.name.trim() || !(Number(size.width_mm) > 0 && Number(size.height_mm) > 0))) {
      errs.base_price = 'Enter a name, width and height for each Square Metre size, or remove the incomplete row.';
    }
    if (formData.sqm_pricing?.material_rates?.some((rate) => !rate.name.trim() || !(Number(rate.price_per_sqm) > 0))) {
      errs.base_price = 'Enter a material name and a positive per-square-metre rate for each material, or remove the incomplete row.';
    }
    const customerSize = formData.artwork_module.customer_size;
    if (customerSize?.enabled) {
      const minWidth = Number(customerSize.min_width_mm);
      const maxWidth = Number(customerSize.max_width_mm);
      const minHeight = Number(customerSize.min_height_mm);
      const maxHeight = Number(customerSize.max_height_mm);
      if (![minWidth, maxWidth, minHeight, maxHeight].every((value) => Number.isFinite(value) && value > 0)
        || maxWidth < minWidth || maxHeight < minHeight) {
        errs.customer_size = 'Enter positive minimum and maximum dimensions. Each maximum must be at least its minimum.';
      }
    }
    const printing = formData.printing_pricing;
    const paperTiers = [
      ...Object.values(printing?.options ?? {}).flatMap((option) => option.tiers ?? []),
      ...Object.values(printing?.gsm_options ?? {}).flatMap((stock) => [
        ...(stock.tiers ?? []),
        ...Object.values(stock.side_tiers ?? {}).flat(),
      ]),
    ];
    const folding = formData.folding_pricing;
    const foldingTiers = [...(folding?.tiers ?? []), ...Object.values(folding?.options ?? {}).flatMap((option) => option.tiers ?? [])];
    if (formData.pricing_tiers.some((tier) => tier.minQuantity === '' || tier.price === '')) {
      errs.base_price = 'Enter a quantity and price for each Quantity tier, or remove the incomplete row.';
    } else if (paperTiers.some((tier) => tier.quantity === '' || tier.total_price === '')) {
      errs.base_price = 'Enter a quantity and total price for each Paper / GSM tier, or remove the incomplete row.';
    } else if (foldingTiers.some((tier) => tier.min_quantity === '' || tier.charge === '')) {
      errs.base_price = 'Enter a quantity and charge for each folding tier, or remove the incomplete row.';
    } else if (formData.weight_pricing?.tiers?.some((tier) => tier.min_weight_kg === '' || tier.price_per_kg === '')) {
      errs.base_price = 'Enter a minimum weight and rate for each weight tier, or remove the incomplete row.';
    }
    if (formData.min_quantity < 1) errs.min_quantity = 'Minimum quantity must be at least 1.';
    if (formData.turnaround_days < 1) errs.turnaround_days = 'Turnaround time must be at least 1 day.';

    if (formData.width_mm !== null && formData.width_mm !== undefined && (isNaN(formData.width_mm) || formData.width_mm <= 0)) {
      errs.width_mm = 'Width must be greater than 0 mm.';
    }
    if (formData.height_mm !== null && formData.height_mm !== undefined && (isNaN(formData.height_mm) || formData.height_mm <= 0)) {
      errs.height_mm = 'Height must be greater than 0 mm.';
    }
    if (formData.margin_mm !== null && formData.margin_mm !== undefined && (isNaN(formData.margin_mm) || formData.margin_mm < 0)) {
      errs.margin_mm = 'Margin cannot be negative.';
    }
    if (formData.bleed_mm !== null && formData.bleed_mm !== undefined && (isNaN(formData.bleed_mm) || formData.bleed_mm < 0)) {
      errs.bleed_mm = 'Bleed cannot be negative.';
    }
    if (formData.safe_area_mm !== null && formData.safe_area_mm !== undefined && (isNaN(formData.safe_area_mm) || formData.safe_area_mm < 0)) {
      errs.safe_area_mm = 'Safe area cannot be negative.';
    }

    const pack = formData.packaging;
    if (pack) {
      if (pack.mode === 'gsm' && !(Number(formData.width_mm) > 0 && Number(formData.height_mm) > 0)) {
        errs.packaging = 'Enter the finished product width and height in mm before using GSM.';
      }
      for (const key of ['length', 'width', 'height'] as const) {
        if (!pack[key] || pack[key] <= 0 || pack[key] > 105) errs['packaging.' + key] = 'Enter a dimension above 0 and up to 105 cm.';
      }
      if (!Number.isInteger(pack.capacity) || Number(pack.capacity) < 1) errs['packaging.capacity'] = 'Enter a positive whole number.';
      if (pack.empty_g === '' || pack.empty_g < 0 || pack.empty_g >= 22000) errs['packaging.empty_g'] = 'Enter the empty box weight in grams.';
      const field = pack.mode === 'gsm' ? 'gsm' : 'unit_g';
      if (!(Number(pack[field]) > 0)) errs['packaging.' + field] = 'Enter a positive value.';
      if (pack.mode === 'manual' && Number(pack.unit_g) + Number(pack.empty_g) > 22000) errs.packaging = 'One packed item exceeds the 22 kg parcel limit.';
    }
    setErrors(errs);

    if (Object.keys(errs).length > 0) {
      if (errs.name || errs.sku || errs.min_quantity || errs.turnaround_days) {
        setCurrentTab('general');
      } else if (errs.base_price) {
        setCurrentTab('pricing');
      } else if (Object.keys(errs).some(k => k.startsWith('packaging'))) {
        setCurrentTab('inventory');
      } else if (errs.width_mm || errs.height_mm || errs.margin_mm || errs.bleed_mm || errs.safe_area_mm || errs.customer_size) {
        setCurrentTab('general');
      }
    }

    return Object.keys(errs).length === 0;
  };

  const handleSubmit = async (saveAsDraft: boolean = false) => {
    if (!validate()) {
      setNotice({ type: 'error', text: 'Please correct the highlighted fields before saving.' });
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    if (saveAsDraft) {
      setIsSavingDraft(true);
    } else {
      setIsSubmitting(true);
    }
    setNotice(null);

    const isDataUri = formData.featured_image_url?.startsWith('data:');
    const featuredUrlToSend = isDataUri ? null : formData.featured_image_url || null;
    const token = getAuthToken();

    // Helper to detect correct file extension from blob MIME type
    const getExtFromMime = (mime: string) => {
      if (mime.includes('svg')) return 'svg';
      if (mime.includes('pdf')) return 'pdf';
      if (mime.includes('tiff') || mime.includes('tif')) return 'tif';
      if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
      if (mime.includes('webp')) return 'webp';
      return 'png';
    };

    // Ensure all side background images that are data URIs get uploaded to server
    const processedSides = await Promise.all(
      formData.sides.map(async (side, sIdx) => {
        let bgUrl = side.background_image_url;
        if (bgUrl && bgUrl.startsWith('data:')) {
          try {
            const blob = await fetch(bgUrl).then((r) => r.blob());
            const ext = getExtFromMime(blob.type);
            const uploadFormData = new FormData();
            uploadFormData.append('image', blob, `side_${sIdx + 1}_bg.${ext}`);
            const uploadRes = await fetch(`${API_URL}/designer/uploads/canvas-image`, {
              method: 'POST',
              headers: {
                Accept: 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
              },
              body: uploadFormData,
            });
            const uploadJson = await uploadRes.json();
            if (uploadJson.success && uploadJson.data?.url) {
              bgUrl = uploadJson.data.url;
            }
          } catch (e) {
            console.warn('Failed to upload side background image:', e);
          }
        }
        return {
          ...side,
          background_image_url: bgUrl || undefined,
          print_areas: side.print_areas.map((pa) => ({ ...pa })),
        };
      })
    );

    // Sync permanent URLs back to local state
    setFormData((prev) => ({ ...prev, sides: processedSides }));

    // Calculate effective base price from weight pricing (if enabled) or auto-derive
    let calculatedBasePrice = Number(formData.base_price) || 0;
    const pricingMode = formData.printing_pricing?.mode;
    if (!pricingMode && formData.weight_pricing?.enabled && formData.weight_pricing.price_per_kg) {
      const uW = Number(formData.weight_pricing.unit_weight_kg) || 0.5;
      const minW = Number(formData.weight_pricing.min_billable_weight_kg) || 0;
      const r = Number(formData.weight_pricing.price_per_kg) || 20;
      calculatedBasePrice = Math.round(Math.max(uW, minW) * r * 100) / 100;
    }
    if (calculatedBasePrice <= 0) {
      if ((!pricingMode || pricingMode === 'quantity') && formData.pricing_tiers?.length > 0) {
        const firstTier = Number(formData.pricing_tiers[0]?.price) || 0;
        if (firstTier > 0) calculatedBasePrice = firstTier;
      }
      if (calculatedBasePrice <= 0 && (!pricingMode || pricingMode === 'paper') && formData.printing_pricing) {
        const gsmOpts = formData.printing_pricing.gsm_options || [];
        for (const gsm of gsmOpts) {
          if (gsm.tiers && gsm.tiers.length > 0) {
            const minT = gsm.tiers.reduce((min, t) => {
              const p = Number(t.total_price || t.per_card_price || 0);
              return p > 0 && (min === 0 || p < min) ? p : min;
            }, 0);
            if (minT > 0) {
              calculatedBasePrice = minT;
              break;
            }
          }
        }
        if (calculatedBasePrice <= 0) {
          const sideOpts = formData.printing_pricing.options || [];
          for (const side of sideOpts) {
            if (side.tiers && side.tiers.length > 0) {
              const minT = side.tiers.reduce((min, t) => {
                const p = Number(t.total_price || t.per_card_price || 0);
                return p > 0 && (min === 0 || p < min) ? p : min;
              }, 0);
              if (minT > 0) {
                calculatedBasePrice = minT;
                break;
              }
            }
          }
        }
      }
      if (calculatedBasePrice <= 0 && formData.sqm_pricing?.enabled) {
        const sqmRate = Number(formData.sqm_pricing.price_per_sqm) || 0;
        if (sqmRate > 0) calculatedBasePrice = sqmRate;
      }
    }

    const payload = {
      name: formData.name.trim(),
      slug: formData.slug.trim() || formData.name.toLowerCase().replace(/\s+/g, '-'),
      sku: formData.sku.trim().toUpperCase(),
      category_id: formData.category_id || (formData.category_ids?.length ? formData.category_ids[0] : null),
      category_ids: formData.category_ids?.length ? formData.category_ids : (formData.category_id ? [formData.category_id] : []),
      product_type: formData.product_type,
      short_description: formData.short_description || null,
      description: formData.description || null,
      min_quantity: Number(formData.min_quantity) || 1,
      turnaround_days: Number(formData.turnaround_days) || 3,
      base_price: calculatedBasePrice,
      sale_price: formData.sale_price !== '' && formData.sale_price !== null ? Number(formData.sale_price) : null,
      cost_price: formData.cost_price !== '' && formData.cost_price !== null ? Number(formData.cost_price) : null,
      featured_image_url: featuredUrlToSend,
      width_mm: typeof formData.width_mm === 'number' && !isNaN(formData.width_mm) ? formData.width_mm : null,
      height_mm: typeof formData.height_mm === 'number' && !isNaN(formData.height_mm) ? formData.height_mm : null,
      margin_mm: typeof formData.margin_mm === 'number' && !isNaN(formData.margin_mm) ? formData.margin_mm : 0,
      bleed_mm: typeof formData.bleed_mm === 'number' && !isNaN(formData.bleed_mm) ? formData.bleed_mm : 0,
      safe_area_mm: typeof formData.safe_area_mm === 'number' && !isNaN(formData.safe_area_mm) ? formData.safe_area_mm : 0,
      artwork_module: formData.artwork_module,
      print_layout: formData.print_layout ?? null,
      folding_pricing: formData.folding_pricing ?? null,
      lamination_pricing: formData.lamination_pricing ?? { enabled: false, price_per_unit: 0 },
      adhesive_pricing: {
        enabled: Boolean(formData.adhesive_pricing?.enabled),
        price_per_unit: Number(formData.adhesive_pricing?.price_per_unit) || 0,
      },
      weight_pricing: formData.weight_pricing ?? null,
      weight_kg: formData.weight_pricing?.unit_weight_kg || formData.weight_kg || 0.5,
      packaging: formData.packaging ? {
        ...formData.packaging,
        unit_g: formData.packaging.mode === 'manual' ? formData.packaging.unit_g : null,
        gsm: formData.packaging.mode === 'gsm' ? formData.packaging.gsm : null,
      } : null,
      printing_pricing: formData.printing_pricing
        ? {
            ...formData.printing_pricing,
            sqm_pricing: formData.sqm_pricing ?? formData.printing_pricing.sqm_pricing ?? null,
            weight_pricing: formData.weight_pricing ?? null,
          }
        : formData.sqm_pricing || formData.weight_pricing
        ? {
            enabled: false,
            options: [],
            sqm_pricing: formData.sqm_pricing ?? null,
            weight_pricing: formData.weight_pricing ?? null,
          }
        : null,
      sqm_pricing: formData.sqm_pricing ?? null,
      attributes: formData.attributes ?? [],
      pricing_tiers: formData.pricing_tiers ?? [],
      sides: processedSides,
      status: saveAsDraft ? 'draft' : formData.is_active ? 'published' : 'draft',
      is_active: saveAsDraft ? false : formData.is_active,
      is_featured: formData.is_featured,
      allow_custom_design: formData.allow_custom_design,
      allow_customer_upload: formData.allow_customer_upload,
      meta_title: formData.meta_title || null,
      meta_description: formData.meta_description || null,
    };

    const isEdit = mode === 'edit' && productId;
    const url = isEdit ? `${API_URL}/admin/products/${productId}` : `${API_URL}/admin/products`;
    const method = isEdit ? 'PATCH' : 'POST';

    try {

      const res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
      });

      const responseText = await res.text();
      let result: any = null;
      try {
        result = JSON.parse(responseText);
      } catch {
        result = { message: responseText };
      }

      if (!res.ok || !result?.success) {
        if (result?.errors) {
          const fieldErrors: FormErrors = {};
          Object.keys(result.errors).forEach((key) => {
            fieldErrors[key] = Array.isArray(result.errors[key]) ? result.errors[key][0] : result.errors[key];
          });
          setErrors(fieldErrors);
          if (Object.keys(fieldErrors).some(k => k.startsWith('packaging'))) setCurrentTab('inventory');
        }
        throw new Error(result?.message || `Product save failed (HTTP ${res.status}).`);
      }

      const savedProduct = result.data;
      const targetId = savedProduct?.id || productId;

      // Helper to detect correct file extension from blob MIME type
      const getExtFromMime = (mime: string) => {
        if (mime.includes('svg')) return 'svg';
        if (mime.includes('pdf')) return 'pdf';
        if (mime.includes('tiff') || mime.includes('tif')) return 'tif';
        if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
        if (mime.includes('webp')) return 'webp';
        return 'png';
      };

      // Upload featured image
      if (isDataUri && targetId) {
        try {
          const blob = await fetch(formData.featured_image_url).then((r) => r.blob());
          const ext = getExtFromMime(blob.type);
          const imageFormData = new FormData();
          imageFormData.append('image', blob, `featured_image.${ext}`);
          imageFormData.append('is_featured', '1');
          imageFormData.append('side', 'front');
          imageFormData.append('alt_text', formData.name);

          await fetch(`${API_URL}/admin/products/${targetId}/images`, {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: imageFormData,
          });
        } catch (imgErr) {
          console.warn('Could not upload featured image asset:', imgErr);
        }
      }

      // Upload front media
      if (targetId && formData.media.front.length > 0) {
        for (let i = 0; i < formData.media.front.length; i++) {
          const galleryUrl = formData.media.front[i];
          if (galleryUrl.startsWith('data:')) {
            try {
              const blob = await fetch(galleryUrl).then((r) => r.blob());
              const ext = getExtFromMime(blob.type);
              const imageFormData = new FormData();
              imageFormData.append('image', blob, `front_media_${i}.${ext}`);
              imageFormData.append('is_featured', '0');
              imageFormData.append('side', 'front');
              imageFormData.append('alt_text', `${formData.name} - Front Media ${i + 1}`);

              await fetch(`${API_URL}/admin/products/${targetId}/images`, {
                method: 'POST',
                headers: {
                  Accept: 'application/json',
                  ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
                body: imageFormData,
              });
            } catch (imgErr) {
              console.warn(`Could not upload front media image ${i}:`, imgErr);
            }
          }
        }
      }

      // Upload back media
      if (targetId && formData.media.back.length > 0) {
        for (let i = 0; i < formData.media.back.length; i++) {
          const galleryUrl = formData.media.back[i];
          if (galleryUrl.startsWith('data:')) {
            try {
              const blob = await fetch(galleryUrl).then((r) => r.blob());
              const ext = getExtFromMime(blob.type);
              const imageFormData = new FormData();
              imageFormData.append('image', blob, `back_media_${i}.${ext}`);
              imageFormData.append('is_featured', '0');
              imageFormData.append('side', 'back');
              imageFormData.append('alt_text', `${formData.name} - Back Media ${i + 1}`);

              await fetch(`${API_URL}/admin/products/${targetId}/images`, {
                method: 'POST',
                headers: {
                  Accept: 'application/json',
                  ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
                body: imageFormData,
              });
            } catch (imgErr) {
              console.warn(`Could not upload back media image ${i}:`, imgErr);
            }
          }
        }
      }

      setNotice({
        type: 'success',
        text: isEdit ? 'Product updated successfully!' : 'Product created successfully!',
      });

      if (savedProduct) {
        setFormData(normalizeProduct(savedProduct));
      }

      onSuccess?.(savedProduct);

      if (mode === 'create' && savedProduct?.id) {
        router.push(`/admin/products/${savedProduct.id}/edit`);
      }
    } catch (err: any) {
      console.error('Product save error:', err);
      setNotice({ type: 'error', text: err.message || 'An error occurred while saving.' });
    } finally {
      setIsSubmitting(false);
      setIsSavingDraft(false);
    }
  };

  const nextTab = () => {
    const currentIndex = TABS.findIndex((t) => t.id === currentTab);
    if (currentIndex < TABS.length - 1) {
      setCurrentTab(TABS[currentIndex + 1].id);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const prevTab = () => {
    const currentIndex = TABS.findIndex((t) => t.id === currentTab);
    if (currentIndex > 0) {
      setCurrentTab(TABS[currentIndex - 1].id);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  if (loading) {
    return <LoadingState message="Loading product details…" className="py-24" />;
  }

  return (
    <div className="w-full max-w-6xl mx-auto space-y-5 pb-16 font-sans select-none">
      {/* Sticky Header Bar */}
      <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4 sticky top-4 z-20 backdrop-blur-md bg-white/95">
        <div className="flex items-center gap-3">
          <Link
            href="/admin/products"
            className="p-2 text-gray-500 hover:text-gray-900 bg-gray-50 hover:bg-gray-100 border border-gray-200 rounded-xl transition-colors"
            title="Back to products list"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <div>
            <h1 className="text-base font-extrabold text-gray-900 tracking-tight flex items-center gap-2">
              <span>{mode === 'create' ? 'Create Print Product' : formData.name || 'Edit Product'}</span>
              <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border ${formData.is_active ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-amber-50 text-amber-700 border-amber-200'}`}>
                {formData.is_active ? 'Published' : 'Draft'}
              </span>
            </h1>
            <p className="text-[11px] text-gray-400">
              {mode === 'create' ? 'Configure details in organized tabs below' : `SKU: ${formData.sku || 'N/A'}`}
            </p>
          </div>
        </div>

        {/* Quick Action Buttons */}
        <div className="flex items-center gap-2">
          {mode === 'edit' && formData.slug && (
            <Link
              href={`/products/${formData.slug}`}
              target="_blank"
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-gray-700 bg-white border border-gray-200 rounded-xl hover:bg-gray-50 transition-colors"
            >
              <Eye className="w-3.5 h-3.5 text-gray-500" />
              <span className="hidden sm:inline">Storefront</span>
            </Link>
          )}

          <button
            type="button"
            onClick={() => handleSubmit(true)}
            disabled={isSubmitting || isSavingDraft}
            className="px-3.5 py-2 text-xs font-semibold text-gray-700 bg-white border border-gray-300 rounded-xl hover:bg-gray-50 transition-all disabled:opacity-50"
          >
            {isSavingDraft ? 'Saving Draft…' : 'Save Draft'}
          </button>

          <button
            type="button"
            onClick={() => handleSubmit(false)}
            disabled={isSubmitting || isSavingDraft}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-xs transition-all disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{isSubmitting ? 'Saving…' : mode === 'create' ? 'Publish Product' : 'Save Changes'}</span>
          </button>
        </div>
      </div>

      {/* Notice Banner */}
      {notice && (
        <div
          className={`p-4 rounded-xl border flex items-center justify-between gap-3 animate-in fade-in duration-200 ${notice.type === 'success'
            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
            : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
        >
          <div className="flex items-center gap-2.5 text-xs font-medium">
            {notice.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            )}
            <span>{notice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-xs font-bold opacity-60 hover:opacity-100"
          >
            ✕
          </button>
        </div>
      )}

      {/* Tab Navigation Pill Bar */}
      <div className="bg-white p-1.5 rounded-2xl border border-gray-200 shadow-xs flex items-center overflow-x-auto gap-1">
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = currentTab === tab.id;
          const hasError =
            (tab.id === 'general' && (errors.name || errors.sku || errors.min_quantity || errors.turnaround_days)) ||
            (tab.id === 'pricing' && errors.base_price);

          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setCurrentTab(tab.id)}
              className={`
                flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition-all
                ${isActive
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-gray-600 hover:text-gray-900 hover:bg-gray-100/70'}
              `}
            >
              <Icon className={`w-4 h-4 ${isActive ? 'text-white' : 'text-gray-400'}`} />
              <span>{tab.label}</span>
              {hasError && (
                <span className="w-2 h-2 rounded-full bg-rose-500 ring-2 ring-white ml-0.5" />
              )}
            </button>
          );
        })}
      </div>

      {/* Tabbed Content Form */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmit(false);
        }}
        className="space-y-6"
      >
        {/* TAB 1: General Details */}
        {currentTab === 'general' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <BasicInformation
              formData={formData}
              setFormData={setFormData}
              errors={errors}
              categories={categories}
              categoriesLoading={categoriesLoading}
              onCreateCategory={handleCreateCategory}
            />
            <ProductContent formData={formData} setFormData={setFormData} errors={errors} />
            <ProductConfiguration formData={formData} setFormData={setFormData} errors={errors} />
            <ProductPrintDimensions formData={formData} setFormData={setFormData} errors={errors} />
          </div>
        )}

        {/* DYNAMIC SIDE TABS */}
        {formData.sides.map((side, index) => {
          const tabId = `side_${index}`;
          if (currentTab !== tabId) return null;

          return (
            <div key={tabId} className="space-y-6 animate-in fade-in duration-150">
              <ProductMedia
                formData={formData}
                setFormData={setFormData}
                sideIndex={index}
                onSelectSide={(targetIndex) => setCurrentTab(`side_${targetIndex}`)}
              />
              {index === 0 && <ProductTemplates formData={formData} setFormData={setFormData} />}
            </div>
          );
        })}

        {/* TAB 4: Attributes & Pricing */}
        {currentTab === 'pricing' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <ProductPricing formData={formData} setFormData={setFormData} errors={errors} />
            <ProductAttributes formData={formData} setFormData={setFormData} />
            <ProductVariants formData={formData} setFormData={setFormData} />
          </div>
        )}

        {/* TAB 5: Inventory & Shipping */}
        {currentTab === 'inventory' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <ProductInventory formData={formData} setFormData={setFormData} />
            <ProductShipping formData={formData} setFormData={setFormData} errors={errors} />
          </div>
        )}

        {/* TAB 6: SEO & Storefront */}
        {currentTab === 'seo' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <ProductSeo formData={formData} setFormData={setFormData} errors={errors} />
          </div>
        )}

        {/* Bottom Step Navigation & Actions */}
        <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-xs flex items-center justify-between gap-4">
          <div>
            {currentTab !== 'general' ? (
              <button
                type="button"
                onClick={prevTab}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-gray-700 bg-white border border-gray-300 rounded-xl hover:bg-gray-50 transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
                <span>Previous Tab</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onCancel || (() => router.push('/admin/products'))}
                className="px-4 py-2 text-xs font-semibold text-gray-500 hover:text-gray-800 transition-colors"
              >
                Cancel
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {currentTab !== 'seo' ? (
              <button
                type="button"
                onClick={nextTab}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-blue-600 bg-blue-50 border border-blue-200 rounded-xl hover:bg-blue-100/70 transition-colors"
              >
                <span>Next Tab</span>
                <ChevronRight className="w-4 h-4" />
              </button>
            ) : null}

            <button
              type="submit"
              disabled={isSubmitting || isSavingDraft}
              className="inline-flex items-center gap-1.5 px-5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-xs transition-all disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{isSubmitting ? 'Saving…' : mode === 'create' ? 'Publish Product' : 'Save Product'}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};

export default ProductForm;
