'use client';

import React, { useState, useMemo } from 'react';
import { FormSection, FormGrid, AdminNumberInput } from '@/components/admin/shared';
import {
  ProductFormData,
  ProductPricingMode,
  FormErrors,
  PricingTierItem,
  FoldingPricingConfig,
  FoldingPricingTier,
  FoldingPricingMethod,
  FoldingOptionConfig,
  PrintingPricingConfig,
  PrintingSideConfig,
  PrintingPricingTier,
  GsmOptionConfig,
  GsmPricingTier,
  SqmPricingConfig,
  AreaSizeConfiguration,
  SqmMaterialRate,
  WeightPricingConfig,
  WeightPricingTier,
} from './types';
import {
  Plus,
  Trash2,
  DollarSign,
  Layers,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Info,
  Check,
  AlertCircle,
  Edit2,
  X,
  Star,
  CheckCircle2,
  Sliders,
  HelpCircle,
  Printer,
  Copy,
  Maximize2,
  Calculator,
  Scale,
} from 'lucide-react';

interface ProductPricingProps {
  formData: ProductFormData;
  setFormData: React.Dispatch<React.SetStateAction<ProductFormData>>;
  errors: FormErrors;
}

const configurationPresetClass = 'inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1.5 text-xs font-semibold text-sky-800 hover:bg-sky-100';
const addConfigurationClass = 'inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700';

function isCompletePrintingTier(tier: PrintingPricingTier) {
  return Number(tier.quantity) > 0 && tier.total_price !== '';
}

interface PricingPreviewProps {
  quantity: number | '';
  minimum: number;
  quantities: number[];
  unitLabel: string;
  unitPrice: number;
  setupFee?: number;
  onQuantityChange: (quantity: number | '') => void;
}

function PricingPreview({ quantity, minimum, quantities, unitLabel, unitPrice, setupFee = 0, onQuantityChange }: PricingPreviewProps) {
  const hasQuantity = typeof quantity === 'number' && Number.isInteger(quantity) && quantity >= minimum;
  const subtotal = unitPrice * Number(quantity) + setupFee;
  return (
    <div className="space-y-3 rounded-xl border border-sky-200 bg-sky-50/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs font-semibold text-sky-950">
          <Calculator aria-hidden="true" className="h-4 w-4" />
          Live calculation
        </div>
        <div className="flex flex-wrap gap-1.5" aria-label="Preview quantities">
          {quantities.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={quantity === option}
              onClick={() => onQuantityChange(option)}
              className={`rounded-md border px-2 py-1 text-xs font-medium ${quantity === option ? 'border-sky-600 bg-sky-600 text-white' : 'border-sky-200 bg-white text-sky-800 hover:border-sky-500'}`}
            >
              {option.toLocaleString()}
            </button>
          ))}
        </div>
      </div>
      <div className="grid items-end gap-3 sm:grid-cols-[8rem_1fr]">
        <AdminNumberInput label="Preview quantity" placeholder="Enter quantity" min={minimum} step={1} value={quantity} onChange={onQuantityChange} />
        <dl aria-live="polite" className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-slate-700">
          <div><dt>Per {unitLabel}</dt><dd className="font-semibold tabular-nums">${unitPrice.toFixed(4)}</dd></div>
          {setupFee > 0 && <div><dt>Setup fee</dt><dd className="font-semibold tabular-nums">${setupFee.toFixed(2)}</dd></div>}
          <div><dt>Subtotal excl. GST</dt><dd className="font-bold tabular-nums">{hasQuantity ? `$${subtotal.toFixed(2)}` : '—'}</dd></div>
        </dl>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. FOLDING CONSTANTS & HELPERS
// ─────────────────────────────────────────────────────────────────────────────

export const STANDARD_FOLDING_TYPES = [
  { value: 'no_fold', label: 'No Folding (Flat Sheet)', defaultCharge: 0, defaultMethod: 'per_order' as FoldingPricingMethod },
  { value: 'half_fold', label: 'Half Fold', defaultCharge: 10, defaultMethod: 'per_order' as FoldingPricingMethod },
  { value: 'tri_fold', label: 'Tri-Fold / Letter Fold', defaultCharge: 15, defaultMethod: 'quantity_based' as FoldingPricingMethod },
  { value: 'z_fold', label: 'Z-Fold', defaultCharge: 15, defaultMethod: 'quantity_based' as FoldingPricingMethod },
  { value: 'gate_fold', label: 'Gate Fold', defaultCharge: 20, defaultMethod: 'quantity_based' as FoldingPricingMethod },
  { value: 'double_parallel_fold', label: 'Double Parallel Fold', defaultCharge: 20, defaultMethod: 'quantity_based' as FoldingPricingMethod },
  { value: 'custom_fold', label: 'Custom Fold', defaultCharge: 25, defaultMethod: 'quantity_based' as FoldingPricingMethod },
];

/**
 * Returns fresh instances of example folding tiers to prevent mutating shared state.
 */
export const createDefaultExampleTiers = (): FoldingPricingTier[] => [
  { id: `ftier_1_${Date.now()}_1`, min_quantity: 100, max_quantity: 249, charge: 10.00 },
  { id: `ftier_2_${Date.now()}_2`, min_quantity: 250, max_quantity: 499, charge: 20.00 },
  { id: `ftier_3_${Date.now()}_3`, min_quantity: 500, max_quantity: 999, charge: 35.00 },
  { id: `ftier_4_${Date.now()}_4`, min_quantity: 1000, max_quantity: null, charge: 60.00 },
];

export const DEFAULT_EXAMPLE_TIERS = createDefaultExampleTiers();

export const createDefaultInitialFoldingOptions = (): FoldingOptionConfig[] => [
  {
    id: 'no_fold',
    name: 'No Folding (Flat Sheet)',
    type: 'no_fold',
    active: true,
    is_active: true,
    is_default: true,
    pricing_method: 'per_order',
    charge: 0,
    tiers: [],
  },
  {
    id: 'half_fold',
    name: 'Half Fold',
    type: 'half_fold',
    active: true,
    is_active: true,
    is_default: false,
    pricing_method: 'per_order',
    charge: 10,
    tiers: [],
  },
  {
    id: 'tri_fold',
    name: 'Tri-Fold / Letter Fold',
    type: 'tri_fold',
    active: true,
    is_active: true,
    is_default: false,
    pricing_method: 'quantity_based',
    charge: 15,
    tiers: createDefaultExampleTiers(),
  },
];

export const DEFAULT_INITIAL_OPTIONS = createDefaultInitialFoldingOptions();

/**
 * Normalizes folding options from Record or Array into a clean array.
 * Ensures active/is_active consistency and guarantees exactly one default option.
 */
export function normalizeFoldingOptions(
  raw: Record<string, FoldingOptionConfig> | FoldingOptionConfig[] | undefined
): FoldingOptionConfig[] {
  if (!raw) return [];
  let list: FoldingOptionConfig[] = [];

  if (Array.isArray(raw)) {
    list = raw.map((opt, idx) => {
      const isAct = opt.active !== false && opt.is_active !== false;
      return {
        ...opt,
        id: opt.id || opt.type || `opt_${idx}`,
        name: opt.name || STANDARD_FOLDING_TYPES.find((t) => t.value === opt.type)?.label || 'Folding Option',
        type: opt.type || opt.id || 'custom_fold',
        active: isAct,
        is_active: isAct,
        is_default: Boolean(opt.is_default),
        pricing_method: opt.pricing_method || 'quantity_based',
        charge: opt.charge ?? '',
        tiers: Array.isArray(opt.tiers)
          ? opt.tiers.map((t) => ({ ...t }))
          : opt.pricing_method === 'quantity_based'
            ? createDefaultExampleTiers()
            : [],
      };
    });
  } else {
    list = Object.entries(raw).map(([key, opt], idx) => {
      const isAct = opt.active !== false && opt.is_active !== false;
      return {
        ...opt,
        id: opt.id || key,
        name: opt.name || STANDARD_FOLDING_TYPES.find((t) => t.value === (opt.type || key))?.label || key,
        type: opt.type || key,
        active: isAct,
        is_active: isAct,
        is_default: Boolean(opt.is_default),
        pricing_method: opt.pricing_method || 'quantity_based',
        charge: opt.charge ?? '',
        tiers: Array.isArray(opt.tiers)
          ? opt.tiers.map((t) => ({ ...t }))
          : opt.pricing_method === 'quantity_based'
            ? createDefaultExampleTiers()
            : [],
      };
    });
  }

  // Ensure only one default exists
  let defaultFound = false;
  list = list.map((opt) => {
    if (opt.is_default) {
      if (!defaultFound && opt.is_active) {
        defaultFound = true;
        return opt;
      }
      return { ...opt, is_default: false };
    }
    return opt;
  });

  if (!defaultFound && list.length > 0) {
    const firstActiveIdx = list.findIndex((o) => o.is_active);
    if (firstActiveIdx !== -1) {
      list[firstActiveIdx] = { ...list[firstActiveIdx], is_default: true };
    } else {
      list[0] = { ...list[0], is_default: true };
    }
  }

  return list;
}

/**
 * Robust validation for folding tiers.
 */
export function validateFoldingTiers(tiers: FoldingPricingTier[]): string[] {
  const errs: string[] = [];
  if (!tiers || tiers.length === 0) {
    errs.push('Quantity-based pricing requires at least one quantity tier.');
    return errs;
  }

  tiers.forEach((tier, index) => {
    const tierNum = index + 1;
    const min = Number(tier.min_quantity);
    if (!Number.isInteger(min) || min < 1) {
      errs.push(`Tier #${tierNum}: Minimum quantity must be a positive integer.`);
    }

    if (tier.max_quantity !== null && tier.max_quantity !== '' && tier.max_quantity !== undefined) {
      const max = Number(tier.max_quantity);
      if (!Number.isInteger(max)) {
        errs.push(`Tier #${tierNum}: Maximum quantity must be an integer.`);
      } else if (max < min) {
        errs.push(`Tier #${tierNum}: Maximum quantity (${max}) must be greater than or equal to minimum quantity (${min}).`);
      }
    }

    const charge = Number(tier.charge);
    if (tier.charge === '' || !Number.isFinite(charge) || charge < 0) {
      errs.push(`Tier #${tierNum}: Folding charge must be a finite, non-negative number.`);
    }
  });

  // Sort a copy by min_quantity to detect overlaps regardless of display order
  const sorted = [...tiers]
    .map((t, originalIndex) => ({
      ...t,
      originalIndex,
      min: Number(t.min_quantity) || 0,
      max:
        t.max_quantity === null || t.max_quantity === '' || t.max_quantity === undefined
          ? Infinity
          : Number(t.max_quantity) || 0,
    }))
    .sort((a, b) => a.min - b.min);

  for (let i = 0; i < sorted.length - 1; i++) {
    const current = sorted[i];
    const next = sorted[i + 1];

    if (current.max >= next.min) {
      const maxDisplay = current.max === Infinity ? 'Unlimited' : current.max;
      errs.push(
        `Quantity ranges overlap: Tier #${current.originalIndex + 1} (${current.min}–${maxDisplay}) overlaps with Tier #${next.originalIndex + 1} (starts at ${next.min}).`
      );
    }
  }

  return errs;
}

/**
 * Calculate next tier without creating overlapping tiers or arbitrarily mutating unlimited ranges.
 */
export function calculateNextNonOverlappingTier(tiers: FoldingPricingTier[]): FoldingPricingTier[] {
  if (!tiers || tiers.length === 0) {
    return [
      {
        id: `ftier_${Date.now()}`,
        min_quantity: 100,
        max_quantity: 249,
        charge: 10.00,
      },
    ];
  }

  const updated = tiers.map((t) => ({ ...t }));
  const openEndedIdx = updated.findIndex(
    (t) => t.max_quantity === null || t.max_quantity === '' || t.max_quantity === undefined
  );

  if (openEndedIdx !== -1) {
    const openTier = updated[openEndedIdx];
    const openMin = Math.max(1, Number(openTier.min_quantity) || 100);
    const step = openMin >= 1000 ? 1500 : 500;
    const newCap = openMin + step - 1;

    updated[openEndedIdx] = {
      ...openTier,
      max_quantity: newCap,
    };

    const newMin = newCap + 1;
    const lastCharge = typeof openTier.charge === 'number' ? openTier.charge : 10;
    const newTier: FoldingPricingTier = {
      id: `ftier_${Date.now()}`,
      min_quantity: newMin,
      max_quantity: null,
      charge: Number((lastCharge * 1.5).toFixed(2)),
    };

    return [...updated, newTier];
  }

  const highestMax = Math.max(
    ...updated.map((t) => (typeof t.max_quantity === 'number' ? t.max_quantity : Number(t.min_quantity) || 0))
  );

  const newMin = highestMax + 1;
  const lastTier = updated[updated.length - 1];
  const lastCharge = typeof lastTier?.charge === 'number' ? lastTier.charge : 10;
  const newTier: FoldingPricingTier = {
    id: `ftier_${Date.now()}`,
    min_quantity: newMin,
    max_quantity: null,
    charge: Number((lastCharge * 1.5).toFixed(2)),
  };

  return [...updated, newTier];
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. PRINTING CONFIGURATION CONSTANTS & HELPERS
// ─────────────────────────────────────────────────────────────────────────────

export const STANDARD_PRINTING_SIDE_PRESETS = [
  { value: 'front_only', label: 'Single-Sided (Front Only)', sideType: 'front_only' },
  { value: 'front_back', label: 'Double-Sided (Front & Back)', sideType: 'front_back' },
  { value: 'pull_up_banner_standard', label: 'Standard Pull-Up Banner (850 × 2000 mm)', sideType: 'pull_up_banner' },
  { value: 'pull_up_banner_wide', label: 'Wide Pull-Up Banner (1000 × 2000 mm)', sideType: 'pull_up_banner' },
  { value: 'pull_up_banner_double', label: 'Double-Sided Pull-Up Banner', sideType: 'pull_up_banner' },
  { value: 'big_banner_vinyl', label: 'Big Banner (Heavy-Duty Vinyl)', sideType: 'big_banner' },
  { value: 'big_banner_mesh', label: 'Big Banner (Outdoor Mesh)', sideType: 'big_banner' },
  { value: 'custom', label: 'Custom Side / Page Option', sideType: 'custom' },
];

/**
 * Returns fresh instances of default Pull-Up Banner quantity tiers (1, 2, 3, 5, 10 units).
 */
export const createDefaultPullUpBannerTiers = (): PrintingPricingTier[] => [
  { id: `ptier_${Date.now()}_b1`, quantity: 1, total_price: 166.00, per_card_price: 166.00, label: 'Single Unit' },
  { id: `ptier_${Date.now()}_b2`, quantity: 2, total_price: 260.00, per_card_price: 130.00, label: '2 Units ($130/ea)' },
  { id: `ptier_${Date.now()}_b3`, quantity: 3, total_price: 360.00, per_card_price: 120.00, label: '3 Units ($120/ea)' },
  { id: `ptier_${Date.now()}_b4`, quantity: 5, total_price: 550.00, per_card_price: 110.00, label: '5 Units ($110/ea)' },
  { id: `ptier_${Date.now()}_b5`, quantity: 10, total_price: 1000.00, per_card_price: 100.00, label: '10 Units ($100/ea)' },
];

/**
 * Returns fresh instances of default Big Banner quantity tiers (1, 2, 5, 10 units).
 */
export const createDefaultBigBannerTiers = (): PrintingPricingTier[] => [
  { id: `ptier_${Date.now()}_bb1`, quantity: 1, total_price: 220.00, per_card_price: 220.00, label: '1 Big Banner' },
  { id: `ptier_${Date.now()}_bb2`, quantity: 2, total_price: 380.00, per_card_price: 190.00, label: '2 Big Banners ($190/ea)' },
  { id: `ptier_${Date.now()}_bb3`, quantity: 5, total_price: 850.00, per_card_price: 170.00, label: '5 Big Banners ($170/ea)' },
  { id: `ptier_${Date.now()}_bb4`, quantity: 10, total_price: 1500.00, per_card_price: 150.00, label: '10 Big Banners ($150/ea)' },
];

/**
 * Returns fresh instances of default single-sided fixed total tiers.
 */
export const createDefaultPrintingSingleTiers = (): PrintingPricingTier[] => [
  { id: `ptier_${Date.now()}_1`, quantity: 100, total_price: 25.00, per_card_price: 0.25, label: 'Starter' },
  { id: `ptier_${Date.now()}_2`, quantity: 250, total_price: 40.00, per_card_price: 0.16, label: 'Standard' },
  { id: `ptier_${Date.now()}_3`, quantity: 500, total_price: 60.00, per_card_price: 0.12, label: 'Popular' },
  { id: `ptier_${Date.now()}_4`, quantity: 1000, total_price: 95.00, per_card_price: 0.095, label: 'Best Value' },
];

/**
 * Returns fresh instances of default double-sided fixed total tiers.
 */
export const createDefaultPrintingDoubleTiers = (): PrintingPricingTier[] => [
  { id: `ptier_${Date.now()}_5`, quantity: 100, total_price: 35.00, per_card_price: 0.35, label: 'Starter' },
  { id: `ptier_${Date.now()}_6`, quantity: 250, total_price: 55.00, per_card_price: 0.22, label: 'Standard' },
  { id: `ptier_${Date.now()}_7`, quantity: 500, total_price: 85.00, per_card_price: 0.17, label: 'Popular' },
  { id: `ptier_${Date.now()}_8`, quantity: 1000, total_price: 135.00, per_card_price: 0.135, label: 'Best Value' },
];

export const createInitialPrintingOptions = (): PrintingSideConfig[] => [
  {
    id: 'front_only',
    name: 'Single-Sided (Front Only)',
    side_type: 'front_only',
    is_active: true,
    active: true,
    is_default: true,
    tiers: createDefaultPrintingSingleTiers(),
  },
  {
    id: 'front_back',
    name: 'Double-Sided (Front & Back)',
    side_type: 'front_back',
    is_active: true,
    active: true,
    is_default: false,
    tiers: createDefaultPrintingDoubleTiers(),
  },
];

/**
 * Ensures that both Front Only (single-sided) and Back (double-sided) options are present.
 * If raw data only has one side option (e.g. only Front Only), this guarantees Double-Sided (Front & Back)
 * is also present so the admin can configure both sides alongside GSM.
 */
export function ensureStandardPrintingSideOptions(list: PrintingSideConfig[]): PrintingSideConfig[] {
  if (!list || list.length === 0) {
    return createInitialPrintingOptions();
  }

  let updated = [...list];

  const hasFront = updated.some(
    (opt) =>
      opt.id === 'front_only' ||
      opt.side_type === 'front_only' ||
      (opt.name && (opt.name.toLowerCase().includes('front') || opt.name.toLowerCase().includes('single')))
  );

  const hasBack = updated.some(
    (opt) =>
      opt.id === 'front_back' ||
      opt.side_type === 'front_back' ||
      (opt.name && (opt.name.toLowerCase().includes('back') || opt.name.toLowerCase().includes('double')))
  );

  if (!hasFront) {
    updated.unshift({
      id: 'front_only',
      name: 'Single-Sided (Front Only)',
      side_type: 'front_only',
      is_active: true,
      active: true,
      is_default: !updated.some((o) => o.is_default),
      tiers: createDefaultPrintingSingleTiers(),
    });
  }

  if (!hasBack) {
    const frontIdx = updated.findIndex(
      (opt) =>
        opt.id === 'front_only' ||
        opt.side_type === 'front_only' ||
        (opt.name && (opt.name.toLowerCase().includes('front') || opt.name.toLowerCase().includes('single')))
    );

    const backOption: PrintingSideConfig = {
      id: 'front_back',
      name: 'Double-Sided (Front & Back)',
      side_type: 'front_back',
      is_active: true,
      active: true,
      is_default: false,
      tiers: createDefaultPrintingDoubleTiers(),
    };

    if (frontIdx !== -1) {
      updated.splice(frontIdx + 1, 0, backOption);
    } else {
      updated.push(backOption);
    }
  }

  return updated;
}

/**
 * Normalizes printing configuration options.
 * Guarantees active/is_active consistency and strictly one default option.
 */
export function normalizePrintingOptions(
  raw: PrintingSideConfig[] | Record<string, PrintingSideConfig> | undefined
): PrintingSideConfig[] {
  if (!raw) return [];
  let list: PrintingSideConfig[] = [];

  if (Array.isArray(raw)) {
    list = raw.map((opt, idx) => {
      const isAct = opt.is_active !== false && opt.active !== false;
      return {
        ...opt,
        id: opt.id || `print_opt_${idx}`,
        name: opt.name || `Option ${idx + 1}`,
        side_type: opt.side_type || 'custom',
        is_active: isAct,
        active: isAct,
        is_default: Boolean(opt.is_default),
        tiers: Array.isArray(opt.tiers)
          ? opt.tiers.map((t) => {
            const qty = t.quantity === '' || t.quantity == null ? '' : Number(t.quantity);
            const total = t.total_price === '' || t.total_price == null ? '' : Number(t.total_price);
            return {
              ...t,
              id: t.id || `ptier_${Date.now()}_${Math.random()}`,
              quantity: qty,
              total_price: total,
              per_card_price: Number(qty) > 0 ? Number(total) / Number(qty) : 0,
              label: t.label || '',
            };
          })
          : [],
      };
    });
  } else {
    list = Object.entries(raw).map(([key, opt], idx) => {
      const isAct = opt.is_active !== false && opt.active !== false;
      return {
        ...opt,
        id: opt.id || key,
        name: opt.name || key,
        side_type: opt.side_type || 'custom',
        is_active: isAct,
        active: isAct,
        is_default: Boolean(opt.is_default),
        tiers: Array.isArray(opt.tiers)
          ? opt.tiers.map((t) => {
            const qty = t.quantity === '' || t.quantity == null ? '' : Number(t.quantity);
            const total = t.total_price === '' || t.total_price == null ? '' : Number(t.total_price);
            return {
              ...t,
              id: t.id || `ptier_${Date.now()}_${Math.random()}`,
              quantity: qty,
              total_price: total,
              per_card_price: Number(qty) > 0 ? Number(total) / Number(qty) : 0,
              label: t.label || '',
            };
          })
          : [],
      };
    });
  }

  // Ensure only one default exists among active options
  let defaultFound = false;
  list = list.map((opt) => {
    if (opt.is_default) {
      if (!defaultFound && opt.is_active) {
        defaultFound = true;
        return opt;
      }
      return { ...opt, is_default: false };
    }
    return opt;
  });

  if (!defaultFound && list.length > 0) {
    const firstActiveIdx = list.findIndex((o) => o.is_active);
    if (firstActiveIdx !== -1) {
      list[firstActiveIdx] = { ...list[firstActiveIdx], is_default: true };
    } else {
      list[0] = { ...list[0], is_default: true };
    }
  }

  return list;
}

/**
 * Validates fixed-total printing quantity tiers for positive integers, unique quantities, and non-negative prices.
 */
export function validatePrintingTiers(tiers: PrintingPricingTier[]): string[] {
  const errs: string[] = [];
  if (!tiers || tiers.length === 0) {
    errs.push('At least one quantity tier must be configured for this printing configuration.');
    return errs;
  }

  const seenQuantities = new Set<number>();
  tiers.forEach((tier, index) => {
    const num = index + 1;
    const qty = Number(tier.quantity);
    if (!Number.isInteger(qty) || qty < 1) {
      errs.push(`Tier #${num}: Quantity must be a positive integer.`);
    } else if (seenQuantities.has(qty)) {
      errs.push(`Tier #${num}: Duplicate quantity (${qty}) found. Each quantity tier must have a unique quantity.`);
    } else {
      seenQuantities.add(qty);
    }

    const price = Number(tier.total_price);
    if (tier.total_price === '' || !Number.isFinite(price) || price < 0) {
      errs.push(`Tier #${num}: Fixed total price must be a finite, non-negative number.`);
    }
  });

  return errs;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2.5 GSM CONFIGURATION CONSTANTS & HELPERS
// ─────────────────────────────────────────────────────────────────────────────

export const STANDARD_GSM_PRESETS = [
  { value: '128_gsm', gsm: 128, label: '128 GSM', defaultStock: 'Standard Paper' },
  { value: '150_gsm', gsm: 150, label: '150 GSM', defaultStock: 'Gloss Art Paper' },
  { value: '170_gsm', gsm: 170, label: '170 GSM', defaultStock: 'Silk / Matte Paper' },
  { value: '250_gsm', gsm: 250, label: '250 GSM', defaultStock: 'Premium Card' },
  { value: '300_gsm', gsm: 300, label: '300 GSM', defaultStock: 'Heavy Cardstock' },
  { value: '350_gsm', gsm: 350, label: '350 GSM', defaultStock: 'Ultra-Heavy Board' },
  { value: 'custom_gsm', gsm: 0, label: 'Custom GSM', defaultStock: '' },
];

/**
 * Automatically creates standard quantity tiers (100, 250, 500, 1000) scaled according to GSM weight.
 * Lighter paper (e.g. 128 GSM) is priced lower, while heavier cardstock (350 GSM) is priced proportionally higher.
 */
export const createDefaultGsmTiers = (
  gsmInput?: number | string,
  scaleFactor: number = 1.0,
  customBase100Price?: number
): PrintingPricingTier[] => {
  const gsmNum =
    typeof gsmInput === 'number'
      ? gsmInput
      : parseInt(String(gsmInput || '').replace(/[^0-9]/g, ''), 10) || 150;

  // Realistic weight-based price scaling:
  let weightRatio = 1.0;
  if (gsmNum <= 135) {
    weightRatio = 0.8; // 128 GSM
  } else if (gsmNum <= 160) {
    weightRatio = 0.9; // 150 GSM
  } else if (gsmNum <= 200) {
    weightRatio = 1.0; // 170 GSM
  } else if (gsmNum <= 270) {
    weightRatio = 1.15; // 250 GSM
  } else if (gsmNum <= 320) {
    weightRatio = 1.3; // 300 GSM
  } else {
    weightRatio = 1.5; // 350+ GSM
  }

  // Base 100-unit package price
  const base100 =
    customBase100Price !== undefined && customBase100Price > 0
      ? customBase100Price
      : Math.round(25.0 * weightRatio * scaleFactor * 100) / 100;

  // Standard volume discounts across package tiers:
  const p100 = base100;
  const p250 = Math.round(base100 * 1.6 * 100) / 100;
  const p500 = Math.round(base100 * 2.4 * 100) / 100;
  const p1000 = Math.round(base100 * 3.8 * 100) / 100;

  const timestamp = Date.now();
  return [
    {
      id: `gtier_${timestamp}_1`,
      quantity: 100,
      total_price: p100,
      per_card_price: parseFloat((p100 / 100).toFixed(4)),
      label: 'Starter',
    },
    {
      id: `gtier_${timestamp}_2`,
      quantity: 250,
      total_price: p250,
      per_card_price: parseFloat((p250 / 250).toFixed(4)),
      label: 'Standard',
    },
    {
      id: `gtier_${timestamp}_3`,
      quantity: 500,
      total_price: p500,
      per_card_price: parseFloat((p500 / 500).toFixed(4)),
      label: 'Popular',
    },
    {
      id: `gtier_${timestamp}_4`,
      quantity: 1000,
      total_price: p1000,
      per_card_price: parseFloat((p1000 / 1000).toFixed(4)),
      label: 'Best Value',
    },
  ];
};

export const createInitialGsmOptions = (): GsmOptionConfig[] => [
  {
    id: 'gsm_128',
    gsm: 128,
    name: '128 GSM',
    stock_name: 'Standard Art Paper',
    is_active: true,
    active: true,
    is_default: true,
    tiers: createDefaultGsmTiers(128),
    side_tiers: {
      front_only: createDefaultGsmTiers(128, 1.0),
      front_back: createDefaultGsmTiers(128, 1.4),
    },
  },
  {
    id: 'gsm_150',
    gsm: 150,
    name: '150 GSM',
    stock_name: 'Gloss Art Paper',
    is_active: true,
    active: true,
    is_default: false,
    tiers: createDefaultGsmTiers(150),
    side_tiers: {
      front_only: createDefaultGsmTiers(150, 1.0),
      front_back: createDefaultGsmTiers(150, 1.4),
    },
  },
];

const normalizeGsmTierList = (rawTiers: any[]): PrintingPricingTier[] => {
  if (!Array.isArray(rawTiers)) return [];
  return rawTiers.map((t) => {
    const qty = t.quantity === '' || t.quantity == null ? '' : Number(t.quantity);
    const total = t.total_price === '' || t.total_price == null ? '' : Number(t.total_price);
    return {
      ...t,
      id: t.id || `gtier_${Date.now()}_${Math.random()}`,
      quantity: qty,
      total_price: total,
      per_card_price: Number(qty) > 0 ? Number(total) / Number(qty) : 0,
      label: t.label || '',
    };
  });
};

export function normalizeGsmOptions(
  raw: GsmOptionConfig[] | Record<string, GsmOptionConfig> | undefined
): GsmOptionConfig[] {
  if (!raw) return [];
  let list: GsmOptionConfig[] = [];

  const processOpt = (opt: any, defaultId: string, defaultName: string): GsmOptionConfig => {
    const isAct = opt.is_active !== false && opt.active !== false;
    const normalizedTiers = normalizeGsmTierList(opt.tiers);
    let sideTiers: Record<string, PrintingPricingTier[]> = {};

    if (opt.side_tiers && typeof opt.side_tiers === 'object') {
      Object.entries(opt.side_tiers).forEach(([k, v]) => {
        sideTiers[k] = normalizeGsmTierList(v as any[]);
      });
    }

    if (!sideTiers.front_only && normalizedTiers.length > 0) {
      sideTiers.front_only = normalizedTiers;
    }
    if (!sideTiers.front_back && normalizedTiers.length > 0) {
      sideTiers.front_back = normalizedTiers.map((t) => {
        const doublePrice = t.total_price === '' ? '' : Math.round(t.total_price * 1.4 * 100) / 100;
        return {
          ...t,
          id: `gtier_fb_${t.quantity}`,
          total_price: doublePrice,
          per_card_price: Number(t.quantity) > 0 ? Number(doublePrice) / Number(t.quantity) : 0,
        };
      });
    }

    return {
      ...opt,
      id: opt.id || defaultId,
      name: opt.name || defaultName,
      gsm: opt.gsm !== undefined ? opt.gsm : '',
      stock_name: opt.stock_name || '',
      is_active: isAct,
      active: isAct,
      is_default: Boolean(opt.is_default),
      tiers: normalizedTiers,
      side_tiers: sideTiers,
    };
  };

  if (Array.isArray(raw)) {
    list = raw.map((opt, idx) =>
      processOpt(opt, `gsm_${idx}_${Date.now()}`, `${opt.gsm || 300} GSM`)
    );
  } else {
    list = Object.entries(raw).map(([key, opt]) =>
      processOpt(opt, key, key)
    );
  }

  // Ensure only one default exists among active options
  let defaultFound = false;
  list = list.map((opt) => {
    if (opt.is_default) {
      if (!defaultFound && opt.is_active) {
        defaultFound = true;
        return opt;
      }
      return { ...opt, is_default: false };
    }
    return opt;
  });

  if (!defaultFound && list.length > 0) {
    const firstActiveIdx = list.findIndex((o) => o.is_active);
    if (firstActiveIdx !== -1) {
      list[firstActiveIdx] = { ...list[firstActiveIdx], is_default: true };
    } else {
      list[0] = { ...list[0], is_default: true };
    }
  }

  return list;
}

export function validateGsmTiers(tiers: PrintingPricingTier[]): string[] {
  return validatePrintingTiers(tiers);
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. MAIN PRODUCT PRICING COMPONENT
// ─────────────────────────────────────────────────────────────────────────────

export const ProductPricing: React.FC<ProductPricingProps> = ({
  formData,
  setFormData,
  errors,
}) => {
  // ── A. PRINTING CONFIGURATION STATE ─────────────────────────────────────────
  const [printingPanelOpen, setPrintingPanelOpen] = useState<boolean>(true);
  const [activePrintingOptionId, setActivePrintingOptionId] = useState<string>('');
  const [isAddingPrintingOption, setIsAddingPrintingOption] = useState<boolean>(false);
  const [newPrintingOptionName, setNewPrintingOptionName] = useState<string>('Single-Sided (Front Only)');
  const [newPrintingOptionSideType, setNewPrintingOptionSideType] = useState<string>('front_only');
  const [newPrintingOptionIsDefault, setNewPrintingOptionIsDefault] = useState<boolean>(false);
  const [newPrintingOptionError, setNewPrintingOptionError] = useState<string>('');
  const [selectedSummaryQty, setSelectedSummaryQty] = useState<number | null>(null);

  const rawPrintingPricing = formData.printing_pricing;
  const printingEnabled = Boolean(rawPrintingPricing?.enabled);

  const configuredPrintingOptions: PrintingSideConfig[] = useMemo(() => {
    const list = normalizePrintingOptions(rawPrintingPricing?.options);
    if (list.length === 0 && !rawPrintingPricing?.enabled) {
      return [];
    }
    // Guarantee both Front (single-sided) and Back (double-sided) options are present
    return ensureStandardPrintingSideOptions(list);
  }, [rawPrintingPricing]);

  // Synchronize active printing option ID
  React.useEffect(() => {
    if (configuredPrintingOptions.length > 0) {
      if (!activePrintingOptionId || !configuredPrintingOptions.some((o) => o.id === activePrintingOptionId)) {
        const defaultOpt = configuredPrintingOptions.find((o) => o.is_default && o.is_active) || configuredPrintingOptions[0];
        setActivePrintingOptionId(defaultOpt.id || 'front_only');
      }
    }
  }, [configuredPrintingOptions, activePrintingOptionId]);

  const activePrintingOption = useMemo(() => {
    return configuredPrintingOptions.find((o) => o.id === activePrintingOptionId) || configuredPrintingOptions[0] || null;
  }, [configuredPrintingOptions, activePrintingOptionId]);

  const updatePrintingConfig = (
    updater: (prevOptions: PrintingSideConfig[]) => {
      options: PrintingSideConfig[];
      enabled?: boolean;
    }
  ) => {
    setFormData((prev) => {
      const baseList = configuredPrintingOptions;
      const { options: newOptions, enabled } = updater(baseList);
      const isEnabled = enabled !== undefined ? enabled : Boolean(prev.printing_pricing?.enabled);

      return {
        ...prev,
        printing_pricing: {
          ...prev.printing_pricing,
          enabled: isEnabled,
          options: newOptions,
          gsm_options: prev.printing_pricing?.gsm_options ?? configuredGsmOptions,
        },
      };
    });
  };

  const togglePrintingEnabled = (enabled: boolean) => {
    setFormData((prev) => {
      const currentOptions = normalizePrintingOptions(prev.printing_pricing?.options);
      const optionsToUse = ensureStandardPrintingSideOptions(currentOptions);
      const currentGsm = normalizeGsmOptions(prev.printing_pricing?.gsm_options);
      const gsmToUse = currentGsm.length > 0 ? currentGsm : createInitialGsmOptions();

      return {
        ...prev,
        printing_pricing: {
          ...prev.printing_pricing,
          enabled,
          options: optionsToUse,
          gsm_options: gsmToUse,
        },
      };
    });
  };

  const handleCreatePrintingOption = () => {
    setNewPrintingOptionError('');
    const trimmedName = newPrintingOptionName.trim();
    if (!trimmedName) {
      setNewPrintingOptionError('Please enter a display name for the printing configuration.');
      return;
    }

    const isDuplicate = configuredPrintingOptions.some(
      (o) =>
        (o.name || '').trim().toLowerCase() === trimmedName.toLowerCase() ||
        o.id === newPrintingOptionSideType
    );

    if (isDuplicate) {
      setNewPrintingOptionError(`A printing configuration with name "${trimmedName}" is already configured.`);
      return;
    }

    const newId = `${newPrintingOptionSideType}_${Date.now()}`;
    const defaultTiers =
      newPrintingOptionSideType.includes('pull_up')
        ? createDefaultPullUpBannerTiers()
        : newPrintingOptionSideType.includes('big_banner')
        ? createDefaultBigBannerTiers()
        : newPrintingOptionSideType === 'front_back'
        ? createDefaultPrintingDoubleTiers()
        : createDefaultPrintingSingleTiers();

    const newOpt: PrintingSideConfig = {
      id: newId,
      name: trimmedName,
      side_type: newPrintingOptionSideType,
      is_active: true,
      active: true,
      is_default: newPrintingOptionIsDefault,
      tiers: defaultTiers,
    };

    updatePrintingConfig((prev) => {
      let updatedList = [...prev];
      if (newPrintingOptionIsDefault) {
        updatedList = updatedList.map((o) => ({ ...o, is_default: false }));
      }
      return { options: [...updatedList, newOpt] };
    });

    setActivePrintingOptionId(newId);
    setIsAddingPrintingOption(false);
    setNewPrintingOptionName('Single-Sided (Front Only)');
    setNewPrintingOptionIsDefault(false);
  };

  const handleDeletePrintingOption = (optId: string) => {
    const target = configuredPrintingOptions.find((o) => o.id === optId);
    if (!target) return;

    if (configuredPrintingOptions.length <= 1) {
      alert('At least one printing configuration must remain configured while this feature is enabled.');
      return;
    }

    const hasTiers = target.tiers && target.tiers.length > 0;
    const confirmMsg = hasTiers
      ? `Are you sure you want to delete "${target.name}"? Its ${target.tiers.length} configured quantity tiers will be removed.`
      : `Are you sure you want to delete "${target.name}"?`;

    if (!window.confirm(confirmMsg)) return;

    updatePrintingConfig((prev) => {
      const remaining = prev.filter((o) => o.id !== optId);
      // If deleted option was default, elect the first remaining active option as default
      if (target.is_default && remaining.length > 0) {
        const nextActiveIdx = remaining.findIndex((o) => o.is_active);
        const idxToDefault = nextActiveIdx !== -1 ? nextActiveIdx : 0;
        remaining[idxToDefault] = { ...remaining[idxToDefault], is_default: true };
      }
      return { options: remaining };
    });

    if (activePrintingOptionId === optId) {
      const nextOpt = configuredPrintingOptions.find((o) => o.id !== optId);
      if (nextOpt) setActivePrintingOptionId(nextOpt.id);
    }
  };

  const updateActivePrintingOption = (patch: Partial<PrintingSideConfig>) => {
    if (!activePrintingOption) return;

    updatePrintingConfig((prev) => {
      const updated = prev.map((opt) => {
        if (opt.id === activePrintingOption.id) {
          const nextOpt = { ...opt, ...patch };
          if (patch.is_active !== undefined) {
            nextOpt.active = patch.is_active;
          }
          return nextOpt;
        }
        if (patch.is_default) {
          return { ...opt, is_default: false };
        }
        return opt;
      });

      // If active option was deactivated and was default, promote another active option to default
      if (patch.is_active === false && activePrintingOption.is_default) {
        const nextActive = updated.find((o) => o.is_active && o.id !== activePrintingOption.id);
        if (nextActive) {
          nextActive.is_default = true;
          const curr = updated.find((o) => o.id === activePrintingOption.id);
          if (curr) curr.is_default = false;
        }
      }

      return { options: updated };
    });
  };

  const handleAddPrintingTier = () => {
    if (!activePrintingOption) return;
    const currentTiers = activePrintingOption.tiers || [];

    const newTier: PrintingPricingTier = {
      id: `ptier_${Date.now()}_${Math.random()}`,
      quantity: '',
      total_price: '',
    };

    updateActivePrintingOption({
      tiers: [...currentTiers, newTier],
    });
  };

  const handleUpdatePrintingTier = (
    tierIdx: number,
    field: keyof PrintingPricingTier,
    val: any
  ) => {
    if (!activePrintingOption) return;
    const tiers = [...(activePrintingOption.tiers || [])];
    const target = { ...tiers[tierIdx], [field]: val };

    const qty = Number(field === 'quantity' ? val : target.quantity) || 0;
    const total = Number(field === 'total_price' ? val : target.total_price) || 0;
    // Recalculate per-card price immediately and preserve full precision internally
    target.per_card_price = Number(qty) > 0 ? Number(total) / Number(qty) : 0;

    tiers[tierIdx] = target;
    updateActivePrintingOption({ tiers });
  };

  const handleRemovePrintingTier = (tierIdx: number) => {
    if (!activePrintingOption) return;
    const tiers = (activePrintingOption.tiers || []).filter((_, i) => i !== tierIdx);
    updateActivePrintingOption({ tiers });
  };

  const handleQuickFillStandardPrintingTiers = () => {
    if (!activePrintingOption) return;
    const existing = activePrintingOption.tiers || [];
    if (existing.length > 0) {
      const confirm = window.confirm(
        'Replace current tiers with standard quantity tiers (100, 250, 500, 1000)? This will overwrite current tiers.'
      );
      if (!confirm) return;
    }

    const isBannerType =
      (activePrintingOption.name || '').toLowerCase().includes('banner') ||
      activePrintingOption.side_type?.includes('banner');

    const freshTiers = isBannerType
      ? createDefaultPullUpBannerTiers()
      : activePrintingOption.side_type === 'front_back'
      ? createDefaultPrintingDoubleTiers()
      : createDefaultPrintingSingleTiers();

    updateActivePrintingOption({ tiers: freshTiers });
  };

  const handleQuickFillBannerPrintingTiers = (bannerType: 'pull_up' | 'big_banner' = 'pull_up') => {
    if (!activePrintingOption) return;
    const existing = activePrintingOption.tiers || [];
    if (existing.length > 0) {
      const label = bannerType === 'big_banner' ? 'Big Banner' : 'Pull-Up Banner';
      const confirm = window.confirm(
        `Replace current tiers with standard ${label} quantity tiers (1, 2, 3, 5, 10 units)? This will overwrite current tiers.`
      );
      if (!confirm) return;
    }

    const freshTiers =
      bannerType === 'big_banner'
        ? createDefaultBigBannerTiers()
        : createDefaultPullUpBannerTiers();

    updateActivePrintingOption({ tiers: freshTiers });
  };

  const handleQuickAddSidePreset = (presetType: 'pull_up' | 'big_banner' | 'cards') => {
    let name = '';
    let sideType = '';
    let tiers: PrintingPricingTier[] = [];

    if (presetType === 'pull_up') {
      name = 'Standard Pull-Up Banner (850 × 2000 mm)';
      sideType = 'pull_up_banner_standard';
      tiers = createDefaultPullUpBannerTiers();
    } else if (presetType === 'big_banner') {
      name = 'Big Banner (Heavy-Duty Vinyl)';
      sideType = 'big_banner_vinyl';
      tiers = createDefaultBigBannerTiers();
    } else {
      name = 'Single-Sided (Front Only)';
      sideType = 'front_only';
      tiers = createDefaultPrintingSingleTiers();
    }

    const newId = `${sideType}_${Date.now()}`;
    const newOpt: PrintingSideConfig = {
      id: newId,
      name,
      side_type: sideType,
      is_active: true,
      active: true,
      is_default: configuredPrintingOptions.length === 0,
      tiers,
    };

    updatePrintingConfig((prev) => {
      return { options: [...prev, newOpt] };
    });

    setActivePrintingOptionId(newId);
  };

  const printingTierValidationErrors = useMemo(() => {
    if (!printingEnabled || !activePrintingOption) {
      return [];
    }
    return validatePrintingTiers(activePrintingOption.tiers || []);
  }, [printingEnabled, activePrintingOption]);

  // Selected tier for live summary
  const summaryTier = useMemo(() => {
    const tiers = (activePrintingOption?.tiers ?? []).filter(isCompletePrintingTier);
    return tiers.find((tier) => tier.quantity === selectedSummaryQty) ?? tiers[0] ?? null;
  }, [activePrintingOption, selectedSummaryQty]);

  // ── A.2 GSM CONFIGURATION STATE & HANDLERS ─────────────────────────────────
  const [activeSectionTab, setActiveSectionTab] = useState<'sides' | 'gsm'>('sides');
  const [activeGsmSideTab, setActiveGsmSideTab] = useState<'front_only' | 'front_back'>('front_only');
  const [activeGsmOptionId, setActiveGsmOptionId] = useState<string>('');
  const [isAddingGsmOption, setIsAddingGsmOption] = useState<boolean>(false);
  const [newGsmOptionPreset, setNewGsmOptionPreset] = useState<string>('custom_gsm');
  const [newGsmOptionName, setNewGsmOptionName] = useState<string>('');
  const [newGsmOptionValue, setNewGsmOptionValue] = useState<number | string>('');
  const [newGsmOptionStock, setNewGsmOptionStock] = useState<string>('');
  const [newGsmOptionIsDefault, setNewGsmOptionIsDefault] = useState<boolean>(false);
  const [newGsmOptionError, setNewGsmOptionError] = useState<string>('');
  const [selectedGsmSummaryQty, setSelectedGsmSummaryQty] = useState<number | null>(null);
  const [newGsmAutoCreateTiers, setNewGsmAutoCreateTiers] = useState<boolean>(true);
  const [newGsmTierScale, setNewGsmTierScale] = useState<'standard' | 'economy' | 'premium'>('standard');

  const configuredGsmOptions: GsmOptionConfig[] = useMemo(() => {
    const list = normalizeGsmOptions(rawPrintingPricing?.gsm_options);
    if (list.length === 0 && rawPrintingPricing?.enabled) {
      return createInitialGsmOptions();
    }
    return list;
  }, [rawPrintingPricing]);

  // Synchronize active GSM option ID
  React.useEffect(() => {
    if (configuredGsmOptions.length > 0) {
      if (!activeGsmOptionId || !configuredGsmOptions.some((o) => o.id === activeGsmOptionId)) {
        const defaultOpt = configuredGsmOptions.find((o) => o.is_default && o.is_active) || configuredGsmOptions[0];
        setActiveGsmOptionId(defaultOpt.id || 'gsm_128');
      }
    }
  }, [configuredGsmOptions, activeGsmOptionId]);

  const activeGsmOption = useMemo(() => {
    return configuredGsmOptions.find((o) => o.id === activeGsmOptionId) || configuredGsmOptions[0] || null;
  }, [configuredGsmOptions, activeGsmOptionId]);

  const updateGsmConfig = (
    updater: (prevOptions: GsmOptionConfig[]) => GsmOptionConfig[]
  ) => {
    setFormData((prev) => {
      const currentGsmList = normalizeGsmOptions(prev.printing_pricing?.gsm_options);
      const baseGsmList = currentGsmList.length > 0 ? currentGsmList : configuredGsmOptions;
      const newGsmOptions = updater(baseGsmList);

      return {
        ...prev,
        printing_pricing: {
          ...prev.printing_pricing,
          enabled: Boolean(prev.printing_pricing?.enabled),
          options: configuredPrintingOptions,
          gsm_options: newGsmOptions,
        },
      };
    });
  };

  const handleCreateGsmOption = () => {
    setNewGsmOptionError('');
    const trimmedName = newGsmOptionName.trim();
    if (!trimmedName) {
      setNewGsmOptionError('Please enter a display name for the GSM option.');
      return;
    }

    const isDuplicate = configuredGsmOptions.some(
      (o) => (o.name || '').trim().toLowerCase() === trimmedName.toLowerCase()
    );

    if (isDuplicate) {
      setNewGsmOptionError(`A GSM option with name "${trimmedName}" is already configured.`);
      return;
    }

    const gsmVal = Number(newGsmOptionValue);
    if (!Number.isInteger(gsmVal) || gsmVal < 1) {
      setNewGsmOptionError('Enter a positive GSM value.');
      return;
    }
    const scaleFactor = newGsmTierScale === 'economy' ? 0.85 : newGsmTierScale === 'premium' ? 1.2 : 1.0;
    const initialTiers = newGsmAutoCreateTiers
      ? createDefaultGsmTiers(gsmVal, scaleFactor)
      : [];
    const doubleTiers = newGsmAutoCreateTiers
      ? createDefaultGsmTiers(gsmVal, scaleFactor * 1.4)
      : [];

    const newId = `gsm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const newOpt: GsmOptionConfig = {
      id: newId,
      name: trimmedName,
      gsm: gsmVal,
      stock_name: newGsmOptionStock.trim() || undefined,
      is_active: true,
      active: true,
      is_default: newGsmOptionIsDefault,
      tiers: initialTiers,
      side_tiers: {
        front_only: initialTiers,
        front_back: doubleTiers,
      },
    };

    updateGsmConfig((prev) => {
      let updatedList = [...prev];
      if (newGsmOptionIsDefault) {
        updatedList = updatedList.map((o) => ({ ...o, is_default: false }));
      }
      return [...updatedList, newOpt];
    });

    setActiveGsmOptionId(newId);
    setIsAddingGsmOption(false);
    setNewGsmOptionPreset('custom_gsm');
    setNewGsmOptionName('');
    setNewGsmOptionValue('');
    setNewGsmOptionStock('');
    setNewGsmOptionIsDefault(false);
    setNewGsmAutoCreateTiers(true);
    setNewGsmTierScale('standard');
  };

  const handleDeleteGsmOption = (optId: string) => {
    const target = configuredGsmOptions.find((o) => o.id === optId);
    if (!target) return;

    if (configuredGsmOptions.length <= 1) {
      alert('At least one GSM option must remain configured.');
      return;
    }

    const hasTiers = target.tiers && target.tiers.length > 0;
    const confirmMsg = hasTiers
      ? `Are you sure you want to delete "${target.name}"? Its ${target.tiers.length} configured quantity tiers will be removed.`
      : `Are you sure you want to delete "${target.name}"?`;

    if (!window.confirm(confirmMsg)) return;

    updateGsmConfig((prev) => {
      const remaining = prev.filter((o) => o.id !== optId);
      if (target.is_default && remaining.length > 0) {
        const nextActiveIdx = remaining.findIndex((o) => o.is_active);
        const idxToDefault = nextActiveIdx !== -1 ? nextActiveIdx : 0;
        remaining[idxToDefault] = { ...remaining[idxToDefault], is_default: true };
      }
      return remaining;
    });

    if (activeGsmOptionId === optId) {
      const nextOpt = configuredGsmOptions.find((o) => o.id !== optId);
      if (nextOpt) setActiveGsmOptionId(nextOpt.id);
    }
  };

  const updateActiveGsmOption = (patch: Partial<GsmOptionConfig>) => {
    if (!activeGsmOption) return;

    updateGsmConfig((prev) => {
      const updated = prev.map((opt) => {
        if (opt.id === activeGsmOption.id) {
          const nextOpt = { ...opt, ...patch };
          if (patch.is_active !== undefined) {
            nextOpt.active = patch.is_active;
          }
          return nextOpt;
        }
        if (patch.is_default) {
          return { ...opt, is_default: false };
        }
        return opt;
      });

      if (patch.is_active === false && activeGsmOption.is_default) {
        const nextActive = updated.find((o) => o.is_active && o.id !== activeGsmOption.id);
        if (nextActive) {
          nextActive.is_default = true;
          const curr = updated.find((o) => o.id === activeGsmOption.id);
          if (curr) curr.is_default = false;
        }
      }

      return updated;
    });
  };

  const activeGsmCurrentTiers = useMemo((): PrintingPricingTier[] => {
    if (!activeGsmOption) return [];
    if (activeGsmOption.side_tiers && activeGsmOption.side_tiers[activeGsmSideTab]) {
      return activeGsmOption.side_tiers[activeGsmSideTab];
    }
    if (activeGsmSideTab === 'front_only') {
      return activeGsmOption.tiers || [];
    }
    return (activeGsmOption.tiers || []).map((t) => {
      const doublePrice = t.total_price === '' ? '' : Math.round(t.total_price * 1.4 * 100) / 100;
      return {
        ...t,
        id: `gtier_fb_${t.quantity}`,
        total_price: doublePrice,
        per_card_price: Number(t.quantity) > 0 ? Number(doublePrice) / Number(t.quantity) : 0,
      };
    });
  }, [activeGsmOption, activeGsmSideTab]);

  const updateActiveGsmSideTiers = (newTiers: PrintingPricingTier[]) => {
    if (!activeGsmOption) return;
    const currentSideTiers = activeGsmOption.side_tiers || {
      front_only: activeGsmOption.tiers || [],
      front_back: (activeGsmOption.tiers || []).map((t) => {
        const doublePrice = t.total_price === '' ? '' : Math.round(t.total_price * 1.4 * 100) / 100;
        return {
          ...t,
          id: `gtier_fb_${t.quantity}`,
          total_price: doublePrice,
          per_card_price: Number(t.quantity) > 0 ? Number(doublePrice) / Number(t.quantity) : 0,
        };
      }),
    };

    const updatedSideTiers = {
      ...currentSideTiers,
      [activeGsmSideTab]: newTiers,
    };

    const patch: Partial<GsmOptionConfig> = {
      side_tiers: updatedSideTiers,
    };
    if (activeGsmSideTab === 'front_only') {
      patch.tiers = newTiers;
    }
    updateActiveGsmOption(patch);
  };

  const handleAddGsmTier = () => {
    if (!activeGsmOption) return;
    const currentTiers = activeGsmCurrentTiers;

    const newTier: PrintingPricingTier = {
      id: `gtier_${Date.now()}_${Math.random()}`,
      quantity: '',
      total_price: '',
    };

    updateActiveGsmSideTiers([...currentTiers, newTier]);
  };

  const handleUpdateGsmTier = (
    tierIdx: number,
    field: keyof PrintingPricingTier,
    val: any
  ) => {
    if (!activeGsmOption) return;
    const tiers = [...activeGsmCurrentTiers];
    const target = { ...tiers[tierIdx], [field]: val };

    const qty = Number(field === 'quantity' ? val : target.quantity) || 0;
    const total = Number(field === 'total_price' ? val : target.total_price) || 0;
    target.per_card_price = Number(qty) > 0 ? Number(total) / Number(qty) : 0;

    tiers[tierIdx] = target;
    updateActiveGsmSideTiers(tiers);
  };

  const handleRemoveGsmTier = (tierIdx: number) => {
    if (!activeGsmOption) return;
    const tiers = activeGsmCurrentTiers.filter((_, i) => i !== tierIdx);
    updateActiveGsmSideTiers(tiers);
  };

  const handleAutoGenerateGsmTiers = () => {
    if (!activeGsmOption) return;
    const existing = activeGsmCurrentTiers;
    if (existing.length > 0) {
      const sideLabel = activeGsmSideTab === 'front_back' ? 'Double-Sided' : 'Single-Sided';
      const confirm = window.confirm(
        `Recalculate ${sideLabel} quantity tiers specifically for ${activeGsmOption.name} (${activeGsmOption.gsm || 150} GSM)? Current tiers will be replaced.`
      );
      if (!confirm) return;
    }

    const scale = activeGsmSideTab === 'front_back' ? 1.4 : 1.0;
    const freshTiers = createDefaultGsmTiers(activeGsmOption.gsm || activeGsmOption.name, scale);
    updateActiveGsmSideTiers(freshTiers);
  };

  const handleQuickFillStandardGsmTiers = () => {
    if (!activeGsmOption) return;
    const existing = activeGsmCurrentTiers;
    if (existing.length > 0) {
      const sideLabel = activeGsmSideTab === 'front_back' ? 'Double-Sided' : 'Single-Sided';
      const confirm = window.confirm(
        `Replace current ${sideLabel} tiers with standard quantity tiers calculated for ${activeGsmOption.name}? This will overwrite current tiers.`
      );
      if (!confirm) return;
    }

    const scale = activeGsmSideTab === 'front_back' ? 1.4 : 1.0;
    const freshTiers = createDefaultGsmTiers(activeGsmOption.gsm || activeGsmOption.name, scale);
    updateActiveGsmSideTiers(freshTiers);
  };

  const handleQuickAddGsmPreset = (preset: typeof STANDARD_GSM_PRESETS[0]) => {
    const exists = configuredGsmOptions.some(
      (o) => (o.name || '').toLowerCase() === preset.label.toLowerCase()
    );
    if (exists) {
      const existing = configuredGsmOptions.find(
        (o) => (o.name || '').toLowerCase() === preset.label.toLowerCase()
      );
      if (existing) setActiveGsmOptionId(existing.id);
      return;
    }

    const newId = `gsm_${preset.gsm || Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const baseTiers = createDefaultGsmTiers(preset.gsm, 1.0);
    const doubleTiers = createDefaultGsmTiers(preset.gsm, 1.4);
    const newOpt: GsmOptionConfig = {
      id: newId,
      name: preset.label,
      gsm: preset.gsm,
      stock_name: preset.defaultStock,
      is_active: true,
      active: true,
      is_default: configuredGsmOptions.length === 0,
      tiers: baseTiers,
      side_tiers: {
        front_only: baseTiers,
        front_back: doubleTiers,
      },
    };

    updateGsmConfig((prev) => [...prev, newOpt]);
    setActiveGsmOptionId(newId);
  };

  const gsmTierValidationErrors = useMemo(() => {
    if (!printingEnabled || !activeGsmOption) {
      return [];
    }
    return validateGsmTiers(activeGsmCurrentTiers);
  }, [printingEnabled, activeGsmOption, activeGsmCurrentTiers]);

  const gsmSummaryTier = useMemo(() => {
    const tiers = activeGsmCurrentTiers.filter(isCompletePrintingTier);
    return tiers.find((tier) => tier.quantity === selectedGsmSummaryQty) ?? tiers[0] ?? null;
  }, [activeGsmOption, activeGsmCurrentTiers, selectedGsmSummaryQty]);

  // ── B. FOLDING STATE & HANDLERS ─────────────────────────────────────────────
  const [foldingPanelOpen, setFoldingPanelOpen] = useState<boolean>(true);
  const [activeFoldingOptionId, setActiveFoldingOptionId] = useState<string>('');
  const [isAddingFoldingOption, setIsAddingFoldingOption] = useState<boolean>(false);

  const [newFoldingOptionType, setNewFoldingOptionType] = useState<string>('half_fold');
  const [newFoldingOptionName, setNewFoldingOptionName] = useState<string>('Half Fold');
  const [newFoldingOptionMethod, setNewFoldingOptionMethod] = useState<FoldingPricingMethod>('per_order');
  const [newFoldingOptionIsDefault, setNewFoldingOptionIsDefault] = useState<boolean>(false);
  const [newFoldingOptionError, setNewFoldingOptionError] = useState<string>('');

  const rawFoldingPricing = formData.folding_pricing;
  const foldingEnabled = Boolean(rawFoldingPricing?.enabled);

  const configuredFoldingOptions: FoldingOptionConfig[] = useMemo(() => {
    const list = normalizeFoldingOptions(rawFoldingPricing?.options);
    if (list.length === 0 && rawFoldingPricing?.enabled) {
      return createDefaultInitialFoldingOptions();
    }
    return list;
  }, [rawFoldingPricing]);

  React.useEffect(() => {
    if (configuredFoldingOptions.length > 0) {
      if (!activeFoldingOptionId || !configuredFoldingOptions.some((o) => o.id === activeFoldingOptionId)) {
        const defaultOpt = configuredFoldingOptions.find((o) => o.is_default && o.is_active) || configuredFoldingOptions[0];
        setActiveFoldingOptionId(defaultOpt.id || defaultOpt.type || 'no_fold');
      }
    }
  }, [configuredFoldingOptions, activeFoldingOptionId]);

  const activeFoldingOption = useMemo(() => {
    return configuredFoldingOptions.find((o) => o.id === activeFoldingOptionId) || configuredFoldingOptions[0] || null;
  }, [configuredFoldingOptions, activeFoldingOptionId]);

  const updateFoldingConfig = (
    updater: (prevOptions: FoldingOptionConfig[]) => {
      options: FoldingOptionConfig[];
      enabled?: boolean;
    }
  ) => {
    setFormData((prev) => {
      const currentList = normalizeFoldingOptions(prev.folding_pricing?.options);
      const baseList = currentList.length > 0 ? currentList : configuredFoldingOptions;
      const { options: newOptions, enabled } = updater(baseList);

      const isEnabled = enabled !== undefined ? enabled : Boolean(prev.folding_pricing?.enabled);
      const primaryOpt = newOptions.find((o) => o.is_default) || newOptions[0];

      return {
        ...prev,
        folding_pricing: {
          enabled: isEnabled,
          pricing_method: primaryOpt?.pricing_method || 'quantity_based',
          additional_charge: Number(primaryOpt?.charge ?? 0),
          tiers: primaryOpt?.tiers || createDefaultExampleTiers(),
          options: newOptions,
        },
      };
    });
  };

  const toggleFoldingEnabled = (enabled: boolean) => {
    setFormData((prev) => {
      const currentOptions = normalizeFoldingOptions(prev.folding_pricing?.options);
      const optionsToUse = currentOptions.length > 0 ? currentOptions : createDefaultInitialFoldingOptions();
      const primaryOpt = optionsToUse.find((o) => o.is_default) || optionsToUse[0];

      return {
        ...prev,
        folding_pricing: {
          enabled,
          pricing_method: primaryOpt?.pricing_method || 'quantity_based',
          additional_charge: Number(primaryOpt?.charge ?? 0),
          tiers: primaryOpt?.tiers || createDefaultExampleTiers(),
          options: optionsToUse,
        },
      };
    });
  };

  const handleCreateFoldingOption = () => {
    setNewFoldingOptionError('');
    const trimmedName = newFoldingOptionName.trim();
    if (!trimmedName) {
      setNewFoldingOptionError('Please enter a display name for the folding option.');
      return;
    }

    const isDuplicate = configuredFoldingOptions.some(
      (o) =>
        o.type === newFoldingOptionType ||
        (o.name || '').trim().toLowerCase() === trimmedName.toLowerCase() ||
        o.id === newFoldingOptionType
    );

    if (isDuplicate) {
      setNewFoldingOptionError(`A folding option for "${trimmedName}" or style "${newFoldingOptionType}" is already configured.`);
      return;
    }

    const typeDef = STANDARD_FOLDING_TYPES.find((t) => t.value === newFoldingOptionType);
    const newId = `${newFoldingOptionType}_${Date.now()}`;

    const newOpt: FoldingOptionConfig = {
      id: newId,
      name: trimmedName,
      type: newFoldingOptionType,
      active: true,
      is_active: true,
      is_default: newFoldingOptionIsDefault,
      pricing_method: newFoldingOptionMethod,
      charge: typeDef?.defaultCharge ?? 10,
      tiers: newFoldingOptionMethod === 'quantity_based' ? createDefaultExampleTiers() : [],
    };

    updateFoldingConfig((prev) => {
      let updatedList = [...prev];
      if (newFoldingOptionIsDefault) {
        updatedList = updatedList.map((o) => ({ ...o, is_default: false }));
      }
      return { options: [...updatedList, newOpt] };
    });

    setActiveFoldingOptionId(newId);
    setIsAddingFoldingOption(false);
    setNewFoldingOptionName('');
    setNewFoldingOptionIsDefault(false);
  };

  const handleDeleteFoldingOption = (optId: string) => {
    const target = configuredFoldingOptions.find((o) => o.id === optId);
    if (!target) return;

    if (configuredFoldingOptions.length <= 1) {
      alert('At least one folding option must remain configured while folding is enabled.');
      return;
    }

    const hasConfig =
      target.pricing_method === 'quantity_based'
        ? target.tiers && target.tiers.length > 0
        : typeof target.charge === 'number' && target.charge > 0;

    const confirmMsg = hasConfig
      ? `Are you sure you want to delete "${target.name}"? Its configured pricing (${target.pricing_method}) will be removed.`
      : `Are you sure you want to remove the folding option "${target.name}"?`;

    if (!window.confirm(confirmMsg)) return;

    updateFoldingConfig((prev) => {
      const remaining = prev.filter((o) => o.id !== optId);
      if (target.is_default && remaining.length > 0) {
        remaining[0] = { ...remaining[0], is_default: true };
      }
      return { options: remaining };
    });

    if (activeFoldingOptionId === optId) {
      const nextOpt = configuredFoldingOptions.find((o) => o.id !== optId);
      if (nextOpt) setActiveFoldingOptionId(nextOpt.id || nextOpt.type || '');
    }
  };

  const updateActiveFoldingOption = (patch: Partial<FoldingOptionConfig>) => {
    if (!activeFoldingOption) return;

    updateFoldingConfig((prev) => {
      const updated = prev.map((opt) => {
        if (opt.id === activeFoldingOption.id) {
          const nextOpt = { ...opt, ...patch };
          if (patch.is_active !== undefined) {
            nextOpt.active = patch.is_active;
          }
          return nextOpt;
        }
        if (patch.is_default) {
          return { ...opt, is_default: false };
        }
        return opt;
      });
      return { options: updated };
    });
  };

  const handleActiveFoldingMethodChange = (newMethod: FoldingPricingMethod) => {
    if (!activeFoldingOption) return;
    updateActiveFoldingOption({
      pricing_method: newMethod,
      tiers:
        newMethod === 'quantity_based' && (!activeFoldingOption.tiers || activeFoldingOption.tiers.length === 0)
          ? createDefaultExampleTiers()
          : activeFoldingOption.tiers,
    });
  };

  const handleAddFoldingTier = () => {
    if (!activeFoldingOption) return;
    const currentTiers = activeFoldingOption.tiers || [];
    updateActiveFoldingOption({
      tiers: [...currentTiers, { id: `ftier_${Date.now()}`, min_quantity: '', max_quantity: null, charge: '' }],
    });
  };

  const handleUpdateFoldingTier = (tierIdx: number, field: keyof FoldingPricingTier, val: any) => {
    if (!activeFoldingOption) return;
    const tiers = [...(activeFoldingOption.tiers || [])];
    tiers[tierIdx] = { ...tiers[tierIdx], [field]: val };
    updateActiveFoldingOption({ tiers });
  };

  const handleRemoveFoldingTier = (tierIdx: number) => {
    if (!activeFoldingOption) return;
    const tiers = (activeFoldingOption.tiers || []).filter((_, i) => i !== tierIdx);
    updateActiveFoldingOption({ tiers });
  };

  const handleQuickFillExampleFoldingTiers = () => {
    if (!activeFoldingOption) return;
    const existing = activeFoldingOption.tiers || [];
    if (existing.length > 0) {
      const confirm = window.confirm(
        'Replace current custom folding tiers with example reference tiers (100: $10, 250: $20, 500: $35, 1000: $60)? This will overwrite current tiers.'
      );
      if (!confirm) return;
    }
    updateActiveFoldingOption({ tiers: createDefaultExampleTiers() });
  };

  const foldingTierValidationErrors = useMemo(() => {
    if (!foldingEnabled || !activeFoldingOption || activeFoldingOption.pricing_method !== 'quantity_based') {
      return [];
    }
    return validateFoldingTiers(activeFoldingOption.tiers || []);
  }, [foldingEnabled, activeFoldingOption]);

  // ── C. STANDARD PRODUCT VOLUME PRICING TIERS ──────────────────────────────
  const pricingTiersSafe = formData.pricing_tiers || [];
  const minimumQuantity = Math.max(1, formData.min_quantity);
  const [previewQuantity, setPreviewQuantity] = useState<number | '' | null>(null);
  const [previewWidth, setPreviewWidth] = useState<number | '' | null>(null);
  const [previewHeight, setPreviewHeight] = useState<number | '' | null>(null);
  const productName = formData.name.toLowerCase();
  const unitLabel = ['banner', 'sticker', 'label', 'card'].find((unit) => productName.includes(unit)) ?? 'unit';
  const quantityPreview = previewQuantity ?? minimumQuantity;
  const sortedPricingTiers = pricingTiersSafe.filter((tier) => tier.minQuantity !== '' && tier.price !== '')
    .sort((a, b) => Number(b.minQuantity) - Number(a.minQuantity));
  const activeVolumeTier = sortedPricingTiers.find((tier) => tier.minQuantity !== '' && Number(tier.minQuantity) <= Number(quantityPreview));
  const quantityUnitPrice = activeVolumeTier?.price ?? sortedPricingTiers[sortedPricingTiers.length - 1]?.price ??
    (Number(formData.sale_price) > 0 ? Number(formData.sale_price) : formData.base_price);
  const quantityPreviewChoices = Array.from(new Set([
    minimumQuantity,
    ...sortedPricingTiers.map((tier) => Number(tier.minQuantity)).filter((quantity) => quantity >= minimumQuantity).reverse(),
  ]));

  const addPricingTier = () => {
    const newTier: PricingTierItem = {
      id: `tier_${Date.now()}`,
      minQuantity: '',
      maxQuantity: '',
      price: '',
    };

    setFormData((prev) => ({
      ...prev,
      pricing_tiers: [...(prev.pricing_tiers || []), newTier],
    }));
  };

  const addQuantityPreset = (quantities: number[]) => {
    setFormData((prev) => {
      const supplied = new Set(prev.pricing_tiers.map((tier) => tier.minQuantity));
      const newTiers: PricingTierItem[] = quantities
        .filter((quantity) => quantity >= prev.min_quantity && !supplied.has(quantity))
        .map((quantity) => ({ id: crypto.randomUUID(), minQuantity: quantity, maxQuantity: '', price: '' }));
      return { ...prev, pricing_tiers: [...prev.pricing_tiers, ...newTiers] };
    });
  };

  const removePricingTier = (index: number) => {
    setFormData((prev) => ({
      ...prev,
      pricing_tiers: (prev.pricing_tiers || []).filter((_, i) => i !== index),
    }));
  };

  const updateTier = (index: number, field: keyof PricingTierItem, val: any) => {
    setFormData((prev) => {
      const updated = [...(prev.pricing_tiers || [])];
      updated[index] = { ...updated[index], [field]: val };
      return { ...prev, pricing_tiers: updated };
    });
  };

  const handleApplyBannerVolumeTiers = () => {
    const isBigBanner = (formData.name || '').toLowerCase().includes('big') || (formData.name || '').toLowerCase().includes('vinyl');
    const bannerTiers: PricingTierItem[] = isBigBanner
      ? [
          { id: `tier_${Date.now()}_1`, minQuantity: 1, maxQuantity: 1, price: 220 },
          { id: `tier_${Date.now()}_2`, minQuantity: 2, maxQuantity: 4, price: 190 },
          { id: `tier_${Date.now()}_3`, minQuantity: 5, maxQuantity: 9, price: 170 },
          { id: `tier_${Date.now()}_4`, minQuantity: 10, maxQuantity: '', price: 150 },
        ]
      : [
          { id: `tier_${Date.now()}_1`, minQuantity: 1, maxQuantity: 1, price: 166 },
          { id: `tier_${Date.now()}_2`, minQuantity: 2, maxQuantity: 4, price: 130 },
          { id: `tier_${Date.now()}_3`, minQuantity: 5, maxQuantity: 9, price: 110 },
          { id: `tier_${Date.now()}_4`, minQuantity: 10, maxQuantity: '', price: 100 },
        ];

    setFormData((prev) => ({
      ...prev,
      pricing_tiers: bannerTiers,
    }));
  };

  // ── WEIGHT-BASED PRICING STATE & HANDLERS ─────────────────────────────────
  const rawWeightPricing = (formData as any).weight_pricing ?? (formData.printing_pricing as any)?.weight_pricing;

  const weightConfig: WeightPricingConfig = useMemo(() => {
    const rawUnit = rawWeightPricing?.unit_weight_kg;
    const rawPrice = rawWeightPricing?.price_per_kg;

    return {
      enabled: Boolean(rawWeightPricing?.enabled),
      unit_weight_kg: rawUnit ?? '',
      price_per_kg: rawPrice ?? '',
      min_billable_weight_kg: rawWeightPricing?.min_billable_weight_kg ?? '',
      tiers: Array.isArray(rawWeightPricing?.tiers) ? rawWeightPricing.tiers : [],
    };
  }, [rawWeightPricing, formData.weight_kg]);

  const toggleWeightEnabled = (enabled: boolean) => {
    const updated: WeightPricingConfig = {
      ...weightConfig,
      enabled,
    };

    setFormData((prev) => ({
      ...prev,
      weight_pricing: updated,
      printing_pricing: prev.printing_pricing
        ? ({
            ...prev.printing_pricing,
            weight_pricing: updated,
          } as any)
        : prev.printing_pricing,
    }));
  };

  const updateWeightField = (field: keyof WeightPricingConfig, val: any) => {
    const numVal = val === '' ? '' : (typeof val === 'number' ? val : parseFloat(val) || 0);
    const updated: WeightPricingConfig = {
      ...weightConfig,
      [field]: numVal,
    };

    const uWeight = typeof updated.unit_weight_kg === 'number' ? updated.unit_weight_kg : 0;
    const minW = typeof updated.min_billable_weight_kg === 'number' ? updated.min_billable_weight_kg : 0;
    const pKg = typeof updated.price_per_kg === 'number' ? updated.price_per_kg : 0;
    const billableW = Math.max(uWeight, minW);
    const calculatedBase = Math.round(billableW * pKg * 100) / 100;

    setFormData((prev) => ({
      ...prev,
      weight_pricing: updated,
      weight_kg: field === 'unit_weight_kg' && typeof numVal === 'number' ? numVal : prev.weight_kg,
      base_price: updated.enabled && calculatedBase > 0 ? calculatedBase : prev.base_price,
      printing_pricing: prev.printing_pricing
        ? ({
            ...prev.printing_pricing,
            weight_pricing: updated,
          } as any)
        : prev.printing_pricing,
    }));
  };

  const addWeightTier = () => {
    const currentTiers = weightConfig.tiers || [];
    const newTier: WeightPricingTier = {
      id: `wtier_${Date.now()}`,
      min_weight_kg: '',
      max_weight_kg: '',
      price_per_kg: '',
    };
    const updated: WeightPricingConfig = {
      ...weightConfig,
      tiers: [...currentTiers, newTier],
    };
    setFormData((prev) => ({
      ...prev,
      weight_pricing: updated,
      printing_pricing: prev.printing_pricing
        ? ({ ...prev.printing_pricing, weight_pricing: updated } as any)
        : prev.printing_pricing,
    }));
  };

  const updateWeightTier = (tierIdx: number, field: keyof WeightPricingTier, val: any) => {
    const currentTiers = [...(weightConfig.tiers || [])];
    currentTiers[tierIdx] = { ...currentTiers[tierIdx], [field]: val === '' ? '' : Number(val) };
    const updated: WeightPricingConfig = {
      ...weightConfig,
      tiers: currentTiers,
    };
    setFormData((prev) => ({
      ...prev,
      weight_pricing: updated,
      printing_pricing: prev.printing_pricing
        ? ({ ...prev.printing_pricing, weight_pricing: updated } as any)
        : prev.printing_pricing,
    }));
  };

  const removeWeightTier = (tierIdx: number) => {
    const currentTiers = (weightConfig.tiers || []).filter((_, i) => i !== tierIdx);
    const updated: WeightPricingConfig = {
      ...weightConfig,
      tiers: currentTiers,
    };
    setFormData((prev) => ({
      ...prev,
      weight_pricing: updated,
      printing_pricing: prev.printing_pricing
        ? ({ ...prev.printing_pricing, weight_pricing: updated } as any)
        : prev.printing_pricing,
    }));
  };

  const weightCalculation = useMemo(() => {
    const unitW = typeof weightConfig.unit_weight_kg === 'number' ? weightConfig.unit_weight_kg : 0.5;
    const minW = typeof weightConfig.min_billable_weight_kg === 'number' ? weightConfig.min_billable_weight_kg : 0;
    const billableW = Math.max(unitW, minW);
    let rate = typeof weightConfig.price_per_kg === 'number' ? weightConfig.price_per_kg : 20.0;

    if (weightConfig.tiers && weightConfig.tiers.length > 0) {
      for (const t of weightConfig.tiers) {
        if (t.min_weight_kg !== '' && t.price_per_kg !== '' && billableW >= t.min_weight_kg && (t.max_weight_kg === null || t.max_weight_kg === '' || billableW <= t.max_weight_kg)) {
          rate = t.price_per_kg;
          break;
        }
      }
    }

    const totalPrice = Math.round(billableW * rate * 100) / 100;
    return {
      unitW,
      minW,
      billableW,
      rate,
      totalPrice,
    };
  }, [weightConfig]);

  // ── C. SQUARE METER (M²) PRICING STATE & HANDLERS ─────────────────────────
  const rawSqmPricing = formData.sqm_pricing ?? formData.printing_pricing?.sqm_pricing;
  const sqmPricingEnabled = Boolean(rawSqmPricing?.enabled);
  const pricingMode = formData.printing_pricing?.mode;

  const selectPricingMode = (mode: ProductPricingMode) => {
    setFormData((prev) => {
      const printing = prev.printing_pricing;
      const area = prev.sqm_pricing ?? printing?.sqm_pricing;
      const needsPaperDefaults = mode === 'paper' && !printing?.options?.length && !printing?.gsm_options?.length;
      return {
        ...prev,
        printing_pricing: {
          ...printing,
          mode,
          enabled: mode === 'paper',
          options: needsPaperDefaults ? createInitialPrintingOptions() : printing?.options ?? [],
          gsm_options: needsPaperDefaults ? createInitialGsmOptions() : printing?.gsm_options,
        },
        sqm_pricing: {
          price_per_sqm: '',
          min_area_sqm: '',
          ...area,
          enabled: mode === 'square_metre',
        },
      };
    });
  };

  const sqmConfig: SqmPricingConfig = useMemo(() => {
    return {
      enabled: sqmPricingEnabled,
      price_per_sqm: rawSqmPricing?.price_per_sqm ?? '',
      min_area_sqm: rawSqmPricing?.min_area_sqm ?? '',
      setup_fee: rawSqmPricing?.setup_fee ?? '',
      sizes: rawSqmPricing?.sizes ?? [],
      material_rates: rawSqmPricing?.material_rates ?? [],
    };
  }, [rawSqmPricing, sqmPricingEnabled]);

  const toggleSqmPricing = (enabled: boolean) => {
    const updated: SqmPricingConfig = {
      ...sqmConfig,
      enabled,
    };
    setFormData((prev) => ({
      ...prev,
      sqm_pricing: updated,
      printing_pricing: prev.printing_pricing
        ? { ...prev.printing_pricing, sqm_pricing: updated }
        : prev.printing_pricing,
    }));
  };

  const editSqmPricing = (update: (config: SqmPricingConfig) => SqmPricingConfig) => {
    setFormData((prev) => {
      const config = prev.sqm_pricing ?? prev.printing_pricing?.sqm_pricing ?? sqmConfig;
      const updated = update(config);
      return {
        ...prev,
        sqm_pricing: updated,
        printing_pricing: prev.printing_pricing ? { ...prev.printing_pricing, sqm_pricing: updated } : null,
      };
    });
  };

  const updateSqmField = (field: 'price_per_sqm' | 'min_area_sqm' | 'setup_fee', value: number | '') =>
    editSqmPricing((config) => ({ ...config, [field]: value }));

  const addAreaSize = (name = '', width: number | '' = '', height: number | '' = '') => {
    const configuration: AreaSizeConfiguration = { id: crypto.randomUUID(), name, width_mm: width, height_mm: height };
    editSqmPricing((config) => {
      const sizes = config.sizes ?? [];
      if (name && sizes.some((size) => size.name === name && size.width_mm === width && size.height_mm === height)) return config;
      return { ...config, sizes: [...sizes, configuration] };
    });
  };

  const addSqmMaterialRate = () => editSqmPricing((config) => ({
    ...config,
    material_rates: [...(config.material_rates ?? []), { id: crypto.randomUUID(), name: '', price_per_sqm: '' }],
  }));

  const updateSqmMaterialRate = (id: string, patch: Partial<SqmMaterialRate>) => editSqmPricing((config) => ({
    ...config,
    material_rates: (config.material_rates ?? []).map((rate) => rate.id === id ? { ...rate, ...patch } : rate),
  }));

  const removeSqmMaterialRate = (id: string) => editSqmPricing((config) => ({
    ...config,
    material_rates: (config.material_rates ?? []).filter((rate) => rate.id !== id),
  }));

  const updateAreaSize = (id: string, values: Partial<AreaSizeConfiguration>) =>
    editSqmPricing((config) => ({
      ...config,
      sizes: config.sizes?.map((size) => size.id === id ? { ...size, ...values } : size),
    }));

  // Live Area Estimation
  const sqmCalculations = useMemo(() => {
    const w = typeof formData.width_mm === 'number' ? formData.width_mm : null;
    const h = typeof formData.height_mm === 'number' ? formData.height_mm : null;
    if (!w || !h || w <= 0 || h <= 0) return null;

    const actualArea = (w * h) / 1000000;
    const minArea = typeof sqmConfig.min_area_sqm === 'number' ? sqmConfig.min_area_sqm : 0;
    const billableArea = Math.max(actualArea, minArea);
    const rate = typeof sqmConfig.price_per_sqm === 'number' ? sqmConfig.price_per_sqm : 0;
    const setup = typeof sqmConfig.setup_fee === 'number' ? sqmConfig.setup_fee : 0;
    const estPrice = (billableArea * rate) + setup;

    return {
      actualArea,
      billableArea,
      estPrice,
    };
  }, [formData.width_mm, formData.height_mm, sqmConfig]);

  const areaWidth = previewWidth ?? formData.width_mm ?? '';
  const areaHeight = previewHeight ?? formData.height_mm ?? '';
  const previewArea = Number(areaWidth) * Number(areaHeight) / 1000000;
  const billablePreviewArea = Math.max(previewArea, Number(sqmConfig.min_area_sqm));

  return (
    <FormSection
      title="Pricing & Volume Discounts"
      description="Set standard retail unit pricing, promotional sales, cost tracking, printing configuration fixed-total tiers, folding add-on rates, and volume discounts."
    >
      <div className="space-y-6">
        <fieldset className="grid gap-2 sm:grid-cols-3">
          <legend className="mb-2 text-sm font-semibold text-gray-900">Pricing type</legend>
          {([
            ['paper', 'Paper / GSM', 'Paper stocks, printing sides and fixed totals'],
            ['quantity', 'Quantity', 'Volume rates for stickers, labels and other unit-priced products'],
            ['square_metre', 'Square metre (m²)', 'Area rates for banners and signage'],
          ] as const).map(([mode, label, description]) => (
            <label key={mode} className={`flex cursor-pointer items-start gap-2 rounded-xl border p-3 text-sm ${pricingMode === mode ? 'border-sky-500 bg-sky-50' : 'border-gray-200 bg-white'}`}>
              <input type="radio" name="product-pricing-mode" checked={pricingMode === mode} onChange={() => selectPricingMode(mode)} className="mt-1" />
              <span><span className="block font-semibold">{label}</span><span className="text-xs text-gray-600">{description}</span></span>
            </label>
          ))}
        </fieldset>
        {!pricingMode && <p className="text-xs text-gray-600">This product uses its existing pricing settings. Select a pricing type to use one method.</p>}
        {errors.base_price && <p role="alert" className="text-xs text-rose-700">{errors.base_price}</p>}
        {/* Physical Weight-Based Pricing (Optional Pricing) */}
        <div hidden={Boolean(pricingMode)} className="bg-white p-5 rounded-2xl border border-gray-200/90 shadow-2xs space-y-4">
          <div className="flex flex-wrap items-center justify-between border-b border-gray-100 pb-3 gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-blue-600 text-white flex items-center justify-center shadow-xs">
                <Scale className="w-4 h-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h4 className="text-xs font-bold text-gray-900 tracking-tight">
                    Weight-Based Pricing
                  </h4>
                  {weightConfig.enabled ? (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                      <Check className="w-3 h-3" /> Active
                    </span>
                  ) : (
                    <span className="text-[10px] font-medium text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">
                      Optional
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Optional: Set unit physical weight and rate per kilogram ($/kg) to determine product pricing and live courier calculation.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <label className="relative inline-flex items-center cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={weightConfig.enabled}
                  onChange={(e) => toggleWeightEnabled(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-blue-600"></div>
                <span className="ml-2 text-xs font-semibold text-gray-700">
                  {weightConfig.enabled ? 'On' : 'Off'}
                </span>
              </label>
            </div>
          </div>

          {!weightConfig.enabled ? (
            <p className="text-[11px] text-gray-400">
              Weight-based pricing is optional and currently turned off. Flip the toggle above if you want this product's base price calculated by physical weight ($/kg).
            </p>
          ) : (
            <>
              <FormGrid cols={3} gap="md">
                <AdminNumberInput
                  label="Physical Unit Weight (kg)"
                  suffix="kg"
                  placeholder="0.5"
                  step={0.01}
                  min={0.01}
                  value={weightConfig.unit_weight_kg}
                  onChange={(val) => updateWeightField('unit_weight_kg', val)}
                  helperText="Physical weight of a single product unit in kilograms."
                />

                <AdminNumberInput
                  label="Price per Kilogram ($ AUD / kg)"
                  prefix="$"
                  suffix="/ kg"
                  placeholder="20.00"
                  step={0.01}
                  min={0}
                  value={weightConfig.price_per_kg}
                  onChange={(val) => updateWeightField('price_per_kg', val)}
                  helperText="Authoritative billing rate charged per kilogram."
                />

                <AdminNumberInput
                  label="Min Billable Weight (kg)"
                  suffix="kg"
                  placeholder="Optional (e.g. 0.2)"
                  step={0.01}
                  min={0}
                  value={weightConfig.min_billable_weight_kg ?? ''}
                  onChange={(val) => updateWeightField('min_billable_weight_kg', val)}
                  helperText="Minimum billable threshold applied before calculating unit rate."
                />
              </FormGrid>

              {/* Live Weight Calculation Banner */}
              <div className="p-3 bg-gradient-to-r from-blue-50/70 via-indigo-50/30 to-blue-50/70 border border-blue-200/80 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2.5 text-blue-950 font-medium">
                  <Calculator className="w-4 h-4 text-blue-600 shrink-0" />
                  <span>
                    Calculated Base Price:{' '}
                    <strong>
                      ${weightCalculation.totalPrice.toFixed(2)} AUD
                    </strong>
                    <span className="text-gray-400 font-normal ml-1">
                      ({weightCalculation.billableW} kg × ${weightCalculation.rate.toFixed(2)}/kg)
                    </span>
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-blue-700 font-semibold bg-white px-2.5 py-1 rounded-lg border border-blue-200">
                    Rate: ${weightCalculation.rate.toFixed(2)} / kg
                  </span>
                </div>
              </div>

              {/* Optional Weight Tier Overrides */}
              <div className="pt-2 border-t border-gray-100 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="text-xs font-bold text-gray-800">
                      Tiered Weight Rate Discounts ({weightConfig.tiers?.length || 0})
                    </span>
                    <p className="text-[11px] text-gray-500">
                      Optional: Offer discounted $/kg rates for higher package or shipment weights.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={addWeightTier}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Weight Tier</span>
                  </button>
                </div>

                {weightConfig.tiers && weightConfig.tiers.length > 0 && (
                  <div className="overflow-x-auto rounded-xl border border-gray-200">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-gray-50 border-b border-gray-200 text-gray-600 font-semibold">
                        <tr>
                          <th className="py-2 px-3">Min Weight (kg)</th>
                          <th className="py-2 px-3">Max Weight (kg)</th>
                          <th className="py-2 px-3">Discounted Rate ($/kg)</th>
                          <th className="py-2 px-3 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 bg-white">
                        {weightConfig.tiers.map((tier, tIdx) => (
                          <tr key={tier.id || tIdx}>
                            <td className="py-2 px-3">
                              <input
                                type="number"
                                step={0.1}
                                min={0}
                                placeholder="Enter weight"
                                value={tier.min_weight_kg}
                                onChange={(e) => updateWeightTier(tIdx, 'min_weight_kg', e.target.value)}
                                className="w-24 h-7 px-2 border border-gray-300 rounded text-xs"
                              />
                            </td>
                            <td className="py-2 px-3">
                              <input
                                type="number"
                                step={0.1}
                                min={0}
                                placeholder="No limit"
                                value={tier.max_weight_kg ?? ''}
                                onChange={(e) => updateWeightTier(tIdx, 'max_weight_kg', e.target.value)}
                                className="w-24 h-7 px-2 border border-gray-300 rounded text-xs"
                              />
                            </td>
                            <td className="py-2 px-3">
                              <div className="flex items-center gap-1">
                                <span>$</span>
                                <input
                                  type="number"
                                  step={0.01}
                                  min={0}
                                  placeholder="Enter price"
                                  value={tier.price_per_kg}
                                  onChange={(e) => updateWeightTier(tIdx, 'price_per_kg', e.target.value)}
                                  className="w-24 h-7 px-2 border border-gray-300 rounded text-xs"
                                />
                                <span className="text-gray-400">/kg</span>
                              </div>
                            </td>
                            <td className="py-2 px-3 text-right">
                              <button
                                type="button"
                                onClick={() => removeWeightTier(tIdx)}
                                className="p-1 text-gray-400 hover:text-rose-600"
                                title="Remove tier"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Square Meter (m²) Pricing Panel */}
        <div hidden={Boolean(pricingMode && pricingMode !== 'square_metre')} className="p-4 bg-gradient-to-r from-amber-50/60 via-white to-amber-50/30 border border-amber-200/90 rounded-2xl space-y-3.5 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-100 pb-3">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-amber-500 text-white flex items-center justify-center shadow-xs">
                <Maximize2 className="w-4 h-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h4 className="text-xs font-bold text-gray-900 tracking-tight">
                    Square Meter (m²) Area-Based Pricing
                  </h4>
                  {sqmPricingEnabled ? (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                      <Check className="w-3 h-3" /> Enabled
                    </span>
                  ) : (
                    <span className="text-[10px] font-medium text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">
                      Optional
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Calculate pricing dynamically from custom width × height area dimensions (ideal for banners, vinyl, posters & signage).
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <label className="relative inline-flex items-center cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={sqmPricingEnabled}
                  disabled={Boolean(pricingMode)}
                  onChange={(e) => toggleSqmPricing(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-amber-600"></div>
                <span className="ml-2 text-xs font-semibold text-gray-700">
                  {sqmPricingEnabled ? 'Active' : 'Off'}
                </span>
              </label>
            </div>
          </div>

          {sqmPricingEnabled ? (
            <div className="space-y-3.5 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
                <div>
                  <h5 className="text-xs font-bold text-gray-900">Size Configurations ({sqmConfig.sizes?.length ?? 0})</h5>
                  <p className="mt-0.5 text-[11px] text-gray-600">Offer saved sizes at this product’s square metre rate.</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={configurationPresetClass} onClick={() => addAreaSize('Pull-Up Banner', 850, 2000)}>
                    <Plus className="h-3.5 w-3.5" /> Pull-Up Banner (850 × 2000 mm)
                  </button>
                  <button type="button" className={configurationPresetClass} onClick={() => addAreaSize('Large Banner', 2000, 1000)}>
                    <Plus className="h-3.5 w-3.5" /> Large Banner (2000 × 1000 mm)
                  </button>
                  <button type="button" className={addConfigurationClass} onClick={() => addAreaSize()}>
                    <Plus className="h-4 w-4" /> Add Configuration
                  </button>
                </div>
              </div>
              {sqmConfig.sizes?.map((size, index) => (
                <div key={size.id} className="grid items-end gap-2 rounded-lg border border-gray-200 bg-white p-3 sm:grid-cols-[1fr_1fr_1fr_auto_auto]">
                  <label className="space-y-1 text-xs font-semibold text-gray-700">
                    <span>Size name</span>
                    <input value={size.name} maxLength={100} onChange={(event) => updateAreaSize(size.id, { name: event.target.value })}
                      placeholder="Enter size name" className="h-[38px] w-full rounded-lg border border-gray-300 px-3 text-sm" />
                  </label>
                  <AdminNumberInput id={`area-width-${size.id}`} label="Width (mm)" placeholder="Enter width" min={0.01} step={0.01}
                    value={size.width_mm} onChange={(width) => updateAreaSize(size.id, { width_mm: width })} />
                  <AdminNumberInput id={`area-height-${size.id}`} label="Height (mm)" placeholder="Enter height" min={0.01} step={0.01}
                    value={size.height_mm} onChange={(height) => updateAreaSize(size.id, { height_mm: height })} />
                  <button type="button" className={configurationPresetClass} disabled={!(Number(size.width_mm) > 0 && Number(size.height_mm) > 0)}
                    onClick={() => { setPreviewWidth(size.width_mm); setPreviewHeight(size.height_mm); }}>Preview</button>
                  <button type="button" aria-label={`Remove size ${size.name || index + 1}`} className="rounded-lg p-2 text-gray-500 hover:text-rose-700"
                    onClick={() => editSqmPricing((config) => ({ ...config, sizes: config.sizes?.filter((option) => option.id !== size.id) }))}>
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
              <FormGrid cols={3} gap="md">
                <AdminNumberInput
                  label="Rate per m² ($ / m²)"
                  prefix="$"
                  placeholder="e.g. 45.00"
                  step={0.01}
                  min={0}
                  value={sqmConfig.price_per_sqm}
                  onChange={(val) => updateSqmField('price_per_sqm', val)}
                  helperText="Authoritative rate charged per square meter of print."
                />

                <AdminNumberInput
                  label="Min Billable Area (m²)"
                  suffix="m²"
                  placeholder="e.g. 0.25"
                  step={0.01}
                  min={0}
                  value={sqmConfig.min_area_sqm}
                  onChange={(val) => updateSqmField('min_area_sqm', val)}
                  helperText="Minimum billable threshold if customer specs smaller size."
                />

                <AdminNumberInput
                  label="Area Setup Surcharge ($)"
                  prefix="$"
                  placeholder="Optional, e.g. 10.00"
                  step={0.01}
                  min={0}
                  value={sqmConfig.setup_fee ?? ''}
                  onChange={(val) => updateSqmField('setup_fee', val)}
                  helperText="One-time setup charge per order."
                />
              </FormGrid>

              <div className="rounded-xl border border-sky-200 bg-sky-50/50 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div><h4 className="text-sm font-bold text-slate-900">Material rates per m²</h4><p className="text-xs text-slate-600">Optional material choices with their own authoritative rate. The customer selects a material when ordering.</p></div>
                  <button type="button" onClick={addSqmMaterialRate} className="rounded-lg border border-sky-300 bg-white px-3 py-1.5 text-xs font-semibold text-sky-700">+ Add material rate</button>
                </div>
                {(sqmConfig.material_rates ?? []).map((rate, index) => <div key={rate.id || index} className="grid grid-cols-1 items-end gap-3 rounded-lg border border-slate-200 bg-white p-3 sm:grid-cols-[1fr_1fr_auto]">
                  <label className="text-xs font-semibold text-slate-700">Material name<input value={rate.name} onChange={event => updateSqmMaterialRate(rate.id, { name: event.target.value })} placeholder="e.g. 3 Year Vinyl" className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" /></label>
                  <AdminNumberInput label="Rate per m²" prefix="$" min={0} step={0.01} value={rate.price_per_sqm} onChange={value => updateSqmMaterialRate(rate.id, { price_per_sqm: value })} />
                  <button type="button" onClick={() => removeSqmMaterialRate(rate.id)} aria-label={`Remove material rate ${rate.name || index + 1}`} className="h-9 rounded-lg border border-rose-200 px-3 text-xs font-semibold text-rose-700 hover:bg-rose-50">Remove</button>
                </div>)}
                {(sqmConfig.material_rates?.length ?? 0) === 0 && <p className="text-xs text-slate-500">No material rates added. The base Rate per m² above will be used.</p>}
              </div>

              {/* Dynamic Live Area Estimation Bar */}
              {pricingMode === 'square_metre' ? (
                <div className="space-y-3">
                  <FormGrid cols={2} gap="md">
                    <AdminNumberInput label="Preview width" placeholder="Enter width" suffix="mm" min={0.01} step={0.01} value={areaWidth} onChange={setPreviewWidth} />
                    <AdminNumberInput label="Preview height" placeholder="Enter height" suffix="mm" min={0.01} step={0.01} value={areaHeight} onChange={setPreviewHeight} />
                  </FormGrid>
                  {Number(areaWidth) > 0 && Number(areaHeight) > 0 && Number(sqmConfig.price_per_sqm) > 0 ? (
                    <>
                      <p className="text-xs text-slate-600">{previewArea.toFixed(4)} m² per {unitLabel} · {billablePreviewArea.toFixed(4)} m² billable</p>
                      <PricingPreview
                        quantity={quantityPreview}
                        minimum={minimumQuantity}
                        quantities={[1, 2, 3, 5, 10].map((quantity) => quantity + minimumQuantity - 1)}
                        unitLabel={unitLabel}
                        unitPrice={billablePreviewArea * Number(sqmConfig.price_per_sqm)}
                        setupFee={Number(sqmConfig.setup_fee) || 0}
                        onQuantityChange={setPreviewQuantity}
                      />
                    </>
                  ) : <p className="text-xs text-slate-600">Enter a rate, width and height to preview pricing.</p>}
                </div>
              ) : sqmCalculations ? (
                <div className="p-3 bg-gradient-to-r from-amber-50 via-white to-amber-50/50 border border-amber-200/90 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs shadow-2xs">
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-amber-900 flex items-center gap-1.5">
                      <Calculator className="w-4 h-4 text-amber-600" />
                      Live Area Calculation:
                    </span>
                    <span className="font-semibold text-gray-800">
                      {formData.width_mm}mm × {formData.height_mm}mm
                    </span>
                    <span className="text-gray-300">•</span>
                    <span className="font-mono text-gray-700">
                      {sqmCalculations.actualArea.toFixed(4)} m²
                    </span>
                    {sqmCalculations.billableArea !== sqmCalculations.actualArea && (
                      <span className="text-amber-700 text-[11px] font-semibold bg-amber-100/70 px-1.5 py-0.5 rounded">
                        (Billed at minimum {sqmCalculations.billableArea} m²)
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-gray-400 text-[11px]">Estimated Base:</span>
                    <span className="font-bold text-emerald-800 bg-emerald-50 px-2.5 py-0.5 rounded-lg border border-emerald-200 font-mono">
                      ${sqmCalculations.estPrice.toFixed(2)}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="p-2.5 bg-gray-50/80 border border-dashed border-gray-200 rounded-xl text-center">
                  <p className="text-[11px] text-gray-500">
                    Product dimensions not set yet. Enter Width (mm) and Height (mm) in General specifications or customer enters custom dimensions on storefront to trigger live square meter pricing.
                  </p>
                </div>
              )}
            </div>
          ) : (
            <p className="text-[11px] text-gray-400">
              Flip the toggle above to configure square meter (m²) pricing (e.g. $45/m², min 0.25m²) for large-format prints, signage, and roll substrates.
            </p>
          )}
        </div>

        {/* ─── PRINTING CONFIGURATION PRICING PANEL (Collapsible) ─────────── */}
        <div hidden={Boolean(pricingMode && pricingMode !== 'paper')} className="border border-sky-200/90 bg-sky-50/30 rounded-2xl overflow-hidden transition-all shadow-2xs">
          {/* Header Bar with Toggle & Accordion */}
          <div className="p-4 bg-gradient-to-r from-sky-50/90 to-white flex items-center justify-between gap-4 border-b border-sky-100">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-sky-600 text-white flex items-center justify-center shadow-xs">
                <Printer className="w-4 h-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h4 className="text-xs font-bold text-gray-900 tracking-tight">
                    Printing Configuration Pricing (Fixed-Total Tiers)
                  </h4>
                  {printingEnabled ? (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                      <Check className="w-3 h-3" /> Enabled
                    </span>
                  ) : (
                    <span className="text-[10px] font-medium text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">
                      Disabled
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Configure product-specific side options (Front only, Front & back, etc.) with authoritative fixed-total quantity pricing.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              {/* Enable Toggle Switch */}
              <label className="relative inline-flex items-center cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={printingEnabled}
                  disabled={Boolean(pricingMode)}
                  onChange={(e) => togglePrintingEnabled(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-sky-600"></div>
                <span className="ml-2 text-xs font-semibold text-gray-700">
                  {printingEnabled ? 'Active' : 'Off'}
                </span>
              </label>

              <button
                type="button"
                onClick={() => setPrintingPanelOpen((prev) => !prev)}
                className="p-1.5 text-gray-400 hover:text-gray-700 rounded-lg hover:bg-gray-100 transition"
                title={printingPanelOpen ? 'Collapse printing configuration' : 'Expand printing configuration'}
              >
                {printingPanelOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Collapsible Content */}
          {printingPanelOpen && (
            <div className="p-5 space-y-5 bg-white/95">
              {!printingEnabled ? (
                <div className="p-4 bg-gray-50 rounded-xl border border-dashed border-gray-200 text-center space-y-1">
                  <p className="text-xs font-medium text-gray-600">
                    Fixed-total printing configuration pricing is disabled for this product.
                  </p>
                  <p className="text-[11px] text-gray-400">
                    Flip the toggle above to configure Single-Sided, Double-Sided, or custom side options with exact package pricing (e.g. 100 cards = $25, 250 cards = $40).
                  </p>
                </div>
              ) : (
                <div className="space-y-5">
                  {/* Options Manager Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-gray-900">
                          {activeSectionTab === 'sides'
                            ? `Printing Side Configurations (${configuredPrintingOptions.length})`
                            : `GSM Configurations (${configuredGsmOptions.length})`}
                        </span>
                        <span className="text-[10px] text-sky-700 bg-sky-50 px-2 py-0.5 rounded font-semibold border border-sky-200">
                          Product Specific
                        </span>
                      </div>
                      <p className="text-[11px] text-gray-400 mt-0.5">
                        {activeSectionTab === 'sides'
                          ? 'Select a configuration below to manage its fixed-total quantity tiers. Each option maintains independent pricing.'
                          : 'Select a GSM option below to manage its fixed-total quantity tiers. Each option maintains independent pricing.'}
                      </p>
                    </div>

                    {activeSectionTab === 'sides' ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleQuickAddSidePreset('pull_up')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-sky-800 bg-sky-100/90 hover:bg-sky-200 border border-sky-300 rounded-lg transition shadow-2xs"
                          title="Add Pull-Up Banner option with standard 1, 2, 3, 5, 10 unit quantity pricing"
                        >
                          <Plus className="w-3.5 h-3.5 text-sky-600" />
                          <span>+ Pull-Up Banner (1-10)</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleQuickAddSidePreset('big_banner')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-indigo-800 bg-indigo-100/90 hover:bg-indigo-200 border border-indigo-300 rounded-lg transition shadow-2xs"
                          title="Add Big Vinyl Banner option with standard 1, 2, 5, 10 unit quantity pricing"
                        >
                          <Plus className="w-3.5 h-3.5 text-indigo-600" />
                          <span>+ Big Banner (1-10)</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setIsAddingPrintingOption((prev) => !prev);
                            setNewPrintingOptionError('');
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition shadow-2xs"
                        >
                          {isAddingPrintingOption ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                          <span>{isAddingPrintingOption ? 'Cancel' : 'Add Configuration'}</span>
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setIsAddingGsmOption((prev) => !prev);
                          setNewGsmOptionError('');
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition shadow-2xs"
                      >
                        {isAddingGsmOption ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                        <span>{isAddingGsmOption ? 'Cancel' : 'Add GSM Option'}</span>
                      </button>
                    )}
                  </div>

                  {/* Add Configuration Modal / Inline Card (Printing Sides) */}
                  {activeSectionTab === 'sides' && isAddingPrintingOption && (
                    <div className="p-4 bg-sky-50/50 border border-sky-200 rounded-xl space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-sky-900">Add New Printing Side Option</span>
                        <button
                          type="button"
                          onClick={() => setIsAddingPrintingOption(false)}
                          className="text-gray-400 hover:text-gray-600"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      {newPrintingOptionError && (
                        <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-700 flex items-center gap-1.5">
                          <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                          <span>{newPrintingOptionError}</span>
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Preset / Type
                          </label>
                          <select
                            value={newPrintingOptionSideType}
                            onChange={(e) => {
                              const val = e.target.value;
                              setNewPrintingOptionSideType(val);
                              const match = STANDARD_PRINTING_SIDE_PRESETS.find((p) => p.value === val);
                              if (match) {
                                setNewPrintingOptionName(match.label);
                              }
                            }}
                            className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-sky-600 shadow-2xs"
                          >
                            {STANDARD_PRINTING_SIDE_PRESETS.map((p) => (
                              <option key={p.value} value={p.value}>
                                {p.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Display Name
                          </label>
                          <input
                            type="text"
                            value={newPrintingOptionName}
                            onChange={(e) => setNewPrintingOptionName(e.target.value)}
                            placeholder="e.g. Single-Sided (Front Only)"
                            className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-sky-600 shadow-2xs"
                          />
                        </div>

                        <div className="flex flex-col justify-end">
                          <label className="flex items-center gap-2 cursor-pointer mb-2 select-none">
                            <input
                              type="checkbox"
                              checked={newPrintingOptionIsDefault}
                              onChange={(e) => setNewPrintingOptionIsDefault(e.target.checked)}
                              className="rounded border-gray-300 text-sky-600 focus:ring-sky-500 w-4 h-4"
                            />
                            <span className="text-xs font-semibold text-gray-700">Set as default option</span>
                          </label>
                          <button
                            type="button"
                            onClick={handleCreatePrintingOption}
                            className="w-full h-9 px-3 bg-sky-600 hover:bg-sky-700 text-white font-semibold rounded-lg text-xs transition shadow-2xs"
                          >
                            Create Configuration
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Add GSM Option Modal / Inline Card */}
                  {activeSectionTab === 'gsm' && isAddingGsmOption && (
                    <div className="p-4 bg-sky-50/50 border border-sky-200 rounded-xl space-y-3.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-sky-900">Add New GSM Option</span>
                          <span className="text-[10px] text-sky-700 bg-sky-100/80 px-2 py-0.5 rounded-full font-semibold border border-sky-200">
                            Auto Tier Creation
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setIsAddingGsmOption(false)}
                          className="text-gray-400 hover:text-gray-600"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      {newGsmOptionError && (
                        <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-700 flex items-center gap-1.5">
                          <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                          <span>{newGsmOptionError}</span>
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Preset / Type
                          </label>
                          <select
                            value={newGsmOptionPreset}
                            onChange={(e) => {
                              const val = e.target.value;
                              setNewGsmOptionPreset(val);
                              const match = STANDARD_GSM_PRESETS.find((p) => p.value === val);
                              if (match && match.gsm > 0) {
                                setNewGsmOptionName(match.label);
                                setNewGsmOptionValue(match.gsm);
                                if (match.defaultStock) {
                                  setNewGsmOptionStock(match.defaultStock);
                                }
                              }
                            }}
                            className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-sky-600 shadow-2xs"
                          >
                            {STANDARD_GSM_PRESETS.map((p) => (
                              <option key={p.value} value={p.value}>
                                {p.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            GSM Display Name
                          </label>
                          <input
                            type="text"
                            value={newGsmOptionName}
                            onChange={(e) => {
                              setNewGsmOptionName(e.target.value);
                              const parsed = parseInt(e.target.value.replace(/[^0-9]/g, ''), 10);
                              if (parsed > 0) setNewGsmOptionValue(parsed);
                            }}
                            placeholder="e.g. 170 GSM"
                            className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-sky-600 shadow-2xs"
                          />
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            GSM Weight (g/m²)
                          </label>
                          <input
                            type="number"
                            min={1}
                            value={newGsmOptionValue}
                            onChange={(e) => {
                              const val = e.target.value ? parseInt(e.target.value, 10) : '';
                              setNewGsmOptionValue(val);
                              if (val) {
                                setNewGsmOptionName(`${val} GSM`);
                              }
                            }}
                            placeholder="e.g. 170"
                            className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-sky-600 shadow-2xs"
                          />
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Paper / Stock Name (Optional)
                          </label>
                          <input
                            type="text"
                            value={newGsmOptionStock}
                            onChange={(e) => setNewGsmOptionStock(e.target.value)}
                            placeholder="e.g. Silk / Matte Paper"
                            className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-sky-600 shadow-2xs"
                          />
                        </div>
                      </div>

                      {/* Feature: Automatic Tier Creation Option */}
                      <div className="p-3 bg-white border border-sky-200/90 rounded-xl space-y-2.5 shadow-2xs">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <label className="flex items-center gap-2.5 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={newGsmAutoCreateTiers}
                              onChange={(e) => setNewGsmAutoCreateTiers(e.target.checked)}
                              className="rounded border-gray-300 text-sky-600 focus:ring-sky-500 w-4 h-4"
                            />
                            <div>
                              <span className="text-xs font-bold text-gray-900 flex items-center gap-1.5">
                                <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                                Automatically create quantity tiers for this GSM
                              </span>
                              <p className="text-[11px] text-gray-500 mt-0.5">
                                Generates 4 standard tiers (100, 250, 500, 1000 cards) scaled according to this paper weight ({newGsmOptionValue || 128} GSM).
                              </p>
                            </div>
                          </label>

                          {newGsmAutoCreateTiers && (
                            <div className="flex items-center gap-2">
                              <span className="text-[11px] font-semibold text-gray-600 shrink-0">Pricing Rate:</span>
                              <select
                                value={newGsmTierScale}
                                onChange={(e) => setNewGsmTierScale(e.target.value as any)}
                                className="h-7 px-2.5 bg-gray-50 border border-gray-200 rounded-lg text-[11px] font-semibold text-gray-800 focus:bg-white focus:outline-none focus:border-sky-600"
                              >
                                <option value="standard">Standard Scaling</option>
                                <option value="economy">Economy (-15%)</option>
                                <option value="premium">Premium (+20%)</option>
                              </select>
                            </div>
                          )}
                        </div>

                        {newGsmAutoCreateTiers && (
                          <div className="pt-2 border-t border-gray-100 flex flex-wrap items-center gap-2 text-xs">
                            <span className="text-[11px] font-bold text-sky-900">
                              Generated Tiers Preview:
                            </span>
                            {createDefaultGsmTiers(
                              newGsmOptionValue || 128,
                              newGsmTierScale === 'economy' ? 0.85 : newGsmTierScale === 'premium' ? 1.2 : 1.0
                            ).map((t) => (
                              <span
                                key={t.quantity}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-sky-50 text-sky-800 border border-sky-150 text-[11px] font-mono font-medium"
                              >
                                <strong>{t.quantity} cards</strong>
                                <span className="text-gray-300">•</span>
                                <span className="text-emerald-700 font-bold">${Number(t.total_price).toFixed(2)}</span>
                                <span className="text-gray-400 text-[10px]">(${Number(t.quantity) > 0 ? (Number(t.total_price) / Number(t.quantity)).toFixed(2) : '0.00'}/{unitLabel})</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <label className="flex items-center gap-2 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={newGsmOptionIsDefault}
                            onChange={(e) => setNewGsmOptionIsDefault(e.target.checked)}
                            className="rounded border-gray-300 text-sky-600 focus:ring-sky-500 w-4 h-4"
                          />
                          <span className="text-xs font-semibold text-gray-700">Set as default GSM option</span>
                        </label>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setIsAddingGsmOption(false)}
                            className="h-9 px-3 bg-white border border-gray-200 text-gray-700 hover:bg-gray-50 font-semibold rounded-lg text-xs transition shadow-2xs"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={handleCreateGsmOption}
                            className="h-9 px-4 bg-sky-600 hover:bg-sky-700 text-white font-semibold rounded-lg text-xs transition shadow-2xs inline-flex items-center gap-1.5"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Create GSM Option</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Option Selector Tabs */}
                  <div className="flex flex-wrap items-center gap-2">
                    {configuredPrintingOptions.map((opt) => {
                      const isSelected = activeSectionTab === 'sides' && activePrintingOption?.id === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setActiveSectionTab('sides');
                            setActivePrintingOptionId(opt.id);
                            setSelectedSummaryQty(null);
                          }}
                          className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-bold transition border select-none ${isSelected
                              ? 'bg-sky-600 text-white border-sky-600 shadow-xs'
                              : opt.is_active
                                ? 'bg-gray-50 hover:bg-gray-100 text-gray-700 border-gray-200'
                                : 'bg-gray-100/70 text-gray-400 border-gray-200 line-through'
                            }`}
                        >
                          <span>{opt.name}</span>
                          {opt.is_default && (
                            <span
                              className={`p-0.5 rounded-full ${isSelected ? 'bg-sky-500 text-amber-200' : 'bg-amber-100 text-amber-600'
                                }`}
                              title="Default option for customer selection"
                            >
                              <Star className="w-3 h-3 fill-current" />
                            </span>
                          )}
                          {!opt.is_active && (
                            <span className="text-[9px] px-1 bg-gray-200 text-gray-600 rounded">Off</span>
                          )}
                        </button>
                      );
                    })}

                    {/* GSM Tab (Placed right beside the existing tabs in highlighted empty space) */}
                    <button
                      type="button"
                      onClick={() => {
                        setActiveSectionTab('gsm');
                        setSelectedGsmSummaryQty(null);
                      }}
                      className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition border select-none ${activeSectionTab === 'gsm'
                          ? 'bg-sky-600 text-white border-sky-600 shadow-xs'
                          : 'bg-gray-50 hover:bg-gray-100 text-gray-700 border-gray-200'
                        }`}
                    >
                      <span>GSM</span>
                      {configuredGsmOptions.length > 0 && (
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded-full font-semibold ${activeSectionTab === 'gsm'
                              ? 'bg-sky-500 text-white'
                              : 'bg-gray-200 text-gray-700'
                            }`}
                        >
                          {configuredGsmOptions.length}
                        </span>
                      )}
                    </button>
                  </div>

                  {/* Active Configuration Details & Tiers */}
                  {activeSectionTab === 'sides' && activePrintingOption && (
                    <div className="p-4 bg-gray-50/70 border border-gray-200 rounded-xl space-y-4">
                      {/* Configuration Controls Bar */}
                      <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-3 rounded-lg border border-gray-200">
                        <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                          <span className="text-xs font-semibold text-gray-500 shrink-0">Name:</span>
                          <input
                            type="text"
                            value={activePrintingOption.name}
                            onChange={(e) => updateActivePrintingOption({ name: e.target.value })}
                            className="h-8 px-2.5 bg-gray-50 border border-gray-200 rounded-lg text-xs font-semibold text-gray-800 focus:bg-white focus:outline-none focus:border-sky-600 w-full max-w-xs"
                          />
                        </div>

                        <div className="flex items-center gap-3">
                          {/* Active Toggle */}
                          <label className="flex items-center gap-1.5 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={activePrintingOption.is_active}
                              onChange={(e) =>
                                updateActivePrintingOption({
                                  is_active: e.target.checked,
                                  active: e.target.checked,
                                })
                              }
                              className="rounded border-gray-300 text-sky-600 focus:ring-sky-500 w-4 h-4"
                            />
                            <span className="text-xs font-semibold text-gray-700">Active</span>
                          </label>

                          {/* Default Toggle Button */}
                          {!activePrintingOption.is_default ? (
                            <button
                              type="button"
                              onClick={() => updateActivePrintingOption({ is_default: true })}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg transition"
                              title="Set as the default option presented to customers"
                            >
                              <Star className="w-3.5 h-3.5 text-amber-500" />
                              <span>Set Default</span>
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-1 text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg">
                              <Star className="w-3.5 h-3.5 fill-amber-500 text-amber-500" />
                              <span>Default</span>
                            </span>
                          )}

                          {/* Delete Configuration Button */}
                          <button
                            type="button"
                            onClick={() => handleDeletePrintingOption(activePrintingOption.id)}
                            className="p-1.5 text-gray-400 hover:text-rose-600 rounded-lg hover:bg-rose-50 transition"
                            title="Delete this printing configuration"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>

                      {/* Live Summary Preview Pill */}
                      {summaryTier && (() => {
                        const isBanner =
                          (activePrintingOption.name || '').toLowerCase().includes('banner') ||
                          (activePrintingOption.side_type || '').includes('banner') ||
                          (formData.name || '').toLowerCase().includes('banner');
                        const isCard =
                          (activePrintingOption.name || '').toLowerCase().includes('card') ||
                          (formData.name || '').toLowerCase().includes('card');
                        const unitPlural = isBanner
                          ? (summaryTier.quantity === 1 ? 'banner' : 'banners')
                          : isCard
                          ? (summaryTier.quantity === 1 ? 'card' : 'cards')
                          : (summaryTier.quantity === 1 ? 'unit' : 'units');
                        const unitSingular = isBanner ? 'banner' : isCard ? 'card' : 'unit';

                        return (
                          <div className="p-3 bg-gradient-to-r from-sky-50 via-white to-sky-50/50 border border-sky-200/80 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs shadow-2xs">
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-sky-900 flex items-center gap-1.5">
                                <CheckCircle2 className="w-4 h-4 text-sky-600" />
                                Live Calculation:
                              </span>
                              <span className="font-semibold text-gray-800">
                                {summaryTier.quantity} {unitPlural}
                              </span>
                              <span className="text-gray-300">•</span>
                              <span className="font-bold text-sky-700">
                                Fixed total: ${Number(summaryTier.total_price).toFixed(2)}
                              </span>
                              <span className="text-gray-300">•</span>
                              <span className="font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                                Price per {unitSingular}: ${(Number(summaryTier.quantity) > 0 ? Number(summaryTier.total_price) / Number(summaryTier.quantity) : 0).toFixed(2)}
                              </span>
                              {summaryTier.label && (
                                <span className="text-gray-500 text-[11px]">({summaryTier.label})</span>
                              )}
                            </div>

                            {/* Quick Quantity Switcher Chips */}
                            <div className="flex items-center gap-1">
                              <span className="text-[10px] text-gray-400 mr-1">Preview tier:</span>
                              {(activePrintingOption.tiers || []).filter(isCompletePrintingTier).map((t) => (
                                <button
                                  key={t.id || t.quantity}
                                  type="button"
                                  onClick={() => setSelectedSummaryQty(Number(t.quantity))}
                                  className={`px-2 py-0.5 rounded text-[11px] font-mono transition ${summaryTier.quantity === t.quantity
                                      ? 'bg-sky-600 text-white font-bold'
                                      : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-100'
                                    }`}
                                >
                                  {t.quantity}
                                </button>
                              ))}
                            </div>
                          </div>
                        );
                      })()}

                      {/* Tier Validation Errors */}
                      {printingTierValidationErrors.length > 0 && (
                        <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl space-y-1 text-xs text-rose-700">
                          <div className="flex items-center gap-1.5 font-bold">
                            <AlertCircle className="w-4 h-4 text-rose-600" />
                            <span>Tier Configuration Warnings</span>
                          </div>
                          <ul className="list-disc list-inside space-y-0.5 text-[11px]">
                            {printingTierValidationErrors.map((msg, i) => (
                              <li key={i}>{msg}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {/* Fixed Total Quantity Tiers Table */}
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-gray-800">
                            Quantity Tiers ({activePrintingOption.tiers?.length || 0})
                          </span>

                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => handleQuickFillBannerPrintingTiers('pull_up')}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-sky-800 bg-sky-50 border border-sky-200 rounded-lg hover:bg-sky-100 transition shadow-2xs"
                              title="Fill Pull-Up Banner tiers (1, 2, 3, 5, 10 units)"
                            >
                              <Sparkles className="w-3 h-3 text-sky-600" />
                              <span>Pull-Up Banner (1-10)</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => handleQuickFillBannerPrintingTiers('big_banner')}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-indigo-800 bg-indigo-50 border border-indigo-200 rounded-lg hover:bg-indigo-100 transition shadow-2xs"
                              title="Fill Big Banner tiers (1, 2, 5, 10 units)"
                            >
                              <Sparkles className="w-3 h-3 text-indigo-600" />
                              <span>Big Banner (1-10)</span>
                            </button>

                            <button
                              type="button"
                              onClick={handleQuickFillStandardPrintingTiers}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 transition shadow-2xs"
                              title="Fill standard reference tiers (100, 250, 500, 1000)"
                            >
                              <Sparkles className="w-3 h-3 text-amber-500" />
                              <span>Card Tiers (100-1000)</span>
                            </button>

                            <button
                              type="button"
                              onClick={handleAddPrintingTier}
                              className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition shadow-2xs"
                            >
                              <Plus className="w-3.5 h-3.5" />
                              <span>Add Quantity Tier</span>
                            </button>
                          </div>
                        </div>

                        {activePrintingOption.tiers && activePrintingOption.tiers.length > 0 ? (
                          <div className="overflow-x-auto border border-gray-200 rounded-xl bg-white">
                            <table className="w-full text-left text-xs">
                              <thead className="bg-gray-50 text-gray-600 uppercase text-[10px] font-bold tracking-wider border-b border-gray-200">
                                <tr>
                                  <th className="py-2.5 px-4 w-36">Quantity (Units)</th>
                                  <th className="py-2.5 px-4 w-44">Fixed Total Price ($)</th>
                                  <th className="py-2.5 px-4 w-44">
                                    Price Per {((activePrintingOption.name || '').toLowerCase().includes('banner') || (formData.name || '').toLowerCase().includes('banner')) ? 'Banner' : ((activePrintingOption.name || '').toLowerCase().includes('card') ? 'Card' : 'Unit')} (Auto)
                                  </th>
                                  <th className="py-2.5 px-4">Display Label (Optional)</th>
                                  <th className="py-2.5 px-4 text-right">Action</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-gray-100">
                                {activePrintingOption.tiers.map((tier, tIdx) => {
                                  const qty = Number(tier.quantity) || 0;
                                  const total = Number(tier.total_price) || 0;
                                  const perCard = qty > 0 ? (total / qty).toFixed(2) : '0.00';

                                  return (
                                    <tr key={tier.id || tIdx} className="hover:bg-gray-50/50 transition">
                                      <td className="py-2 px-4">
                                        <AdminNumberInput
                                          min={1}
                                          step={1}
                                          placeholder="Enter quantity"
                                          value={tier.quantity}
                                          onChange={(val) =>
                                            handleUpdatePrintingTier(
                                              tIdx,
                                              'quantity',
                                              val
                                            )
                                          }
                                        />
                                      </td>
                                      <td className="py-2 px-4">
                                        <AdminNumberInput
                                          prefix="$"
                                          step={0.01}
                                          min={0}
                                          placeholder="Enter price"
                                          value={tier.total_price}
                                          onChange={(val) =>
                                            handleUpdatePrintingTier(
                                              tIdx,
                                              'total_price',
                                              val
                                            )
                                          }
                                        />
                                      </td>
                                      <td className="py-2 px-4">
                                        <div className="h-9 px-3 bg-gray-50 border border-gray-200 rounded-lg flex items-center justify-between text-xs font-mono text-gray-800">
                                          <span className="font-bold text-emerald-700">${perCard}</span>
                                          <span className="text-[10px] text-gray-400">/{activePrintingOption.name.toLowerCase().includes('banner') ? 'banner' : unitLabel}</span>
                                        </div>
                                      </td>
                                      <td className="py-2 px-4">
                                        <input
                                          type="text"
                                          placeholder="e.g. Popular, Starter"
                                          value={tier.label || ''}
                                          onChange={(e) =>
                                            handleUpdatePrintingTier(tIdx, 'label', e.target.value)
                                          }
                                          className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-sky-600 shadow-2xs"
                                        />
                                      </td>
                                      <td className="py-2 px-4 text-right">
                                        <button
                                          type="button"
                                          onClick={() => handleRemovePrintingTier(tIdx)}
                                          className="p-1.5 text-gray-400 hover:text-rose-600 transition rounded-md"
                                          title="Delete Tier"
                                        >
                                          <Trash2 className="w-4 h-4" />
                                        </button>
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        ) : (
                          <div className="p-4 border border-dashed border-gray-200 rounded-xl bg-white text-center space-y-1">
                            <p className="text-xs text-gray-500">
                              No fixed-total tiers configured for &ldquo;{activePrintingOption.name}&rdquo;.
                            </p>
                            <button
                              type="button"
                              onClick={handleQuickFillStandardPrintingTiers}
                              className="text-xs text-sky-600 font-semibold hover:underline"
                            >
                              Click here to fill standard tiers (100: $25, 250: $40, 500: $60, 1000: $95)
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* GSM Configuration Pricing Interface */}
                  {activeSectionTab === 'gsm' && (
                    <div className="space-y-4">
                      {/* GSM Sub-Option Selector Chips */}
                      {configuredGsmOptions.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-2 p-2.5 bg-sky-50/40 rounded-xl border border-sky-100">
                          <span className="text-xs font-bold text-sky-900 mr-1 shrink-0">GSM Options:</span>
                          {configuredGsmOptions.map((opt) => {
                            const isSelected = activeGsmOption?.id === opt.id;
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => {
                                  setActiveGsmOptionId(opt.id);
                                  setSelectedGsmSummaryQty(null);
                                }}
                                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition border select-none ${isSelected
                                    ? 'bg-sky-600 text-white border-sky-600 shadow-xs'
                                    : opt.is_active
                                      ? 'bg-white hover:bg-gray-50 text-gray-700 border-gray-200'
                                      : 'bg-gray-100/70 text-gray-400 border-gray-200 line-through'
                                  }`}
                              >
                                <span>{opt.name}</span>
                                {opt.stock_name && (
                                  <span
                                    className={`text-[10px] ${isSelected ? 'text-sky-100' : 'text-gray-400'
                                      }`}
                                  >
                                    ({opt.stock_name})
                                  </span>
                                )}
                                {opt.is_default && (
                                  <span
                                    className={`p-0.5 rounded-full ${isSelected ? 'bg-sky-500 text-amber-200' : 'bg-amber-100 text-amber-600'
                                      }`}
                                    title="Default GSM option"
                                  >
                                    <Star className="w-3 h-3 fill-current" />
                                  </span>
                                )}
                                {!opt.is_active && (
                                  <span className="text-[9px] px-1 bg-gray-200 text-gray-600 rounded">Off</span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="p-5 bg-gray-50/70 border border-gray-200 rounded-xl text-center space-y-3">
                          <p className="text-xs font-semibold text-gray-700">
                            No GSM options configured yet.
                          </p>
                          <p className="text-[11px] text-gray-500">
                            Add GSM options (e.g. 128 GSM, 150 GSM, 170 GSM, 250 GSM, 300 GSM, 350 GSM) to configure independent quantity pricing tiers.
                          </p>
                          <div className="flex flex-wrap justify-center gap-2 pt-1">
                            {STANDARD_GSM_PRESETS.filter((p) => p.gsm > 0).map((preset) => (
                              <button
                                key={preset.value}
                                type="button"
                                onClick={() => handleQuickAddGsmPreset(preset)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-sky-700 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-lg transition"
                              >
                                <Plus className="w-3 h-3" />
                                <span>{preset.label}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Active GSM Details & Tiers */}
                      {activeGsmOption && (
                        <div className="p-4 bg-gray-50/70 border border-gray-200 rounded-xl space-y-4">
                          {/* Configuration Controls Bar */}
                          <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-3 rounded-lg border border-gray-200">
                            <div className="flex flex-wrap items-center gap-3 flex-1 min-w-[280px]">
                              <div className="flex items-center gap-2 flex-1 min-w-[150px]">
                                <span className="text-xs font-semibold text-gray-500 shrink-0">GSM Name:</span>
                                <input
                                  type="text"
                                  value={activeGsmOption.name}
                                  onChange={(e) => updateActiveGsmOption({ name: e.target.value })}
                                  placeholder="e.g. 128 GSM"
                                  className="h-8 px-2.5 bg-gray-50 border border-gray-200 rounded-lg text-xs font-semibold text-gray-800 focus:bg-white focus:outline-none focus:border-sky-600 w-full max-w-[170px]"
                                />
                              </div>

                              <div className="flex items-center gap-1.5 shrink-0">
                                <span className="text-xs font-semibold text-gray-500 shrink-0">Weight:</span>
                                <input
                                  type="number"
                                  min={1}
                                  value={activeGsmOption.gsm ?? ''}
                                  onChange={(e) => {
                                    const val = e.target.value ? parseInt(e.target.value, 10) : '';
                                    updateActiveGsmOption({ gsm: val });
                                  }}
                                  placeholder="e.g. 150"
                                  className="h-8 px-2 bg-gray-50 border border-gray-200 rounded-lg text-xs font-semibold text-gray-800 focus:bg-white focus:outline-none focus:border-sky-600 w-16"
                                />
                                <span className="text-[11px] text-gray-400 font-medium">GSM</span>
                              </div>

                              <div className="flex items-center gap-2 flex-1 min-w-[170px]">
                                <span className="text-xs font-semibold text-gray-500 shrink-0">Paper / Stock:</span>
                                <input
                                  type="text"
                                  value={activeGsmOption.stock_name || ''}
                                  onChange={(e) => updateActiveGsmOption({ stock_name: e.target.value })}
                                  placeholder="e.g. Standard Art Paper (optional)"
                                  className="h-8 px-2.5 bg-gray-50 border border-gray-200 rounded-lg text-xs font-semibold text-gray-800 focus:bg-white focus:outline-none focus:border-sky-600 w-full max-w-[200px]"
                                />
                              </div>
                            </div>

                            <div className="flex items-center gap-3">
                              {/* Active Toggle */}
                              <label className="flex items-center gap-1.5 cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  checked={activeGsmOption.is_active}
                                  onChange={(e) =>
                                    updateActiveGsmOption({
                                      is_active: e.target.checked,
                                      active: e.target.checked,
                                    })
                                  }
                                  className="rounded border-gray-300 text-sky-600 focus:ring-sky-500 w-4 h-4"
                                />
                                <span className="text-xs font-semibold text-gray-700">Active</span>
                              </label>

                              {/* Default Toggle Button */}
                              {!activeGsmOption.is_default ? (
                                <button
                                  type="button"
                                  onClick={() => updateActiveGsmOption({ is_default: true })}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg transition"
                                  title="Set as default GSM option presented to customers"
                                >
                                  <Star className="w-3.5 h-3.5 text-amber-500" />
                                  <span>Set Default</span>
                                </button>
                              ) : (
                                <span className="inline-flex items-center gap-1 px-2 py-1 text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg">
                                  <Star className="w-3.5 h-3.5 fill-amber-500 text-amber-500" />
                                  <span>Default</span>
                                </span>
                              )}

                              {/* Delete GSM Option Button */}
                              <button
                                type="button"
                                onClick={() => handleDeleteGsmOption(activeGsmOption.id)}
                                className="p-1.5 text-gray-400 hover:text-rose-600 rounded-lg hover:bg-rose-50 transition"
                                title="Delete this GSM configuration"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </div>

                          {/* Live Summary Preview Pill */}
                          {gsmSummaryTier && (
                            <div className="p-3 bg-gradient-to-r from-sky-50 via-white to-sky-50/50 border border-sky-200/80 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs shadow-2xs">
                              <div className="flex items-center gap-2">
                                <span className="font-bold text-sky-900 flex items-center gap-1.5">
                                  <CheckCircle2 className="w-4 h-4 text-sky-600" />
                                  Live Calculation:
                                </span>
                                <span className="font-semibold text-gray-800">
                                  {gsmSummaryTier.quantity} cards
                                </span>
                                <span className="text-gray-300">•</span>
                                <span className="font-bold text-sky-700">
                                  Fixed total: ${Number(gsmSummaryTier.total_price).toFixed(2)}
                                </span>
                                <span className="text-gray-300">•</span>
                                <span className="font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                                  Price per card: ${(Number(gsmSummaryTier.quantity) > 0 ? Number(gsmSummaryTier.total_price) / Number(gsmSummaryTier.quantity) : 0).toFixed(2)}
                                </span>
                                {gsmSummaryTier.label && (
                                  <span className="text-gray-500 text-[11px]">({gsmSummaryTier.label})</span>
                                )}
                              </div>

                              {/* Quick Quantity Switcher Chips */}
                              <div className="flex items-center gap-1">
                                <span className="text-[10px] text-gray-400 mr-1">Preview tier:</span>
                                {activeGsmCurrentTiers.filter(isCompletePrintingTier).map((t) => (
                                  <button
                                    key={t.id || t.quantity}
                                    type="button"
                                    onClick={() => setSelectedGsmSummaryQty(Number(t.quantity))}
                                    className={`px-2 py-0.5 rounded text-[11px] font-mono transition ${gsmSummaryTier?.quantity === t.quantity
                                        ? 'bg-sky-600 text-white font-bold'
                                        : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-100'
                                      }`}
                                  >
                                    {t.quantity}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Tier Validation Errors */}
                          {gsmTierValidationErrors.length > 0 && (
                            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl space-y-1 text-xs text-rose-700">
                              <div className="flex items-center gap-1.5 font-bold">
                                <AlertCircle className="w-4 h-4 text-rose-600" />
                                <span>Tier Configuration Warnings</span>
                              </div>
                              <ul className="list-disc list-inside space-y-0.5 text-[11px]">
                                {gsmTierValidationErrors.map((msg, i) => (
                                  <li key={i}>{msg}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {/* Side Selector Tabs inside GSM Configuration */}
                          <div className="flex flex-wrap items-center justify-between gap-3 p-2.5 bg-white border border-gray-200 rounded-xl">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-bold text-gray-700">Printing Sides:</span>
                              <div className="inline-flex items-center p-1 bg-gray-100 rounded-lg border border-gray-200">
                                <button
                                  type="button"
                                  onClick={() => setActiveGsmSideTab('front_only')}
                                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition ${
                                    activeGsmSideTab === 'front_only'
                                      ? 'bg-white text-sky-700 shadow-2xs font-bold border border-gray-200/80'
                                      : 'text-gray-600 hover:text-gray-900'
                                  }`}
                                >
                                  Single-Sided (Front Only)
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setActiveGsmSideTab('front_back')}
                                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition ${
                                    activeGsmSideTab === 'front_back'
                                      ? 'bg-white text-sky-700 shadow-2xs font-bold border border-gray-200/80'
                                      : 'text-gray-600 hover:text-gray-900'
                                  }`}
                                >
                                  Double-Sided (Front & Back)
                                </button>
                              </div>
                            </div>

                            <span className="text-[11px] text-gray-500 font-medium">
                              Configuring tiers for <strong className="text-gray-800">{activeGsmOption.name}</strong> •{' '}
                              <strong className="text-sky-700">{activeGsmSideTab === 'front_back' ? 'Double-Sided' : 'Single-Sided'}</strong>
                            </span>
                          </div>

                          {/* Fixed Total Quantity Tiers Table */}
                          <div className="space-y-2">
                            <div className="flex items-center justify-between">
                              <span className="text-xs font-bold text-gray-800">
                                Quantity Tiers ({activeGsmCurrentTiers?.length || 0})
                              </span>

                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={handleAutoGenerateGsmTiers}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-sky-700 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-lg transition shadow-2xs"
                                  title={`Auto-generate and scale quantity tiers specifically for ${activeGsmOption.name} (${activeGsmSideTab})`}
                                >
                                  <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                                  <span>Auto-Generate Tiers</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={handleQuickFillStandardGsmTiers}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 transition shadow-2xs"
                                  title="Fill standard reference tiers (100, 250, 500, 1000)"
                                >
                                  <Sparkles className="w-3 h-3 text-gray-400" />
                                  <span>Quick Fill Standard Tiers</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={handleAddGsmTier}
                                  className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition shadow-2xs"
                                >
                                  <Plus className="w-3.5 h-3.5" />
                                  <span>Add Quantity Tier</span>
                                </button>
                              </div>
                            </div>

                            {activeGsmCurrentTiers && activeGsmCurrentTiers.length > 0 ? (
                              <div className="overflow-x-auto border border-gray-200 rounded-xl bg-white">
                                <table className="w-full text-left text-xs">
                                  <thead className="bg-gray-50 text-gray-600 uppercase text-[10px] font-bold tracking-wider border-b border-gray-200">
                                    <tr>
                                      <th className="py-2.5 px-4 w-36">Quantity (Units)</th>
                                      <th className="py-2.5 px-4 w-44">Fixed Total Price ($)</th>
                                      <th className="py-2.5 px-4 w-44">Price Per Card (Auto)</th>
                                      <th className="py-2.5 px-4">Display Label (Optional)</th>
                                      <th className="py-2.5 px-4 text-right">Action</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-gray-100">
                                    {activeGsmCurrentTiers.map((tier, tIdx) => {
                                      const qty = Number(tier.quantity) || 0;
                                      const total = Number(tier.total_price) || 0;
                                      const perCard = qty > 0 ? (total / qty).toFixed(2) : '0.00';

                                      return (
                                        <tr key={tier.id || tIdx} className="hover:bg-gray-50/50 transition">
                                          <td className="py-2 px-4">
                                            <AdminNumberInput
                                              min={1}
                                              step={1}
                                              placeholder="Enter quantity"
                                              value={tier.quantity}
                                              onChange={(val) =>
                                                handleUpdateGsmTier(
                                                  tIdx,
                                                  'quantity',
                                                  val
                                                )
                                              }
                                            />
                                          </td>
                                          <td className="py-2 px-4">
                                            <AdminNumberInput
                                              prefix="$"
                                              step={0.01}
                                              min={0}
                                              placeholder="Enter price"
                                              value={tier.total_price}
                                              onChange={(val) =>
                                                handleUpdateGsmTier(
                                                  tIdx,
                                                  'total_price',
                                                  val
                                                )
                                              }
                                            />
                                          </td>
                                          <td className="py-2 px-4">
                                            <div className="h-9 px-3 bg-gray-50 border border-gray-200 rounded-lg flex items-center justify-between text-xs font-mono text-gray-800">
                                              <span className="font-bold text-emerald-700">${perCard}</span>
                                              <span className="text-[10px] text-gray-400">/{unitLabel}</span>
                                            </div>
                                          </td>
                                          <td className="py-2 px-4">
                                            <input
                                              type="text"
                                              placeholder="e.g. Popular, Starter"
                                              value={tier.label || ''}
                                              onChange={(e) =>
                                                handleUpdateGsmTier(tIdx, 'label', e.target.value)
                                              }
                                              className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-sky-600 shadow-2xs"
                                            />
                                          </td>
                                          <td className="py-2 px-4 text-right">
                                            <button
                                              type="button"
                                              onClick={() => handleRemoveGsmTier(tIdx)}
                                              className="p-1.5 text-gray-400 hover:text-rose-600 transition rounded-md"
                                              title="Delete Tier"
                                            >
                                              <Trash2 className="w-4 h-4" />
                                            </button>
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            ) : (
                              <div className="p-4 border border-dashed border-gray-200 rounded-xl bg-white text-center space-y-2">
                                <p className="text-xs text-gray-500">
                                  No quantity tiers configured yet for &ldquo;{activeGsmOption.name}&rdquo; ({activeGsmSideTab === 'front_back' ? 'Double-Sided' : 'Single-Sided'}).
                                </p>
                                <div className="flex flex-wrap items-center justify-center gap-2">
                                  <button
                                    type="button"
                                    onClick={handleAutoGenerateGsmTiers}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition shadow-2xs"
                                  >
                                    <Sparkles className="w-3.5 h-3.5 text-amber-300" />
                                    <span>Auto-Generate Tiers</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={handleAddGsmTier}
                                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 border border-gray-200 rounded-lg transition"
                                  >
                                    <Plus className="w-3.5 h-3.5" />
                                    <span>Add Tier Manually</span>
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="rounded-2xl border border-amber-200 bg-amber-50/40 p-4 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h4 className="text-xs font-bold text-gray-900">Adhesive Add-on</h4>
              <p className="mt-1 text-[11px] text-gray-500">Let customers choose with adhesive or without adhesive for this product.</p>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-gray-700">
              <input
                type="checkbox"
                checked={Boolean(formData.adhesive_pricing?.enabled)}
                onChange={(event) => setFormData((previous) => ({
                  ...previous,
                  adhesive_pricing: {
                    enabled: event.target.checked,
                    price_per_unit: previous.adhesive_pricing?.price_per_unit ?? 0,
                  },
                }))}
                className="h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
              />
              Offer adhesive choice
            </label>
          </div>
          {formData.adhesive_pricing?.enabled && (
            <div className="mt-4 max-w-sm">
              <label className="mb-1 block text-[11px] font-semibold text-slate-700">With adhesive surcharge per item (excl. GST)</label>
              <div className="flex items-center rounded-lg border border-slate-300 bg-white px-3 focus-within:border-amber-500">
                <span className="text-sm text-slate-500">$</span>
                <input
                  type="number"
                  min="0"
                  step="0.0001"
                  value={formData.adhesive_pricing.price_per_unit}
                  onChange={(event) => setFormData((previous) => ({
                    ...previous,
                    adhesive_pricing: {
                      enabled: Boolean(previous.adhesive_pricing?.enabled),
                      price_per_unit: event.target.value === '' ? '' : Math.max(0, Number(event.target.value)),
                    },
                  }))}
                  className="w-full border-0 bg-transparent px-2 py-2 text-sm outline-none focus:ring-0"
                  placeholder="0.00"
                />
                <span className="text-xs text-slate-500">/ item</span>
              </div>
              <p className="mt-1 text-[10px] text-slate-500">Customers can choose either option before adding this product to cart.</p>
            </div>
          )}
        </div>

        {/* ─── FOLDING ADD-ON PRICING PANEL (Collapsible) ───────────────────── */}
        <div className="rounded-2xl border border-sky-200 bg-sky-50/40 p-4 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h4 className="text-xs font-bold text-gray-900">Lamination Add-on</h4>
              <p className="mt-1 text-[11px] text-gray-500">Let customers choose laminated or unlaminated printing.</p>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-gray-700">
              <input
                type="checkbox"
                checked={Boolean(formData.lamination_pricing?.enabled)}
                onChange={(event) => setFormData((previous) => ({
                  ...previous,
                  lamination_pricing: {
                    enabled: event.target.checked,
                    price_per_unit: previous.lamination_pricing?.price_per_unit ?? 0,
                  },
                }))}
                className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
              />
              Offer lamination
            </label>
          </div>
          {formData.lamination_pricing?.enabled && (
            <div className="mt-4 max-w-sm">
              <label className="mb-1 block text-[11px] font-semibold text-slate-700">Lamination surcharge per item (excl. GST)</label>
              <div className="flex items-center rounded-lg border border-slate-300 bg-white px-3 focus-within:border-sky-500">
                <span className="text-sm text-slate-500">$</span>
                <input
                  type="number"
                  min="0"
                  step="0.0001"
                  value={formData.lamination_pricing.price_per_unit}
                  onChange={(event) => setFormData((previous) => ({
                    ...previous,
                    lamination_pricing: {
                      enabled: Boolean(previous.lamination_pricing?.enabled),
                      price_per_unit: event.target.value === '' ? '' : Math.max(0, Number(event.target.value)),
                    },
                  }))}
                  className="w-full border-0 bg-transparent px-2 py-2 text-sm outline-none focus:ring-0"
                  placeholder="0.00"
                />
                <span className="text-xs text-slate-500">/ item</span>
              </div>
              <p className="mt-1 text-[10px] text-slate-500">Customers can compare both prices before adding the product to cart.</p>
            </div>
          )}
        </div>

        {/* ─── FOLDING ADD-ON PRICING PANEL (Collapsible) ───────────────────── */}
        <div hidden={Boolean(pricingMode && pricingMode !== 'paper')} className="border border-indigo-200/80 bg-indigo-50/30 rounded-2xl overflow-hidden transition-all shadow-2xs">
          {/* Header Bar with Toggle & Accordion */}
          <div className="p-4 bg-gradient-to-r from-indigo-50/90 to-white flex items-center justify-between gap-4 border-b border-indigo-100">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-indigo-600 text-white flex items-center justify-center shadow-xs">
                <Layers className="w-4 h-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h4 className="text-xs font-bold text-gray-900 tracking-tight">
                    Folding Add-on Pricing
                  </h4>
                  {foldingEnabled ? (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                      <Check className="w-3 h-3" /> Enabled
                    </span>
                  ) : (
                    <span className="text-[10px] font-medium text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">
                      Disabled
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Configure product-specific folding options and finisher pricing rules.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              {/* Enable Toggle Switch */}
              <label className="relative inline-flex items-center cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={foldingEnabled}
                  onChange={(e) => toggleFoldingEnabled(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-indigo-600"></div>
                <span className="ml-2 text-xs font-semibold text-gray-700">
                  {foldingEnabled ? 'Active' : 'Off'}
                </span>
              </label>

              <button
                type="button"
                onClick={() => setFoldingPanelOpen((prev) => !prev)}
                className="p-1.5 text-gray-400 hover:text-gray-700 rounded-lg hover:bg-gray-100 transition"
                title={foldingPanelOpen ? 'Collapse folding pricing' : 'Expand folding pricing'}
              >
                {foldingPanelOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Collapsible Content */}
          {foldingPanelOpen && (
            <div className="p-5 space-y-5 bg-white/95">
              {!foldingEnabled ? (
                <div className="p-4 bg-gray-50 rounded-xl border border-dashed border-gray-200 text-center space-y-1">
                  <p className="text-xs font-medium text-gray-600">
                    Folding add-on pricing is currently disabled for this product.
                  </p>
                  <p className="text-[11px] text-gray-400">
                    Flip the toggle above to enable and configure custom folding styles and finishing rates.
                  </p>
                </div>
              ) : (
                <div className="space-y-5">
                  {/* Options Manager Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-gray-900">
                          Product Folding Options ({configuredFoldingOptions.length})
                        </span>
                        <span className="text-[10px] text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded font-semibold border border-indigo-200">
                          Configured for this product
                        </span>
                      </div>
                      <p className="text-[11px] text-gray-400 mt-0.5">
                        Manage available fold styles, default selections, and individual finishing rate calculations.
                      </p>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setIsAddingFoldingOption((prev) => !prev);
                          setNewFoldingOptionError('');
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition shadow-2xs"
                      >
                        {isAddingFoldingOption ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                        <span>{isAddingFoldingOption ? 'Cancel' : 'Add Folding Option'}</span>
                      </button>
                    </div>
                  </div>

                  {/* Add Option Form Card */}
                  {isAddingFoldingOption && (
                    <div className="p-4 bg-indigo-50/40 border border-indigo-200 rounded-xl space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-indigo-900">Add New Folding Option</span>
                        <button
                          type="button"
                          onClick={() => setIsAddingFoldingOption(false)}
                          className="text-gray-400 hover:text-gray-600"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      {newFoldingOptionError && (
                        <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-700 flex items-center gap-1.5">
                          <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                          <span>{newFoldingOptionError}</span>
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Folding Type
                          </label>
                          <select
                            value={newFoldingOptionType}
                            onChange={(e) => {
                              const val = e.target.value;
                              setNewFoldingOptionType(val);
                              const typeDef = STANDARD_FOLDING_TYPES.find((t) => t.value === val);
                              if (typeDef) {
                                setNewFoldingOptionName(typeDef.label);
                                setNewFoldingOptionMethod(typeDef.defaultMethod);
                              }
                            }}
                            className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-indigo-600 shadow-2xs cursor-pointer"
                          >
                            {STANDARD_FOLDING_TYPES.map((t) => (
                              <option key={t.value} value={t.value}>
                                {t.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Display Name
                          </label>
                          <input
                            type="text"
                            value={newFoldingOptionName}
                            onChange={(e) => setNewFoldingOptionName(e.target.value)}
                            placeholder="e.g. Tri-Fold Brochure"
                            className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-indigo-600 shadow-2xs"
                          />
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-gray-700 mb-1">
                            Pricing Calculation Method
                          </label>
                          <select
                            value={newFoldingOptionMethod}
                            onChange={(e) => setNewFoldingOptionMethod(e.target.value as FoldingPricingMethod)}
                            className="w-full h-9 px-3 bg-white border border-gray-300 rounded-lg text-xs font-medium text-gray-800 focus:outline-none focus:border-indigo-600 shadow-2xs cursor-pointer"
                          >
                            <option value="per_order">Per Order (Flat Setup Fee)</option>
                            <option value="per_copy">Per Copy / Unit</option>
                            <option value="quantity_based">Quantity Tier Based</option>
                          </select>
                        </div>
                      </div>

                      <div className="flex items-center justify-between pt-1">
                        <label className="flex items-center gap-2 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={newFoldingOptionIsDefault}
                            onChange={(e) => setNewFoldingOptionIsDefault(e.target.checked)}
                            className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500 w-4 h-4"
                          />
                          <span className="text-xs font-semibold text-gray-700">Set as default option for customer</span>
                        </label>

                        <button
                          type="button"
                          onClick={handleCreateFoldingOption}
                          className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-lg text-xs transition shadow-2xs"
                        >
                          Create Option
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Options List / Selector */}
                  <div className="flex flex-wrap items-center gap-2">
                    {configuredFoldingOptions.map((opt) => {
                      const isSelected = activeFoldingOption?.id === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setActiveFoldingOptionId(opt.id || opt.type || '')}
                          className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-bold transition border select-none ${isSelected
                              ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                              : opt.is_active
                                ? 'bg-gray-50 hover:bg-gray-100 text-gray-700 border-gray-200'
                                : 'bg-gray-100/70 text-gray-400 border-gray-200 line-through'
                            }`}
                        >
                          <span>{opt.name}</span>
                          {opt.is_default && (
                            <span
                              className={`p-0.5 rounded-full ${isSelected ? 'bg-indigo-500 text-amber-200' : 'bg-amber-100 text-amber-600'
                                }`}
                              title="Default option for customer"
                            >
                              <Star className="w-3 h-3 fill-current" />
                            </span>
                          )}
                          {!opt.is_active && (
                            <span className="text-[9px] px-1 bg-gray-200 text-gray-600 rounded">Off</span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Active Option Editor */}
                  {activeFoldingOption && (
                    <div className="p-4 bg-gray-50/70 border border-gray-200 rounded-xl space-y-4">
                      {/* Active Option Settings Row */}
                      <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-3 rounded-lg border border-gray-200">
                        <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                          <span className="text-xs font-semibold text-gray-500 shrink-0">Name:</span>
                          <input
                            type="text"
                            value={activeFoldingOption.name}
                            onChange={(e) => updateActiveFoldingOption({ name: e.target.value })}
                            className="h-8 px-2.5 bg-gray-50 border border-gray-200 rounded-lg text-xs font-semibold text-gray-800 focus:bg-white focus:outline-none focus:border-indigo-600 w-full max-w-xs"
                          />
                        </div>

                        <div className="flex items-center gap-3">
                          {/* Active Toggle */}
                          <label className="flex items-center gap-1.5 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={activeFoldingOption.is_active}
                              onChange={(e) =>
                                updateActiveFoldingOption({
                                  is_active: e.target.checked,
                                  active: e.target.checked,
                                })
                              }
                              className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500 w-4 h-4"
                            />
                            <span className="text-xs font-semibold text-gray-700">Active</span>
                          </label>

                          {/* Default Toggle Button */}
                          {!activeFoldingOption.is_default ? (
                            <button
                              type="button"
                              onClick={() => updateActiveFoldingOption({ is_default: true })}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg transition"
                              title="Set as default folding style"
                            >
                              <Star className="w-3.5 h-3.5 text-amber-500" />
                              <span>Set Default</span>
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-1 text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg">
                              <Star className="w-3.5 h-3.5 fill-amber-500 text-amber-500" />
                              <span>Default</span>
                            </span>
                          )}

                          {/* Delete Option Button */}
                          <button
                            type="button"
                            onClick={() => handleDeleteFoldingOption(activeFoldingOption.id || '')}
                            className="p-1.5 text-gray-400 hover:text-rose-600 rounded-lg hover:bg-rose-50 transition"
                            title="Delete folding option"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>

                      {/* Pricing Method Selector */}
                      <div>
                        <label className="block text-xs font-bold text-gray-800 mb-1.5">
                          Pricing Method for &ldquo;{activeFoldingOption.name}&rdquo;
                        </label>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                          <button
                            type="button"
                            onClick={() => handleActiveFoldingMethodChange('per_order')}
                            className={`p-3 rounded-xl border text-left transition flex flex-col justify-between ${activeFoldingOption.pricing_method === 'per_order'
                                ? 'bg-indigo-50/60 border-indigo-600 text-indigo-950 ring-1 ring-indigo-600/30'
                                : 'bg-white border-gray-200 hover:bg-gray-50 text-gray-700'
                              }`}
                          >
                            <div>
                              <div className="flex items-center justify-between">
                                <span className="text-xs font-bold">Per Order</span>
                                {activeFoldingOption.pricing_method === 'per_order' && (
                                  <Check className="w-3.5 h-3.5 text-indigo-600" />
                                )}
                              </div>
                              <p className="text-[11px] text-gray-500 mt-1">
                                Flat charge applied once per order line.
                              </p>
                            </div>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleActiveFoldingMethodChange('per_copy')}
                            className={`p-3 rounded-xl border text-left transition flex flex-col justify-between ${activeFoldingOption.pricing_method === 'per_copy'
                                ? 'bg-indigo-50/60 border-indigo-600 text-indigo-950 ring-1 ring-indigo-600/30'
                                : 'bg-white border-gray-200 hover:bg-gray-50 text-gray-700'
                              }`}
                          >
                            <div>
                              <div className="flex items-center justify-between">
                                <span className="text-xs font-bold">Per Printed Copy</span>
                                {activeFoldingOption.pricing_method === 'per_copy' && (
                                  <Check className="w-3.5 h-3.5 text-indigo-600" />
                                )}
                              </div>
                              <p className="text-[11px] text-gray-500 mt-1">
                                Fixed folding fee multiplied by quantity.
                              </p>
                            </div>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleActiveFoldingMethodChange('quantity_based')}
                            className={`p-3 rounded-xl border text-left transition flex flex-col justify-between ${activeFoldingOption.pricing_method === 'quantity_based'
                                ? 'bg-indigo-50/60 border-indigo-600 text-indigo-950 ring-1 ring-indigo-600/30'
                                : 'bg-white border-gray-200 hover:bg-gray-50 text-gray-700'
                              }`}
                          >
                            <div>
                              <div className="flex items-center justify-between">
                                <span className="text-xs font-bold">Quantity Tier Based</span>
                                {activeFoldingOption.pricing_method === 'quantity_based' && (
                                  <Check className="w-3.5 h-3.5 text-indigo-600" />
                                )}
                              </div>
                              <p className="text-[11px] text-gray-500 mt-1">
                                Tiered charges based on order volume breaks.
                              </p>
                            </div>
                          </button>
                        </div>
                      </div>

                      {/* Pricing Inputs according to selected method */}
                      {activeFoldingOption.pricing_method === 'per_order' && (
                        <div className="p-4 bg-white rounded-xl border border-gray-200 space-y-2">
                          <label className="block text-xs font-bold text-gray-800">
                            Per-Order Flat Folding Fee
                          </label>
                          <div className="max-w-xs">
                            <AdminNumberInput
                              prefix="$"
                              step={0.01}
                              min={0}
                              placeholder="Enter folding charge"
                              value={activeFoldingOption.charge ?? ''}
                              onChange={(val) =>
                                updateActiveFoldingOption({ charge: val })
                              }
                              helperText="Flat finisher setup fee added once regardless of quantity."
                            />
                          </div>
                        </div>
                      )}

                      {activeFoldingOption.pricing_method === 'per_copy' && (
                        <div className="p-4 bg-white rounded-xl border border-gray-200 space-y-2">
                          <label className="block text-xs font-bold text-gray-800">
                            Per-Printed-Copy Folding Charge
                          </label>
                          <div className="max-w-xs">
                            <AdminNumberInput
                              prefix="$"
                              step={0.001}
                              min={0}
                              placeholder="Enter folding charge"
                              value={activeFoldingOption.charge ?? ''}
                              onChange={(val) =>
                                updateActiveFoldingOption({ charge: val })
                              }
                              helperText="Charged for each folded sheet produced."
                            />
                          </div>
                        </div>
                      )}

                      {activeFoldingOption.pricing_method === 'quantity_based' && (
                        <div className="space-y-3 bg-white p-4 rounded-xl border border-gray-200">
                          <div className="flex items-center justify-between">
                            <div>
                              <span className="block text-xs font-bold text-gray-800">
                                Quantity Volume Tiers ({activeFoldingOption.tiers?.length || 0})
                              </span>
                              <p className="text-[11px] text-gray-400 mt-0.5">
                                Set non-overlapping quantity intervals and charges.
                              </p>
                            </div>

                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={handleQuickFillExampleFoldingTiers}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 transition shadow-2xs"
                                title="Quick load standard testing tiers (100: $10, 250: $20, 500: $35, 1000: $60)"
                              >
                                <Sparkles className="w-3 h-3 text-amber-500" />
                                <span>Quick Fill Example Tiers</span>
                              </button>

                              <button
                                type="button"
                                onClick={handleAddFoldingTier}
                                className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition shadow-2xs"
                              >
                                <Plus className="w-3.5 h-3.5" />
                                <span>Add Tier</span>
                              </button>
                            </div>
                          </div>

                          {/* Tier Validation Warnings Banner */}
                          {foldingTierValidationErrors.length > 0 && (
                            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl space-y-1 text-xs text-rose-700">
                              <div className="flex items-center gap-1.5 font-bold">
                                <AlertCircle className="w-4 h-4 text-rose-600" />
                                <span>Tier Configuration Warnings</span>
                              </div>
                              <ul className="list-disc list-inside space-y-0.5 text-[11px]">
                                {foldingTierValidationErrors.map((msg, i) => (
                                  <li key={i}>{msg}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {/* Tiers Table */}
                          {(activeFoldingOption.tiers || []).length > 0 ? (
                            <div className="overflow-x-auto border border-gray-200 rounded-xl">
                              <table className="w-full text-left text-xs">
                                <thead className="bg-gray-50/80 text-gray-600 uppercase text-[10px] font-bold tracking-wider border-b border-gray-200">
                                  <tr>
                                    <th className="py-2.5 px-4 w-40">Min Quantity</th>
                                    <th className="py-2.5 px-4 w-40">Max Quantity</th>
                                    <th className="py-2.5 px-4 w-44">Folding Charge</th>
                                    <th className="py-2.5 px-4 text-right">Action</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100 bg-white">
                                  {(activeFoldingOption.tiers || []).map((tier, tIdx) => (
                                    <tr key={tier.id || tIdx} className="hover:bg-gray-50/50 transition">
                                      <td className="py-2 px-4">
                                        <AdminNumberInput
                                          min={1}
                                          placeholder="Enter quantity"
                                          value={tier.min_quantity}
                                          onChange={(val) =>
                                            handleUpdateFoldingTier(
                                              tIdx,
                                              'min_quantity',
                                              val
                                            )
                                          }
                                        />
                                      </td>
                                      <td className="py-2 px-4">
                                        <AdminNumberInput
                                          placeholder="No limit"
                                          min={Number(tier.min_quantity) || 1}
                                          value={tier.max_quantity ?? ''}
                                          onChange={(val) =>
                                            handleUpdateFoldingTier(
                                              tIdx,
                                              'max_quantity',
                                              val === '' ? null : val
                                            )
                                          }
                                        />
                                      </td>
                                      <td className="py-2 px-4">
                                        <AdminNumberInput
                                          prefix="$"
                                          step={0.01}
                                          min={0}
                                          placeholder="Enter charge"
                                          value={tier.charge}
                                          onChange={(val) =>
                                            handleUpdateFoldingTier(
                                              tIdx,
                                              'charge',
                                              val
                                            )
                                          }
                                        />
                                      </td>
                                      <td className="py-2 px-4 text-right">
                                        <button
                                          type="button"
                                          onClick={() => handleRemoveFoldingTier(tIdx)}
                                          className="p-1.5 text-gray-400 hover:text-rose-600 transition rounded-md"
                                          title="Delete Tier"
                                        >
                                          <Trash2 className="w-4 h-4" />
                                        </button>
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          ) : (
                            <div className="p-4 border border-dashed border-gray-200 rounded-xl bg-gray-50/50 text-center space-y-1">
                              <p className="text-xs text-gray-500">No volume tiers configured for this option.</p>
                              <button
                                type="button"
                                onClick={handleQuickFillExampleFoldingTiers}
                                className="text-xs text-indigo-600 font-semibold hover:underline"
                              >
                                Click here to fill example test tiers (100: $10, 250: $20, 500: $35, 1000: $60)
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* ─── QUANTITY TIER PRICING MATRIX (Unchanged standard product pricing tiers) ─── */}
        <div hidden={Boolean(pricingMode && pricingMode !== 'quantity')} className="space-y-3 border-t border-gray-100 pt-5">
          {pricingMode === 'quantity' && (
            <AdminNumberInput
              label="Base price per unit (excl. GST)"
              prefix="$"
              min={0}
              step={0.0001}
              placeholder="Enter unit price"
              value={formData.base_price}
              onChange={(value) => setFormData((prev) => ({ ...prev, base_price: value }))}
            />
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
            <div>
              <span className="block text-xs font-semibold text-gray-700 select-none">
                Quantity Tier Pricing Matrix ({pricingTiersSafe.length})
              </span>
              <p className="text-[11px] text-gray-400 mt-0.5">
                {pricingMode === 'quantity'
                  ? 'The per-unit rate changes when the order reaches the next quantity tier.'
                  : 'Automatically applies volume rate discounts when customers order larger quantities.'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {pricingMode === 'quantity' && (
                <>
                  <button type="button" className={configurationPresetClass} onClick={() => addQuantityPreset([100, 250, 500, 1000])}>
                    <Plus className="h-3.5 w-3.5" /> Sticker Tiers (100–1,000)
                  </button>
                  <button type="button" className={configurationPresetClass} onClick={() => addQuantityPreset([250, 500, 1000, 2500])}>
                    <Plus className="h-3.5 w-3.5" /> Label Tiers (250–2,500)
                  </button>
                </>
              )}
              {(!pricingMode || unitLabel === 'banner') && <button
                type="button"
                onClick={handleApplyBannerVolumeTiers}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-sky-700 bg-sky-50 border border-sky-200 rounded-lg hover:bg-sky-100 transition shadow-2xs"
                title="Fill banner volume discount tiers (Qty 1 @ $166, Qty 2-4 @ $130, Qty 5-9 @ $110, Qty 10+ @ $100)"
              >
                <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                <span>Banner Volume Tiers (1-10+)</span>
              </button>}

              <button
                type="button"
                onClick={addPricingTier}
                className={addConfigurationClass}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Configuration</span>
              </button>
            </div>
          </div>

          {pricingMode === 'quantity' && (
            <PricingPreview
              quantity={quantityPreview}
              minimum={minimumQuantity}
              quantities={quantityPreviewChoices}
              unitLabel={unitLabel}
              unitPrice={Number(quantityUnitPrice)}
              onQuantityChange={setPreviewQuantity}
            />
          )}

          {pricingTiersSafe.length > 0 ? (
            <div className="overflow-x-auto border border-gray-200 rounded-xl">
              <table className="w-full text-left text-xs">
                <thead className="bg-gray-50/80 text-gray-600 uppercase text-[10px] font-bold tracking-wider border-b border-gray-200">
                  <tr>
                    <th className="py-3 px-4">Min Quantity</th>
                    {!pricingMode && <th className="py-3 px-4">Max Quantity</th>}
                    <th className="py-3 px-4">Price per {unitLabel}</th>
                    {pricingMode === 'quantity' && <th className="py-3 px-4">Tier Starting Total (excl. GST)</th>}
                    <th className="py-3 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 bg-white">
                  {pricingTiersSafe.map((tier, idx) => (
                    <tr key={tier.id || idx} className="hover:bg-gray-50/50 transition-colors">
                      <td className="py-2 px-4 w-44">
                        <AdminNumberInput
                          min={1}
                          placeholder="Enter quantity"
                          value={tier.minQuantity}
                          onChange={(val) =>
                            updateTier(idx, 'minQuantity', val)
                          }
                        />
                      </td>
                      {!pricingMode && <td className="py-2 px-4 w-44">
                        <AdminNumberInput
                          placeholder="No limit"
                          min={Number(tier.minQuantity) || 1}
                          value={tier.maxQuantity ?? ''}
                          onChange={(val) => updateTier(idx, 'maxQuantity', val)}
                        />
                      </td>}
                      <td className="py-2 px-4 w-44">
                        <AdminNumberInput
                          prefix="$"
                          step={0.001}
                          placeholder="Enter price"
                          value={tier.price}
                          onChange={(val) =>
                            updateTier(idx, 'price', val)
                          }
                        />
                      </td>
                      {pricingMode === 'quantity' && <td className="py-2 px-4 tabular-nums">${(Number(tier.minQuantity) * Number(tier.price)).toFixed(2)}</td>}
                      <td className="py-2 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => removePricingTier(idx)}
                          className="p-1.5 text-gray-400 hover:text-rose-600 transition-colors rounded-md"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="p-4 border border-dashed border-gray-200 rounded-xl bg-gray-50/50 text-center">
              <p className="text-xs text-gray-500">
                No volume discount tiers added. Standard base price will apply for all order quantities.
              </p>
            </div>
          )}
        </div>
      </div>
    </FormSection>
  );
};

export default ProductPricing;
