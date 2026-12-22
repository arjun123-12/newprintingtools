<?php

namespace App\Http\Requests\Admin\Products;

use App\Enums\ProductType;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Rule;
use Illuminate\Validation\Rules\Enum;

class UpdateProductRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    public function rules(): array
    {
        $productId = $this->route('id');

        return [
            'name' => [
                'sometimes',
                'required',
                'string',
                'max:255',
            ],
            'slug' => [
                'sometimes',
                'required',
                'string',
                'max:255',
                Rule::unique('products', 'slug')->ignore($productId),
            ],
            'sku' => [
                'sometimes',
                'required',
                'string',
                'max:255',
            ],
            'category_id' => [
                'sometimes',
                'nullable',
                'exists:categories,id',
            ],
            'category_ids' => [
                'sometimes',
                'nullable',
                'array',
            ],
            'category_ids.*' => [
                'exists:categories,id',
            ],
            'product_type' => [
                'sometimes',
                'required',
                new Enum(ProductType::class),
            ],
            'print_sides' => [
                'sometimes',
                'nullable',
                'string',
                'in:front,back,both,multi',
            ],
            'width_mm' => [
                'required_if:packaging.mode,gsm',
                'nullable',
                'numeric',
                'gt:0',
            ],
            'height_mm' => [
                'required_if:packaging.mode,gsm',
                'nullable',
                'numeric',
                'gt:0',
            ],
            'margin_mm' => [
                'sometimes',
                'nullable',
                'numeric',
                'min:0',
            ],
            'bleed_mm' => [
                'sometimes',
                'nullable',
                'numeric',
                'min:0',
            ],
            'safe_area_mm' => [
                'sometimes',
                'nullable',
                'numeric',
                'min:0',
            ],
            'artwork_module' => ['sometimes', 'nullable', 'array'],
            'artwork_module.enabled' => ['sometimes', 'boolean'],
            'artwork_module.type' => ['sometimes', 'nullable', 'string', 'in:generic,sticker,label'],
            'artwork_module.shape' => ['sometimes', 'nullable', 'string', 'in:rectangle,rounded_rectangle,circle,oval,pill,custom_die_cut'],
            'artwork_module.cut_line_color' => ['sometimes', 'nullable', 'string', 'max:20'],
            'artwork_module.customer_note' => ['sometimes', 'nullable', 'string', 'max:500'],
            'artwork_module.customer_size' => ['sometimes', 'nullable', 'array'],
            'artwork_module.customer_size.enabled' => ['sometimes', 'boolean'],
            'artwork_module.customer_size.min_width_mm' => ['sometimes', 'required_if:artwork_module.customer_size.enabled,1', 'numeric', 'gt:0', 'max:20000'],
            'artwork_module.customer_size.max_width_mm' => ['sometimes', 'required_if:artwork_module.customer_size.enabled,1', 'numeric', 'gt:0', 'max:20000', 'gte:artwork_module.customer_size.min_width_mm'],
            'artwork_module.customer_size.min_height_mm' => ['sometimes', 'required_if:artwork_module.customer_size.enabled,1', 'numeric', 'gt:0', 'max:20000'],
            'artwork_module.customer_size.max_height_mm' => ['sometimes', 'required_if:artwork_module.customer_size.enabled,1', 'numeric', 'gt:0', 'max:20000', 'gte:artwork_module.customer_size.min_height_mm'],
            'artwork_module.auto_resize' => ['sometimes', 'nullable', 'array'],
            'artwork_module.auto_resize.enabled' => ['sometimes', 'boolean'],
            'artwork_module.auto_resize.allow_custom_size' => ['sometimes', 'boolean'],
            'artwork_module.auto_resize.sizes' => ['sometimes', 'nullable', 'array'],
            'artwork_module.auto_resize.sizes.*.id' => ['nullable', 'string', 'max:64'],
            'artwork_module.auto_resize.sizes.*.name' => ['required_with:artwork_module.auto_resize.sizes.*', 'string', 'max:120'],
            'artwork_module.auto_resize.sizes.*.width_mm' => ['required_with:artwork_module.auto_resize.sizes.*', 'numeric', 'gt:0', 'max:20000'],
            'artwork_module.auto_resize.sizes.*.height_mm' => ['required_with:artwork_module.auto_resize.sizes.*', 'numeric', 'gt:0', 'max:20000'],
            'artwork_module.auto_resize.sizes.*.bleed_mm' => ['nullable', 'numeric', 'min:0', 'max:100'],
            'artwork_module.auto_resize.sizes.*.safe_area_mm' => ['nullable', 'numeric', 'min:0', 'max:200'],
            'artwork_module.auto_resize.sizes.*.is_default' => ['nullable', 'boolean'],
            'print_layout' => [
                'sometimes',
                'nullable',
                'array',
            ],
            'print_layout.width' => ['sometimes', 'nullable', 'numeric', 'gt:0'],
            'print_layout.height' => ['sometimes', 'nullable', 'numeric', 'gt:0'],
            'print_layout.orientation' => ['sometimes', 'nullable', 'string', 'in:landscape,portrait'],
            'print_layout.outerBleed' => ['sometimes', 'nullable', 'array'],
            'print_layout.outerBleed.top' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.outerBleed.right' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.outerBleed.bottom' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.outerBleed.left' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.safeMargin' => ['sometimes', 'nullable', 'array'],
            'print_layout.safeMargin.top' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.safeMargin.right' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.safeMargin.bottom' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.safeMargin.left' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding' => ['sometimes', 'nullable', 'array'],
            'print_layout.folding.enabled' => ['sometimes', 'nullable', 'boolean'],
            'print_layout.folding.type' => ['sometimes', 'nullable', 'string', 'max:50'],
            'print_layout.folding.panelOrientation' => ['sometimes', 'nullable', 'string', 'in:vertical,horizontal'],
            'print_layout.folding.panelCount' => ['sometimes', 'nullable', 'integer', 'min:2'],
            'print_layout.folding.panels' => ['sometimes', 'nullable', 'array'],
            'print_layout.folding.panels.*.width' => ['sometimes', 'nullable', 'numeric', 'gt:0'],
            'print_layout.folding.folds' => ['sometimes', 'nullable', 'array'],
            'print_layout.folding.folds.*.id' => ['sometimes', 'nullable', 'string'],
            'print_layout.folding.folds.*.index' => ['sometimes', 'nullable', 'integer'],
            'print_layout.folding.folds.*.position' => ['sometimes', 'nullable', 'numeric', 'gt:0'],
            'print_layout.folding.folds.*.margin' => ['sometimes', 'nullable'],
            'print_layout.folding.folds.*.margin.top' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.margin.right' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.margin.bottom' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.margin.left' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.bleed' => ['sometimes', 'nullable'],
            'print_layout.folding.folds.*.bleed.top' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.bleed.right' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.bleed.bottom' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.bleed.left' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.marginLeft' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.marginRight' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.marginTop' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.marginBottom' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.bleedLeft' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.bleedRight' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.bleedTop' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.bleedBottom' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.folds.*.allowance' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'print_layout.folding.sameMarginForAllFolds' => ['sometimes', 'nullable', 'boolean'],
            'print_layout.folding.sameBleedForAllFolds' => ['sometimes', 'nullable', 'boolean'],
            'print_layout.folding.uniformFoldMargin' => ['sometimes', 'nullable'],
            'print_layout.folding.uniformFoldBleed' => ['sometimes', 'nullable'],
            'print_layout.folding.sides' => ['sometimes', 'nullable', 'array'],
            'short_description' => [
                'nullable',
                'string',
                'max:500',
            ],
            'description' => [
                'nullable',
                'string',
            ],
            'min_quantity' => [
                'sometimes',
                'required',
                'integer',
                'min:1',
            ],
            'turnaround_days' => [
                'sometimes',
                'required',
                'integer',
                'min:1',
            ],
            'base_price' => [
                'sometimes',
                'required',
                'numeric',
                'min:0',
            ],
            'sale_price' => [
                'nullable',
                'numeric',
                'min:0',
            ],
            'cost_price' => [
                'nullable',
                'numeric',
                'min:0',
            ],
            'status' => [
                'sometimes',
                'string',
                'in:draft,published,archived',
            ],
            'is_active' => [
                'sometimes',
                'boolean',
            ],
            'is_featured' => [
                'sometimes',
                'boolean',
            ],
            'allow_custom_design' => [
                'sometimes',
                'boolean',
            ],
            'allow_customer_upload' => [
                'sometimes',
                'boolean',
            ],
            'meta_title' => [
                'nullable',
                'string',
                'max:255',
            ],
            'meta_description' => [
                'nullable',
                'string',
            ],
            'featured_image_url' => [
                'nullable',
                'string',
            ],
            'sides' => [
                'sometimes',
                'nullable',
                'array',
            ],
            'sides.*.id' => ['nullable', 'string'],
            'sides.*.side_number' => ['required_with:sides', 'integer'],
            'sides.*.name' => ['required_with:sides', 'string', 'max:255'],
            'sides.*.type' => ['required_with:sides', 'string', 'max:50'],
            'sides.*.sort_order' => ['nullable', 'integer'],
            'sides.*.is_active' => ['nullable', 'boolean'],
            'sides.*.background_color' => ['nullable', 'string', 'max:50'],
            'sides.*.background_image_url' => ['nullable', 'string', 'max:500'],
            'sides.*.preview_image_url' => ['nullable', 'string', 'max:500'],
            'sides.*.mockup_image_url' => ['nullable', 'string', 'max:500'],
            
            'sides.*.print_areas' => ['nullable', 'array'],
            'sides.*.print_areas.*.id' => ['nullable', 'string'],
            'sides.*.print_areas.*.name' => ['required_with:sides.*.print_areas', 'string', 'max:255'],
            'sides.*.print_areas.*.width_mm' => ['nullable', 'numeric', 'min:0'],
            'sides.*.print_areas.*.height_mm' => ['nullable', 'numeric', 'min:0'],
            'sides.*.print_areas.*.bleed_mm' => ['nullable', 'numeric', 'min:0'],
            'sides.*.print_areas.*.safe_zone_mm' => ['nullable', 'numeric', 'min:0'],

            // Folding Add-on Pricing
            'folding_pricing' => ['sometimes', 'nullable', 'array'],
            'folding_pricing.enabled' => ['sometimes', 'nullable', 'boolean'],
            'folding_pricing.pricing_method' => ['sometimes', 'nullable', 'string', 'in:per_order,per_copy,quantity_based'],
            'folding_pricing.additional_charge' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'folding_pricing.tiers' => ['sometimes', 'nullable', 'array'],
            'folding_pricing.options' => ['sometimes', 'nullable', 'array'],

            // Optional lamination finish priced per copy.
            'lamination_pricing' => ['sometimes', 'nullable', 'array'],
            'lamination_pricing.enabled' => ['sometimes', 'nullable', 'boolean'],
            'lamination_pricing.price_per_unit' => ['sometimes', 'nullable', 'numeric', 'min:0'],
            'adhesive_pricing' => ['sometimes', 'nullable', 'array'],
            'adhesive_pricing.enabled' => ['sometimes', 'nullable', 'boolean'],
            'adhesive_pricing.price_per_unit' => ['sometimes', 'nullable', 'numeric', 'min:0'],

            // Printing Configuration Pricing (Fixed-total quantity tiers)
            'printing_pricing' => ['sometimes', 'nullable', 'array'],
            'printing_pricing.enabled' => ['sometimes', 'nullable', 'boolean'],
            'printing_pricing.mode' => ['sometimes', 'nullable', 'in:paper,quantity,square_metre'],
            'printing_pricing.options' => ['sometimes', 'nullable', 'array'],
            'printing_pricing.gsm_options' => ['sometimes', 'nullable', 'array'],
            'printing_pricing.sqm_pricing' => ['sometimes', 'nullable', 'array'],
            'printing_pricing.sqm_pricing.sizes' => ['sometimes', 'array'],
            'printing_pricing.sqm_pricing.sizes.*.id' => ['required', 'string', 'distinct'],
            'printing_pricing.sqm_pricing.sizes.*.name' => ['required', 'string', 'max:100'],
            'printing_pricing.sqm_pricing.sizes.*.width_mm' => ['required', 'numeric', 'gt:0'],
            'printing_pricing.sqm_pricing.sizes.*.height_mm' => ['required', 'numeric', 'gt:0'],
            'printing_pricing.sqm_pricing.material_rates' => ['sometimes', 'nullable', 'array'],
            'printing_pricing.sqm_pricing.material_rates.*.id' => ['required', 'string', 'max:64', 'distinct'],
            'printing_pricing.sqm_pricing.material_rates.*.name' => ['required', 'string', 'max:120'],
            'printing_pricing.sqm_pricing.material_rates.*.price_per_sqm' => ['required', 'numeric', 'gt:0'],
            'printing_pricing.weight_pricing' => ['sometimes', 'nullable', 'array'],
            'sqm_pricing' => ['sometimes', 'nullable', 'array'],
            'sqm_pricing.material_rates' => ['sometimes', 'nullable', 'array'],
            'sqm_pricing.material_rates.*.id' => ['required', 'string', 'max:64', 'distinct'],
            'sqm_pricing.material_rates.*.name' => ['required', 'string', 'max:120'],
            'sqm_pricing.material_rates.*.price_per_sqm' => ['required', 'numeric', 'gt:0'],
            ...PackagingRules::rules(),
            'weight_pricing' => ['sometimes', 'nullable', 'array'],

            // Attributes and Dynamic Pricing Matrix
            'attributes' => ['sometimes', 'nullable', 'array'],
            'pricing_tiers' => ['sometimes', 'nullable', 'array'],
        ];
    }
}
