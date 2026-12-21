<?php

namespace Tests\Feature;

use App\Models\DesignTemplate;
use App\Models\User;
use Aws\Credentials\Credentials;
use Aws\Signature\S3SignatureV4;
use GuzzleHttp\Psr7\Request;
use Illuminate\Foundation\Testing\DatabaseTransactions;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class TemplateRestoreTest extends TestCase
{
    use DatabaseTransactions;

    public function test_archive_audit_uses_existing_bytes_without_paid_or_external_requests(): void
    {
        config(['filesystems.r2_options.enabled' => true]);
        $disk = Storage::fake('r2_private');
        Http::preventStrayRequests();
        $id = (string) Str::uuid();
        $folder = 'recovery-audit-'.Str::uuid();
        $image = (string) Str::uuid();
        $url = "https://api.magnific.com/v1/ai/beta/images/download/$image/high.png";
        $png = 'data:application/octet-stream;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAA7EAAAOxAGVKw4bAAAADElEQVQImWNgYGAAAAAEAAGjChXjAAAAAElFTkSuQmCC';
        $fixture = ['data' => ['id' => $id, 'name' => 'Test', 'is_active' => true,
            'canvas_json' => ['objects' => []], 'back_canvas_json' => ['objects' => [
                ['src' => $png, 'originalSrc' => $url, 'sourceUrl' => $url],
                ['src' => $url], ['src' => $url.'?not-an-exact-match'],
            ]]]];
        $dir = storage_path("framework/testing/$folder");
        mkdir($dir, 0700, true);
        file_put_contents("$dir/$id.json.gz", gzencode(json_encode($fixture)));
        $this->artisan('templates:recover-images', ['--snapshots' => $folder])
            ->expectsOutput("$image recoverable")->assertSuccessful();
        $disk->assertMissing("designer/removed-backgrounds/magnific-$image.png");
        Http::assertNothingSent();
    }

    public static function storageModes(): array
    {
        return [[false], [true]];
    }

    #[\PHPUnit\Framework\Attributes\DataProvider('storageModes')]
    public function test_new_background_removal_returns_stored_png_instead_of_temporary_download(bool $r2): void
    {
        config(['filesystems.r2_options.enabled' => $r2, 'services.magnific.api_key' => 'fixture',
            'services.magnific.api_url' => 'https://api.magnific.com/v1']);
        Storage::fake('r2_private');
        Storage::fake('r2_public');
        Storage::fake('public');
        Storage::fake('local');
        $temporary = 'https://api.magnific.com/v1/ai/beta/images/download/' . Str::uuid() . '/high.png';
        $bytes = base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAA7EAAAOxAGVKw4bAAAADElEQVQImWNgYGAAAAAEAAGjChXjAAAAAElFTkSuQmCC');
        Http::preventStrayRequests();
        Http::fake([
            'api.magnific.com/v1/ai/beta/remove-background' => Http::response(['high_resolution' => $temporary]),
            $temporary => Http::response($bytes, 200, ['Content-Type' => 'application/octet-stream']),
        ]);
        $response = $this->postJson('/api/v1/freepik/remove-background', ['image_url' => 'https://example.com/photo.jpg'])->assertOk();
        $path = parse_url($response->json('data.file_url'), PHP_URL_PATH);
        Storage::disk($r2 ? 'r2_public' : 'public')->assertExists('designer/removed-backgrounds/' . basename($path));
        $this->assertStringStartsWith('/api/v1/designer/removed-backgrounds/', $path);
        $this->assertSame($bytes, $this->get($path)->assertOk()->streamedContent());
    }

    public function test_legacy_url_reads_a_recovered_private_r2_copy_without_provider_access(): void
    {
        config(['filesystems.r2_options.enabled' => true]);
        $disk = Storage::fake('r2_private');
        $id = Str::uuid();
        $bytes = file_get_contents(resource_path('template-assets/magnific/73352e9d-f2b6-48b1-888b-e45a2de0b9d5.png'));
        $disk->put("designer/removed-backgrounds/magnific-$id.png", $bytes);
        Http::preventStrayRequests();
        $url = "https://api.magnific.com/v1/ai/beta/images/download/$id/high.png";
        $response = $this->get('/api/v1/designer/proxy-image?url=' . rawurlencode($url))->assertOk();
        $this->assertSame($bytes, $response->streamedContent());
    }

    public function test_legacy_png_url_can_serve_original_jpeg_from_private_r2(): void
    {
        config(['filesystems.r2_options.enabled' => true]);
        $disk = Storage::fake('r2_private');
        $id = (string) Str::uuid();
        $bytes = file_get_contents(resource_path('template-assets/magnific/73352e9d-f2b6-48b1-888b-e45a2de0b9d5.png'));
        $image = imagecreatetruecolor(2, 2);
        ob_start();
        imagejpeg($image);
        $bytes = ob_get_clean();
        imagedestroy($image);
        $disk->put("designer/removed-backgrounds/magnific-$id.jpg", $bytes);
        Http::preventStrayRequests();
        $url = "https://api.magnific.com/v1/ai/beta/images/download/$id/high.png";
        $response = $this->get('/api/v1/designer/proxy-image?url=' . rawurlencode($url))->assertOk()
            ->assertHeader('Content-Type', 'image/jpeg');
        $this->assertSame($bytes, $response->streamedContent());
    }

    public function test_recovered_magnific_layers_serve_exact_png_when_origin_rejects_vps(): void
    {
        Http::fake(['*' => Http::response('Bad request', 400)]);
        foreach (['73352e9d-f2b6-48b1-888b-e45a2de0b9d5', '33173052-f2dc-4d51-b77f-085db4893eb6'] as $id) {
            $url = "https://api.magnific.com/v1/ai/beta/images/download/$id/high.png";
            $response = $this->get('/api/v1/designer/proxy-image?url=' . rawurlencode($url));
            $response->assertOk()->assertHeader('Content-Type', 'image/png');
            $body = $response->streamedContent();
            $this->assertSame(IMAGETYPE_PNG, getimagesizefromstring($body)[2]);
            $this->assertSame(file_get_contents(resource_path("template-assets/magnific/$id.png")), $body);
        }
        Http::assertNothingSent();
    }

    public function test_absolute_storage_urls_survive_migration_when_remote_http_fails(): void
    {
        config(['filesystems.r2_options.enabled' => true, 'filesystems.disks.r2_public.url' => 'https://cdn.test/assets']);
        foreach (['r2_private', 'r2_public', 'public', 'local'] as $disk) Storage::persistentFake($disk);
        Http::fake(['*' => Http::response('Missing', 404)]);
        $bytes = base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=');
        foreach (['public', 'r2_public'] as $disk) {
            $key = 'designer/photos/test ' . Str::uuid() . '.png';
            Storage::disk($disk)->put($key, $bytes);
            foreach (['https://erryimprints.com.au/storage/', 'https://artwork.printecommerce.com.au/api/v1/storage/',
                'https://cdn.test/assets/', 'https://erryimprints.com.au/'] as $base) {
                $target = $base . str_replace(' ', '%20', $key) . '?v=123';
                $response = $this->get('/api/v1/designer/proxy-image?url=' . rawurlencode($target));
                $this->assertSame($bytes, $response->assertOk()->streamedContent());
            }
        }
        Http::assertNothingSent();
        $this->get('/api/v1/designer/proxy-image?url=' . rawurlencode('https://cdn.test/assets/orders/private.png'))->assertForbidden();
        $this->get('/api/v1/designer/proxy-image?url=' . rawurlencode('https://other.test/storage/' . $key))->assertForbidden();
    }

    public function test_staff_and_admin_round_trip_both_sides(): void
    {
        $staff = User::factory()->create(['role' => 'staff', 'permissions' => ['templates'], 'is_active' => true]);
        $admin = User::factory()->admin()->create(['is_super_admin' => true, 'is_active' => true]);
        foreach ([$staff, $admin] as $author) {
            Sanctum::actingAs($author);
            $front = ['background' => '#eaccab', 'backgroundImage' => ['type' => 'Image', 'src' => '/storage/designer/photos/a.png'],
                'objects' => [['type' => 'Textbox', 'text' => 'Original'], ['type' => 'Rect', 'opacity' => 0.4, 'angle' => 35],
                    ['type' => 'Image', 'src' => 'https://example.r2.dev/designer/photos/b.png', 'scaleX' => 1.2]]];
            $back = ['backgroundColor' => '#336699', 'objects' => []];
            $id = $this->postJson('/api/v1/admin/templates', ['name' => 'Round trip', 'category' => 'Corporate',
                'canvas_json' => $front, 'back_canvas_json' => $back, 'width_mm' => 148, 'height_mm' => 210,
                'print_sides' => 'both'])->assertCreated()->json('data.id');
            Sanctum::actingAs($admin);
            $this->putJson("/api/v1/admin/design-templates/$id", ['name' => 'Review'])->assertOk();
            $temporary = 'https://api.magnific.com/v1/ai/beta/images/download/' . Str::uuid() . '/high.png';
            $this->putJson("/api/v1/admin/design-templates/$id", [
                'back_canvas_json' => ['objects' => [['type' => 'Image', 'src' => $temporary]]],
            ])->assertUnprocessable()->assertJsonValidationErrors('canvas_json');
            $this->getJson("/api/v1/admin/templates/$id")->assertOk()->assertJsonPath('data.canvas_json', $front)
                ->assertJsonPath('data.back_canvas_json', $back)->assertJsonPath('data.document_settings.width', 148);
            $front['objects'][0]['text'] = 'Edited';
            $this->putJson("/api/v1/admin/design-templates/$id", ['canvas_json' => $front])->assertOk();
            Sanctum::actingAs($author);
            $this->getJson("/api/v1/admin/templates/$id")->assertOk()->assertJsonPath('data.canvas_json', $front)
                ->assertJsonPath('data.back_canvas_json', $back);
        }
    }

    public function test_expired_signed_asset_recovery_is_scoped_to_template_and_original_signature(): void
    {
        Sanctum::actingAs(User::factory()->admin()->create(['is_super_admin' => true, 'is_active' => true]));
        config(['filesystems.r2_options.enabled' => true, 'filesystems.disks.r2_private' => [
            'key' => 'test', 'secret' => 'secret', 'bucket' => 'private', 'region' => 'auto', 'endpoint' => 'https://storage.test',
        ]]);
        $key = 'designer/canvas-images/' . Str::uuid() . '.png';
        $start = time() - 3600;
        $source = (string) (new S3SignatureV4('s3', 'auto'))->presign(
            new Request('GET', "https://storage.test/private/$key"), new Credentials('test', 'secret'),
            $start + 300, ['start_time' => $start])->getUri();
        $forged = str_replace('.png', '-changed.png', $source);
        // New template saves reject expiring signed URLs directly; legacy rows remain recoverable via recover-image.
        $this->postJson('/api/v1/admin/templates', ['name' => 'Expired', 'category' => 'Corporate',
            'canvas_json' => ['objects' => [['type' => 'Image', 'src' => $source]]]])
            ->assertUnprocessable();
        $id = DesignTemplate::create([
            'name' => 'Expired',
            'category' => 'Corporate',
            'canvas_json' => ['objects' => [['type' => 'Image', 'src' => $source], ['type' => 'Image', 'src' => $forged]]],
            'is_active' => false,
        ])->id;
        $url = "/api/v1/admin/templates/$id/recover-image";
        foreach (['r2_private', 'r2_public', 'public', 'local'] as $disk) Storage::persistentFake($disk);
        $this->postJson($url, ['source' => $source])->assertNotFound();
        $bytes = base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=');
        Storage::disk('r2_private')->put($key, $bytes);
        $this->assertSame($bytes, $this->postJson($url, ['source' => $source])->assertOk()->streamedContent());
        foreach (['public', 'r2_public'] as $disk) {
            $legacy = 'designer/photos/' . Str::uuid() . '.png';
            Storage::disk($disk)->put($legacy, $bytes);
            $proxy = '/api/v1/designer/proxy-image?path=' . rawurlencode('/storage/' . $legacy);
            $this->assertSame($bytes, $this->get($proxy)->assertOk()->streamedContent());
        }
        $this->postJson($url, ['source' => $forged])->assertForbidden();
        $this->postJson($url, ['source' => $source . 'a'])->assertNotFound();
        Sanctum::actingAs(User::factory()->create());
        $this->postJson($url, ['source' => $source])->assertForbidden();
    }
}
