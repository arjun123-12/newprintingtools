<?php

namespace App\Services\Storage;

use App\Models\StorageObject;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Throwable;

class ImagePreviewService
{
    private const MAX_WIDTH = 1200;
    private const MAX_HEIGHT = 1200;
    private const MAX_PIXELS = 80_000_000;
    private const WEBP_QUALITY = 82;
    private const AVIF_QUALITY = 65;

    public function __construct(
        protected ObjectStorageService $storageService
    ) {}

    /**
     * Generate optimized WebP and AVIF public previews for a stored raster object
     * without altering or degrading the original source/print-ready object.
     *
     * @return array<string, string>|null
     */
    public function generateForStorageObject(string $storageObjectId): ?array
    {
        $object = StorageObject::find($storageObjectId);
        if (!$object || !$object->disk || !$object->object_key) {
            return null;
        }

        if ($object->visibility !== StorageObject::VISIBILITY_PUBLIC) {
            // Never leak private artwork into public CDN previews automatically.
            return null;
        }

        $ext = strtolower((string) ($object->extension ?: pathinfo($object->object_key, PATHINFO_EXTENSION)));
        if (!in_array($ext, ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'], true)) {
            return null;
        }

        try {
            $disk = Storage::disk($object->disk);
            if (!$disk->exists($object->object_key)) {
                return null;
            }

            $sourceBytes = $disk->get($object->object_key);
            $generated = $this->generateVariantsFromBytes($sourceBytes);
            if (empty($generated)) {
                return null;
            }

            $baseKey = preg_replace('/\.[^.\/]+$/', '', ltrim($object->object_key, '/'));
            $publicDisk = $this->storageService->publicDisk();
            $previews = [];

            foreach ($generated as $format => $payload) {
                $previewKey = "previews/{$baseKey}.{$format}";
                $written = Storage::disk($publicDisk)->put($previewKey, $payload['bytes'], [
                    'visibility' => 'public',
                    'ContentType' => $payload['mime'],
                    'CacheControl' => 'public, max-age=31536000, immutable',
                ]);
                if ($written) {
                    $previews["{$format}_key"] = $previewKey;
                    $previews["{$format}_url"] = $this->storageService->publicUrl($publicDisk, $previewKey);
                }
            }

            if ($previews !== []) {
                $metadata = is_array($object->metadata) ? $object->metadata : [];
                $metadata['previews'] = $previews;
                $object->update(['metadata' => $metadata]);
            }

            return $previews;
        } catch (Throwable $e) {
            Log::warning('Failed generating WebP/AVIF preview variants.', [
                'storage_object_id' => $storageObjectId,
                'message' => $e->getMessage(),
            ]);
            return null;
        }
    }

    /**
     * Encode raw raster image bytes into resized WebP and AVIF variants in memory.
     *
     * @return array<string, array{bytes: string, mime: string, width: int, height: int}>
     */
    public function generateVariantsFromBytes(string $sourceBytes): array
    {
        if (!function_exists('imagecreatefromstring') || !function_exists('getimagesizefromstring')) {
            return [];
        }

        $info = @getimagesizefromstring($sourceBytes);
        if (!$info || empty($info[0]) || empty($info[1])) {
            return [];
        }

        [$srcW, $srcH] = [(int) $info[0], (int) $info[1]];
        if ($srcW <= 0 || $srcH <= 0 || ($srcW * $srcH) > self::MAX_PIXELS) {
            return [];
        }

        $source = @imagecreatefromstring($sourceBytes);
        if ($source === false) {
            return [];
        }

        try {
            $scale = min(1.0, self::MAX_WIDTH / $srcW, self::MAX_HEIGHT / $srcH);
            $dstW = max(1, (int) round($srcW * $scale));
            $dstH = max(1, (int) round($srcH * $scale));

            $canvas = imagecreatetruecolor($dstW, $dstH);
            imagealphablending($canvas, false);
            imagesavealpha($canvas, true);
            $transparent = imagecolorallocatealpha($canvas, 0, 0, 0, 127);
            imagefill($canvas, 0, 0, $transparent);
            imagealphablending($canvas, true);
            imagecopyresampled($canvas, $source, 0, 0, 0, 0, $dstW, $dstH, $srcW, $srcH);

            $variants = [];

            if (function_exists('imagewebp')) {
                ob_start();
                $ok = @imagewebp($canvas, null, self::WEBP_QUALITY);
                $webpBytes = ob_get_clean();
                if ($ok && is_string($webpBytes) && $webpBytes !== '') {
                    $variants['webp'] = [
                        'bytes' => $webpBytes,
                        'mime' => 'image/webp',
                        'width' => $dstW,
                        'height' => $dstH,
                    ];
                }
            }

            if (function_exists('imageavif')) {
                ob_start();
                $ok = @imageavif($canvas, null, self::AVIF_QUALITY);
                $avifBytes = ob_get_clean();
                if ($ok && is_string($avifBytes) && $avifBytes !== '') {
                    $variants['avif'] = [
                        'bytes' => $avifBytes,
                        'mime' => 'image/avif',
                        'width' => $dstW,
                        'height' => $dstH,
                    ];
                }
            }

            imagedestroy($canvas);
            return $variants;
        } finally {
            imagedestroy($source);
        }
    }
}
