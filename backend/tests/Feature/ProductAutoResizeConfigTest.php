<?php

namespace Tests\Feature;

use App\Enums\ProductType;
use App\Models\Artwork;
use App\Models\Category;
use App\Models\Product;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class ProductAutoResizeConfigTest extends TestCase
{
    use RefreshDatabase;

    private User $adminUser;
    private Category $category;

    protected function setUp(): void
    {
        parent::setUp();

        $this->adminUser = User::factory()->create([
            'role' => 'admin',
            'is_super_admin' => true,
            'is_active' => true,
        ]);

        $this->category = Category::create([
            'name' => 'Posters',
            'slug' => 'posters',
            'is_active' => true,
        ]);
    }

    public function test_admin_can_enable_auto_resize_with_sizes_for_poster_product(): void
    {
        $payload = [
            'name' => 'Poster Printing',
            'slug' => 'poster-printing',
            'sku' => 'POSTER-RESIZE-01',
            'category_id' => $this->category->id,
            'category_ids' => [$this->category->id],
            'product_type' => ProductType::STANDARD_PRINT->value,
            'min_quantity' => 1,
            'turnaround_days' => 3,
            'base_price' => 25.00,
            'width_mm' => 297,
            'height_mm' => 420,
            'bleed_mm' => 3,
            'safe_area_mm' => 5,
            'print_sides' => 'both',
            'is_active' => true,
            'status' => 'published',
            'artwork_module' => [
                'enabled' => false,
                'type' => 'generic',
                'shape' => 'rectangle',
                'cut_line_color' => '#ef4444',
                'customer_note' => '',
                'auto_resize' => [
                    'enabled' => true,
                    'allow_custom_size' => true,
                    'sizes' => [
                        ['id' => 'size-a3', 'name' => 'A3', 'width_mm' => 297, 'height_mm' => 420],
                        ['id' => 'size-a4', 'name' => 'A4', 'width_mm' => 210, 'height_mm' => 297],
                        ['id' => 'size-a5', 'name' => 'A5', 'width_mm' => 148, 'height_mm' => 210],
                    ],
                ],
            ],
        ];

        $createRes = $this->actingAs($this->adminUser)
            ->postJson('/api/v1/admin/products', $payload);

        $createRes->assertStatus(201)
            ->assertJsonPath('success', true)
            ->assertJsonPath('data.artwork_module.auto_resize.enabled', true)
            ->assertJsonPath('data.artwork_module.auto_resize.allow_custom_size', true)
            ->assertJsonCount(3, 'data.artwork_module.auto_resize.sizes')
            ->assertJsonPath('data.artwork_module.auto_resize.sizes.1.name', 'A4')
            ->assertJsonPath('data.artwork_module.auto_resize.sizes.1.width_mm', 210);

        $productId = $createRes->json('data.id');

        // Public catalog endpoint returns auto_resize configuration intact
        $publicRes = $this->getJson("/api/v1/products/{$productId}");
        $publicRes->assertOk()
            ->assertJsonPath('data.artwork_module.auto_resize.enabled', true)
            ->assertJsonPath('data.artwork_module.auto_resize.sizes.0.name', 'A3');

        // Admin can disable auto resize cleanly
        $updateRes = $this->actingAs($this->adminUser)
            ->patchJson("/api/v1/admin/products/{$productId}", [
                'artwork_module' => [
                    'enabled' => false,
                    'type' => 'generic',
                    'shape' => 'rectangle',
                    'cut_line_color' => '#ef4444',
                    'customer_note' => '',
                    'auto_resize' => [
                        'enabled' => false,
                        'allow_custom_size' => false,
                        'sizes' => [],
                    ],
                ],
            ]);

        $updateRes->assertOk()
            ->assertJsonPath('data.artwork_module.auto_resize.enabled', false);
    }

    public function test_products_without_auto_resize_remain_backward_compatible(): void
    {
        $product = Product::create([
            'category_id' => $this->category->id,
            'name' => 'Business Cards Standard',
            'slug' => 'business-cards-standard',
            'sku' => 'BC-STD-01',
            'product_type' => ProductType::STANDARD_PRINT,
            'min_quantity' => 100,
            'turnaround_days' => 2,
            'base_price' => 39.00,
            'width_mm' => 90,
            'height_mm' => 50,
            'bleed_mm' => 3,
            'safe_area_mm' => 3,
            'is_active' => true,
            'status' => 'published',
        ]);

        $res = $this->getJson("/api/v1/products/{$product->id}");
        $res->assertOk()
            ->assertJsonPath('success', true)
            ->assertJsonPath('data.width_mm', 90);
        $this->assertNull($res->json('data.artwork_module'));
    }

    public function test_resized_artwork_save_and_reload_preserves_new_dimensions_and_front_back_pages(): void
    {
        $customer = User::factory()->create(['role' => 'customer', 'is_active' => true]);

        $product = Product::create([
            'category_id' => $this->category->id,
            'name' => 'Poster Printing',
            'slug' => 'poster-printing-test',
            'sku' => 'POSTER-TEST-02',
            'product_type' => ProductType::STANDARD_PRINT,
            'min_quantity' => 1,
            'turnaround_days' => 3,
            'base_price' => 25.00,
            'width_mm' => 297,
            'height_mm' => 420,
            'bleed_mm' => 3,
            'safe_area_mm' => 3,
            'print_sides' => 'both',
            'is_active' => true,
            'status' => 'published',
            'artwork_module' => [
                'enabled' => false,
                'auto_resize' => [
                    'enabled' => true,
                    'allow_custom_size' => false,
                    'sizes' => [
                        ['id' => 'a3', 'name' => 'A3', 'width_mm' => 297, 'height_mm' => 420],
                        ['id' => 'a4', 'name' => 'A4', 'width_mm' => 210, 'height_mm' => 297],
                    ],
                ],
            ],
        ]);

        // Initial A3 draft save (Front & Back)
        $draftRes = $this->actingAs($customer)->postJson('/api/v1/artworks/draft', [
            'product_id' => $product->id,
            'name' => 'Event Poster',
            'canvas_json' => [
                ['version' => '6.0.0', 'objects' => [['type' => 'textbox', 'text' => 'Front Title', 'fontSize' => 120]]],
                ['version' => '6.0.0', 'objects' => [['type' => 'textbox', 'text' => 'Back Info', 'fontSize' => 60]]],
            ],
            'document_settings' => [
                'width' => 297,
                'height' => 420,
                'unit' => 'mm',
                'dpi' => 300,
                'bleed' => 3,
                'safeArea' => 3,
                'orientation' => 'portrait',
                'selectedSizeName' => 'A3',
            ],
            'width_px' => 3508,
            'height_px' => 4961,
            'dpi' => 300,
            'unit' => 'mm',
            'bleed' => 3,
            'safe_area' => 3,
        ]);

        $draftRes->assertStatus(201);
        $artworkId = $draftRes->json('data.id');

        // Customer resizes A3 -> A4 and autosaves
        $updateRes = $this->actingAs($customer)->putJson("/api/v1/artworks/{$artworkId}", [
            'canvas_json' => [
                ['version' => '6.0.0', 'objects' => [['type' => 'textbox', 'text' => 'Front Title', 'fontSize' => 84.84]]],
                ['version' => '6.0.0', 'objects' => [['type' => 'textbox', 'text' => 'Back Info', 'fontSize' => 42.42]]],
            ],
            'document_settings' => [
                'width' => 210,
                'height' => 297,
                'unit' => 'mm',
                'dpi' => 300,
                'bleed' => 3,
                'safeArea' => 3,
                'orientation' => 'portrait',
                'selectedSizeName' => 'A4',
            ],
            'width_px' => 2480,
            'height_px' => 3508,
            'dpi' => 300,
            'unit' => 'mm',
            'bleed' => 3,
            'safe_area' => 3,
        ]);

        $updateRes->assertOk()
            ->assertJsonPath('data.width_px', 2480)
            ->assertJsonPath('data.height_px', 3508)
            ->assertJsonPath('data.document_settings.selectedSizeName', 'A4')
            ->assertJsonPath('data.document_settings.width', 210)
            ->assertJsonPath('data.document_settings.height', 297)
            ->assertJsonPath('data.product.artwork_module.auto_resize.enabled', true);

        // Reloading returns both resized pages & updated dimensions
        $reloadRes = $this->actingAs($customer)->getJson("/api/v1/artworks/{$artworkId}");
        $reloadRes->assertOk()
            ->assertJsonCount(2, 'data.canvas_json')
            ->assertJsonPath('data.width_px', 2480)
            ->assertJsonPath('data.canvas_json.1.objects.0.fontSize', 42.42);
    }
}
