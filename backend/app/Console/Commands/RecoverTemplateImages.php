<?php

namespace App\Console\Commands;

use App\Models\DesignTemplate;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Throwable;

class RecoverTemplateImages extends Command
{
    protected $signature = 'templates:recover-images {--store : Create missing private R2 backups}
        {--snapshots= : Read archived public gallery responses under storage/framework/testing instead of the database}';
    protected $description = 'Audit legacy Magnific PNGs without modifying templates or requesting new downloads';

    private array $results = [];
    private array $rows = [];

    public function handle(ObjectStorageService $storage): int
    {
        if (!$storage->shouldUseR2ForVisibility('private')) {
            $this->error('Private R2 is not enabled.');
            return self::FAILURE;
        }
        $folder = $this->option('snapshots');
        if ($folder !== null) {
            if (!preg_match('/^[a-zA-Z0-9_-]+$/D', $folder)) return self::INVALID;
            $files = glob(storage_path("framework/testing/$folder/*.json.gz"));
            if (!$files) return self::FAILURE;
            foreach ($files as $file) {
                $t = json_decode(gzdecode(file_get_contents($file)), true, 512, JSON_THROW_ON_ERROR)['data'];
                if (!Str::isUuid($t['id']) || basename($file) !== $t['id'].'.json.gz' || !$t['is_active']) continue;
                $this->scan($t['id'], $t['name'], [$t['canvas_json'], $t['back_canvas_json'], $t['pages'] ?? []]);
            }
        } else {
            foreach (DesignTemplate::where('is_active', true)->with('pages')->lazyById(5) as $t) {
                $this->scan($t->id, $t->name, [$t->canvas_json, $t->back_canvas_json, $t->pages->pluck('canvas_json')->all()]);
            }
        }
        $report = storage_path('app/template-recovery-'.Str::uuid().'.json');
        foreach ($this->rows as &$row) $row['status'] = $this->results[$row['image']];
        unset($row);
        file_put_contents($report, json_encode(array_values($this->rows), JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR), LOCK_EX);
        $this->info($report);
        $this->line(json_encode(array_count_values($this->results)));
        return in_array('error', $this->results, true) ? self::FAILURE : self::SUCCESS;
    }

    private function scan(string $template, string $name, array $node): void
    {
        foreach (['src','sourceUrl','originalSrc','processedUrl','url','source','backgroundImage','overlayImage'] as $field) {
            $url = $node[$field] ?? null;
            if (!is_string($url) || !preg_match('~^https://api\.magnific\.com/v1/ai/beta/images/download/([a-f0-9-]{36})/high\.png$~D', $url, $m)
                || !Str::isUuid($m[1])) continue;
            $image = $m[1];
            $asset = $node['providerAssetId'] ?? null;
            $this->rows["$template/$image"] = compact('template', 'name', 'asset', 'image');
            $src = $node['src'] ?? '';
            $embedded = is_string($src) && ($node['sourceUrl'] ?? null) === $url
                && in_array($node['originalSrc'] ?? null, [$src, $url], true)
                && preg_match('~^data:(?:image/png|application/octet-stream|binary/octet-stream);base64,iVBORw0KGgo~i', $src);
            if (isset($this->results[$image]) && (!$embedded || !in_array($this->results[$image], ['missing','error'], true))) continue;
            try {
                $status = $this->recover($image, $url, $embedded ? base64_decode(explode(',', $src, 2)[1], true) : null);
            } catch (Throwable $e) {
                $status = 'error';
                $this->warn("$image ".get_class($e));
            }
            $this->results[$image] = $status;
            $this->line("$image $status");
        }
        foreach ($node as $child) if (is_array($child)) $this->scan($template, $name, $child);
    }

    private function recover(string $id, string $url, ?string $bytes): string
    {
        $disk = Storage::disk('r2_private');
        $key = "designer/removed-backgrounds/magnific-$id.png";
        if ($disk->exists($key)) return $this->valid($disk->get($key)) ? 'existing' : 'error';
        $copy = resource_path("template-assets/magnific/$id.png");
        if (!$bytes && is_file($copy)) $bytes = file_get_contents($copy);
        if (!$bytes) {
            // Only retry the exact previously issued URL. No credit-consuming
            // resource download, generation or background removal requests.
            $response = Http::withoutRedirecting()->timeout(15)->get($url);
            if (!$response->ok()) return in_array($response->status(), [400, 404, 410], true) ? 'missing' : 'error';
            $bytes = $response->body();
        }
        if (!$this->valid($bytes)) return 'error';
        if (!$this->option('store')) return 'recoverable';
        $disk->getClient()->putObject([
            'Bucket' => config('filesystems.disks.r2_private.bucket'), 'Key' => $key,
            'ContentType' => 'image/png', 'Body' => $bytes, 'IfNoneMatch' => '*',
        ]);
        return $disk->get($key) === $bytes ? 'verified' : 'error';
    }

    private function valid(?string $bytes): bool
    {
        if (!$bytes || strlen($bytes) > 52428800) return false;
        $info = @getimagesizefromstring($bytes);
        return $info && $info[2] === IMAGETYPE_PNG && $info[0] * $info[1] <= 40000000
            && @imagecreatefromstring($bytes) !== false;
    }
}
