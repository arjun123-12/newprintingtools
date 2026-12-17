<?php

namespace Tests\Feature;

use App\Models\User;
use Aws\Credentials\Credentials;
use Aws\Signature\S3SignatureV4;
use GuzzleHttp\Psr7\Request;
use Illuminate\Foundation\Testing\DatabaseTransactions;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class TemplateRestoreTest extends TestCase
{
    use DatabaseTransactions;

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
        $id = $this->postJson('/api/v1/admin/templates', ['name' => 'Expired', 'category' => 'Corporate',
            'canvas_json' => ['objects' => [['type' => 'Image', 'src' => $source], ['type' => 'Image', 'src' => $forged]]]])
            ->assertCreated()->json('data.id');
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
