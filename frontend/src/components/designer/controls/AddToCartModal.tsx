'use client';

import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import {
  X,
  ShoppingCart,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Sparkles,
  ArrowRight,
  Package,
} from 'lucide-react';
import { apiClient } from '@/services/api/client';
import { cartService } from '@/services/cartService';
import { useEnquiry } from '@/context/EnquiryContext';
import { safeLocalStorage } from '@/utils/storageHelper';
import type { AreaSizeConfiguration, ProductPricingMode } from '@/components/admin/products/productForm/types';

import {
  DEFAULT_PAPER_STOCKS,
  getStandaloneDesignerOptions,
  shouldFetchProductConfiguration,
} from './standaloneDesignerOptions';

interface AddToCartModalProps {
  isOpen: boolean;
  onClose: () => void;
  productId: string;
  artworkId: string | null;
  artworkName: string;
  previewDataUrl: string | null;
  dimensionsText?: string;
  printSides?: string;
  pageCount?: number;
  prepareArtwork?: () => Promise<string>;
}

function isDoubleSidedPrintingOption(opt: any): boolean {
  if (!opt) return false;
  const id = String(opt.id || '').toLowerCase();
  const type = String(opt.side_type || opt.sideType || opt.type || '').toLowerCase();
  const name = String(opt.name || opt.label || opt.option_name || '').toLowerCase();

  if (type === 'front_back' || type === 'both' || type === 'double' || type === 'two_sides') {
    return true;
  }
  if (type === 'front_only' || type === 'single' || type === 'one_side' || type === 'front') {
    return false;
  }
  if (id === 'front_back' || id === 'both' || id === 'double' || id.includes('double') || id.includes('front_back')) {
    return true;
  }
  if (id === 'front_only' || id === 'single' || id === 'front') {
    return false;
  }
  if (
    name.includes('double') ||
    name.includes('front and back') ||
    name.includes('front & back') ||
    name.includes('both sides') ||
    name.includes('2 sides') ||
    name.includes('two sides')
  ) {
    return true;
  }
  return false;
}

const QUANTITY_OPTIONS = [100, 250, 500, 1000, 2500, 5000];

export { DEFAULT_PAPER_STOCKS };

export const AddToCartModal: React.FC<AddToCartModalProps> = ({
  isOpen,
  onClose,
  productId,
  artworkId,
  artworkName,
  previewDataUrl,
  dimensionsText,
  printSides,
  pageCount,
  prepareArtwork,
}) => {
  const router = useRouter();
  const isInline = Boolean(prepareArtwork);

  const [quantity, setQuantity] = useState(100);
  const [pricingMode, setPricingMode] = useState<ProductPricingMode>();
  const [minQuantity, setMinQuantity] = useState(1);
  const [quantityTiers, setQuantityTiers] = useState<number[]>([]);
  const [areaWidth, setAreaWidth] = useState('');
  const [areaHeight, setAreaHeight] = useState('');
  const [customerSizeEnabled, setCustomerSizeEnabled] = useState(false);
  const [areaSizes, setAreaSizes] = useState<AreaSizeConfiguration[]>([]);
  const [sqmMaterialRates, setSqmMaterialRates] = useState<{ id: string; name: string; price_per_sqm: number }[]>([]);
  const [selectedSqmMaterialId, setSelectedSqmMaterialId] = useState('');
  const [selectedGsmId, setSelectedGsmId] = useState<string>('');
  const [gsmOptions, setGsmOptions] = useState<any[]>([]);
  const [printingSide, setPrintingSide] = useState<string>('');
  const [paperPricingEnabled, setPaperPricingEnabled] = useState(false);
  const [printingOptions, setPrintingOptions] = useState<any[]>([]);
  const [selectedFolding, setSelectedFolding] = useState<string>('no_fold');
  const [foldingOptions, setFoldingOptions] = useState<any[]>([]);
  const [laminationEnabled, setLaminationEnabled] = useState(false);
  const [laminationPricePerUnit, setLaminationPricePerUnit] = useState(0);
  const [selectedLamination, setSelectedLamination] = useState(false);
  const [adhesiveEnabled, setAdhesiveEnabled] = useState(false);
  const [adhesivePricePerUnit, setAdhesivePricePerUnit] = useState(0);
  const [selectedAdhesive, setSelectedAdhesive] = useState(false);
  const [productAttributes, setProductAttributes] = useState<any[]>([]);
  const [selectedAttributeValues, setSelectedAttributeValues] = useState<Record<string, string>>({});
  const [pricing, setPricing] = useState<{
    subtotalExGst: number;
    gstAmount: number;
    totalIncGst: number;
    unitPriceExGst: number;
    printingPrice?: number;
    foldingCharge?: number;
    foldingName?: string;
    laminationCharge?: number;
    adhesiveCharge?: number;
    sideCount?: number;
  } | null>(null);

  const [configuredProductId, setConfiguredProductId] = useState<string | null>(null);
  const productReady = configuredProductId === productId;
  const [loadingPrice, setLoadingPrice] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [addedSuccess, setAddedSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const designHasBack = printSides === 'both' || printSides === 'double' || (pageCount ?? 0) > 1;

  // Load product to discover configured printing options, GSM options, and folding options
  useEffect(() => {
    if (!isOpen || !productId) return;

    // Standalone designer flow: do not call GET /api/v1/products/default
    if (!shouldFetchProductConfiguration(productId)) {
      const standalone = getStandaloneDesignerOptions();
      setPricingMode(undefined);
      setPaperPricingEnabled(false);
      setGsmOptions(standalone.gsmOptions);
      setSelectedGsmId(standalone.defaultGsmId);
      setPrintingOptions(standalone.printingOptions);
      setPrintingSide(standalone.defaultPrintingSide);
      setFoldingOptions(standalone.foldingOptions);
      setSelectedFolding(standalone.defaultFolding);
      setLaminationEnabled(false);
      setSelectedLamination(false);
      setProductAttributes([]);
      setSelectedAttributeValues({});
      setSqmMaterialRates([]);
      setSelectedSqmMaterialId('');
      return;
    }

    let isMounted = true;

    const fetchProduct = async () => {
      try {
        const res = await apiClient.get(`/products/${productId}`);
        const p = res.data?.data;
        if (!p) throw new Error('Product configuration is unavailable.');
        if (!isMounted) return;

        const configuredAttributes = Array.isArray(p.attributes) ? p.attributes
          .map((attribute: any) => ({
            ...attribute,
            values: (Array.isArray(attribute.values) ? attribute.values : [])
              .filter((value: any) => value.is_active !== false),
          }))
          .filter((attribute: any) => attribute.name && attribute.code && attribute.values.length > 0) : [];
        setProductAttributes(configuredAttributes);
        setSelectedAttributeValues(Object.fromEntries(configuredAttributes.flatMap((attribute: any) => {
          const chosen = attribute.values.find((value: any) => value.is_default)
            || (attribute.is_required ? attribute.values[0] : null);
          return chosen ? [[attribute.code, String(chosen.value)]] : [];
        })));

        const lamination = p.lamination_pricing;
        setLaminationEnabled(Boolean(lamination?.enabled));
        setLaminationPricePerUnit(Math.max(0, Number(lamination?.price_per_unit) || 0));
        setSelectedLamination(false);

        const adhesive = p.adhesive_pricing;
        setAdhesiveEnabled(Boolean(adhesive?.enabled));
        setAdhesivePricePerUnit(Math.max(0, Number(adhesive?.price_per_unit) || 0));
        setSelectedAdhesive(false);

        const printing = p.printing_pricing;
        const sqmPricing = printing?.sqm_pricing ?? p.sqm_pricing ?? {};
        const mode: ProductPricingMode | undefined = printing?.mode;
        const usesPaper = !mode || mode === 'paper';
        setPaperPricingEnabled(Boolean(usesPaper && printing?.enabled));
        const minimum = Number(p.min_quantity) || 1;
        setPricingMode(mode);
        setMinQuantity(minimum);
        const tiers: { minQuantity: number }[] = Array.isArray(p.pricing_tiers) ? p.pricing_tiers : [];
        setQuantityTiers(tiers.map((tier) => Number(tier.minQuantity))
          .filter((value) => Number.isInteger(value) && value >= minimum)
          .sort((a, b) => a - b));
        const searchParams = new URLSearchParams(window.location.search);
        const requestedWidth = Number(searchParams.get('widthMm'));
        const requestedHeight = Number(searchParams.get('heightMm'));
        const sizeConfig = p.artwork_module?.customer_size;
        setCustomerSizeEnabled(Boolean(sizeConfig?.enabled));
        const customSizeAllowed = Boolean(sizeConfig?.enabled
          && requestedWidth >= Number(sizeConfig.min_width_mm) && requestedWidth <= Number(sizeConfig.max_width_mm)
          && requestedHeight >= Number(sizeConfig.min_height_mm) && requestedHeight <= Number(sizeConfig.max_height_mm));
        setAreaWidth(customSizeAllowed ? String(requestedWidth) : (p.width_mm ? String(p.width_mm) : ''));
        setAreaHeight(customSizeAllowed ? String(requestedHeight) : (p.height_mm ? String(p.height_mm) : ''));
        const configuredSizes: AreaSizeConfiguration[] = Array.isArray(sqmPricing.sizes) ? sqmPricing.sizes : [];
        setAreaSizes(mode === 'square_metre' ? configuredSizes.filter((size) =>
          size.name && Number(size.width_mm) > 0 && Number(size.height_mm) > 0) : []);
        const configuredMaterialRates = Array.isArray(sqmPricing.material_rates)
          ? sqmPricing.material_rates.filter((rate: any) => rate?.id && rate?.name && Number(rate.price_per_sqm) > 0)
            .map((rate: any) => ({ id: String(rate.id), name: String(rate.name), price_per_sqm: Number(rate.price_per_sqm) }))
          : [];
        setSqmMaterialRates(configuredMaterialRates);
        setSelectedSqmMaterialId(configuredMaterialRates[0]?.id ?? '');
        if (mode === 'quantity' || mode === 'square_metre') setQuantity(minimum);

        // 1. GSM Options
        if (!usesPaper) {
          setGsmOptions([]);
          setSelectedGsmId('');
        } else if (Array.isArray(printing?.gsm_options)) {
          const activeGsm = p.printing_pricing.gsm_options.filter(
            (o: any) => o.is_active !== false && o.active !== false
          );
          if (activeGsm.length > 0) {
            setGsmOptions(activeGsm);
            const defGsm = activeGsm.find((o: any) => o.is_default) || activeGsm[0];
            setSelectedGsmId(defGsm.id);
          } else {
            setGsmOptions(DEFAULT_PAPER_STOCKS);
            setSelectedGsmId(DEFAULT_PAPER_STOCKS[0].id);
          }
        } else {
          setGsmOptions(DEFAULT_PAPER_STOCKS);
          setSelectedGsmId(DEFAULT_PAPER_STOCKS[0].id);
        }

        const configuredSides = Array.isArray(printing?.options) ? printing.options : [];
        const activeOptions = usesPaper && printing?.enabled ? configuredSides.filter((option: any) =>
          option.is_active !== false && option.active !== false
        ).map((option: any) => ({ ...option, id: option.id || option.side_type || option.name })).filter((option: any) => option.id) : [];

        if (usesPaper && printing?.enabled && Array.isArray(printing.gsm_options)) {
          for (const [id, name] of [['front_only', 'Single-sided'], ['front_back', 'Double-sided']]) {
            if (!configuredSides.some((side: any) => isDoubleSidedPrintingOption(side) === (id === 'front_back'))
              && printing.gsm_options.some((stock: any) => stock.is_active !== false && stock.active !== false
              && (stock.side_tiers?.[id]?.length || stock.sides?.[id]?.tiers?.length))) {
              activeOptions.push({ id, name, side_type: id });
            }
          }
        }

        const prefersDouble = printSides !== undefined || pageCount !== undefined
          ? printSides === 'both' || printSides === 'double' || (pageCount ?? 0) > 1
          : p.print_sides === 'both' || p.print_sides === 'double' || (!p.print_sides && p.sides?.length > 1);
        const defaultSide = activeOptions.find((option: any) => isDoubleSidedPrintingOption(option) === prefersDouble && option.is_default)
          || activeOptions.find((option: any) => isDoubleSidedPrintingOption(option) === prefersDouble)
          || activeOptions.find((option: any) => option.is_default)
          || activeOptions[0];

        setPrintingOptions(activeOptions);
        setPrintingSide(defaultSide?.id ?? '');

        // 3. Folding Options
        if (usesPaper && p?.folding_pricing?.enabled) {
          const rawOpts = p.folding_pricing.options;
          let list: any[] = [];
          if (Array.isArray(rawOpts)) {
            list = rawOpts.filter((o: any) => o.active !== false && o.is_active !== false);
          } else if (rawOpts && typeof rawOpts === 'object') {
            list = Object.entries(rawOpts)
              .filter(([_, o]: [string, any]) => o.active !== false && o.is_active !== false)
              .map(([k, o]: [string, any]) => ({ id: o.id || k, name: o.name || k, ...o }));
          }

          // Always ensure "No Folding" option exists
          const hasNoFold = list.some(
            (o: any) => o.id === 'no_fold' || o.type === 'no_fold' || (o.name && o.name.toLowerCase().includes('no fold'))
          );
          const finalFoldingList = hasNoFold
            ? list
            : [{ id: 'no_fold', name: 'No Folding (Flat)', pricing_method: 'per_order', charge: 0 }, ...list];

          setFoldingOptions(finalFoldingList);
          setSelectedFolding('no_fold');
        } else {
          setFoldingOptions([]);
          setSelectedFolding('no_fold');
        }
        setConfiguredProductId(productId);
      } catch (err) {
        console.warn('Could not load product configuration:', err);
        if (isMounted) setError('Could not load print options. Reopen Review to try again.');
      }
    };

    void fetchProduct();

    return () => {
      isMounted = false;
    };
  }, [isOpen, productId, printSides, pageCount, isInline]);

  const activeGsmObj = gsmOptions.find((g) => g.id === selectedGsmId) || gsmOptions[0] || null;
  const requiresDouble = paperPricingEnabled && designHasBack;
  const eligiblePrintingOptions = requiresDouble ? printingOptions.filter(isDoubleSidedPrintingOption) : printingOptions;
  const currentPrintingConfig = eligiblePrintingOptions.find((o) => o.id === printingSide) || eligiblePrintingOptions[0] || null;
  const effectivePrintingSide = currentPrintingConfig?.id ?? '';
  const missingDoubleRate = productReady && requiresDouble && !effectivePrintingSide;
  const activeFoldingObj = foldingOptions.find((f) => f.id === selectedFolding) || null;
  const usesCustomQuantity = pricingMode === 'quantity' || pricingMode === 'square_metre';

  // Available quantities based on selected GSM and printing configuration
  const availableQuantities = React.useMemo(() => {
    if (pricingMode === 'quantity') return quantityTiers;
    if (pricingMode === 'square_metre') return [];
    const sideType = currentPrintingConfig?.side_type ||
      (isDoubleSidedPrintingOption(currentPrintingConfig) ? 'front_back' : 'front_only');
    const sideTiers = activeGsmObj?.side_tiers;
    const specificTiers = sideTiers && Object.keys(sideTiers).length
      ? sideTiers[effectivePrintingSide] ?? sideTiers[sideType] ??
        sideTiers[isDoubleSidedPrintingOption(currentPrintingConfig) ? 'front_back' : 'front_only']
      : activeGsmObj?.sides?.[effectivePrintingSide]?.tiers ?? activeGsmObj?.sides?.[sideType]?.tiers;
    const tiers = [...(specificTiers ?? []), ...(currentPrintingConfig?.tiers ?? []), ...(!requiresDouble ? activeGsmObj?.tiers ?? [] : [])];
    const quantities = Array.from(new Set<number>(tiers
      .map((tier: any) => Number(tier.quantity || tier.min_quantity || tier.minQuantity))
      .filter((value: number) => Number.isInteger(value) && value > 0)));
    return quantities.length ? quantities.sort((a, b) => a - b) : QUANTITY_OPTIONS;
  }, [activeGsmObj, effectivePrintingSide, currentPrintingConfig, pricingMode, quantityTiers, requiresDouble]);

  // When options change, ensure quantity matches an available tier
  useEffect(() => {
    if (!usesCustomQuantity && availableQuantities.length > 0 && !availableQuantities.includes(quantity)) {
      setQuantity(availableQuantities[0]);
    }
  }, [availableQuantities, quantity, usesCustomQuantity]);

  const selectedOptions = React.useMemo(() => ({
    ...selectedAttributeValues,
    ...(selectedGsmId ? { gsm_id: selectedGsmId } : {}),
    ...(!usesCustomQuantity ? { paper_stock: activeGsmObj?.name || activeGsmObj?.stock_name || 'Standard' } : {}),
    ...(pricingMode === 'square_metre' || customerSizeEnabled ? { width_mm: Number(areaWidth), height_mm: Number(areaHeight) } : {}),
    ...(selectedSqmMaterialId ? {
      sqm_material_id: selectedSqmMaterialId,
      sqm_material_name: sqmMaterialRates.find((rate) => rate.id === selectedSqmMaterialId)?.name,
    } : {}),
    ...(effectivePrintingSide ? { printing_side_id: effectivePrintingSide } : {}),
    ...(selectedFolding && selectedFolding !== 'no_fold' ? { folding_style: selectedFolding } : {}),
    ...(laminationEnabled ? { lamination: selectedLamination } : {}),
    ...(adhesiveEnabled ? { adhesive: selectedAdhesive } : {}),
  }), [selectedAttributeValues, activeGsmObj, selectedGsmId, effectivePrintingSide, selectedFolding, usesCustomQuantity, pricingMode, areaWidth, areaHeight, customerSizeEnabled, sqmMaterialRates, selectedSqmMaterialId, laminationEnabled, selectedLamination, adhesiveEnabled, selectedAdhesive]);

  const quoteKey = JSON.stringify([productId, quantity, selectedOptions]);
  const validQuantity = usesCustomQuantity
    ? Number.isInteger(quantity) && quantity >= minQuantity && quantity <= 100000
    : availableQuantities.includes(quantity);
  const validDimensions = pricingMode !== 'square_metre' || (Number(areaWidth) > 0 && Number(areaHeight) > 0);
  const validSqmMaterial = sqmMaterialRates.length === 0 || sqmMaterialRates.some((rate) => rate.id === selectedSqmMaterialId);
  const requiredAttributesValid = productAttributes.every((attribute) => !attribute.is_required || Boolean(selectedAttributeValues[attribute.code]));
  const [quotedOptions, setQuotedOptions] = useState<string | null>(null);
  const currentPrice = quotedOptions === quoteKey ? pricing : null;
  const selectedSideCount = currentPrice?.sideCount ?? (requiresDouble || isDoubleSidedPrintingOption(currentPrintingConfig) ? 2 : 1);
  const priceText = (amount: number | undefined, decimals = 2) =>
    loadingPrice ? '…' : amount === undefined ? '—' : `$${amount.toFixed(decimals)}`;

  // Fetch dynamic authoritative price whenever quantity, GSM, printingSide, or folding changes
  useEffect(() => {
    if (!isOpen || !productId || !productReady || !validQuantity || !validDimensions || !validSqmMaterial || missingDoubleRate) {
      setLoadingPrice(false);
      setPricing(null);
      setQuotedOptions(null);
      return;
    }

    if (!shouldFetchProductConfiguration(productId)) {
      setLoadingPrice(false);
      setPricing(null);
      return;
    }

    let isMounted = true;
    const calculatePricing = async () => {
      setLoadingPrice(true);
      setQuotedOptions(null);
      setError(null);
      try {
        const response = await apiClient.post('/pricing/calculate', {
          product_id: productId,
          quantity,
          selected_options: selectedOptions,
        });

        if (isMounted && response.data?.success && response.data?.data) {
          const d = response.data.data;
          const printingDetails = d.printing_config_details || {};
          const foldingDetails = d.folding_details || {};

          setPricing({
            subtotalExGst: Number(d.subtotal_ex_gst || 0),
            gstAmount: Number(d.gst_amount || 0),
            totalIncGst: Number(d.total_inc_gst || 0),
            unitPriceExGst: Number(d.unit_price_ex_gst || 0),
            printingPrice: Number(d.base_printing_subtotal_ex_gst ?? d.subtotal_ex_gst),
            foldingCharge: Number(foldingDetails.charge_ex_gst ?? foldingDetails.folding_charge ?? 0),
            foldingName: foldingDetails.style_name || activeFoldingObj?.name,
            laminationCharge: Number(d.lamination_details?.charge_ex_gst ?? 0),
            adhesiveCharge: Number(d.adhesive_details?.charge_ex_gst ?? 0),
            sideCount: isDoubleSidedPrintingOption({
              ...printingDetails,
              name: printingDetails.option_name || currentPrintingConfig?.name,
            }) ? 2 : 1,
          });
          setQuotedOptions(quoteKey);
        }
      } catch (err: any) {
        if (isMounted) {
          const msg = err.response?.data?.errors?.pricing?.[0] || err.response?.data?.message || err.message || 'Live pricing calculation failed';
          console.warn('Live pricing calculation failed:', msg);
          setError(msg);
        }
      } finally {
        if (isMounted) setLoadingPrice(false);
      }
    };

    void calculatePricing();

    return () => {
      isMounted = false;
    };
  }, [isOpen, productId, quantity, selectedOptions, validQuantity, validDimensions, validSqmMaterial, activeGsmObj, activeFoldingObj, currentPrintingConfig, productReady, quoteKey, missingDoubleRate]);

  const { openEnquiryModal, isAdmin } = useEnquiry();

  const handleAddToCart = async () => {
    if (missingDoubleRate) return;
    if (usesCustomQuantity && (!validQuantity || !validDimensions)) return;
    if (submitting || ((isAdmin || prepareArtwork) && shouldFetchProductConfiguration(productId) && quotedOptions !== quoteKey)) return;

    if (!isAdmin && !prepareArtwork) {
      onClose();
      openEnquiryModal({
        productId: productId === 'default' ? undefined : productId,
        productName: artworkName || 'Custom Artwork',
        quantity,
        specifications: {
          gsm: activeGsmObj?.name || activeGsmObj?.stock_name,
          printing_sides: currentPrintingConfig?.name || printingSide,
          folding: activeFoldingObj?.name || selectedFolding,
          size: pricingMode === 'square_metre' ? `${areaWidth} × ${areaHeight} mm` : undefined,
        },
      });
      return;
    }

    if (productId === 'default') {
      setError('Please select a catalog product before adding this design to the cart.');
      return;
    }

    let effectiveArtworkId = artworkId;
    if (!prepareArtwork && !effectiveArtworkId && productId) {
      effectiveArtworkId = safeLocalStorage.getItem<string>('remembered_artwork_id_' + productId) || null;
    }

    if (!prepareArtwork && !effectiveArtworkId) {
      setError('Please wait a moment while your artwork is saving to the database.');
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const selectedOpts = {
        ...selectedOptions,
        artwork_name: artworkName,
        ...(activeGsmObj?.name ? { gsm_name: activeGsmObj.name } : {}),
        ...(currentPrintingConfig?.name ? { printing_side_name: currentPrintingConfig.name } : {}),
        ...(selectedOptions.folding_style && activeFoldingObj?.name ? { folding_name: activeFoldingObj.name } : {}),
        ...(laminationEnabled ? { lamination_name: selectedLamination ? 'With lamination' : 'Without lamination' } : {}),
        ...(adhesiveEnabled ? { adhesive_name: selectedAdhesive ? 'With adhesive' : 'Without adhesive' } : {}),
      };

      await cartService.addItem({
        product_id: productId,
        artwork_id: prepareArtwork ? await prepareArtwork() : effectiveArtworkId,
        quantity,
        selected_options: selectedOpts,
      });

      setAddedSuccess(true);
      // Navigate directly to cart page
      onClose();
      router.push('/cart');
    } catch (err: any) {
      setError(err.response?.data?.message || err.message || 'Could not add item to cart.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      role={prepareArtwork ? undefined : 'dialog'}
      aria-modal={prepareArtwork ? undefined : true}
      aria-label={prepareArtwork ? undefined : 'Add Customized Design to Cart'}
      className={prepareArtwork ? undefined : 'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-150'}
    >
      <div className={prepareArtwork ? undefined : 'bg-white w-full max-w-lg rounded-3xl shadow-2xl border border-gray-200 overflow-hidden flex flex-col animate-in zoom-in-95 duration-150'}>
        {!prepareArtwork && (
        <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between bg-slate-50/50">
          <div className="flex items-center gap-2 text-slate-800">
            <ShoppingCart className="w-5 h-5 text-emerald-600" />
            <h3 className="font-bold text-sm sm:text-base">Add Customized Design to Cart</h3>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-xl text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        )}

        <div className={prepareArtwork ? 'space-y-5' : 'p-6 space-y-6 max-h-[80vh] overflow-y-auto custom-scrollbar'}>
          {addedSuccess ? (
            <div className="py-8 text-center space-y-4">
              <div className="w-16 h-16 rounded-3xl bg-emerald-50 text-emerald-600 flex items-center justify-center mx-auto shadow-sm">
                <CheckCircle2 className="w-8 h-8" />
              </div>

              <div className="space-y-1">
                <h4 className="text-xl font-black text-slate-900">Added to Your Cart!</h4>
                <p className="text-xs text-slate-500 max-w-xs mx-auto">
                  Your custom artwork &ldquo;{artworkName}&rdquo; has been saved and linked to your cart.
                </p>
              </div>

              <div className="pt-4 flex flex-col sm:flex-row items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="w-full sm:w-auto px-5 py-2.5 rounded-xl border border-slate-300 text-slate-700 hover:bg-slate-50 font-bold text-xs transition"
                >
                  Continue Editing
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    router.push('/cart');
                  }}
                  className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-sm transition"
                >
                  <span>Go to Cart</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          ) : (
            <>
              {(error || missingDoubleRate) && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{missingDoubleRate ? 'Double-sided pricing is unavailable for this product.' : error}</span>
                </div>
              )}

              {!prepareArtwork && <div className="flex items-center gap-4 p-3 bg-slate-50 rounded-2xl border border-slate-200/80">
                <div className="w-20 h-16 bg-white rounded-xl border border-slate-200 flex items-center justify-center p-1 overflow-hidden shrink-0">
                  {previewDataUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img
                      src={previewDataUrl}
                      alt={artworkName}
                      className="max-h-full max-w-full object-contain rounded"
                    />
                  ) : (
                    <Package className="w-6 h-6 text-slate-400" />
                  )}
                </div>

                <div className="space-y-0.5 overflow-hidden">
                  <h4 className="font-bold text-xs sm:text-sm text-slate-900 truncate">
                    {artworkName || 'Custom Artwork'}
                  </h4>
                  {dimensionsText && (
                    <p className="text-[11px] text-slate-500">{dimensionsText}</p>
                  )}
                  <span className="inline-block px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800">
                    Ready for Production
                  </span>
                </div>
              </div>

              }

              {/* Printing configuration / sides */}
              {printingOptions.length > 0 && (
                <div className="space-y-2">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">
                    Printing Side Option
                  </label>
                  <div className="grid grid-cols-1 gap-2">
                    {eligiblePrintingOptions.map((option) => {
                      const selected = effectivePrintingSide === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setPrintingSide(option.id)}
                          className={`flex items-center justify-between rounded-xl border p-2.5 text-left text-xs font-semibold ${selected
                            ? 'border-sky-500 bg-sky-50 text-sky-900 ring-1 ring-sky-500'
                            : 'border-slate-200 bg-white text-slate-700 hover:border-sky-300'}`}
                        >
                          <span>
                            {option.name}
                            <span className="ml-2 font-medium text-slate-600">
                              · {isDoubleSidedPrintingOption(option) ? '2 sides · Front + Back' : '1 side · Front only'}
                            </span>
                          </span>
                          {selected && <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-sky-600" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {productAttributes.map((attribute) => (
                <div key={attribute.id || attribute.code} className="space-y-2">
                  <label htmlFor={`product-option-${attribute.code}`} className="block text-xs font-bold uppercase tracking-wider text-slate-700">
                    {attribute.name}{attribute.is_required ? ' *' : ' (optional)'}
                  </label>
                  {attribute.values.length <= 4 && attribute.type !== 'select' ? (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {attribute.values.map((value: any) => {
                        const selected = selectedAttributeValues[attribute.code] === String(value.value);
                        return <button key={value.id || value.value} type="button" aria-pressed={selected}
                          onClick={() => setSelectedAttributeValues(current => ({ ...current, [attribute.code]: String(value.value) }))}
                          className={`rounded-xl border p-2.5 text-left text-xs ${selected ? 'border-sky-500 bg-sky-50 text-sky-900 ring-1 ring-sky-500' : 'border-slate-200 bg-white text-slate-700 hover:border-sky-300'}`}>
                          <span className="block font-semibold">{value.label || value.value}</span>
                          {value.description && <span className="mt-1 block font-normal text-slate-500">{value.description}</span>}
                          {Number(value.price_modifier_amount) > 0 && <span className="mt-1 block font-semibold text-slate-600">+${Number(value.price_modifier_amount).toFixed(2)}</span>}
                        </button>;
                      })}
                    </div>
                  ) : (
                    <select id={`product-option-${attribute.code}`} value={selectedAttributeValues[attribute.code] ?? ''}
                      onChange={event => setSelectedAttributeValues(current => ({ ...current, [attribute.code]: event.target.value }))}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
                      {!attribute.is_required && <option value="">Choose an option</option>}
                      {attribute.values.map((value: any) => <option key={value.id || value.value} value={String(value.value)}>{value.label || value.value}{Number(value.price_modifier_amount) > 0 ? ` (+$${Number(value.price_modifier_amount).toFixed(2)})` : ''}</option>)}
                    </select>
                  )}
                </div>
              ))}

              {/* Quantity Breaks */}
              <div className="space-y-2">
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">
                  Select Print Quantity {printingOptions.length > 0 && <span className="text-[10px] text-sky-600 font-normal lowercase">(configured packages)</span>}
                </label>
                {usesCustomQuantity && (
                  <input aria-label="Print quantity" type="number" min={minQuantity} max={100000} step={1}
                    value={quantity || ''} onChange={(event) => setQuantity(Number(event.target.value))}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                )}
                <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                  {availableQuantities.map((qty: number) => (
                    <button
                      key={qty}
                      type="button"
                      onClick={() => setQuantity(qty)}
                      className={`py-2 px-1 text-center rounded-xl text-xs font-bold border transition ${
                        quantity === qty
                          ? 'bg-sky-600 text-white border-sky-600 shadow-xs'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {qty.toLocaleString()}
                    </button>
                  ))}
                </div>
              </div>

              {pricingMode === 'square_metre' && (
                <div className="grid grid-cols-2 gap-3">
                  {sqmMaterialRates.length > 0 && <div className="col-span-2 space-y-2">
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">Choose material</label>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{sqmMaterialRates.map((rate) => <button key={rate.id} type="button" aria-pressed={selectedSqmMaterialId === rate.id} onClick={() => setSelectedSqmMaterialId(rate.id)} className={`rounded-xl border p-3 text-left ${selectedSqmMaterialId === rate.id ? 'border-sky-500 bg-sky-50 ring-1 ring-sky-500' : 'border-slate-200 bg-white hover:border-sky-300'}`}><span className="block text-sm font-semibold text-slate-900">{rate.name}</span><span className="mt-1 block text-xs text-slate-600">${rate.price_per_sqm.toFixed(2)} / m²</span></button>)}</div>
                  </div>}
                  {areaSizes.length > 0 && (
                    <div className="col-span-2 flex flex-wrap gap-2" aria-label="Choose a standard print size">
                      {areaSizes.map((size) => (
                        <button key={size.id} type="button"
                          aria-pressed={Number(areaWidth) === Number(size.width_mm) && Number(areaHeight) === Number(size.height_mm)}
                          onClick={() => { setAreaWidth(String(size.width_mm)); setAreaHeight(String(size.height_mm)); }}
                          className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 hover:border-sky-500 aria-pressed:border-sky-600 aria-pressed:bg-sky-50">
                          {size.name} · {size.width_mm} × {size.height_mm} mm
                        </button>
                      ))}
                    </div>
                  )}
                  <label className="space-y-1 text-xs font-semibold text-slate-700">
                    <span>Print width (mm)</span>
                    <input type="number" min="0.01" step="any" value={areaWidth} onChange={(event) => setAreaWidth(event.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                  </label>
                  <label className="space-y-1 text-xs font-semibold text-slate-700">
                    <span>Print height (mm)</span>
                    <input type="number" min="0.01" step="any" value={areaHeight} onChange={(event) => setAreaHeight(event.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                  </label>
                </div>
              )}

              {/* Paper Stock / GSM Options */}
              {gsmOptions.length > 0 && <div className="space-y-2">
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">
                  Paper Stock &amp; Weight (GSM)
                </label>
                <div className="space-y-1.5">
                  {gsmOptions.map((stock) => (
                    <label
                      key={stock.id}
                      className={`flex items-center justify-between p-2.5 rounded-xl border text-xs cursor-pointer transition ${
                        selectedGsmId === stock.id
                          ? 'bg-sky-50/70 border-sky-300 text-sky-900 font-semibold ring-1 ring-sky-300'
                          : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <input
                          type="radio"
                          name="gsm_option"
                          value={stock.id}
                          checked={selectedGsmId === stock.id}
                          onChange={() => setSelectedGsmId(stock.id)}
                          className="text-sky-600 focus:ring-sky-500"
                        />
                        <span>{stock.name}</span>
                        {stock.stock_name && (
                          <span className="text-[11px] text-slate-400 font-normal">
                            ({stock.stock_name})
                          </span>
                        )}
                      </div>
                      {stock.gsm && (
                        <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                          {stock.gsm} GSM
                        </span>
                      )}
                    </label>
                  ))}
                </div>
              </div>}

              {/* Folding Options (When folding is configured for product) */}
              {foldingOptions.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">
                      Folding Option (Add-on)
                    </label>
                    <span className="text-[10px] text-slate-400">Optional finishing</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {foldingOptions.map((fold) => {
                      const isSelected = selectedFolding === fold.id;
                      const isNoFold = fold.id === 'no_fold' || fold.type === 'no_fold' || fold.name?.toLowerCase().includes('no fold');
                      return (
                        <button
                          key={fold.id}
                          type="button"
                          onClick={() => setSelectedFolding(fold.id)}
                          className={`p-2.5 rounded-xl border text-left text-xs font-semibold transition flex items-center justify-between ${
                            isSelected
                              ? 'bg-sky-50 border-sky-500 text-sky-900 ring-1 ring-sky-500 shadow-2xs'
                              : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          <div className="truncate">
                            <span className="block truncate">{fold.name}</span>
                            <span className="text-[10px] font-normal text-slate-400">
                              {isNoFold ? 'No charge ($0.00)' : fold.pricing_method ? `${fold.pricing_method.replace('_', ' ')}` : 'Add-on finishing'}
                            </span>
                          </div>
                          {isSelected && <CheckCircle2 className="w-4 h-4 text-sky-600 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {laminationEnabled && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">Lamination</label>
                    <span className="text-[10px] text-slate-400">Optional finishing</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {[
                      { selected: false, title: 'Without lamination', price: 'Included' },
                      { selected: true, title: 'Add lamination', price: `+$${laminationPricePerUnit.toFixed(4)} / item ex GST` },
                    ].map((option) => (
                      <button
                        key={option.title}
                        type="button"
                        onClick={() => setSelectedLamination(option.selected)}
                        className={`flex items-center justify-between rounded-xl border p-2.5 text-left text-xs transition ${
                          selectedLamination === option.selected
                            ? 'border-sky-500 bg-sky-50 text-sky-900 ring-1 ring-sky-500'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <span className="font-semibold">{option.title}</span>
                        <span className="ml-2 text-[10px] text-slate-500">{option.price}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {adhesiveEnabled && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">Adhesive</label>
                    <span className="text-[10px] text-slate-400">Optional finish</span>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {[
                      { selected: false, title: 'Without adhesive', price: 'Included' },
                      { selected: true, title: 'With adhesive', price: `+$${adhesivePricePerUnit.toFixed(4)} / item ex GST` },
                    ].map((option) => (
                      <button
                        key={option.title}
                        type="button"
                        onClick={() => setSelectedAdhesive(option.selected)}
                        className={`flex items-center justify-between rounded-xl border p-2.5 text-left text-xs transition ${
                          selectedAdhesive === option.selected
                            ? 'border-amber-500 bg-amber-50 text-amber-900 ring-1 ring-amber-500'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <span className="font-semibold">{option.title}</span>
                        <span className="ml-2 text-[10px] text-slate-500">{option.price}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Authoritative Live Pricing Breakdown */}
              <div className="p-4 rounded-2xl bg-slate-900 text-white space-y-2.5">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                  <span className="text-xs font-bold text-slate-300">Live Price Breakdown</span>
                </div>

                {/* Stock & Sides Summary */}
                <div className="text-[11px] text-slate-400 flex flex-wrap items-center justify-between gap-1 pt-0.5">
                  <span>Selected Specs:</span>
                  <span className="text-slate-200 font-medium">
                    {pricingMode === 'square_metre'
                      ? validDimensions && `${areaWidth} × ${areaHeight} mm · `
                      : usesCustomQuantity ? '' : `${activeGsmObj?.name || 'Standard'} · ${currentPrintingConfig?.name || (selectedSideCount === 2 ? 'Double-sided' : 'Single-sided')} · `}
                    {quantity.toLocaleString()} qty
                  </span>
                </div>

                {/* Printing Fixed Total */}
                <div className="flex items-center justify-between text-xs text-slate-300">
                  <span>
                    {usesCustomQuantity ? 'Printing' : selectedSideCount === 2 ? 'Double-sided printing' : 'Single-sided printing'}
                  </span>
                  <span className="font-semibold text-white">
                    {priceText(currentPrice?.printingPrice)}
                  </span>
                </div>

                {/* Folding Charge */}
                {currentPrice && currentPrice.foldingCharge !== undefined && currentPrice.foldingCharge > 0 && (
                  <div className="flex items-center justify-between text-xs text-amber-300">
                    <span>Folding ({currentPrice.foldingName || 'Finishing'}):</span>
                    <span className="font-semibold">+${currentPrice.foldingCharge.toFixed(2)}</span>
                  </div>
                )}

                {laminationEnabled && selectedLamination && currentPrice && (
                  <div className="flex items-center justify-between text-xs text-amber-300">
                    <span>Lamination ({quantity.toLocaleString()} items):</span>
                    <span className="font-semibold">+${(currentPrice.laminationCharge ?? 0).toFixed(2)}</span>
                  </div>
                )}

                {adhesiveEnabled && selectedAdhesive && currentPrice && (
                  <div className="flex items-center justify-between text-xs text-amber-300">
                    <span>Adhesive ({quantity.toLocaleString()} items):</span>
                    <span className="font-semibold">+${(currentPrice.adhesiveCharge ?? 0).toFixed(2)}</span>
                  </div>
                )}

                {/* Price per card */}
                <div className="flex items-center justify-between text-xs text-emerald-400">
                  <span>Price per unit (ex GST)</span>
                  <span className="font-mono font-bold">
                    {priceText(currentPrice?.unitPriceExGst, pricingMode === 'quantity' ? 4 : 2)}
                  </span>
                </div>

                {/* Subtotal Ex GST */}
                <div className="flex items-center justify-between text-xs text-slate-400 pt-1 border-t border-slate-800/80">
                  <span>Subtotal (ex GST):</span>
                  <span>{priceText(currentPrice?.subtotalExGst)}</span>
                </div>

                {/* GST */}
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>GST (10% AU):</span>
                  <span>{priceText(currentPrice?.gstAmount)}</span>
                </div>

                {/* Total Inc GST */}
                <div className="pt-2 border-t border-slate-800 flex items-center justify-between">
                  <div>
                    <span className="text-xs text-slate-300 font-bold block">Print total incl. GST</span>
                    <span className="text-[10px] text-slate-400">Delivery calculated separately</span>
                  </div>

                  <span className="text-xl font-black text-white">
                    {loadingPrice ? (
                      <Loader2 className="w-5 h-5 animate-spin" />
                    ) : (
                      priceText(currentPrice?.totalIncGst)
                    )}
                  </span>
                </div>
              </div>

              {/* Submit Button */}
              <button
                type="button"
                onClick={handleAddToCart}
                disabled={submitting || loadingPrice || missingDoubleRate || !validSqmMaterial || !requiredAttributesValid || (usesCustomQuantity && (!validQuantity || !validDimensions)) || Boolean((isAdmin || prepareArtwork) && quotedOptions !== quoteKey && shouldFetchProductConfiguration(productId))}
                className="w-full py-3.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm rounded-xl shadow-lg shadow-emerald-600/20 hover:shadow-xl transition flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Saving to Cart...</span>
                  </>
                ) : (
                  <>
                    <ShoppingCart className="w-4 h-4" />
                    <span>Add {quantity.toLocaleString()} Items to Cart</span>
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
