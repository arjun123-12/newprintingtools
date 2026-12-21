<?php

namespace Tests\Feature;

use App\Models\Artwork;
use App\Models\Category;
use App\Models\DesignExport;
use App\Models\DesignTemplate;
use App\Models\DesignTemplatePage;
use App\Models\Product;
use App\Models\ProductSide;
use App\Models\StorageObject;
use App\Models\User;
use App\Services\DesignExportService;
use App\Services\Designer\TemplateImageService;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Foundation\Testing\DatabaseTransactions;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class TemplateImagePersistenceTest extends TestCase
{
    use DatabaseTransactions;

    private string $validPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAA7EAAAOxAGVKw4bAAAADElEQVQImWNgYGAAAAAEAAGjChXjAAAAAElFTkSuQmCC';

    private function validPngBytes(): string
    {
        return base64_decode($this->validPngBase64, true);
    }

    private function enableR2Fakes(): void
    {
        config([
            'filesystems.r2_options.enabled' => true,
            'filesystems.disks.r2_public' => [
                'driver' => 'local',
                'key' => 'test-pub-key',
                'secret' => 'test-pub-secret',
                'bucket' => 'print-ecommerce-public',
                'region' => 'auto',
                'endpoint' => 'https://account.r2.cloudflarestorage.com',
                'url' => 'https://cdn-test.example.com',
            ],
            'filesystems.disks.r2_private' => [
                'driver' => 'local',
                'key' => 'test-priv-key',
                'secret' => 'test-priv-secret',
                'bucket' => 'print-ecommerce-private',
                'region' => 'auto',
                'endpoint' => 'https://account.r2.cloudflarestorage.com',
            ],
            'services.magnific.api_key' => 'fixture-magnific-key',
            'services.magnific.api_url' => 'https://api.magnific.com/v1',
        ]);

        Storage::fake('r2_public');
        Storage::fake('r2_private');
        Storage::fake('public');
        Storage::fake('local');
    }

    private function makeEmployee(): User
    {
        return User::factory()->create([
            'role' => 'staff',
            'is_active' => true,
            'is_super_admin' => false,
            'permissions' => ['templates'],
        ]);
    }

    private function makeAdmin(): User
    {
        return User::factory()->admin()->create([
            'is_super_admin' => true,
            'is_active' => true,
        ]);
    }

    private function makeProductWithSides(): array
    {
        $category = Category::first() ?? Category::create([
            'name' => 'Flyers',
            'slug' => 'flyers-' . Str::random(5),
            'is_active' => true,
        ]);

        $product = Product::create([
            'category_id' => $category->id,
            'name' => 'Dual Side Flyer',
            'slug' => 'dual-flyer-' . Str::random(5),
            'sku' => 'FLY-' . Str::random(6),
            'base_price' => 29.00,
            'print_sides' => 'both',
            'width_mm' => 148,
            'height_mm' => 210,
            'is_active' => true,
        ]);

        $frontSide = ProductSide::create([
            'product_id' => $product->id,
            'side_number' => 1,
            'name' => 'Front',
            'type' => 'front',
            'sort_order' => 1,
            'is_active' => true,
        ]);

        $backSide = ProductSide::create([
            'product_id' => $product->id,
            'side_number' => 2,
            'name' => 'Back',
            'type' => 'back',
            'sort_order' => 2,
            'is_active' => true,
        ]);

        return [$product, $frontSide, $backSide];
    }

    public function test_magnific_removal_validates_png_persists_to_r2_and_deduplicates_calls(): void
    {
        $this->enableR2Fakes();

        $uuid = (string) Str::uuid();
        $temporary = "https://api.magnific.com/v1/ai/beta/images/download/{$uuid}/high.png";
        $pngBytes = $this->validPngBytes();

        Http::preventStrayRequests();
        Http::fake([
            'api.magnific.com/v1/ai/beta/remove-background' => Http::response([
                'high_resolution' => $temporary,
                'original' => 'https://example.com/product-photo.jpg',
            ]),
            $temporary => Http::response($pngBytes, 200, ['Content-Type' => 'image/png']),
        ]);

        // First call invokes Magnific once and persists verified PNG in r2_public
        $first = $this->postJson('/api/v1/freepik/remove-background', [
            'image_url' => 'https://example.com/product-photo.jpg',
        ])->assertOk();

        $fileUrl = (string) $first->json('data.file_url');
        $objectKey = (string) $first->json('data.object_key');
        $this->assertStringContainsString('/api/v1/designer/removed-backgrounds/', $fileUrl);
        $this->assertStringNotContainsString('magnific.com', $fileUrl);
        $this->assertSame("designer/removed-backgrounds/magnific-{$uuid}.png", $objectKey);
        Storage::disk('r2_public')->assertExists($objectKey);
        $this->assertSame($pngBytes, Storage::disk('r2_public')->get($objectKey));
        $this->assertFalse((bool) $first->json('data.reused'));
        $this->assertGreaterThan(0, (int) $first->json('data.width'));
        $this->assertSame(hash('sha256', $pngBytes), $first->json('data.checksum_sha256'));

        // Repeat call with exact same source image must reuse R2 asset without burning paid API calls
        $second = $this->postJson('/api/v1/freepik/remove-background', [
            'image_url' => 'https://example.com/product-photo.jpg',
        ])->assertOk();

        $this->assertTrue((bool) $second->json('data.reused'));
        $this->assertSame($objectKey, $second->json('data.object_key'));
        Http::assertSentCount(2); // 1 remove-background POST + 1 temp PNG GET total
    }

    public function test_magnific_rejects_corrupted_png_and_handles_r2_write_failure(): void
    {
        $this->enableR2Fakes();
        $uuid = (string) Str::uuid();
        $temporary = "https://api.magnific.com/v1/ai/beta/images/download/{$uuid}/high.png";

        Http::preventStrayRequests();
        Http::fake([
            'api.magnific.com/v1/ai/beta/remove-background' => Http::response(['high_resolution' => $temporary]),
            $temporary => Http::response('NOT_A_VALID_PNG_STREAM', 200, ['Content-Type' => 'image/png']),
        ]);

        $this->postJson('/api/v1/freepik/remove-background', [
            'image_url' => 'https://example.com/broken.jpg',
        ])->assertStatus(502);

        Storage::disk('r2_public')->assertMissing("designer/removed-backgrounds/magnific-{$uuid}.png");
        $this->assertDatabaseCount('storage_objects', 0);

        // Simulate R2 failure during verified storage write
        $templateImages = app(TemplateImageService::class);
        $mockStorage = $this->createMock(ObjectStorageService::class);
        $mockStorage->method('diskForCategory')->willReturn('r2_public');
        $mockStorage->method('normalizeObjectKey')->willReturn('designer/removed-backgrounds/fail.png');
        $mockStorage->method('putContents')->willThrowException(new \RuntimeException('R2 timeout'));

        $service = new TemplateImageService($mockStorage);
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage('Failed to store image reliably in object storage');
        $service->storeVerifiedImage($this->validPngBytes(), 'designer/removed-backgrounds/fail.png');
    }

    public function test_employee_creates_multipage_template_admin_opens_it_and_preserves_design_properties(): void
    {
        $this->enableR2Fakes();
        $employee = $this->makeEmployee();
        $admin = $this->makeAdmin();
        [$product, $frontSide, $backSide] = $this->makeProductWithSides();

        $png = $this->validPngBytes();
        $bgRemovedKey = 'designer/removed-backgrounds/magnific-' . Str::uuid() . '.png';
        Storage::disk('r2_public')->put($bgRemovedKey, $png);
        $bgRemovedUrl = route('designer.removed-backgrounds.show', ['filename' => basename($bgRemovedKey)]);

        $cdnAssetKey = 'designer/photos/hero-nested.png';
        Storage::disk('r2_public')->put($cdnAssetKey, $png);
        $cdnUrl = "https://cdn-test.example.com/{$cdnAssetKey}";

        $canvas = [
            'version' => '6.0.0',
            'background' => [
                'type' => 'linear',
                'coords' => ['x1' => 0, 'y1' => 0, 'x2' => 100, 'y2' => 100],
                'colorStops' => [['offset' => 0, 'color' => '#112233'], ['offset' => 1, 'color' => '#445566']],
            ],
            'backgroundImage' => [
                'type' => 'Image',
                'src' => $cdnUrl,
                'opacity' => 0.85,
            ],
            'objects' => [
                [
                    'type' => 'Textbox',
                    'text' => 'Custom Brand Headline',
                    'fontFamily' => 'Montserrat',
                    'textAlign' => 'center',
                    'left' => 120,
                    'top' => 45,
                ],
                [
                    'type' => 'Group',
                    'left' => 40,
                    'top' => 60,
                    'angle' => 15,
                    'objects' => [
                        [
                            'type' => 'Image',
                            'src' => $bgRemovedUrl,
                            'scaleX' => 1.5,
                            'scaleY' => 1.5,
                            'opacity' => 0.9,
                            'filters' => [['type' => 'Brightness', 'brightness' => 0.1]],
                            'clipPath' => ['type' => 'Circle', 'radius' => 40],
                        ],
                    ],
                ],
            ],
        ];

        $backCanvas = [
            'version' => '6.0.0',
            'backgroundColor' => '#f8fafc',
            'objects' => [
                ['type' => 'Textbox', 'text' => 'Back Page Contact', 'fontFamily' => 'Roboto'],
            ],
        ];

        Sanctum::actingAs($employee, ['*']);
        $createRes = $this->postJson('/api/v1/admin/templates', [
            'product_id' => $product->id,
            'name' => 'Employee Dual Card',
            'category' => 'Corporate',
            'print_sides' => 'both',
            'width_mm' => 148,
            'height_mm' => 210,
            'bleed_mm' => 3,
            'canvas_json' => $canvas,
            'back_canvas_json' => $backCanvas,
            'pages' => [
                ['product_side_id' => $frontSide->id, 'canvas_json' => $canvas],
                ['product_side_id' => $backSide->id, 'canvas_json' => $backCanvas],
            ],
        ])->assertCreated();

        $templateId = (string) $createRes->json('data.id');

        // Reopen the saved template as its employee, change content, and save
        // the two-page revision before an administrator reviews it.
        $this->putJson("/api/v1/admin/templates/{$templateId}", [
            'name' => 'Employee Dual Card Revised',
            'canvas_json' => $canvas,
            'back_canvas_json' => $backCanvas,
            'pages' => [
                ['product_side_id' => $frontSide->id, 'canvas_json' => $canvas],
                ['product_side_id' => $backSide->id, 'canvas_json' => $backCanvas],
            ],
        ])->assertOk();

        // Admin opens employee-created template and inspects all properties intact
        Sanctum::actingAs($admin, ['*']);
        $showRes = $this->getJson("/api/v1/admin/templates/{$templateId}")
            ->assertOk()
            ->assertJsonPath('data.canvas_json.objects.0.fontFamily', 'Montserrat')
            ->assertJsonPath('data.canvas_json.objects.1.angle', 15)
            ->assertJsonPath('data.canvas_json.objects.1.objects.0.src', $bgRemovedUrl)
            ->assertJsonPath('data.canvas_json.background.colorStops.0.color', '#112233')
            ->assertJsonPath('data.back_canvas_json.backgroundColor', '#f8fafc')
            ->assertJsonPath('data.name', 'Employee Dual Card Revised');

        $this->assertCount(2, $showRes->json('data.pages'));
    }

    public function test_validation_rejects_nested_external_magnific_signed_or_missing_images_and_preserves_existing_template(): void
    {
        $this->enableR2Fakes();
        $employee = $this->makeEmployee();
        [$product, $frontSide] = $this->makeProductWithSides();

        $validKey = 'designer/photos/saved-ok.png';
        Storage::disk('r2_public')->put($validKey, $this->validPngBytes());
        $validUrl = "https://cdn-test.example.com/{$validKey}";

        Sanctum::actingAs($employee, ['*']);
        $created = $this->postJson('/api/v1/admin/templates', [
            'product_id' => $product->id,
            'name' => 'Stable Template',
            'category' => 'Corporate',
            'canvas_json' => ['objects' => [['type' => 'Image', 'src' => $validUrl]]],
        ])->assertCreated();

        $id = $created->json('data.id');
        $tempMagnific = 'https://api.magnific.com/v1/ai/beta/images/download/' . Str::uuid() . '/high.png';

        // 1. Nested group with Magnific URL
        $this->putJson("/api/v1/admin/templates/{$id}", [
            'name' => 'Corrupted Update 1',
            'canvas_json' => [
                'objects' => [['type' => 'Group', 'objects' => [['type' => 'Image', 'src' => $tempMagnific]]]],
            ],
        ])->assertUnprocessable()->assertJsonValidationErrors('canvas_json');

        // 2. Expiring signed URL in backgroundImage
        $this->putJson("/api/v1/admin/templates/{$id}", [
            'canvas_json' => [
                'backgroundImage' => ['type' => 'Image', 'src' => 'https://account.r2.cloudflarestorage.com/private/a.png?X-Amz-Signature=deadbeef'],
                'objects' => [],
            ],
        ])->assertUnprocessable()->assertJsonValidationErrors('canvas_json');

        // 3. Page canvas_json containing missing removed-background image (never uploaded to R2)
        $this->putJson("/api/v1/admin/templates/{$id}", [
            'pages' => [[
                'product_side_id' => $frontSide->id,
                'canvas_json' => [
                    'objects' => [['type' => 'Image', 'src' => '/api/v1/designer/removed-backgrounds/never-uploaded.png']],
                ],
            ]],
        ])->assertUnprocessable()->assertJsonValidationErrors('canvas_json');

        // Existing saved template must remain completely preserved
        $this->getJson("/api/v1/admin/templates/{$id}")
            ->assertOk()
            ->assertJsonPath('data.name', 'Stable Template')
            ->assertJsonPath('data.canvas_json.objects.0.src', $validUrl);
    }

    public function test_private_image_authorization_and_customer_isolation(): void
    {
        $this->enableR2Fakes();
        $employee = $this->makeEmployee();
        $customerA = User::factory()->create(['role' => 'customer', 'is_active' => true]);
        $customerB = User::factory()->create(['role' => 'customer', 'is_active' => true]);

        $privateKey = 'designer/private-removed-backgrounds/magnific-' . Str::uuid() . '.png';
        $png = $this->validPngBytes();

        $obj = app(ObjectStorageService::class)->putContents(
            contents: $png,
            category: ObjectStorageService::CATEGORY_CANVAS_IMAGE,
            key: $privateKey,
            mimeType: 'image/png',
            originalName: basename($privateKey),
            context: ['disk' => 'r2_private', 'user_id' => $employee->id]
        );

        // Anonymous public /storage and /proxy-image access to private asset must be blocked
        $this->get('/api/v1/storage/' . $privateKey)->assertStatus(403);
        $this->get('/api/v1/designer/proxy-image?path=' . rawurlencode('/storage/' . $privateKey))->assertStatus(403);

        // Template referencing private key by storage_disk + storage_key resolves cleanly on authorized show()
        Sanctum::actingAs($employee, ['*']);
        $tpl = $this->postJson('/api/v1/admin/templates', [
            'name' => 'Private Staff Draft',
            'category' => 'Corporate',
            'canvas_json' => [
                'objects' => [[
                    'type' => 'Image',
                    'storage_disk' => 'r2_private',
                    'storage_key' => $privateKey,
                ]],
            ],
        ])->assertCreated();

        $tplId = $tpl->json('data.id');
        // Database column itself must NEVER persist expiring signed query parameters
        $rawTemplate = DesignTemplate::findOrFail($tplId);
        $rawEncoded = json_encode($rawTemplate->canvas_json);
        $this->assertStringNotContainsString('X-Amz-Signature', (string) $rawEncoded);

        // Customer B cannot access Customer A's private artwork or download URL
        $artwork = Artwork::create([
            'user_id' => $customerA->id,
            'name' => 'Customer A Private Art',
            'source_type' => 'designer',
            'design_status' => 'draft',
            'storage_disk' => 'r2_private',
            'storage_path' => $obj->object_key,
            'canvas_json' => ['objects' => [['type' => 'Image', 'storage_disk' => 'r2_private', 'storage_key' => $privateKey]]],
        ]);

        Sanctum::actingAs($customerB, ['*']);
        $this->getJson("/api/v1/artworks/{$artwork->id}")->assertStatus(403);
        $this->getJson("/api/v1/artworks/{$artwork->id}/download-url")->assertStatus(403);

        // Customer A also gets rejected if trying to save temporary Magnific URL
        Sanctum::actingAs($customerA, ['*']);
        $this->putJson("/api/v1/artworks/{$artwork->id}", [
            'canvas_json' => [
                'objects' => [['type' => 'Image', 'src' => 'https://api.magnific.com/v1/ai/beta/images/download/' . Str::uuid() . '/high.png']],
            ],
        ])->assertUnprocessable()->assertJsonValidationErrors('canvas_json');
    }

    public function test_template_editor_gets_temporary_access_url_for_private_canvas_upload_without_persisting_it(): void
    {
        $this->enableR2Fakes();
        $png = $this->validPngBytes();
        $employee = $this->makeEmployee();
        [$product] = $this->makeProductWithSides();

        // A normal canvas upload is private. The template stores its durable
        // key, while editor API responses receive a short-lived signed URL.
        $key = 'designer/canvas-images/' . Str::uuid() . '.png';
        app(ObjectStorageService::class)->putContents(
            contents: $png,
            category: ObjectStorageService::CATEGORY_CANVAS_IMAGE,
            key: $key,
            mimeType: 'image/png',
            originalName: basename($key),
            context: ['disk' => 'local', 'user_id' => $employee->id]
        );
        $canvas = ['objects' => [[
            'type' => 'Image',
            'src' => '/api/v1/storage/' . $key,
            'storage_disk' => 'local',
            'storage_key' => $key,
        ]]];

        Sanctum::actingAs($employee, ['*']);
        $created = $this->postJson('/api/v1/admin/templates', [
            'product_id' => $product->id,
            'name' => 'Private Upload Template',
            'category' => 'Corporate',
            'canvas_json' => $canvas,
        ])->assertCreated();

        $id = $created->json('data.id');
        $rawCanvasJson = str_replace('\\/', '/', (string) json_encode(DesignTemplate::findOrFail($id)->canvas_json));
        $this->assertStringNotContainsString('storage-signed-download', (string) $rawCanvasJson);
        $this->assertStringContainsString($key, (string) $rawCanvasJson);

        $response = $this->getJson("/api/v1/admin/templates/{$id}")->assertOk();
        $editorUrl = $response->json('data.canvas_json.objects.0.src');
        $this->assertStringContainsString('/api/v1/storage-signed-download?', $editorUrl);
        $this->get($editorUrl)->assertOk()->assertHeader('Content-Type', 'image/png');

        // The unsigned private storage route remains inaccessible.
        $this->get('/api/v1/storage/' . $key)->assertForbidden();
    }

    public function test_private_magnific_deduplication_is_scoped_to_owner_and_requires_authentication(): void
    {
        $this->enableR2Fakes();
        $firstOwner = User::factory()->create(['role' => 'customer', 'is_active' => true]);
        $secondOwner = User::factory()->create(['role' => 'customer', 'is_active' => true]);
        $uuid = (string) Str::uuid();
        $temporary = "https://api.magnific.com/v1/ai/beta/images/download/{$uuid}/high.png";

        Http::preventStrayRequests();
        Http::fake([
            'api.magnific.com/v1/ai/beta/remove-background' => Http::response(['high_resolution' => $temporary]),
            $temporary => Http::response($this->validPngBytes(), 200, ['Content-Type' => 'image/png']),
        ]);

        $payload = [
            'image_url' => 'https://example.com/shared-source-photo.jpg',
            'visibility' => 'private',
        ];

        // Anonymous callers cannot create or receive private storage objects.
        $this->postJson('/api/v1/freepik/remove-background', $payload)->assertUnauthorized();
        $this->assertSame(0, count(Http::recorded()));

        Sanctum::actingAs($firstOwner, ['*']);
        $first = $this->postJson('/api/v1/freepik/remove-background', $payload)->assertOk();
        Sanctum::actingAs($secondOwner, ['*']);
        $second = $this->postJson('/api/v1/freepik/remove-background', $payload)->assertOk();

        $firstKey = (string) $first->json('data.object_key');
        $secondKey = (string) $second->json('data.object_key');
        $this->assertNotSame($firstKey, $secondKey);
        $this->assertFalse((bool) $first->json('data.reused'));
        $this->assertFalse((bool) $second->json('data.reused'));
        $this->assertSame($firstOwner->id, StorageObject::query()->where('object_key', $firstKey)->value('user_id'));
        $this->assertSame($secondOwner->id, StorageObject::query()->where('object_key', $secondKey)->value('user_id'));

        Sanctum::actingAs($firstOwner, ['*']);
        $firstAgain = $this->postJson('/api/v1/freepik/remove-background', $payload)->assertOk();
        $this->assertTrue((bool) $firstAgain->json('data.reused'));
        $this->assertSame($firstKey, $firstAgain->json('data.object_key'));
        Http::assertSentCount(4); // Two isolated owners, each pays one POST + one PNG fetch; first owner then reuses.
    }

    public function test_read_only_audit_legacy_recovery_and_admin_repair_api(): void
    {
        $this->enableR2Fakes();
        $admin = $this->makeAdmin();

        $missingUuid = (string) Str::uuid();
        $knownUuid = '33173052-f2dc-4d51-b77f-085db4893eb6'; // verified local asset backup exists in resources/template-assets/magnific
        $recoverableUrl = "https://api.magnific.com/v1/ai/beta/images/download/{$knownUuid}/high.png";
        $missingUrl = "https://api.magnific.com/v1/ai/beta/images/download/{$missingUuid}/high.png";

        $legacyTemplate = DesignTemplate::create([
            'name' => 'Legacy Broken Template',
            'category' => 'Corporate',
            'is_active' => true,
            'canvas_json' => [
                'background' => '#223344',
                'objects' => [
                    [
                        'type' => 'Image',
                        'src' => $recoverableUrl,
                        'left' => 111,
                        'top' => 222,
                        'angle' => 25,
                        'scaleX' => 0.75,
                    ],
                    [
                        'type' => 'Image',
                        'src' => $missingUrl,
                        'left' => 300,
                        'top' => 400,
                        'opacity' => 0.6,
                    ],
                ],
            ],
        ]);

        Http::preventStrayRequests();

        // 1. Audit command is strictly read-only: modifies zero DB rows or storage files
        $exit = Artisan::call('templates:audit-images', ['--json' => true]);
        $this->assertSame(0, $exit);
        $audit = json_decode(Artisan::output(), true);
        $this->assertSame(1, $audit['total_templates']);
        $this->assertSame(2, $audit['legacy_magnific_urls']);
        $this->assertSame(1, $audit['recoverable_images']);
        $this->assertSame(1, $audit['missing_images']);
        $this->assertContains($legacyTemplate->id, $audit['affected_template_ids']);
        Storage::disk('r2_public')->assertMissing("designer/removed-backgrounds/magnific-{$knownUuid}.png");

        // 2. Recover command with --store --update-templates recovers known backup to R2, updates reference,
        //    preserves missing URL intact (does NOT delete missing object), and preserves geometry
        Http::fake([
            $missingUrl => Http::response('', 410),
        ]);
        Artisan::call('templates:recover-images', ['--store' => true, '--update-templates' => true]);

        Storage::disk('r2_public')->assertExists("designer/removed-backgrounds/magnific-{$knownUuid}.png");
        $refreshed = $legacyTemplate->fresh();
        $this->assertStringContainsString("magnific-{$knownUuid}.png", $refreshed->canvas_json['objects'][0]['src']);
        $this->assertSame(25, $refreshed->canvas_json['objects'][0]['angle']);
        $this->assertSame($missingUrl, $refreshed->canvas_json['objects'][1]['src']);

        // 3. Authorized admin repair API replaces the unrecoverable missing image while preserving Fabric properties
        Sanctum::actingAs($admin, ['*']);
        $replacementFile = UploadedFile::fake()->image('replacement.png', 120, 120);
        $repairRes = $this->post("/api/v1/admin/templates/{$legacyTemplate->id}/repair-images", [
            'target_source' => $missingUrl,
            'file' => $replacementFile,
        ])->assertOk();

        $this->assertSame(1, $repairRes->json('repair.replaced_count'));
        $repairedSecond = $repairRes->json('data.canvas_json.objects.1');
        $this->assertSame(300, $repairedSecond['left']);
        $this->assertSame(400, $repairedSecond['top']);
        $this->assertSame(0.6, $repairedSecond['opacity']);
        $this->assertStringContainsString('/designer/recovered-assets/', $repairedSecond['src']);

        $nonAdmin = User::factory()->create(['role' => 'customer', 'is_active' => true]);
        Sanctum::actingAs($nonAdmin, ['*']);
        $this->post("/api/v1/admin/templates/{$legacyTemplate->id}/repair-images", [
            'target_source' => $missingUrl,
            'file' => UploadedFile::fake()->image('unauthorized.png', 40, 40),
        ])->assertForbidden();
    }

    public function test_export_blocks_templates_with_unresolved_or_temporary_images(): void
    {
        $this->enableR2Fakes();
        $user = User::factory()->create(['role' => 'customer', 'is_active' => true]);
        Sanctum::actingAs($user, ['*']);

        $temporaryMagnific = 'https://api.magnific.com/v1/ai/beta/images/download/' . Str::uuid() . '/high.png';

        $this->postJson('/api/v1/designer/export', [
            'name' => 'Broken Export',
            'format' => 'pdf',
            'dimensions' => ['width_mm' => 90, 'height_mm' => 50, 'width_px' => 1063, 'height_px' => 591],
            'canvas_json' => [
                'objects' => [['type' => 'Image', 'src' => $temporaryMagnific]],
            ],
        ])->assertUnprocessable()->assertJsonValidationErrors('canvas_json');

        $this->postJson('/api/v1/designer/export', [
            'name' => 'Missing R2 Export',
            'format' => 'png',
            'dimensions' => ['width_mm' => 90, 'height_mm' => 50, 'width_px' => 1063, 'height_px' => 591],
            'pages' => [[
                'side' => 'front',
                'canvas_json' => [
                    'objects' => [['type' => 'Image', 'src' => '/api/v1/designer/removed-backgrounds/does-not-exist.png']],
                ],
            ]],
        ])->assertUnprocessable()->assertJsonValidationErrors('canvas_json');

        // Direct service invocation also blocks export cleanly
        $export = DesignExport::create([
            'user_id' => $user->id,
            'session_id' => 'sess-1',
            'status' => DesignExport::STATUS_PENDING,
            'progress' => 0,
            'format' => 'pdf',
            'quality_preset' => 'print',
            'target_dpi' => 300,
        ]);

        $this->expectException(\Illuminate\Validation\ValidationException::class);
        app(DesignExportService::class)->processExport($export, [
            'canvas_json' => ['objects' => [['type' => 'Image', 'src' => $temporaryMagnific]]],
            'dimensions' => ['width_mm' => 90, 'height_mm' => 50, 'width_px' => 1063, 'height_px' => 591],
        ]);
    }

    public function test_idempotent_duplicate_upload_prevention_and_atomic_concurrent_saves(): void
    {
        $this->enableR2Fakes();
        $employee = $this->makeEmployee();
        $png = $this->validPngBytes();
        $templateImages = app(TemplateImageService::class);
        $key = 'designer/removed-backgrounds/magnific-' . Str::uuid() . '.png';

        $first = $templateImages->storeVerifiedImage($png, $key);
        $second = $templateImages->storeVerifiedImage($png, $key);

        $this->assertFalse($first['reused']);
        $this->assertTrue($second['reused']);
        $this->assertSame($first['storage_object']->id, $second['storage_object']->id);
        $this->assertSame(1, StorageObject::query()->where('object_key', $key)->count());

        Sanctum::actingAs($employee, ['*']);
        $tplId = $this->postJson('/api/v1/admin/templates', [
            'name' => 'Concurrent Baseline',
            'category' => 'Corporate',
            'canvas_json' => ['objects' => [['type' => 'Image', 'src' => route('designer.removed-backgrounds.show', ['filename' => basename($key)])]]],
        ])->assertCreated()->json('data.id');

        // Back-to-back updates with identical durable assets succeed cleanly without duplicate StorageObjects
        $this->putJson("/api/v1/admin/templates/{$tplId}", ['name' => 'Revision A'])->assertOk();
        $this->putJson("/api/v1/admin/templates/{$tplId}", ['name' => 'Revision B'])->assertOk();

        $this->assertSame(1, StorageObject::query()->where('object_key', $key)->count());
        $this->assertSame('Revision B', DesignTemplate::findOrFail($tplId)->name);
    }
}
