import { ProductType } from '@/types/product';

export interface CategoryOption {
  id: string;
  name: string;
  slug?: string;
}

export interface PricingTierItem {
  id: string;
  minQuantity: number | '';
  maxQuantity: number | '';
  price: number | '';
}

export interface AttributeValueItem {
  id: string;
  label: string;
  value: string;
  description?: string;
  is_default?: boolean;
  is_active?: boolean;
  price_modifier_amount?: number;
  price_modifier_type?: 'fixed' | 'percentage' | 'multiplier';
  priceModifiers?: Record<number, number>;
}

export interface AttributeItem {
  id: string;
  name: string;
  code: string;
  type: 'select' | 'radio' | 'color' | 'image_swatch' | 'custom_dimensions';
  is_required: boolean;
  affects_price?: boolean;
  depend_quantity?: boolean;
  values: AttributeValueItem[];
}

export type FoldingPricingMethod = 'per_order' | 'per_copy' | 'quantity_based';

export interface FoldingPricingTier {
  id?: string;
  min_quantity: number | '';
  max_quantity: number | '' | null;
  charge: number | '';
}

export interface FoldingOptionConfig {
  id?: string;
  name?: string;
  type?: string;
  active: boolean;
  is_active?: boolean;
  is_default?: boolean;
  pricing_method: FoldingPricingMethod;
  charge?: number | '';
  tiers?: FoldingPricingTier[];
}

export interface FoldingPricingConfig {
  enabled: boolean;
  pricing_method: FoldingPricingMethod;
  additional_charge: number;
  tiers: FoldingPricingTier[];
  options: Record<string, FoldingOptionConfig> | FoldingOptionConfig[];
}

export interface LaminationPricingConfig {
  enabled: boolean;
  price_per_unit: number | '';
}

export interface AdhesivePricingConfig {
  enabled: boolean;
  price_per_unit: number | '';
}

export interface PrintingPricingTier {
  id?: string;
  quantity: number | '';
  total_price: number | '';
  per_card_price?: number;
  label?: string;
}

export type GsmPricingTier = PrintingPricingTier;

export interface GsmOptionConfig {
  id: string;
  name: string;
  gsm?: number | string;
  stock_name?: string;
  is_active: boolean;
  active?: boolean;
  is_default: boolean;
  tiers: PrintingPricingTier[];
  side_tiers?: Record<string, PrintingPricingTier[]>;
}

export interface PrintingSideConfig {
  id: string;
  name: string;
  side_type?: string;
  is_active: boolean;
  active?: boolean;
  is_default: boolean;
  tiers: PrintingPricingTier[];
}

export interface WeightPricingTier {
  id: string;
  min_weight_kg: number | '';
  max_weight_kg: number | null | '';
  price_per_kg: number | '';
}

export interface WeightPricingConfig {
  enabled: boolean;
  unit_weight_kg: number | '';
  price_per_kg: number | '';
  min_billable_weight_kg?: number | '';
  tiers?: WeightPricingTier[];
}

export interface AreaSizeConfiguration {
  id: string;
  name: string;
  width_mm: number | '';
  height_mm: number | '';
}

export interface SqmMaterialRate {
  id: string;
  name: string;
  price_per_sqm: number | '';
}

export interface SqmPricingConfig {
  enabled: boolean;
  price_per_sqm: number | '';
  min_area_sqm: number | '';
  setup_fee?: number | '';
  sizes?: AreaSizeConfiguration[];
  material_rates?: SqmMaterialRate[];
}

export type ProductPricingMode = 'paper' | 'quantity' | 'square_metre';

export interface PrintingPricingConfig {
  mode?: ProductPricingMode;
  enabled: boolean;
  options: PrintingSideConfig[];
  gsm_options?: GsmOptionConfig[];
  sqm_pricing?: SqmPricingConfig | null;
}

export interface VariantItem {
  id: string;
  name: string;
  sku: string;
  size?: string;
  material?: string;
  finish?: string;
  base_price: number;
  sale_price?: number | '';
  stock?: number;
  is_active: boolean;
}

export interface PrintAreaItem {
  id?: string;
  name: string;
  width_mm: number;
  height_mm: number;
  bleed_mm: number;
  safe_zone_mm: number;
}

export interface ProductSideItem {
  id?: string;
  side_number: number;
  name: string;
  type: string;
  sort_order: number;
  is_active: boolean;
  background_color?: string;
  background_image_url?: string;
  preview_image_url?: string;
  mockup_image_url?: string;
  print_areas: PrintAreaItem[];
}

export interface AutoResizeSizeOption {
  id: string;
  name: string;
  width_mm: number;
  height_mm: number;
  bleed_mm?: number | null;
  safe_area_mm?: number | null;
  is_default?: boolean;
}

export interface ProductAutoResizeConfig {
  enabled: boolean;
  allow_custom_size?: boolean;
  sizes: AutoResizeSizeOption[];
}

export interface ProductArtworkModule {
  enabled: boolean;
  type: 'generic' | 'sticker' | 'label';
  shape: 'rectangle' | 'rounded_rectangle' | 'circle' | 'oval' | 'pill' | 'custom_die_cut';
  cut_line_color: string;
  customer_note: string;
  customer_size?: { enabled: boolean; min_width_mm: number; max_width_mm: number; min_height_mm: number; max_height_mm: number };
  auto_resize?: ProductAutoResizeConfig;
}

export interface ProductFormData {
  // 1. Basic Info
  name: string;
  slug: string;
  sku: string;
  category_id: string;
  category_ids: string[];
  product_type: ProductType;

  // 2. Content
  short_description: string;
  description: string;

  // 3. Media
  featured_image_url: string;
  media: {
    front: string[];
    back: string[];
  };

  // 4. Configuration
  min_quantity: number;
  turnaround_days: number;
  allow_custom_design: boolean;
  allow_customer_upload: boolean;
  is_active: boolean;
  is_featured: boolean;
  status: 'draft' | 'published' | 'archived';

  // 5. Attributes & Variants
  attributes: AttributeItem[];
  variants: VariantItem[];

  // 6. Pricing
  base_price: number | '';
  sale_price: number | '';
  cost_price: number | '';
  sqm_pricing?: SqmPricingConfig | null;
  weight_pricing?: WeightPricingConfig | null;
  pricing_tiers: PricingTierItem[];
  folding_pricing?: FoldingPricingConfig | null;
  lamination_pricing?: LaminationPricingConfig | null;
  adhesive_pricing?: AdhesivePricingConfig | null;
  printing_pricing?: PrintingPricingConfig | null;

  // 7. Dynamic Sides & Physical Specifications
  sides_count: number;
  sides: ProductSideItem[];
  width_mm: number | null;
  height_mm: number | null;
  margin_mm: number;
  bleed_mm: number;
  safe_area_mm: number;
  artwork_module: ProductArtworkModule;
  print_layout?: import('@/types/folding').PrintLayoutConfig | null;

  // 8. Design Templates
  design_template_ids: string[];

  // 9. Inventory
  track_inventory: boolean;
  stock_quantity: number;
  low_stock_threshold: number;

  // 10. Shipping
  weight_kg: number | '';
  packaging: null | ({
    mode: 'gsm' | 'manual';
  } & Record<'length' | 'width' | 'height' | 'empty_g' | 'unit_g' | 'gsm' | 'capacity', number | ''>);

  // 11. SEO
  meta_title: string;
  meta_description: string;
}

export type FormErrors = Record<string, string>;
