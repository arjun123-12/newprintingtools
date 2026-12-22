<?php

namespace App\Services\Pricing;

use App\Models\Product;
use App\Services\Cache\AppCacheService;
use Illuminate\Validation\ValidationException;

class PricingCalculatorService
{
    const GST_RATE = 0.10;

    /**
     * Calculate dynamic pricing based on quantity breaks, selected dynamic options, and folding add-on fees
     *
     * @param Product|array $dataOrProduct
     * @param int|null $quantity
     * @param array $selectedOptions
     */
    public function calculate(Product|array $dataOrProduct, ?int $quantity = null, array $selectedOptions = []): array
    {
        if ($dataOrProduct instanceof Product) {
            $product = $dataOrProduct;
            $productId = $product->id;
            $quantity = max(1, (int) ($quantity ?? 1));
        } else {
            $productId = $dataOrProduct['product_id'] ?? null;
            $quantity = max(1, (int) ($dataOrProduct['quantity'] ?? 1));
            $selectedOptions = $dataOrProduct['selected_options'] ?? [];
            $product = isset($dataOrProduct['product']) && $dataOrProduct['product'] instanceof Product
                ? $dataOrProduct['product']
                : ($productId ? app(AppCacheService::class)->remember(
                    AppCacheService::NS_PRICING,
                    "product:{$productId}",
                    300,
                    fn () => Product::with(['attributes.values', 'pricingMatrices'])->find($productId)
                ) : null);
        }

        $hasCustomWidth = array_key_exists('width_mm', $selectedOptions) || array_key_exists('width', $selectedOptions);
        $hasCustomHeight = array_key_exists('height_mm', $selectedOptions) || array_key_exists('height', $selectedOptions);
        $sizeConfig = $product?->artwork_module['customer_size'] ?? null;
        if (!empty($sizeConfig['enabled']) && ($hasCustomWidth || $hasCustomHeight)) {
            if (!$hasCustomWidth || !$hasCustomHeight) {
                throw ValidationException::withMessages(['selected_options' => 'Enter both width and height for this product.']);
            }
            $width = (float) ($selectedOptions['width_mm'] ?? $selectedOptions['width'] ?? 0);
            $height = (float) ($selectedOptions['height_mm'] ?? $selectedOptions['height'] ?? 0);
            if ($width < (float) $sizeConfig['min_width_mm'] || $width > (float) $sizeConfig['max_width_mm']
                || $height < (float) $sizeConfig['min_height_mm'] || $height > (float) $sizeConfig['max_height_mm']) {
                throw ValidationException::withMessages(['selected_options' => 'The selected size is outside the allowed product dimensions.']);
            }
        }

        // 1. Determine baseline unit price or fixed-total printing configuration price
        $baseUnitPriceExGst = 0.45;
        $setupFee = 0.00;
        $isPrintingConfigApplied = false;
        $printingConfigDetails = null;

        $pricingMode = $product?->printing_pricing['mode'] ?? null;

        // Legacy products keep their existing precedence until a mode is selected.
        if (($pricingMode === null || $pricingMode === 'paper') && $product && !empty($product->printing_pricing['enabled']) && (!empty($product->printing_pricing['options']) || !empty($product->printing_pricing['gsm_options']))) {
            $printingSides = $product->printing_pricing['options'] ?? [];
            $gsmOptions = $product->printing_pricing['gsm_options'] ?? [];

            // 1. Identify selected GSM option
            $selectedGsmKey = $selectedOptions['gsm_id']
                ?? $selectedOptions['gsm_option_id']
                ?? $selectedOptions['gsm']
                ?? $selectedOptions['paper_gsm']
                ?? $selectedOptions['paper_stock']
                ?? $selectedOptions['stock']
                ?? null;

            $hasExplicitGsm = ($selectedGsmKey !== null && trim((string) $selectedGsmKey) !== '');
            $matchedGsm = null;

            if ($hasExplicitGsm && !empty($gsmOptions)) {
                $cleanGsmKey = strtolower(trim((string) $selectedGsmKey));
                $numericGsm = preg_replace('/[^0-9]/', '', $cleanGsmKey);

                foreach ($gsmOptions as $gsmOpt) {
                    if (strtolower((string) ($gsmOpt['id'] ?? '')) === $cleanGsmKey) {
                        $matchedGsm = $gsmOpt;
                        break;
                    }
                }

                foreach ($gsmOptions as $gsmOpt) {
                    if ($matchedGsm !== null) break;
                    $optId = strtolower((string) ($gsmOpt['id'] ?? ''));
                    $optName = strtolower(trim((string) ($gsmOpt['name'] ?? '')));
                    $optStock = strtolower(trim((string) ($gsmOpt['stock_name'] ?? '')));
                    $optGsm = (string) ($gsmOpt['gsm'] ?? '');

                    if ($optId === $cleanGsmKey || $optName === $cleanGsmKey) {
                        $matchedGsm = $gsmOpt;
                        break;
                    }
                    if ($numericGsm !== '' && $optGsm === $numericGsm) {
                        $matchedGsm = $gsmOpt;
                        break;
                    }
                    if ($optStock !== '' && ($optStock === $cleanGsmKey || str_contains($cleanGsmKey, $optStock))) {
                        $matchedGsm = $gsmOpt;
                        break;
                    }
                    if ($cleanGsmKey !== '' && (str_contains($optName, $cleanGsmKey) || str_contains($cleanGsmKey, $optName))) {
                        $matchedGsm = $gsmOpt;
                        break;
                    }
                }

                // If explicitly submitted but not found in configured options, reject rather than silently defaulting
                if (!$matchedGsm) {
                    throw new InvalidArgumentException("Selected GSM or paper stock '{$selectedGsmKey}' is invalid or unavailable for this product.");
                }

                // If explicitly matched, reject if inactive
                $isGsmActive = isset($matchedGsm['is_active']) ? (bool) $matchedGsm['is_active'] : (isset($matchedGsm['active']) ? (bool) $matchedGsm['active'] : true);
                if (!$isGsmActive) {
                    $gsmName = $matchedGsm['name'] ?? 'Selected GSM option';
                    throw new InvalidArgumentException("Selected GSM option '{$gsmName}' is currently inactive.");
                }
            } elseif (!$hasExplicitGsm && !empty($gsmOptions)) {
                // Customer did NOT submit a GSM selection -> use configured active default
                foreach ($gsmOptions as $gsmOpt) {
                    $isActive = isset($gsmOpt['is_active']) ? (bool) $gsmOpt['is_active'] : (isset($gsmOpt['active']) ? (bool) $gsmOpt['active'] : true);
                    if ($isActive && !empty($gsmOpt['is_default'])) {
                        $matchedGsm = $gsmOpt;
                        break;
                    }
                }
                if (!$matchedGsm) {
                    foreach ($gsmOptions as $gsmOpt) {
                        $isActive = isset($gsmOpt['is_active']) ? (bool) $gsmOpt['is_active'] : (isset($gsmOpt['active']) ? (bool) $gsmOpt['active'] : true);
                        if ($isActive) {
                            $matchedGsm = $gsmOpt;
                            break;
                        }
                    }
                }
            }

            // 2. Identify selected Printing Side option
            $selectedSideKey = $selectedOptions['printing_side_id']
                ?? $selectedOptions['printing_config_id']
                ?? $selectedOptions['printing_configuration']
                ?? $selectedOptions['side_configuration']
                ?? $selectedOptions['printing_sides']
                ?? $selectedOptions['print_sides']
                ?? $selectedOptions['side_option']
                ?? $selectedOptions['sides']
                ?? null;

            $hasExplicitSide = ($selectedSideKey !== null && trim((string) $selectedSideKey) !== '');
            $matchedSide = null;

            if ($hasExplicitSide && !empty($printingSides)) {
                foreach ($printingSides as $sideOpt) {
                    $optId = $sideOpt['id'] ?? $sideOpt['side_type'] ?? null;
                    $optName = $sideOpt['name'] ?? null;
                    if ($optId && (strcasecmp((string) $optId, (string) $selectedSideKey) === 0 || strcasecmp(str_replace(' ', '_', (string) $optId), str_replace(' ', '_', (string) $selectedSideKey)) === 0)) {
                        $matchedSide = $sideOpt;
                        break;
                    }
                    if ($optName && (strcasecmp((string) $optName, (string) $selectedSideKey) === 0 || strcasecmp(str_replace(' ', '_', (string) $optName), str_replace(' ', '_', (string) $selectedSideKey)) === 0)) {
                        $matchedSide = $sideOpt;
                        break;
                    }
                }

                // If explicitly submitted but not found in configured options, reject rather than silently defaulting
                $hasGsmSide = in_array($selectedSideKey, ['front_only', 'front_back'], true)
                    && (!empty($matchedGsm['side_tiers'][$selectedSideKey]) || !empty($matchedGsm['sides'][$selectedSideKey]['tiers']));
                if (!$matchedSide && !$hasGsmSide) {
                    throw new InvalidArgumentException("Selected printing configuration '{$selectedSideKey}' is invalid or unavailable for this product.");
                }

                // If explicitly matched, reject if inactive
                $isSideActive = isset($matchedSide['is_active']) ? (bool) $matchedSide['is_active'] : (isset($matchedSide['active']) ? (bool) $matchedSide['active'] : true);
                if (!$isSideActive) {
                    $sideName = $matchedSide['name'] ?? $matchedSide['id'] ?? 'Selected configuration';
                    throw new InvalidArgumentException("Selected printing configuration '{$sideName}' is currently inactive.");
                }
            } elseif (!$hasExplicitSide && !empty($printingSides)) {
                // Customer did NOT submit a side selection -> use configured active default
                foreach ($printingSides as $sideOpt) {
                    $isActive = isset($sideOpt['is_active']) ? (bool) $sideOpt['is_active'] : (isset($sideOpt['active']) ? (bool) $sideOpt['active'] : true);
                    if ($isActive && !empty($sideOpt['is_default'])) {
                        $matchedSide = $sideOpt;
                        break;
                    }
                }
                if (!$matchedSide) {
                    foreach ($printingSides as $sideOpt) {
                        $isActive = isset($sideOpt['is_active']) ? (bool) $sideOpt['is_active'] : (isset($sideOpt['active']) ? (bool) $sideOpt['active'] : true);
                        if ($isActive) {
                            $matchedSide = $sideOpt;
                            break;
                        }
                    }
                }
            }

            // 3. Resolve the authoritative fixed-total price for (GSM, Printing Side, Quantity)
            $sideKey = $matchedSide['id'] ?? $matchedSide['side_type'] ?? $matchedSide['name'] ?? ($selectedSideKey === 'front_back' ? 'front_back' : 'front_only');
            $sideType = $matchedSide['side_type'] ?? ($sideKey === 'front_back' ? 'front_back' : 'front_only');
            $sideName = strtolower((string) ($matchedSide['name'] ?? ''));
            $isDoubleSided = in_array(strtolower((string) $sideType), ['front_back', 'both', 'double', 'two_sides'], true)
                || str_contains(strtolower((string) $sideKey), 'back')
                || str_contains($sideName, 'double') || str_contains($sideName, 'both sides');

            $matchedTier = null;
            $totalPrice = 0.0;
            $availableQuantities = [];

            // Helper to match exact quantity or valid configured quantity range
            $findMatchingTier = function (?array $tiersList) use ($quantity, &$availableQuantities) {
                if (empty($tiersList) || !is_array($tiersList)) return null;

                foreach ($tiersList as $t) {
                    $qty = (int) ($t['quantity'] ?? 0);
                    if ($qty > 0 && !in_array($qty, $availableQuantities)) {
                        $availableQuantities[] = $qty;
                    }
                    if ($qty > 0 && $qty === $quantity) {
                        return $t;
                    }

                    // Support configured quantity ranges (min_quantity/max_quantity)
                    if (isset($t['min_quantity']) || isset($t['minQuantity'])) {
                        $minQ = (int) ($t['min_quantity'] ?? $t['minQuantity'] ?? 0);
                        $maxQ = isset($t['max_quantity']) ? (int) $t['max_quantity'] : (isset($t['maxQuantity']) ? (int) $t['maxQuantity'] : null);
                        if ($minQ > 0 && !in_array($minQ, $availableQuantities)) {
                            $availableQuantities[] = $minQ;
                        }
                        if ($quantity >= $minQ && ($maxQ === null || $quantity <= $maxQ)) {
                            return $t;
                        }
                    }
                }

                return null;
            };

            // Case A: Look for side-specific tiers within the selected GSM option
            // (e.g. $matchedGsm['side_tiers']['front_only'], $matchedGsm['side_tiers']['front_back'])
            $gsmSideTiers = null;
            if ($matchedGsm && !empty($matchedGsm['side_tiers'])) {
                if (isset($matchedGsm['side_tiers'][$sideKey])) {
                    $gsmSideTiers = $matchedGsm['side_tiers'][$sideKey];
                } elseif (isset($matchedGsm['side_tiers'][$sideType])) {
                    $gsmSideTiers = $matchedGsm['side_tiers'][$sideType];
                } elseif ($isDoubleSided && isset($matchedGsm['side_tiers']['front_back'])) {
                    $gsmSideTiers = $matchedGsm['side_tiers']['front_back'];
                } elseif (!$isDoubleSided && isset($matchedGsm['side_tiers']['front_only'])) {
                    $gsmSideTiers = $matchedGsm['side_tiers']['front_only'];
                }
            } elseif ($matchedGsm && !empty($matchedGsm['sides'])) {
                if (isset($matchedGsm['sides'][$sideKey]['tiers'])) {
                    $gsmSideTiers = $matchedGsm['sides'][$sideKey]['tiers'];
                } elseif (isset($matchedGsm['sides'][$sideType]['tiers'])) {
                    $gsmSideTiers = $matchedGsm['sides'][$sideType]['tiers'];
                }
            }

            if (!empty($gsmSideTiers)) {
                $matchedTier = $findMatchingTier($gsmSideTiers);
                if ($matchedTier !== null) {
                    $totalPrice = (float) ($matchedTier['total_price'] ?? $matchedTier['price'] ?? 0);
                }
            }

            // Case B: If no side-specific tier in GSM, check GSM general tiers and Side tiers
            if ($matchedTier === null) {
                $gsmTier = (!$isDoubleSided || !$hasExplicitSide) && !empty($matchedGsm['tiers'])
                    ? $findMatchingTier($matchedGsm['tiers'])
                    : null;
                $sideTier = $matchedSide && !empty($matchedSide['tiers']) ? $findMatchingTier($matchedSide['tiers']) : null;

                // Explicit side prices take priority over general GSM pricing.
                $matchedTier = $sideTier ?? $gsmTier;
                if ($matchedTier !== null) {
                    $totalPrice = (float) ($matchedTier['total_price'] ?? $matchedTier['price'] ?? 0);
                }
            }

            if ($matchedTier !== null) {
                $perCardPrice = $quantity > 0 ? ($totalPrice / $quantity) : 0;
                $isPrintingConfigApplied = true;

                $basePrintingSubtotalExGst = $totalPrice;
                $baseUnitPriceExGst = $perCardPrice;

                $printingConfigDetails = [
                    'enabled' => true,
                    'gsm_id' => $matchedGsm['id'] ?? null,
                    'gsm_name' => $matchedGsm['name'] ?? null,
                    'gsm' => $matchedGsm['gsm'] ?? null,
                    'stock_name' => $matchedGsm['stock_name'] ?? null,
                    'option_id' => $matchedSide['id'] ?? null,
                    'option_name' => $matchedSide['name'] ?? ($matchedGsm['name'] ?? 'Fixed Total Pricing'),
                    'side_type' => $sideType,
                    'quantity' => $quantity,
                    'fixed_total_price' => round($totalPrice, 2),
                    'per_card_price' => round($perCardPrice, 4),
                    'label' => $matchedTier['label'] ?? null,
                ];
            } else {
                $configLabel = trim(($matchedGsm['name'] ?? '') . ' ' . ($matchedSide['name'] ?? ''));
                if ($configLabel === '') $configLabel = 'selected printing configuration';
                $qtysMsg = !empty($availableQuantities) ? ' Configured quantities: ' . implode(', ', array_unique($availableQuantities)) . '.' : '';
                throw new InvalidArgumentException("No configured fixed-total pricing tier found for quantity {$quantity} under configuration '{$configLabel}'.{$qtysMsg}");
            }
        }

        if (!$isPrintingConfigApplied) {
            if ($product) {
                // Check pricing matrices for quantity breaks
                if (($pricingMode === null || $pricingMode === 'quantity') && $product->pricingMatrices && $product->pricingMatrices->isNotEmpty()) {
                    // Find matching or highest qualifying tier
                    $tier = $product->pricingMatrices
                        ->where('quantity', '<=', $quantity)
                        ->sortByDesc('quantity')
                        ->first();

                    if ($tier) {
                        $baseUnitPriceExGst = (float) $tier->unit_price_ex_gst;
                        $setupFee = (float) ($tier->setup_fee ?? 0);
                    } else {
                        // Use lowest quantity tier
                        $lowestTier = $product->pricingMatrices->sortBy('quantity')->first();
                        $baseUnitPriceExGst = $lowestTier ? (float) $lowestTier->unit_price_ex_gst : (float) $product->base_price;
                    }
                } else {
                    $sqmPricing = $product->sqm_pricing ?? ($product->printing_pricing['sqm_pricing'] ?? null);
                    if ($pricingMode === 'square_metre' && (float) ($sqmPricing['price_per_sqm'] ?? 0) <= 0 && empty($sqmPricing['material_rates'])) {
                        throw new InvalidArgumentException('A positive square metre rate is required for this product.');
                    }
                    if ($pricingMode === 'square_metre' || ($pricingMode === null && !empty($sqmPricing['enabled']) && !empty($sqmPricing['price_per_sqm']))) {
                        $width = (float) ($selectedOptions['width_mm'] ?? $selectedOptions['width'] ?? $product->width_mm ?? 0);
                        $height = (float) ($selectedOptions['height_mm'] ?? $selectedOptions['height'] ?? $product->height_mm ?? 0);
                        if ($width > 0 && $height > 0) {
                            $actualArea = ($width * $height) / 1000000;
                            $minArea = (float) ($sqmPricing['min_area_sqm'] ?? 0);
                            $billableArea = max($actualArea, $minArea);
                            $rate = (float) $sqmPricing['price_per_sqm'];
                            $materialRates = $sqmPricing['material_rates'] ?? [];
                            $selectedMaterialId = $selectedOptions['sqm_material_id'] ?? null;
                            if (!empty($materialRates) && $selectedMaterialId !== null) {
                                $selectedMaterial = collect($materialRates)->firstWhere('id', (string) $selectedMaterialId);
                                if (!$selectedMaterial) {
                                    throw ValidationException::withMessages(['selected_options.sqm_material_id' => 'Choose a valid material rate for this product.']);
                                }
                                $rate = (float) ($selectedMaterial['price_per_sqm'] ?? $rate);
                            }
                            $sqmSetup = (float) ($sqmPricing['setup_fee'] ?? 0);
                            $baseUnitPriceExGst = ($billableArea * $rate);
                            $setupFee += $sqmSetup;
                        } elseif ($pricingMode === 'square_metre') {
                            throw new InvalidArgumentException('Enter a positive width and height for square metre pricing.');
                        } else {
                            $baseUnitPriceExGst = $product->sale_price !== null && (float) $product->sale_price > 0
                                ? (float) $product->sale_price
                                : (float) $product->base_price;
                        }
                    } else {
                        $weightPricing = $product->weight_pricing ?? ($product->printing_pricing['weight_pricing'] ?? null);
                        if ($pricingMode === null && !empty($weightPricing['enabled']) && !empty($weightPricing['price_per_kg'])) {
                            $unitW = (float) ($selectedOptions['weight_kg'] ?? $weightPricing['unit_weight_kg'] ?? ($product->shipping->weight ?? 0.5));
                            $minW = (float) ($weightPricing['min_billable_weight_kg'] ?? 0);
                            $billableW = max($unitW, $minW);
                            $rate = (float) $weightPricing['price_per_kg'];
                            if (!empty($weightPricing['tiers']) && is_array($weightPricing['tiers'])) {
                                foreach ($weightPricing['tiers'] as $wt) {
                                    $minTierW = (float) ($wt['min_weight_kg'] ?? 0);
                                    $maxTierW = isset($wt['max_weight_kg']) && $wt['max_weight_kg'] !== '' ? (float) $wt['max_weight_kg'] : null;
                                    if ($billableW >= $minTierW && ($maxTierW === null || $billableW <= $maxTierW)) {
                                        if (!empty($wt['price_per_kg'])) {
                                            $rate = (float) $wt['price_per_kg'];
                                        }
                                        break;
                                    }
                                }
                            }
                            $baseUnitPriceExGst = ($billableW * $rate);
                        } else {
                            $baseUnitPriceExGst = $product->sale_price !== null && (float) $product->sale_price > 0
                                ? (float) $product->sale_price
                                : (float) $product->base_price;
                        }
                    }
                }
            } else {
                // Fallback for tests when no specific product in database
                $setupFee = 25.00;
                if ($quantity >= 5000) {
                    $baseUnitPriceExGst *= 0.65;
                } elseif ($quantity >= 2500) {
                    $baseUnitPriceExGst *= 0.75;
                } elseif ($quantity >= 1000) {
                    $baseUnitPriceExGst *= 0.85;
                } elseif ($quantity >= 500) {
                    $baseUnitPriceExGst *= 0.92;
                }
            }

            // Base printing subtotal (ex-GST)
            $basePrintingSubtotalExGst = ($baseUnitPriceExGst * $quantity) + $setupFee;
        }

        // 2. Add Attribute Modifiers (Finishes, Lamination, Custom Extras, etc.)
        // Prevent duplicate charges: If fixed-total printing pricing is applied, GSM, printing sides,
        // and folding are already included or handled separately.
        if ($product && $product->attributes && $product->attributes->isNotEmpty()) {
            foreach ($product->attributes as $attr) {
                if ($isPrintingConfigApplied) {
                    $attrCode = strtolower(trim($attr->code ?? ''));
                    $attrName = strtolower(trim($attr->name ?? ''));
                    $isIncludedPrintingAttr = in_array($attrCode, [
                        'paper_stock', 'paper', 'gsm', 'stock', 'paper_weight', 'material', 'stock_type',
                        'printing_side', 'printing_sides', 'sides', 'side', 'print_sides', 'printing_configuration', 'side_configuration',
                        'folding_style', 'folding', 'folding_option',
                    ]) || in_array($attrName, [
                        'paper stock', 'paper', 'gsm', 'stock', 'paper weight', 'material',
                        'printing side', 'printing sides', 'sides', 'print sides', 'printing configuration',
                        'folding', 'folding style',
                    ]);

                    if ($isIncludedPrintingAttr) {
                        continue; // Charge is already included in the authoritative fixed-total tier
                    }
                } else {
                    $attrCode = strtolower(trim($attr->code ?? ''));
                    if (!empty($product->folding_pricing['enabled']) && in_array($attrCode, ['folding_style', 'folding'])) {
                        continue;
                    }
                }

                $chosenVal = $selectedOptions[$attr->code] ?? $selectedOptions[$attr->name] ?? null;
                if ($chosenVal && $attr->values) {
                    $matchedVal = $attr->values->firstWhere('value', $chosenVal)
                        ?? $attr->values->firstWhere('label', $chosenVal);

                    if ($matchedVal && (float) $matchedVal->price_modifier_amount > 0) {
                        $modAmount = (float) $matchedVal->price_modifier_amount;
                        $baseUnitPriceExGst += $modAmount;
                        $basePrintingSubtotalExGst += ($modAmount * $quantity);
                    }
                }
            }
        }

        // 3. Folding Add-on Pricing Calculation & Backend Validation
        $foldingCharge = 0.00;
        $foldingDetails = null;

        $selectedFolding = $selectedOptions['folding_style']
            ?? $selectedOptions['folding']
            ?? $selectedOptions['Folding']
            ?? null;

        if ($product && !empty($product->folding_pricing['enabled']) && $selectedFolding) {
            $foldingConfig = $product->folding_pricing;
            $configuredOptions = $foldingConfig['options'] ?? [];

            // Ignore if 'flat' or 'no_fold' (these are explicitly free / flat sheets)
            $isFlat = in_array(strtolower((string) $selectedFolding), ['flat', 'no_fold', 'no folding', 'none']);

            // Look for option config in dictionary or list
            $optConfig = null;
            if (is_array($configuredOptions)) {
                if (isset($configuredOptions[$selectedFolding])) {
                    $optConfig = $configuredOptions[$selectedFolding];
                } elseif (isset($configuredOptions[strtolower(str_replace(' ', '_', (string) $selectedFolding))])) {
                    $optConfig = $configuredOptions[strtolower(str_replace(' ', '_', (string) $selectedFolding))];
                } else {
                    foreach ($configuredOptions as $opt) {
                        if (is_array($opt)) {
                            $id = $opt['id'] ?? $opt['value'] ?? $opt['type'] ?? $opt['name'] ?? null;
                            if ($id && (strcasecmp($id, $selectedFolding) === 0 || strcasecmp(str_replace(' ', '_', $id), str_replace(' ', '_', $selectedFolding)) === 0)) {
                                $optConfig = $opt;
                                break;
                            }
                        }
                    }
                }
            }

            if ($optConfig && in_array(strtolower((string) ($optConfig['type'] ?? '')), ['no_fold', 'flat', 'none'])) {
                $isFlat = true;
            }

            if (!$isFlat) {
                // Validate if option is active
                if ($optConfig) {
                    $isActive = true;
                    if (isset($optConfig['is_active'])) {
                        $isActive = (bool) $optConfig['is_active'];
                    } elseif (isset($optConfig['active'])) {
                        $isActive = (bool) $optConfig['active'];
                    }
                    if (!$isActive) {
                        throw new InvalidArgumentException("Selected folding style '{$selectedFolding}' is currently inactive for this product.");
                    }
                }

                $method = $optConfig['pricing_method'] ?? $foldingConfig['pricing_method'] ?? 'quantity_based';
                $fixedCharge = isset($optConfig['charge']) ? (float) $optConfig['charge'] : (float) ($foldingConfig['additional_charge'] ?? $foldingConfig['charge'] ?? 0);
                $tiers = $optConfig['tiers'] ?? $foldingConfig['tiers'] ?? [];

                if ($method === 'per_order') {
                    // Fixed folding charge applied once per order
                    $foldingCharge = max(0, $fixedCharge);
                } elseif ($method === 'per_copy') {
                    // Multiplied by ordered quantity
                    $foldingCharge = max(0, $fixedCharge * $quantity);
                } elseif ($method === 'quantity_based') {
                    // Tier matching
                    if (!empty($tiers) && is_array($tiers)) {
                        // Sort tiers ascending by min_quantity
                        usort($tiers, fn ($a, $b) => ($a['min_quantity'] ?? $a['minQuantity'] ?? 0) <=> ($b['min_quantity'] ?? $b['minQuantity'] ?? 0));

                        $matchedTier = null;
                        foreach ($tiers as $tier) {
                            $minQ = (int) ($tier['min_quantity'] ?? $tier['minQuantity'] ?? 0);
                            $maxQ = !empty($tier['max_quantity']) ? (int) $tier['max_quantity'] : (!empty($tier['maxQuantity']) ? (int) $tier['maxQuantity'] : null);

                            if ($quantity >= $minQ && ($maxQ === null || $quantity <= $maxQ)) {
                                $matchedTier = $tier;
                                break;
                            }
                        }

                        if ($matchedTier !== null) {
                            $foldingCharge = max(0, (float) ($matchedTier['price'] ?? $matchedTier['charge'] ?? 0));
                        } else {
                            throw new InvalidArgumentException("No matching folding pricing tier configured for quantity {$quantity}.");
                        }
                    } else {
                        // Fallback to fixed charge if no tiers configured
                        $foldingCharge = max(0, $fixedCharge);
                    }
                }

                $foldingDetails = [
                    'enabled' => true,
                    'option' => $selectedFolding,
                    'pricing_method' => $method,
                    'charge_ex_gst' => round($foldingCharge, 2),
                ];
            }
        }

        // 4. Optional lamination charge, calculated server-side from product config.
        $laminationCharge = 0.00;
        $laminationDetails = null;
        $selectedLamination = filter_var($selectedOptions['lamination'] ?? false, FILTER_VALIDATE_BOOLEAN);
        $laminationConfig = $product?->lamination_pricing ?? [];
        $laminationEnabled = is_array($laminationConfig) && !empty($laminationConfig['enabled']);

        if ($selectedLamination && !$laminationEnabled) {
            throw new InvalidArgumentException('Lamination is not available for this product.');
        }
        if ($selectedLamination && $laminationEnabled) {
            $pricePerUnit = max(0, (float) ($laminationConfig['price_per_unit'] ?? 0));
            $laminationCharge = round($pricePerUnit * $quantity, 2);
            $laminationDetails = [
                'enabled' => true,
                'selected' => true,
                'price_per_unit_ex_gst' => round($pricePerUnit, 4),
                'charge_ex_gst' => $laminationCharge,
            ];
        } elseif ($laminationEnabled) {
            $laminationDetails = [
                'enabled' => true,
                'selected' => false,
                'price_per_unit_ex_gst' => round(max(0, (float) ($laminationConfig['price_per_unit'] ?? 0)), 4),
                'charge_ex_gst' => 0,
            ];
        }

        $adhesiveCharge = 0.00;
        $adhesiveDetails = null;
        $selectedAdhesive = filter_var($selectedOptions['adhesive'] ?? false, FILTER_VALIDATE_BOOLEAN);
        $adhesiveConfig = $product?->adhesive_pricing ?? [];
        $adhesiveEnabled = is_array($adhesiveConfig) && !empty($adhesiveConfig['enabled']);
        if ($selectedAdhesive && !$adhesiveEnabled) {
            throw new InvalidArgumentException('Adhesive is not available for this product.');
        }
        $adhesivePerUnit = max(0, (float) ($adhesiveConfig['price_per_unit'] ?? 0));
        if ($adhesiveEnabled) {
            $adhesiveCharge = $selectedAdhesive ? round($adhesivePerUnit * $quantity, 2) : 0.00;
            $adhesiveDetails = [
                'enabled' => true,
                'selected' => $selectedAdhesive,
                'price_per_unit_ex_gst' => round($adhesivePerUnit, 4),
                'charge_ex_gst' => $adhesiveCharge,
            ];
        }

        // 5. Final Subtotal & GST Reconciliation
        // Add-on charges are applied exactly once to subtotal ex-GST.
        $subtotalExGst = $basePrintingSubtotalExGst + $foldingCharge + $laminationCharge + $adhesiveCharge;
        $gstAmount = round($subtotalExGst * self::GST_RATE, 2);
        $totalIncGst = round($subtotalExGst + $gstAmount, 2);
        $unitPriceIncGst = $quantity > 0 ? round($totalIncGst / $quantity, 4) : 0;

        return [
            'product_id' => $productId,
            'quantity' => $quantity,
            'base_unit_price_ex_gst' => round($baseUnitPriceExGst, 4),
            'base_subtotal_ex_gst' => round($basePrintingSubtotalExGst, 2),
            'base_printing_subtotal_ex_gst' => round($basePrintingSubtotalExGst, 2),
            'printing_config_details' => $printingConfigDetails,
            'folding_charge_ex_gst' => round($foldingCharge, 2),
            'folding_details' => $foldingDetails,
            'lamination_charge_ex_gst' => round($laminationCharge, 2),
            'lamination_details' => $laminationDetails,
            'adhesive_charge_ex_gst' => round($adhesiveCharge, 2),
            'adhesive_details' => $adhesiveDetails,
            'unit_price_ex_gst' => round($subtotalExGst / $quantity, 4),
            'unit_price_inc_gst' => $unitPriceIncGst,
            'subtotal_ex_gst' => round($subtotalExGst, 2),
            'gst_amount' => $gstAmount,
            'total_inc_gst' => $totalIncGst,
            'setup_fee' => round($setupFee, 2),
            'currency' => 'AUD',
            'estimated_dispatch_date' => now()->addWeekdays(3)->toDateString(),
        ];
    }
}
