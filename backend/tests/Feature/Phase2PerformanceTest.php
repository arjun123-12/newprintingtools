<?php

namespace Tests\Feature;

use App\Models\Category;
use App\Models\Order;
use App\Models\OrderItem;
use App\Models\PricingMatrix;
use App\Models\Product;
use App\Models\StorageObject;
use App\Models\User;
use App\Services\Cache\AppCacheService;
use App\Services\Pricing\PricingCalculatorService;
use App\Services\Storage\ImagePreviewService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class Phase2PerformanceTest extends TestCase
{
    use RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        AppCacheService::resetLocalState();
    }

    public function test_public_catalog_is_cached_and_automatically_invalidated_on_product_mutation(): void
    {
        $category = Category::create([
            'id' => (string) Str::uuid(),
            'name' => 'Business Cards',
            'slug' => 'business-cards',
            'is_active' => true,
        ]);

        $product = Product::create([
            'id' => (string) Str::uuid(),
            'category_id' => $category->id,
            'name' => 'Matte Cards',
            'slug' => 'matte-cards',
            'sku' => 'MC-001',
            'base_price' => 45.00,
            'is_active' => true,
        ]);

        // 1. Cold request warms cache and includes public Cache-Control
        $first = $this->getJson('/api/v1/products?summary=1');
        $first->assertStatus(200)
            ->assertJsonFragment(['name' => 'Matte Cards']);
        $this->assertStringContainsString('public', (string) $first->headers->get('Cache-Control'));
        $this->assertStringContainsString('max-age=30', (string) $first->headers->get('Cache-Control'));

        // 2. Warm request serves from cache with zero SQL queries
        DB::flushQueryLog();
        DB::enableQueryLog();
        $second = $this->getJson('/api/v1/products?summary=1');
        $warmQueryCount = count(DB::getQueryLog());
        DB::disableQueryLog();

        $second->assertStatus(200);
        $this->assertSame(0, $warmQueryCount);

        // 3. Updating product automatically bumps cache version so fresh data appears immediately
        $product->update(['name' => 'Silk Cards Updated']);

        $third = $this->getJson('/api/v1/products?summary=1');
        $third->assertStatus(200)
            ->assertJsonFragment(['name' => 'Silk Cards Updated'])
            ->assertJsonMissing(['name' => 'Matte Cards']);
    }

    public function test_pricing_matrix_cache_invalidates_immediately_when_price_changes(): void
    {
        $category = Category::create([
            'id' => (string) Str::uuid(),
            'name' => 'Flyers',
            'slug' => 'flyers',
            'is_active' => true,
        ]);

        $product = Product::create([
            'id' => (string) Str::uuid(),
            'category_id' => $category->id,
            'name' => 'A5 Flyers',
            'slug' => 'a5-flyers',
            'sku' => 'A5-001',
            'base_price' => 50.00,
            'is_active' => true,
        ]);

        $matrix = PricingMatrix::create([
            'product_id' => $product->id,
            'quantity' => 100,
            'unit_price_ex_gst' => 1.00,
        ]);

        $svc = app(PricingCalculatorService::class);
        $initial = $svc->calculate(['product_id' => $product->id, 'quantity' => 100, 'selected_options' => []]);
        $this->assertSame(100.0, (float) $initial['subtotal_ex_gst']);

        // Mutating pricing matrix must immediately invalidate cached pricing
        $matrix->update(['unit_price_ex_gst' => 1.50]);

        $updated = $svc->calculate(['product_id' => $product->id, 'quantity' => 100, 'selected_options' => []]);
        $this->assertSame(150.0, (float) $updated['subtotal_ex_gst']);
    }

    public function test_admin_customers_summary_has_no_n_plus_one_artwork_queries(): void
    {
        $admin = User::factory()->create(['role' => 'admin']);
        User::factory()->count(15)->create(['role' => 'customer']);

        Sanctum::actingAs($admin, ['*']);

        DB::flushQueryLog();
        DB::enableQueryLog();
        $res = $this->getJson('/api/v1/admin/customers?summary=1');
        $queryCount = count(DB::getQueryLog());
        DB::disableQueryLog();

        $res->assertStatus(200);
        // Previously executed 15+ extra queries; should stay constant <= 8 queries regardless of customer count
        $this->assertLessThanOrEqual(8, $queryCount);
    }

    public function test_image_preview_service_generates_webp_and_avif_without_altering_original(): void
    {
        Storage::fake('r2_public');
        config([
            'filesystems.r2_options.enabled' => true,
            'filesystems.disks.r2_public.url' => 'https://cdn.example.com',
        ]);

        $im = imagecreatetruecolor(64, 64);
        $red = imagecolorallocate($im, 200, 40, 60);
        imagefill($im, 0, 0, $red);
        ob_start();
        imagepng($im);
        $pngBytes = ob_get_clean();
        imagedestroy($im);

        $origKey = 'products/orig-sample.png';
        Storage::disk('r2_public')->put($origKey, $pngBytes);

        $object = StorageObject::create([
            'disk' => 'r2_public',
            'bucket' => 'print-ecommerce-public',
            'object_key' => $origKey,
            'key_hash' => hash('sha256', $origKey),
            'visibility' => StorageObject::VISIBILITY_PUBLIC,
            'category' => 'product_image',
            'original_name' => 'orig-sample.png',
            'mime_type' => 'image/png',
            'extension' => 'png',
            'size_bytes' => strlen($pngBytes),
            'checksum_sha256' => hash('sha256', $pngBytes),
            'status' => StorageObject::STATUS_STORED,
        ]);

        $previews = app(ImagePreviewService::class)->generateForStorageObject($object->id);

        $this->assertIsArray($previews);
        if (function_exists('imagewebp')) {
            $this->assertArrayHasKey('webp_key', $previews);
            Storage::disk('r2_public')->assertExists($previews['webp_key']);
        }
        if (function_exists('imageavif')) {
            $this->assertArrayHasKey('avif_key', $previews);
            Storage::disk('r2_public')->assertExists($previews['avif_key']);
        }
        // Original print file remains bit-for-bit untouched
        $this->assertSame(hash('sha256', $pngBytes), hash('sha256', Storage::disk('r2_public')->get($origKey)));
    }
}
