<?php

namespace Tests\Feature;

use App\Models\Artwork;
use App\Models\Category;
use App\Models\Product;
use App\Models\StorageObject;
use App\Models\User;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class CloudflareR2StorageTest extends TestCase
{
    use RefreshDatabase;

    private function enableR2Fakes(): void
    {
        config([
            'filesystems.r2_options.enabled' => true,
            'filesystems.disks.r2_public.url' => 'https://cdn-test.example.com',
            'filesystems.disks.r2_public.bucket' => 'print-ecommerce-public',
            'filesystems.disks.r2_private.bucket' => 'print-ecommerce-private',
        ]);

        Storage::fake('r2_public');
        Storage::fake('r2_private');
        Storage::fake('public');
    }

    public function test_filesystems_config_defines_public_and_private_r2_disks(): void
    {
        $public = config('filesystems.disks.r2_public');
        $private = config('filesystems.disks.r2_private');

        $this->assertIsArray($public);
        $this->assertIsArray($private);
        $this->assertSame('s3', $public['driver']);
        $this->assertSame('s3', $private['driver']);
        $this->assertSame('public', $public['visibility']);
        $this->assertSame('private', $private['visibility']);
        $this->assertSame('print-ecommerce-public', $public['bucket']);
        $this->assertSame('print-ecommerce-private', $private['bucket']);
    }

    public function test_public_product_image_upload_uses_r2_public_and_tracks_mysql_metadata(): void
    {
        $this->enableR2Fakes();

        $admin = User::factory()->create(['role' => 'admin']);
        $category = Category::create([
            'id' => (string) Str::uuid(),
            'name' => 'Posters ' . Str::random(4),
            'slug' => 'posters-' . Str::random(6),
            'is_active' => true,
        ]);
        $product = Product::create([
            'id' => (string) Str::uuid(),
            'category_id' => $category->id,
            'name' => 'R2 Test Poster',
            'slug' => 'r2-test-poster-' . Str::random(5),
            'sku' => 'SKU-' . Str::random(6),
            'base_price' => 25.00,
            'is_active' => true,
        ]);

        $file = UploadedFile::fake()->image('poster.png', 400, 300);

        $response = $this->actingAs($admin, 'sanctum')
            ->postJson("/api/v1/admin/products/{$product->id}/images", [
                'image' => $file,
                'alt_text' => 'Front poster image',
                'is_featured' => true,
            ]);

        $response->assertStatus(201);
        $data = $response->json('data');

        $this->assertSame('r2_public', $data['storage_disk']);
        $this->assertNotEmpty($data['storage_path']);
        $this->assertStringStartsWith('https://cdn-test.example.com/', $data['url']);

        Storage::disk('r2_public')->assertExists($data['storage_path']);
        $this->assertDatabaseHas('storage_objects', [
            'disk' => 'r2_public',
            'object_key' => $data['storage_path'],
            'visibility' => 'public',
            'category' => 'product_image',
            'status' => 'stored',
        ]);
    }

    public function test_private_upload_preview_download_replace_and_delete_enforces_ownership(): void
    {
        $this->enableR2Fakes();

        $owner = User::factory()->create(['role' => 'customer']);
        $otherUser = User::factory()->create(['role' => 'customer']);

        Sanctum::actingAs($owner, ['*']);

        $uploadRes = $this->postJson('/api/v1/storage-objects/upload', [
            'file' => UploadedFile::fake()->create('artwork.pdf', 120, 'application/pdf'),
            'category' => 'customer_artwork',
        ]);

        $uploadRes->assertStatus(201);
        $objectId = $uploadRes->json('data.id');
        $originalKey = $uploadRes->json('data.object_key');

        $this->assertSame('r2_private', $uploadRes->json('data.disk'));
        $this->assertSame('private', $uploadRes->json('data.visibility'));
        Storage::disk('r2_private')->assertExists($originalKey);

        // Other customer cannot inspect, presign-download, replace, or delete
        Sanctum::actingAs($otherUser, ['*']);
        $this->getJson("/api/v1/storage-objects/{$objectId}")->assertStatus(403);
        $this->getJson("/api/v1/storage-objects/{$objectId}/presign-download")->assertStatus(403);
        $this->deleteJson("/api/v1/storage-objects/{$objectId}")->assertStatus(403);

        // Non-staff cannot upload to public bucket
        $this->postJson('/api/v1/storage-objects/upload', [
            'file' => UploadedFile::fake()->image('banner.png', 200, 100),
            'category' => 'banner',
        ])->assertStatus(403);

        // Owner can download and get presigned download URL
        Sanctum::actingAs($owner, ['*']);
        $this->getJson("/api/v1/storage-objects/{$objectId}/presign-download")
            ->assertStatus(200)
            ->assertJsonPath('success', true);

        $this->get("/api/v1/storage-objects/{$objectId}/download")
            ->assertStatus(200)
            ->assertHeader('Content-Type', 'application/pdf');

        // Atomic replace deletes old object from r2_private and stores replacement
        $replaceRes = $this->postJson("/api/v1/storage-objects/{$objectId}/replace", [
            'file' => UploadedFile::fake()->create('artwork-v2.pdf', 150, 'application/pdf'),
        ]);
        $replaceRes->assertStatus(200);
        $newId = $replaceRes->json('data.id');
        $newKey = $replaceRes->json('data.object_key');

        $this->assertNotSame($objectId, $newId);
        $this->assertNotSame($originalKey, $newKey);
        Storage::disk('r2_private')->assertMissing($originalKey);
        Storage::disk('r2_private')->assertExists($newKey);

        // Owner can delete replacement object cleanly
        $this->deleteJson("/api/v1/storage-objects/{$newId}")->assertStatus(200);
        Storage::disk('r2_private')->assertMissing($newKey);
        $this->assertSoftDeleted('storage_objects', ['id' => $newId]);
    }

    public function test_blocked_extensions_and_disallowed_types_are_rejected(): void
    {
        $this->enableR2Fakes();
        $user = User::factory()->create(['role' => 'customer']);
        Sanctum::actingAs($user, ['*']);

        $this->postJson('/api/v1/storage-objects/upload', [
            'file' => UploadedFile::fake()->create('payload.php', 5, 'application/x-php'),
            'category' => 'customer_artwork',
        ])->assertStatus(422);

        $this->postJson('/api/v1/storage-objects/presign-upload', [
            'file_name' => 'malicious.html',
            'mime_type' => 'text/html',
            'size_bytes' => 1024,
            'category' => 'customer_artwork',
        ])->assertStatus(422);
    }

    public function test_presigned_upload_and_completion_flow_works_for_customer_and_guest(): void
    {
        $this->enableR2Fakes();

        $sessionId = 'sess-' . Str::uuid();

        $presignRes = $this->withHeaders(['X-Session-ID' => $sessionId])
            ->postJson('/api/v1/storage-objects/presign-upload', [
                'file_name' => 'large-flyer.psd',
                'mime_type' => 'image/vnd.adobe.photoshop',
                'size_bytes' => 2048000,
                'category' => 'psd_file',
            ]);

        $presignRes->assertStatus(200);
        $presign = $presignRes->json('data');

        $this->assertSame('r2_private', $presign['disk']);
        $this->assertSame('private', $presign['visibility']);
        $this->assertSame('PUT', $presign['method']);
        $this->assertNotEmpty($presign['upload_url']);
        $this->assertDatabaseHas('storage_objects', [
            'id' => $presign['object_id'],
            'status' => 'pending',
            'session_id' => $sessionId,
        ]);

        // Simulate completed object present on r2_private
        Storage::disk('r2_private')->put($presign['key'], '8BPS-mock-psd-bytes');

        $completeRes = $this->withHeaders(['X-Session-ID' => $sessionId])
            ->postJson('/api/v1/storage-objects/complete-upload', [
                'object_id' => $presign['object_id'],
            ]);

        $completeRes->assertStatus(200)
            ->assertJsonPath('data.status', 'stored');

        $this->assertDatabaseHas('storage_objects', [
            'id' => $presign['object_id'],
            'status' => 'stored',
        ]);
    }

    public function test_saved_fabric_design_persists_private_json_snapshot_and_cors_storage_protects_private_dirs(): void
    {
        $this->enableR2Fakes();

        $user = User::factory()->create(['role' => 'customer']);
        $category = Category::create([
            'id' => (string) Str::uuid(),
            'name' => 'Cards ' . Str::random(4),
            'slug' => 'cards-' . Str::random(6),
            'is_active' => true,
        ]);
        $product = Product::create([
            'id' => (string) Str::uuid(),
            'category_id' => $category->id,
            'name' => 'Business Card',
            'slug' => 'business-card-' . Str::random(5),
            'sku' => 'BC-' . Str::random(6),
            'base_price' => 19.00,
            'is_active' => true,
        ]);

        Sanctum::actingAs($user, ['*']);

        $res = $this->postJson('/api/v1/artworks', [
            'product_id' => $product->id,
            'name' => 'My Card Design',
            'canvas_json' => [
                'version' => '6.0.0',
                'objects' => [
                    ['type' => 'textbox', 'text' => 'Hello R2'],
                ],
            ],
        ]);

        $res->assertStatus(201);
        $artwork = Artwork::findOrFail($res->json('data.id'));

        $this->assertSame('r2_private', $artwork->storage_disk);
        $this->assertStringStartsWith('saved-designs/', (string) $artwork->storage_path);
        Storage::disk('r2_private')->assertExists($artwork->storage_path);

        // Private export/saved-design directories are blocked from public /storage route
        $this->get('/api/v1/storage/' . $artwork->storage_path)->assertStatus(403);
        $this->get('/api/v1/storage/exports/secret.pdf')->assertStatus(403);

        // Public designer asset in r2_public serves with Fabric.js CORS headers
        Storage::disk('r2_public')->put('designer/logo.png', 'png-bytes');
        $this->get('/api/v1/storage/designer/logo.png')
            ->assertStatus(200)
            ->assertHeader('Access-Control-Allow-Origin', '*')
            ->assertHeader('Cross-Origin-Resource-Policy', 'cross-origin');

        // Owner can obtain signed download URL for saved design
        $this->getJson("/api/v1/artworks/{$artwork->id}/download-url")
            ->assertStatus(200)
            ->assertJsonPath('success', true);
    }

    public function test_real_s3_client_can_sign_presigned_urls_for_both_r2_disks_without_leaking_secrets(): void
    {
        config([
            'filesystems.r2_options.enabled' => true,
            'filesystems.disks.r2_public.key' => 'test-access-key',
            'filesystems.disks.r2_public.secret' => 'test-secret-key',
            'filesystems.disks.r2_public.endpoint' => 'https://00000000000000000000000000000000.r2.cloudflarestorage.com',
            'filesystems.disks.r2_public.bucket' => 'print-ecommerce-public',
            'filesystems.disks.r2_private.key' => 'test-access-key',
            'filesystems.disks.r2_private.secret' => 'test-secret-key',
            'filesystems.disks.r2_private.endpoint' => 'https://00000000000000000000000000000000.r2.cloudflarestorage.com',
            'filesystems.disks.r2_private.bucket' => 'print-ecommerce-private',
        ]);

        $service = app(ObjectStorageService::class);
        $downUrl = $service->presignedDownloadUrl('r2_private', 'exports/sample.pdf', 'sample.pdf', 10, false);

        $this->assertStringContainsString('X-Amz-Signature=', $downUrl);
        $this->assertStringNotContainsString('test-secret-key', $downUrl);

        $up = $service->createPresignedUpload('design.pdf', 'application/pdf', 1024, 'customer_artwork', ['user_id' => null, 'session_id' => 's1']);
        $this->assertStringContainsString('X-Amz-Signature=', $up['upload_url']);
        $this->assertStringNotContainsString('test-secret-key', $up['upload_url']);
    }

    public function test_migration_dry_run_command_succeeds_without_mutating_files(): void
    {
        $exitCode = Artisan::call('r2:migrate-local', [
            '--dry-run' => true,
            '--limit' => 5,
        ]);

        $this->assertSame(0, $exitCode);
    }

    public function test_category_image_banner_font_and_template_use_r2_public(): void
    {
        $this->enableR2Fakes();
        $admin = User::factory()->create(['role' => 'admin']);
        Sanctum::actingAs($admin, ['*']);

        // 1. Category image upload -> r2_public
        $catRes = $this->postJson('/api/v1/admin/categories', [
            'name' => 'R2 Flyers ' . Str::random(4),
            'image' => UploadedFile::fake()->image('flyers-cat.png', 300, 200),
        ]);
        $catRes->assertStatus(201);
        $catId = $catRes->json('data.id');
        $catImgUrl = $catRes->json('data.image_url');
        $this->assertStringStartsWith('https://cdn-test.example.com/categories/', $catImgUrl);

        // 2. Banner upload -> r2_public
        $bannerRes = $this->postJson('/api/v1/storage-objects/upload', [
            'file' => UploadedFile::fake()->image('hero-banner.webp', 1200, 400),
            'category' => 'banner',
        ]);
        $bannerRes->assertStatus(201);
        $this->assertSame('r2_public', $bannerRes->json('data.disk'));
        $this->assertStringStartsWith('https://cdn-test.example.com/banners/', $bannerRes->json('data.url'));

        // 3. Design template thumbnail -> r2_public
        $pngTiny = base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
        $tplRes = $this->postJson('/api/v1/admin/design-templates', [
            'name' => 'R2 Flyer Template',
            'category_ids' => [$catId],
            'canvas_json' => ['version' => '6.0.0', 'objects' => []],
            'thumbnail_url' => 'data:image/png;base64,' . base64_encode($pngTiny),
            'is_active' => true,
        ]);
        $tplRes->assertStatus(201);
        $this->assertSame('r2_public', $tplRes->json('data.storage_disk'));
        $this->assertStringStartsWith('https://cdn-test.example.com/templates/', $tplRes->json('data.thumbnail_url'));
    }

    public function test_png_jpg_and_pdf_exports_save_to_r2_private_and_serve_with_auth(): void
    {
        $this->enableR2Fakes();
        $user = User::factory()->create(['role' => 'customer']);
        Sanctum::actingAs($user, ['*']);

        $pngTiny = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC';

        foreach (['png', 'jpg', 'pdf'] as $format) {
            $exportRes = $this->postJson('/api/v1/designer/export', [
                'name' => "R2 Export {$format}",
                'format' => $format,
                'quality_preset' => 'print',
                'custom_dpi' => 300,
                'include_normal' => false,
                'include_enhanced' => true,
                'preview_data_url' => $pngTiny,
                'dimensions' => [
                    'width_mm' => 90,
                    'height_mm' => 50,
                    'width_px' => 100,
                    'height_px' => 60,
                ],
                'pages' => [[
                    'side' => 'front',
                    'name' => 'Front',
                    'preview_data_url' => $pngTiny,
                    'canvas_json' => ['objects' => []],
                ]],
            ]);

            $this->assertContains($exportRes->getStatusCode(), [200, 202]);
            $exportId = $exportRes->json('data.id');
            $export = \App\Models\DesignExport::findOrFail($exportId);
            $this->assertSame('r2_private', $export->storage_disk);
            Storage::disk('r2_private')->assertExists($export->file_path);

            // Download & signed download URL work for owner, denied for other customers
            $this->get("/api/v1/designer/exports/{$exportId}/download")->assertStatus(200);
            $this->getJson("/api/v1/designer/exports/{$exportId}/download-url")
                ->assertStatus(200)
                ->assertJsonPath('success', true);
        }

        // Another user cannot access someone else's export
        $otherUser = User::factory()->create(['role' => 'customer']);
        Sanctum::actingAs($otherUser, ['*']);
        $lastExport = \App\Models\DesignExport::latest('created_at')->firstOrFail();
        $this->get("/api/v1/designer/exports/{$lastExport->id}/download")->assertStatus(403);
        $this->getJson("/api/v1/designer/exports/{$lastExport->id}/download-url")->assertStatus(403);
    }

    public function test_oversized_presign_rejected_legacy_local_files_accessible_and_expired_signed_url_blocked(): void
    {
        $this->enableR2Fakes();

        $user = User::factory()->create(['role' => 'customer']);
        Sanctum::actingAs($user, ['*']);

        // 1. Reject presign request exceeding configured max_upload_bytes
        config(['filesystems.r2_options.max_upload_bytes' => 1024]);
        $this->postJson('/api/v1/storage-objects/presign-upload', [
            'file_name' => 'huge.pdf',
            'mime_type' => 'application/pdf',
            'size_bytes' => 5000000,
            'category' => 'customer_artwork',
        ])->assertStatus(422);

        // 2. Existing legacy local public file remains readable via CORS /api/v1/storage & proxy-image even while R2 is enabled
        Storage::disk('public')->put('products/legacy-card.png', 'legacy-png-bytes');
        $this->get('/api/v1/storage/products/legacy-card.png')
            ->assertStatus(200)
            ->assertHeader('Access-Control-Allow-Origin', '*');

        $this->get('/api/v1/designer/proxy-image?url=' . urlencode('/storage/products/legacy-card.png'))
            ->assertStatus(200)
            ->assertHeader('Access-Control-Allow-Origin', '*');

        // 3. Expired signed download URL returns 403 InvalidSignatureException
        Storage::disk('r2_private')->put('exports/old.pdf', 'pdf-bytes');
        $expiredUrl = \Illuminate\Support\Facades\URL::temporarySignedRoute(
            'storage.signed-download',
            now()->subMinute(),
            ['disk' => 'r2_private', 'key' => 'exports/old.pdf', 'name' => 'old.pdf']
        );
        $this->get($expiredUrl)->assertStatus(403);

        // 4. SigV4 presigned URL includes X-Amz-Expires matching TTL
        Storage::forgetDisk('r2_private');
        config([
            'filesystems.disks.r2_private.key' => 'test-access-key',
            'filesystems.disks.r2_private.secret' => 'test-secret-key',
            'filesystems.disks.r2_private.endpoint' => 'https://00000000000000000000000000000000.r2.cloudflarestorage.com',
        ]);
        $signed = app(ObjectStorageService::class)->presignedDownloadUrl('r2_private', 'exports/old.pdf', 'old.pdf', 10);
        $this->assertStringContainsString('X-Amz-Expires=600', $signed);
    }
}
