<?php

namespace App\Console\Commands;

use App\Models\DesignTemplate;
use App\Services\Designer\TemplateImageService;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Throwable;

class RecoverTemplateImages extends Command
{
    protected $signature = 'templates:recover-images
        {--store : Persist verified recoverable PNG backups to R2 storage}
        {--update-templates : Update DB template JSON references after verified R2 storage (never deletes missing objects)}
        {--snapshots= : Read archived public gallery responses under storage/framework/testing instead of the database}';

    protected $description = 'Audit and safely recover legacy Magnific PNGs from verified backups without modifying missing objects or calling paid APIs';

    private array $results = [];
    private array $rows = [];

    public function handle(ObjectStorageService $storage, TemplateImageService $templateImages): int
    {
        if (!$storage->shouldUseR2ForVisibility('private') && !$storage->shouldUseR2ForVisibility('public') && !app()->runningUnitTests()) {
            $this->error('Private/Public R2 is not enabled.');
            return self::FAILURE;
        }

        $shouldStore = (bool) $this->option('store');
        $shouldUpdateTemplates = (bool) $this->option('update-templates');

        $folder = $this->option('snapshots');
        if ($folder !== null) {
            if (!preg_match('/^[a-zA-Z0-9_-]+$/D', $folder)) {
                return self::INVALID;
            }
            $files = glob(storage_path("framework/testing/$folder/*.json.gz"));
            if (!$files) {
                return self::FAILURE;
            }
            foreach ($files as $file) {
                $t = json_decode((string) gzdecode((string) file_get_contents($file)), true, 512, JSON_THROW_ON_ERROR)['data'];
                if (!Str::isUuid($t['id']) || basename($file) !== $t['id'] . '.json.gz' || !$t['is_active']) {
                    continue;
                }
                $this->scan($t['id'], $t['name'], [$t['canvas_json'], $t['back_canvas_json'], $t['pages'] ?? []], null, $storage, $templateImages, $shouldStore, false);
            }
        } else {
            $query = $shouldUpdateTemplates
                ? DesignTemplate::query()->with('pages')
                : DesignTemplate::query()->where('is_active', true)->with('pages');

            foreach ($query->lazyById(5) as $t) {
                $this->scan(
                    $t->id,
                    $t->name,
                    [$t->canvas_json, $t->back_canvas_json, $t->artwork_config, $t->pages->pluck('canvas_json')->all()],
                    $t,
                    $storage,
                    $templateImages,
                    $shouldStore,
                    $shouldUpdateTemplates
                );
            }
        }

        $report = storage_path('app/template-recovery-' . Str::uuid() . '.json');
        foreach ($this->rows as &$row) {
            $row['status'] = $this->results[$row['image']];
        }
        unset($row);
        file_put_contents($report, json_encode(array_values($this->rows), JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR), LOCK_EX);
        $this->info($report);
        $this->line((string) json_encode(array_count_values($this->results)));

        return in_array('error', $this->results, true) ? self::FAILURE : self::SUCCESS;
    }

    private function scan(
        string $templateId,
        string $name,
        array $node,
        ?DesignTemplate $templateModel,
        ObjectStorageService $storage,
        TemplateImageService $templateImages,
        bool $shouldStore,
        bool $shouldUpdateTemplates
    ): void {
        foreach (TemplateImageService::IMAGE_KEYS as $field) {
            $url = $node[$field] ?? null;
            if (!is_string($url) || !preg_match('~^https://api\.magnific\.com/v1/ai/beta/images/download/([a-f0-9-]{36})/high\.png$~Di', $url, $m)
                || !Str::isUuid($m[1])) {
                continue;
            }

            $image = strtolower($m[1]);
            $asset = $node['providerAssetId'] ?? null;
            $this->rows["$templateId/$image"] = ['template' => $templateId, 'name' => $name, 'asset' => $asset, 'image' => $image];

            $src = $node['src'] ?? '';
            $embedded = is_string($src) && ($node['sourceUrl'] ?? null) === $url
                && in_array($node['originalSrc'] ?? null, [$src, $url], true)
                && preg_match('~^data:(?:image/png|application/octet-stream|binary/octet-stream);base64,iVBORw0KGgo~i', $src);

            try {
                $status = $this->recover(
                    id: $image,
                    url: $url,
                    embeddedBytes: $embedded ? base64_decode(explode(',', $src, 2)[1], true) : null,
                    storage: $storage,
                    templateImages: $templateImages,
                    shouldStore: $shouldStore,
                    updateForPublicTemplate: $shouldUpdateTemplates
                );

                // Update DB references ONLY after verified storage exists, never removing missing objects automatically.
                if ($shouldUpdateTemplates && $templateModel && in_array($status, ['existing', 'verified'], true)) {
                    $key = "designer/removed-backgrounds/magnific-{$image}.png";
                    $publicDisk = $storage->publicDisk();
                    if ($storage->resolveReadableDisk($publicDisk, $key, true) !== null) {
                        $durableUrl = route('designer.removed-backgrounds.show', ['filename' => basename($key)]);
                        $templateImages->repairTemplateImageReference(
                            template: $templateModel,
                            targetSource: $url,
                            replacementUrl: $durableUrl,
                            replacementDisk: $publicDisk,
                            replacementKey: $key
                        );
                    }
                }
            } catch (Throwable $e) {
                $status = 'error';
                $this->warn("$image " . get_class($e) . ': ' . $e->getMessage());
            }

            if (!isset($this->results[$image]) || in_array($this->results[$image], ['missing', 'error'], true)) {
                $this->results[$image] = $status;
                $this->line("$image $status");
            }
        }

        foreach ($node as $child) {
            if (is_array($child)) {
                $this->scan($templateId, $name, $child, $templateModel, $storage, $templateImages, $shouldStore, $shouldUpdateTemplates);
            }
        }
    }

    private function recover(
        string $id,
        string $url,
        ?string $embeddedBytes,
        ObjectStorageService $storage,
        TemplateImageService $templateImages,
        bool $shouldStore,
        bool $updateForPublicTemplate
    ): string {
        $key = "designer/removed-backgrounds/magnific-{$id}.png";
        $privateDisk = $storage->privateDisk();
        $publicDisk = $storage->publicDisk();

        $existingPrivate = null;
        if (Storage::disk($privateDisk)->exists($key)) {
            $bytesOnPrivate = Storage::disk($privateDisk)->get($key);
            if ($this->valid($bytesOnPrivate, $templateImages)) {
                $existingPrivate = $bytesOnPrivate;
                if (!$updateForPublicTemplate) {
                    return 'existing';
                }
            } else {
                return 'error';
            }
        }

        $bytes = $embeddedBytes ?: $existingPrivate;
        $copy = resource_path("template-assets/magnific/{$id}.png");
        if (!$bytes && is_file($copy)) {
            $bytes = file_get_contents($copy);
        }
        if (!$bytes) {
            // Only retry the exact previously issued URL. Never invoke credit-consuming APIs.
            $response = Http::withoutRedirecting()->timeout(15)->get($url);
            if (!$response->ok()) {
                return in_array($response->status(), [400, 404, 410], true) ? 'missing' : 'error';
            }
            $bytes = $response->body();
        }

        if (!$this->valid($bytes, $templateImages)) {
            return 'error';
        }

        if (!$shouldStore && !$updateForPublicTemplate) {
            return 'recoverable';
        }

        // Persist verified copy in private backup disk and public disk when updating templates
        if ($existingPrivate === null && $shouldStore) {
            $templateImages->storeVerifiedImage(
                bytes: $bytes,
                key: $key,
                category: ObjectStorageService::CATEGORY_CANVAS_IMAGE,
                requirePng: true,
                diskOverride: $privateDisk,
                context: [
                    'metadata' => [
                        'source_provider' => 'magnific',
                        'source_provider_asset_id' => $id,
                        'processing_type' => 'legacy_template_recovery_backup',
                    ],
                ]
            );
        }

        if ($updateForPublicTemplate) {
            $templateImages->storeVerifiedImage(
                bytes: $bytes,
                key: $key,
                category: ObjectStorageService::CATEGORY_DESIGNER_ASSET,
                requirePng: true,
                diskOverride: $publicDisk,
                context: [
                    'metadata' => [
                        'source_provider' => 'magnific',
                        'source_provider_asset_id' => $id,
                        'processing_type' => 'legacy_template_recovery_public',
                    ],
                ]
            );
        }

        return 'verified';
    }

    private function valid(?string $bytes, TemplateImageService $templateImages): bool
    {
        if (!$bytes) {
            return false;
        }
        try {
            $templateImages->validateImageBinary($bytes, requirePng: true);
            return true;
        } catch (Throwable) {
            return false;
        }
    }
}
