<?php

namespace App\Models;

use App\Enums\ProductType;
use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Database\Eloquent\SoftDeletes;

class Product extends Model
{
    use HasFactory, HasUuids, SoftDeletes;

    public function shipping(): \Illuminate\Database\Eloquent\Relations\HasOne
    {
        return $this->hasOne(ProductShipping::class);
    }

    public function parcelMeasurements(?array $print = null): array
    {
        $pack = $this->packaging;
        if ($pack && $pack['mode'] === 'manual') {
            return $this->packedUnit($pack, (float) $pack['unit_g'], false);
        }
        $shipping = $this->shipping;
        $weight = $shipping?->weight ?: ($this->weight_pricing['unit_weight_kg']
            ?? $this->printing_pricing['weight_pricing']['unit_weight_kg'] ?? null);
        $card = preg_match('/\bbusiness[ -]+cards?\b/i', $this->slug.' '.$this->name);
        if ($card || $pack) {
            // A print quantity counts individual cards. The pricing default (0.5 kg)
            // is not a per-card weight. Use the server-matched paper stock instead.
            $gsm = (float) ($print['gsm'] ?? 0);
            if ($gsm <= 0 && preg_match('/(\d+)\s*gsm\b/i', ($print['gsm_name'] ?? '').' '.($print['stock_name'] ?? ''), $match)) {
                $gsm = (float) $match[1];
            }
            if ($pack) {
                $grams = (float) $this->width_mm * (float) $this->height_mm
                    * ($gsm > 0 ? $gsm : (float) $pack['gsm']) / 1_000_000;
                return $this->packedUnit($pack, $grams, true);
            }
            $width = $this->width_mm > 0 ? (float) $this->width_mm : 90;
            $height = $this->height_mm > 0 ? (float) $this->height_mm : 55;
            // mm² × grams/m² → kg. Estimate 350 GSM when no stock is recorded.
            $weight = $width * $height * ($gsm > 0 ? $gsm : 350) / 1_000_000_000;
        }
        return [
            'weight' => $weight,
            'estimated' => (bool) $card,
            'length' => $shipping?->length,
            'width' => $shipping?->width,
            'height' => $shipping?->height,
        ];
    }

    private function packedUnit(array $pack, float $grams, bool $estimated): array
    {
        return [
            'weight' => $grams / 1000,
            'length' => (float) $pack['length'],
            'width' => (float) $pack['width'],
            'height' => (float) $pack['height'],
            'empty_g' => (float) $pack['empty_g'],
            'capacity' => (int) $pack['capacity'],
            'estimated' => $estimated,
        ];
    }

    /**
     * Fields that can be mass assigned.
     */
    protected $fillable = [
        // Basic information
        'category_id',
        'name',
        'slug',
        'sku',
        'short_description',
        'description',
        'product_type',

        // Quantity and production
        'min_quantity',
        'turnaround_days',

        // Pricing
        'base_price',
        'sale_price',
        'cost_price',

        // Product images
        'featured_image_url',
        'gallery_images',

        // Status
        'status',
        'is_active',
        'is_featured',

        // Design settings
        'allow_custom_design',
        'allow_customer_upload',

        // Print specifications
        'print_sides',
        'width_mm',
        'height_mm',
        'margin_mm',
        'bleed_mm',
        'safe_area_mm',
        'artwork_module',
        'print_layout',
        'folding_pricing',
        'lamination_pricing',
        'adhesive_pricing',
        'printing_pricing',
        'packaging',
        'weight_pricing',

        // SEO
        'meta_title',
        'meta_description',
    ];

    /**
     * Attribute type casting.
     */
    protected $casts = [
        // Enum
        'product_type' => ProductType::class,

        // Integers
        'min_quantity' => 'integer',
        'turnaround_days' => 'integer',
        'print_sides' => 'string',

        // Print measurements
        'width_mm' => 'decimal:2',
        'height_mm' => 'decimal:2',
        'margin_mm' => 'decimal:2',
        'bleed_mm' => 'decimal:2',
        'safe_area_mm' => 'decimal:2',
        'print_layout' => 'array',
        'artwork_module' => 'array',
        'folding_pricing' => 'array',
        'lamination_pricing' => 'array',
        'adhesive_pricing' => 'array',
        'printing_pricing' => 'array',
        'packaging' => 'array',
        'weight_pricing' => 'array',

        // Pricing
        'base_price' => 'decimal:2',
        'sale_price' => 'decimal:2',
        'cost_price' => 'decimal:2',

        // Booleans
        'is_active' => 'boolean',
        'is_featured' => 'boolean',
        'allow_custom_design' => 'boolean',
        'allow_customer_upload' => 'boolean',

        // JSON
        'gallery_images' => 'array',
    ];

    public function isAvailableForOrder(): bool
    {
        return $this->is_active !== false && $this->status !== 'archived';
    }

    /*
    |--------------------------------------------------------------------------
    | Relationships
    |--------------------------------------------------------------------------
    */

    /**
     * Product primary category.
     */
    public function category(): BelongsTo
    {
        return $this->belongsTo(Category::class)->withTrashed();
    }

    /**
     * Product assigned categories (multi-category).
     */
    public function categories(): BelongsToMany
    {
        return $this->belongsToMany(Category::class, 'category_product')->withTimestamps();
    }

    /**
     * Product custom attributes.
     */
    public function attributes(): HasMany
    {
        return $this->hasMany(ProductAttribute::class)
            ->orderBy('sort_order');
    }

    /**
     * Product print areas.
     */
    public function printAreas(): HasMany
    {
        return $this->hasMany(ProductPrintArea::class);
    }

    /**
     * Product pricing matrices.
     */
    public function pricingMatrices(): HasMany
    {
        return $this->hasMany(PricingMatrix::class)
            ->orderBy('quantity');
    }

    /**
     * Product design templates.
     */
    public function templates(): HasMany
    {
        return $this->hasMany(DesignTemplate::class);
    }

    /**
     * Product variants.
     */
    public function variants(): HasMany
    {
        return $this->hasMany(ProductVariant::class);
    }

    /**
     * Product printable sides.
     */
    public function sides(): HasMany
    {
        return $this->hasMany(ProductSide::class)
            ->orderBy('sort_order');
    }

    /**
     * Product gallery and featured images.
     */
    public function images(): HasMany
    {
        return $this->hasMany(ProductImage::class)
            ->orderByDesc('is_featured')
            ->orderBy('sort_order');
    }
}
