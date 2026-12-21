<?php

namespace App\Services\Designer;

use App\Models\DesignTemplate;
use App\Models\StorageObject;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;
use RuntimeException;
use Throwable;

class TemplateImageService
{
    public const IMAGE_KEYS = [
        'src',
        'source',
        'originalSrc',
        'sourceUrl',
        'processedUrl',
        'url',
        'backgroundImage',
        'overlayImage',
    ];

    public const MAX_PIXEL_COUNT = 40_000_000;
    public const DEFAULT_MAX_BYTES = 52_428_800; // 50 MB

    public const PRIVATE_PATH_PREFIXES = [
        'exports/',
        'saved-designs/',
        'artworks/versions/',
        'designer/private-psd-originals/',
        'designer/private-removed-backgrounds/',
        'psd/',
        'orders/',
        'print-ready/',
        'client-briefs/',
        'enquiries/',
        'web-projects/',
    ];

    public function __construct(
        protected ObjectStorageService $objectStorage
    ) {}

    /**
     * Validate a full template or design payload across canvas_json,
     * back_canvas_json, artwork_config, and pages.*.canvas_json.
     *
     * @param array<string, mixed> $payload
     * @throws ValidationException
     */
    public function validatePayloadImages(array $payload, string $errorField = 'canvas_json', bool $requireStorageExistence = false): void
    {
        if (array_key_exists('canvas_json', $payload) && is_array($payload['canvas_json'])) {
            $this->validateCanvasArray($payload['canvas_json'], $errorField, $requireStorageExistence);
        }

        if (array_key_exists('back_canvas_json', $payload) && is_array($payload['back_canvas_json'])) {
            $this->validateCanvasArray($payload['back_canvas_json'], $errorField, $requireStorageExistence);
        }

        if (array_key_exists('artwork_config', $payload) && is_array($payload['artwork_config'])) {
            $this->validateCanvasArray($payload['artwork_config'], $errorField, $requireStorageExistence);
        }

        if (array_key_exists('pages', $payload) && is_array($payload['pages'])) {
            foreach ($payload['pages'] as $page) {
                if (!is_array($page)) {
                    continue;
                }
                $pageCanvas = $page['canvas_json'] ?? null;
                if (is_string($pageCanvas)) {
                    $decoded = json_decode($pageCanvas, true);
                    $pageCanvas = is_array($decoded) ? $decoded : null;
                }
                if (is_array($pageCanvas)) {
                    $this->validateCanvasArray($pageCanvas, $errorField, $requireStorageExistence);
                }
            }
        }
    }

    /**
     * Validate all image references inside a single canvas/config array.
     *
     * @param array<string, mixed> $canvasJson
     * @throws ValidationException
     */
    public function validateCanvasArray(array $canvasJson, string $errorField = 'canvas_json', bool $requireStorageExistence = false): void
    {
        $encoded = json_encode($canvasJson, JSON_UNESCAPED_SLASHES);
        if ($encoded === false) {
            throw ValidationException::withMessages([
                $errorField => ['Canvas JSON could not be encoded cleanly.'],
            ]);
        }

        $references = $this->extractImageReferences($canvasJson, $errorField);
        foreach ($references as $ref) {
            $issue = $this->validateSingleReference($ref, $requireStorageExistence);
            if ($issue !== null) {
                throw ValidationException::withMessages([
                    $errorField => [$issue['message']],
                ]);
            }
        }

        // Also validate any explicit storage_key / storage_disk / object_key tuples on nodes
        // even when src was omitted cleanly.
        foreach ($this->extractExplicitStorageNodes($canvasJson) as $nodeRef) {
            $issue = $this->validateExplicitStorageNode($nodeRef, $requireStorageExistence);
            if ($issue !== null) {
                throw ValidationException::withMessages([
                    $errorField => [$issue['message']],
                ]);
            }
        }
    }

    /**
     * Extract every image reference from a Fabric JSON tree, including nested
     * groups, pattern fills/strokes, clipPath, backgroundImage, and overlayImage.
     *
     * @param array<string, mixed> $tree
     * @return array<int, array<string, mixed>>
     */
    public function extractImageReferences(array $tree, string $section = 'canvas_json'): array
    {
        $results = [];
        $this->walkTreeForImages($tree, $section, $results, []);
        return $results;
    }

    /**
     * @param array<mixed> $node
     * @param array<int, array<string, mixed>> $results
     * @param array<int, string> $pathSegments
     */
    private function walkTreeForImages(array $node, string $section, array &$results, array $pathSegments): void
    {
        $nodeDisk = is_string($node['storage_disk'] ?? null) ? trim((string) $node['storage_disk']) : null;
        $nodeKey = is_string($node['storage_key'] ?? ($node['object_key'] ?? null))
            ? trim((string) ($node['storage_key'] ?? $node['object_key']))
            : null;

        foreach ($node as $key => $value) {
            $nextPath = array_merge($pathSegments, [(string) $key]);

            if (is_string($value) && in_array((string) $key, self::IMAGE_KEYS, true)) {
                $trimmed = trim($value);
                if ($trimmed !== '') {
                    $results[] = [
                        'section' => $section,
                        'json_path' => implode('.', $nextPath),
                        'key' => (string) $key,
                        'value' => $trimmed,
                        'storage_disk' => $nodeDisk,
                        'storage_key' => $nodeKey,
                    ];
                }
                continue;
            }

            if (is_array($value)) {
                $this->walkTreeForImages($value, $section, $results, $nextPath);
            }
        }
    }

    /**
     * Extract nodes that carry explicit storage_key / object_key metadata without a string URL.
     *
     * @param array<mixed> $node
     * @return array<int, array<string, mixed>>
     */
    private function extractExplicitStorageNodes(array $node): array
    {
        $nodes = [];
        $walker = function (array $current) use (&$walker, &$nodes): void {
            $key = $current['storage_key'] ?? $current['object_key'] ?? null;
            $disk = $current['storage_disk'] ?? null;
            if (is_string($key) && trim($key) !== '' && empty($current['src'])) {
                $nodes[] = [
                    'storage_key' => trim($key),
                    'storage_disk' => is_string($disk) ? trim($disk) : null,
                ];
            }
            foreach ($current as $child) {
                if (is_array($child)) {
                    $walker($child);
                }
            }
        };
        $walker($node);
        return $nodes;
    }

    /**
     * Classify and validate a single image reference string + optional storage metadata.
     *
     * @param array<string, mixed> $ref
     * @return array{type: string, message: string}|null
     */
    public function validateSingleReference(array $ref, bool $requireStorageExistence = false): ?array
    {
        $rawValue = (string) ($ref['value'] ?? '');
        $decodedValue = rawurldecode($rawValue);

        if (preg_match('~^(?:data:image/|blob:)~i', $rawValue)) {
            return [
                'type' => 'embedded_image',
                'message' => 'All template images must be uploaded to permanent storage before saving. Base64 and blob: images are not allowed inside canvas JSON.',
            ];
        }

        if ($this->isTemporaryProviderUrl($decodedValue) || $this->isTemporaryProviderUrl($rawValue)) {
            return [
                'type' => 'temporary_magnific_url',
                'message' => 'Upload the temporary Magnific image before saving this template.',
            ];
        }

        if ($this->isSignedOrExpiringUrl($rawValue)) {
            return [
                'type' => 'expiring_signed_url',
                'message' => 'Expiring pre-signed URLs cannot be stored inside canvas JSON. Persist a permanent storage reference instead.',
            ];
        }

        // Check proxy wrapper for temporary external URLs
        $unwrappedProxyTarget = $this->unwrapProxyUrl($rawValue);
        if ($unwrappedProxyTarget !== null) {
            if ($this->isTemporaryProviderUrl($unwrappedProxyTarget) || $this->isTemporaryProviderUrl(rawurldecode($unwrappedProxyTarget))) {
                return [
                    'type' => 'temporary_magnific_url',
                    'message' => 'Upload the temporary Magnific image before saving this template.',
                ];
            }
            if ($this->isSignedOrExpiringUrl($unwrappedProxyTarget)) {
                return [
                    'type' => 'expiring_signed_url',
                    'message' => 'Expiring pre-signed URLs cannot be stored inside canvas JSON.',
                ];
            }
        }

        $parsedStorage = $this->extractStorageKeyFromReference($rawValue);
        if ($parsedStorage === null) {
            if (preg_match('~^https?://~i', $rawValue)) {
                return [
                    'type' => 'external_unpersisted_url',
                    'message' => 'Store each image in application storage before saving this template.',
                ];
            }

            // Allow purely internal relative paths ONLY if they resolve as durable storage keys
            $trimmed = ltrim($rawValue, '/');
            if ($trimmed !== '' && !str_contains($trimmed, '..') && preg_match('~^(?:designer|templates|products|categories|banners|fonts|proofs|images)/~i', $trimmed)) {
                $parsedStorage = ['key' => $trimmed, 'source_type' => 'relative_key'];
            } else {
                return [
                    'type' => 'invalid_image_reference',
                    'message' => 'Template contains an invalid or non-persisted image reference.',
                ];
            }
        }

        $objectKey = $parsedStorage['key'];
        if (str_contains($objectKey, '..') || str_contains($objectKey, "\0") || str_contains($objectKey, '\\')) {
            return [
                'type' => 'invalid_object_key',
                'message' => 'Invalid storage object key detected in canvas JSON.',
            ];
        }

        $declaredDisk = is_string($ref['storage_disk'] ?? null) && trim((string) $ref['storage_disk']) !== ''
            ? trim((string) $ref['storage_disk'])
            : null;

        // Check tracked StorageObject status first: deleted objects must fail immediately.
        $tracked = $this->findTrackedStorageObject($objectKey, $declaredDisk);
        if ($tracked && $tracked->status === StorageObject::STATUS_DELETED) {
            return [
                'type' => 'deleted_storage_object',
                'message' => "Referenced image [{$objectKey}] has been deleted from storage.",
            ];
        }

        // Enforce actual disk persistence verification strictly when:
        //  1) explicit $requireStorageExistence = true
        //  2) running outside unit tests (real staging / production)
        //  3) removed-background route or explicit storage_disk/storage_key node metadata or R2 CDN URL
        $mustVerifyExistence = $requireStorageExistence
            || !app()->runningUnitTests()
            || ($parsedStorage['source_type'] === 'removed_background')
            || ($parsedStorage['source_type'] === 'r2_cdn')
            || ($parsedStorage['source_type'] === 'storage_object')
            || $declaredDisk !== null
            || !empty($ref['storage_key']);

        if ($mustVerifyExistence) {
            $preferPublic = $parsedStorage['source_type'] === 'r2_cdn'
                || (!str_starts_with(strtolower($objectKey), 'designer/canvas-images/')
                    && !str_starts_with(strtolower($objectKey), 'designer/psd-assets/')
                    && !str_starts_with(strtolower($objectKey), 'designer/processed/'));

            $resolvedDisk = $this->objectStorage->resolveReadableDisk($declaredDisk, $objectKey, $preferPublic);
            if ($resolvedDisk === null) {
                // Local backup fallback only counts as recoverable, NOT permanently stored in R2/storage for new saves.
                return [
                    'type' => 'missing_storage_object',
                    'message' => "Required template image [{$objectKey}] was not found in permanent storage. Upload or persist the image before saving.",
                ];
            }

            if ($declaredDisk !== null && $this->isStorageDiskMismatch($declaredDisk, $resolvedDisk)) {
                // Allow fallback match if public/r2_public or local/r2_private equivalence, otherwise reject mismatch.
                if (!$this->areEquivalentDisks($declaredDisk, $resolvedDisk)) {
                    return [
                        'type' => 'storage_disk_mismatch',
                        'message' => "Image [{$objectKey}] storage disk mismatch (declared [{$declaredDisk}], found on [{$resolvedDisk}]).",
                    ];
                }
            }
        }

        return null;
    }

    /**
     * Validate explicit storage_key / storage_disk metadata nodes.
     *
     * @param array<string, mixed> $nodeRef
     * @return array{type: string, message: string}|null
     */
    private function validateExplicitStorageNode(array $nodeRef, bool $requireStorageExistence): ?array
    {
        $key = (string) ($nodeRef['storage_key'] ?? '');
        $disk = $nodeRef['storage_disk'] ?? null;

        if ($key === '') {
            return null;
        }

        $mustCheck = $requireStorageExistence || !app()->runningUnitTests() || $disk !== null;
        if ($mustCheck && $this->objectStorage->resolveReadableDisk(is_string($disk) ? $disk : null, $key) === null) {
            return [
                'type' => 'missing_storage_object',
                'message' => "Required template image [{$key}] was not found in permanent storage.",
            ];
        }

        return null;
    }

    public function isTemporaryProviderUrl(string $url): bool
    {
        return preg_match('~https?://(?:api\.magnific\.com/v1/ai/beta/images/download/|downloadscdn\d*\.magnific\.com/)~i', $url) === 1;
    }

    public function extractMagnificId(string $url): ?string
    {
        if (preg_match('~https?://api\.magnific\.com/v1/ai/beta/images/download/([a-f0-9-]{36})(?:/[A-Za-z0-9._-]+)?~i', rawurldecode($url), $match)) {
            return strtolower($match[1]);
        }

        return null;
    }

    public function isSignedOrExpiringUrl(string $url): bool
    {
        return preg_match('~[?&](?:X-Amz-Signature|X-Amz-Credential|Signature|signature)=~i', $url) === 1
            || (bool) preg_match('~/signed-download\b~i', (string) parse_url($url, PHP_URL_PATH));
    }

    /**
     * Extract durable storage object key + source classification from an image URL.
     *
     * @return array{key: string, source_type: string}|null
     */
    public function extractStorageKeyFromReference(string $url): ?array
    {
        $trimmed = trim($url);
        if ($trimmed === '') {
            return null;
        }

        // Unwrap /designer/proxy-image?path=... or ?url=...
        $unwrapped = $this->unwrapProxyUrl($trimmed);
        if ($unwrapped !== null) {
            if ($this->isTemporaryProviderUrl($unwrapped)) {
                return null;
            }
            $trimmed = $unwrapped;
        }

        // Handle relative routes cleanly before URL parsing
        $path = parse_url($trimmed, PHP_URL_PATH);
        $path = is_string($path) ? $path : $trimmed;
        $decodedPath = rawurldecode($path);

        // 1. /api/v1/designer/removed-backgrounds/{filename}
        if (preg_match('~^/(?:api/v1/)?designer/removed-backgrounds/([^/?#]+)$~i', $decodedPath, $match)) {
            return [
                'key' => 'designer/removed-backgrounds/' . $match[1],
                'source_type' => 'removed_background',
            ];
        }

        // 2. /api/v1/storage-objects/{uuid}/... (cannot use anonymous relative key directly without lookup)
        if (preg_match('~^/(?:api/v1/)?storage-objects/([0-9a-f-]{36})(?:/download)?$~i', $decodedPath, $match)) {
            $obj = StorageObject::find($match[1]);
            if ($obj && !empty($obj->object_key)) {
                return [
                    'key' => $obj->object_key,
                    'source_type' => 'storage_object',
                ];
            }
            return [
                'key' => '__missing_storage_object_' . $match[1],
                'source_type' => 'storage_object',
            ];
        }

        // 3. Relative /api/v1/storage/... or /storage/...
        if (!preg_match('~^https?://~i', $trimmed)) {
            if (preg_match('~^/(?:api/v1/)?storage/(.+)$|^/public/storage/(.+)$~i', $decodedPath, $m)) {
                $key = ltrim($m[1] !== '' ? $m[1] : ($m[2] ?? ''), '/');
                if ($key !== '') {
                    return ['key' => $key, 'source_type' => 'storage_route'];
                }
            }

            return null;
        }

        $parts = parse_url($trimmed);
        if (!is_array($parts) || empty($parts['host'])) {
            return null;
        }

        $host = strtolower((string) $parts['host']);
        $cdnUrl = rtrim((string) config('filesystems.disks.r2_public.url'), '/');
        $cdnHost = $cdnUrl !== '' ? strtolower((string) parse_url($cdnUrl, PHP_URL_HOST)) : '';

        // 4. Configured R2 public CDN URL
        if ($cdnHost !== '' && $host === $cdnHost) {
            $cdnPrefixPath = trim((string) parse_url($cdnUrl, PHP_URL_PATH), '/');
            $cleanPath = ltrim($decodedPath, '/');
            if ($cdnPrefixPath !== '' && str_starts_with($cleanPath, $cdnPrefixPath . '/')) {
                $cleanPath = substr($cleanPath, strlen($cdnPrefixPath) + 1);
            }
            if ($cleanPath !== '') {
                return ['key' => $cleanPath, 'source_type' => 'r2_cdn'];
            }
        }

        // 5. Legacy / test *.r2.dev URLs when valid non-signed object path
        if (str_ends_with($host, '.r2.dev') && (app()->runningUnitTests() || $cdnHost === $host)) {
            $cleanPath = ltrim($decodedPath, '/');
            if ($cleanPath !== '' && preg_match('~^(?:designer|templates|products|categories|banners|fonts|proofs|images)/~i', $cleanPath)) {
                return ['key' => $cleanPath, 'source_type' => $cdnHost === $host ? 'r2_cdn' : 'r2_dev_legacy'];
            }
        }

        // 6. First-party hosts (/api/v1/storage/..., /storage/..., /api/v1/designer/removed-backgrounds/...)
        $appHost = strtolower((string) parse_url((string) config('app.url'), PHP_URL_HOST));
        $firstPartyHosts = array_filter([
            $appHost,
            'localhost',
            '127.0.0.1',
            'erryimprints.com.au',
            'www.erryimprints.com.au',
            'artwork.erryimprints.com.au',
            'printecommerce.com.au',
            'artwork.printecommerce.com.au',
        ]);

        $isFirstParty = in_array($host, $firstPartyHosts, true)
            || (request() && $host === strtolower(request()->getHost()));

        if ($isFirstParty) {
            if (preg_match('~^/(?:api/v1/)?designer/removed-backgrounds/([^/?#]+)$~i', $decodedPath, $match)) {
                return [
                    'key' => 'designer/removed-backgrounds/' . $match[1],
                    'source_type' => 'removed_background',
                ];
            }
            if (preg_match('~^/(?:(?:api/v1/)?storage/(?:app/public/)?|public/storage/)(.+)$~i', $decodedPath, $match)) {
                return [
                    'key' => ltrim($match[1], '/'),
                    'source_type' => 'storage_route',
                ];
            }
        }

        return null;
    }

    private function unwrapProxyUrl(string $url): ?string
    {
        $parts = parse_url($url);
        $path = strtolower((string) ($parts['path'] ?? ''));
        if (!str_ends_with($path, '/designer/proxy-image')) {
            return null;
        }

        parse_str((string) ($parts['query'] ?? ''), $query);
        if (!empty($query['url']) && is_string($query['url'])) {
            return rawurldecode($query['url']);
        }
        if (!empty($query['path']) && is_string($query['path'])) {
            return rawurldecode($query['path']);
        }

        return null;
    }

    /**
     * Validate raster image bytes (magic header, MIME, size bounds, dimensions, GD decode).
     *
     * @return array{mime_type: string, extension: string, width: int, height: int, size_bytes: int, checksum_sha256: string}
     */
    public function validateImageBinary(string $bytes, bool $requirePng = false, ?int $maxBytes = null): array
    {
        $limit = $maxBytes ?? (int) min(
            self::DEFAULT_MAX_BYTES,
            max(1, (int) config('services.freepik.max_download_mb', 50)) * 1024 * 1024
        );

        $size = strlen($bytes);
        if ($size <= 0 || $size > $limit) {
            throw new RuntimeException('The image payload is empty or exceeds the maximum permitted size.', 422);
        }

        if ($requirePng && !str_starts_with($bytes, "\x89PNG\r\n\x1a\n")) {
            throw new RuntimeException('Invalid PNG returned by the image provider.', 502);
        }

        $info = @getimagesizefromstring($bytes);
        if (!is_array($info) || empty($info[0]) || empty($info[1])) {
            throw new RuntimeException('Invalid or corrupted image data received.', 422);
        }

        $width = (int) $info[0];
        $height = (int) $info[1];
        $type = (int) ($info[2] ?? 0);

        if ($width <= 0 || $height <= 0 || ($width * $height) > self::MAX_PIXEL_COUNT) {
            throw new RuntimeException('Image dimensions are invalid or exceed safe pixel limits.', 422);
        }

        if ($requirePng && $type !== IMAGETYPE_PNG) {
            throw new RuntimeException('Invalid PNG returned by the image provider.', 502);
        }

        $typeMap = [
            IMAGETYPE_PNG => ['mime' => 'image/png', 'ext' => 'png'],
            IMAGETYPE_JPEG => ['mime' => 'image/jpeg', 'ext' => 'jpg'],
            IMAGETYPE_WEBP => ['mime' => 'image/webp', 'ext' => 'webp'],
            IMAGETYPE_GIF => ['mime' => 'image/gif', 'ext' => 'gif'],
        ];

        if (!isset($typeMap[$type])) {
            throw new RuntimeException('Unsupported raster image type.', 422);
        }

        // Full raster decode sanity check via GD when available.
        if (function_exists('imagecreatefromstring')) {
            $gd = @imagecreatefromstring($bytes);
            if ($gd === false) {
                throw new RuntimeException('Image stream failed integrity decoding.', 422);
            }
            @imagedestroy($gd);
        }

        return [
            'mime_type' => $typeMap[$type]['mime'],
            'extension' => $typeMap[$type]['ext'],
            'width' => $width,
            'height' => $height,
            'size_bytes' => $size,
            'checksum_sha256' => hash('sha256', $bytes),
        ];
    }

    /**
     * Store validated image bytes with bounded retries, idempotency, and post-write verification.
     *
     * @param array<string, mixed> $context
     * @return array{disk: string, key: string, storage_object: StorageObject, mime_type: string, extension: string, width: int, height: int, size_bytes: int, checksum_sha256: string, reused: bool}
     */
    public function storeVerifiedImage(
        string $bytes,
        string $key,
        string $category = ObjectStorageService::CATEGORY_DESIGNER_ASSET,
        bool $requirePng = false,
        ?string $diskOverride = null,
        array $context = []
    ): array {
        $meta = $this->validateImageBinary($bytes, $requirePng);
        $disk = $diskOverride ?: $this->objectStorage->diskForCategory($category);
        $normalizedKey = $this->objectStorage->normalizeObjectKey($key);

        // Idempotent reuse if exact key & exact checksum already verified on target disk
        $existing = StorageObject::query()
            ->where('disk', $disk)
            ->where('object_key', $normalizedKey)
            ->where('status', StorageObject::STATUS_STORED)
            ->first();

        if ($existing
            && $existing->checksum_sha256 === $meta['checksum_sha256']
            && $this->verifyStoredObjectOnDisk($disk, $normalizedKey, $meta['size_bytes'])) {
            return array_merge($meta, [
                'disk' => $disk,
                'key' => $normalizedKey,
                'storage_object' => $existing,
                'reused' => true,
            ]);
        }

        $maxAttempts = 3;
        $lastError = null;
        $enrichedMetadata = array_merge($context['metadata'] ?? [], [
            'width' => $meta['width'],
            'height' => $meta['height'],
            'checksum_sha256' => $meta['checksum_sha256'],
        ]);

        for ($attempt = 1; $attempt <= $maxAttempts; $attempt++) {
            try {
                $storageObject = $this->objectStorage->putContents(
                    contents: $bytes,
                    category: $category,
                    key: $normalizedKey,
                    mimeType: $meta['mime_type'],
                    originalName: basename($normalizedKey),
                    context: array_merge($context, [
                        'disk' => $disk,
                        'metadata' => $enrichedMetadata,
                    ])
                );

                if (!$this->verifyStoredObjectOnDisk($disk, $normalizedKey, $meta['size_bytes'])) {
                    throw new RuntimeException("Post-write storage verification failed for [{$disk}:{$normalizedKey}].");
                }

                return array_merge($meta, [
                    'disk' => $disk,
                    'key' => $normalizedKey,
                    'storage_object' => $storageObject,
                    'reused' => false,
                ]);
            } catch (Throwable $e) {
                $lastError = $e;
                Log::warning('Template image persistence attempt failed.', [
                    'attempt' => $attempt,
                    'disk' => $disk,
                    'key' => $normalizedKey,
                    'error' => $e->getMessage(),
                ]);
                if ($attempt < $maxAttempts) {
                    usleep($attempt * 150_000);
                }
            }
        }

        throw new RuntimeException(
            'Failed to store image reliably in object storage: ' . ($lastError?->getMessage() ?? 'unknown error'),
            500,
            $lastError
        );
    }

    public function verifyStoredObjectOnDisk(string $disk, string $key, ?int $expectedSize = null): bool
    {
        try {
            $storage = Storage::disk($disk);
            if (!$storage->exists($key)) {
                return false;
            }
            if ($expectedSize !== null && $storage->size($key) !== $expectedSize) {
                return false;
            }

            return true;
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * Resolve authorized/usable image URLs for template read responses without mutating DB JSON.
     * Private objects get short-lived authorized signed URLs ONLY in the transient API response.
     *
     * @param array<string, mixed>|null $canvasJson
     * @return array<string, mixed>|null
     */
    public function resolveCanvasForResponse(?array $canvasJson, bool $authorizePrivate = false, int $ttlMinutes = 15): ?array
    {
        if ($canvasJson === null) {
            return null;
        }

        return $this->walkResolveCanvas($canvasJson, $authorizePrivate, $ttlMinutes);
    }

    /**
     * @param array<mixed> $node
     * @return array<mixed>
     */
    private function walkResolveCanvas(array $node, bool $authorizePrivate, int $ttlMinutes): array
    {
        $nodeDisk = is_string($node['storage_disk'] ?? null) ? trim((string) $node['storage_disk']) : null;
        $nodeKey = is_string($node['storage_key'] ?? ($node['object_key'] ?? null))
            ? trim((string) ($node['storage_key'] ?? $node['object_key']))
            : null;

        // If node specifies a storage key without a URL, populate the resolved src for the editor.
        if ($nodeKey !== null && $nodeKey !== '' && (!isset($node['src']) || !is_string($node['src']) || trim($node['src']) === '')) {
            $resolvedUrl = $this->resolveUrlForObject($nodeDisk, $nodeKey, $authorizePrivate, $ttlMinutes);
            if ($resolvedUrl !== null) {
                $node['src'] = $resolvedUrl;
            }
        }

        foreach ($node as $key => $value) {
            if (is_string($value) && in_array((string) $key, self::IMAGE_KEYS, true)) {
                $extracted = $this->extractStorageKeyFromReference($value);
                if ($extracted !== null) {
                    $disk = $this->objectStorage->resolveReadableDisk($nodeDisk, $extracted['key'], !$this->isPrivateKey($extracted['key']));
                    // Canvas uploads are private by default on both local and
                    // R2 storage. Return a short-lived URL only to an
                    // authenticated template editor; keep the durable key in
                    // the database JSON.
                    if ($this->isPrivateKey($extracted['key']) && $authorizePrivate) {
                        $signed = $this->resolveUrlForObject($disk, $extracted['key'], true, $ttlMinutes);
                        if ($signed !== null) {
                            $node[$key] = $signed;
                        }
                    }
                }
                continue;
            }

            if (is_array($value)) {
                $node[$key] = $this->walkResolveCanvas($value, $authorizePrivate, $ttlMinutes);
            }
        }

        return $node;
    }

    public function resolveUrlForObject(?string $preferredDisk, string $key, bool $authorizePrivate = false, int $ttlMinutes = 15): ?string
    {
        $disk = $this->objectStorage->resolveReadableDisk($preferredDisk, $key, !$this->isPrivateKey($key));
        if ($disk === null) {
            return null;
        }

        if ($this->isPrivateKey($key)) {
            if (!$authorizePrivate) {
                return null;
            }
            return $this->objectStorage->presignedDownloadUrl($disk, $key, basename($key), $ttlMinutes, true);
        }

        if (str_starts_with(strtolower($key), 'designer/removed-backgrounds/')) {
            return route('designer.removed-backgrounds.show', ['filename' => basename($key)]);
        }

        return $this->objectStorage->publicUrl($disk, $key);
    }

    public function isPrivateKey(string $key): bool
    {
        $lower = strtolower(ltrim($key, '/'));
        foreach (self::PRIVATE_PATH_PREFIXES as $prefix) {
            if (str_starts_with($lower, $prefix)) {
                return true;
            }
        }
        return str_starts_with($lower, 'designer/canvas-images/')
            || str_starts_with($lower, 'designer/psd-assets/')
            || str_starts_with($lower, 'designer/processed/')
            || str_starts_with($lower, 'images/');
    }

    /**
     * Collect normalized durable image references across a template (front, back, artwork_config, pages).
     *
     * @return array<int, array<string, mixed>>
     */
    public function collectTemplateImageInventory(DesignTemplate $template): array
    {
        $entries = [];
        $sections = [
            'canvas_json' => $template->canvas_json,
            'back_canvas_json' => $template->back_canvas_json,
            'artwork_config' => $template->artwork_config,
        ];

        $pages = $template->relationLoaded('pages')
            ? $template->pages
            : $template->pages()->get();
        foreach ($pages as $index => $page) {
            $pageCanvas = $page->canvas_json;
            if (is_string($pageCanvas)) {
                $decoded = json_decode($pageCanvas, true);
                $pageCanvas = is_array($decoded) ? $decoded : null;
            }
            $sections["pages.{$index}.canvas_json"] = is_array($pageCanvas) ? $pageCanvas : null;
        }

        foreach ($sections as $section => $data) {
            if (!is_array($data)) {
                continue;
            }
            foreach ($this->extractImageReferences($data, $section) as $ref) {
                $entries[] = $ref;
            }
        }

        return $entries;
    }

    /**
     * Replace a specific broken/missing image URL or node inside a template's JSON fields
     * while preserving every Fabric.js property (transform, scale, crop, clip, filters, layers, text, background, etc.).
     *
     * @return array{replaced_count: int, updated_fields: array<int, string>}
     */
    public function repairTemplateImageReference(
        DesignTemplate $template,
        string $targetSource,
        string $replacementUrl,
        ?string $replacementDisk = null,
        ?string $replacementKey = null
    ): array {
        $replacedCount = 0;
        $updatedFields = [];

        $mutator = function (array $node) use (&$mutator, &$replacedCount, $targetSource, $replacementUrl, $replacementDisk, $replacementKey): array {
            $nodeMatched = false;
            foreach (self::IMAGE_KEYS as $k) {
                if (isset($node[$k]) && is_string($node[$k]) && trim($node[$k]) === $targetSource) {
                    $node[$k] = $replacementUrl;
                    $nodeMatched = true;
                    $replacedCount++;
                }
            }

            if ($nodeMatched && ($replacementDisk !== null || $replacementKey !== null)) {
                if ($replacementDisk !== null) {
                    $node['storage_disk'] = $replacementDisk;
                }
                if ($replacementKey !== null) {
                    $node['storage_key'] = $replacementKey;
                }
            }

            foreach ($node as $key => $value) {
                if (is_array($value)) {
                    $node[$key] = $mutator($value);
                }
            }

            return $node;
        };

        DB::transaction(function () use ($template, $mutator, &$replacedCount, &$updatedFields): void {
            if (is_array($template->canvas_json)) {
                $before = $replacedCount;
                $updated = $mutator($template->canvas_json);
                if ($replacedCount > $before) {
                    $template->canvas_json = $updated;
                    $updatedFields[] = 'canvas_json';
                }
            }

            if (is_array($template->back_canvas_json)) {
                $before = $replacedCount;
                $updated = $mutator($template->back_canvas_json);
                if ($replacedCount > $before) {
                    $template->back_canvas_json = $updated;
                    $updatedFields[] = 'back_canvas_json';
                }
            }

            if (is_array($template->artwork_config)) {
                $before = $replacedCount;
                $updated = $mutator($template->artwork_config);
                if ($replacedCount > $before) {
                    $template->artwork_config = $updated;
                    $updatedFields[] = 'artwork_config';
                }
            }

            if ($replacedCount > 0) {
                $template->save();
            }

            $pages = $template->pages()->get();
            foreach ($pages as $page) {
                $pageCanvas = $page->canvas_json;
                if (is_string($pageCanvas)) {
                    $decoded = json_decode($pageCanvas, true);
                    $pageCanvas = is_array($decoded) ? $decoded : null;
                }
                if (is_array($pageCanvas)) {
                    $before = $replacedCount;
                    $updatedPage = $mutator($pageCanvas);
                    if ($replacedCount > $before) {
                        $page->canvas_json = $updatedPage;
                        $page->save();
                        $updatedFields[] = "pages.{$page->id}";
                    }
                }
            }
        });

        return [
            'replaced_count' => $replacedCount,
            'updated_fields' => $updatedFields,
        ];
    }

    /**
     * Store a verified replacement file for admin template repair.
     *
     * @return array{url: string, disk: string, key: string, storage_object: StorageObject}
     */
    public function storeRepairReplacementFile(UploadedFile $file, ?string $visibility = 'public'): array
    {
        $bytes = file_get_contents($file->getRealPath());
        if ($bytes === false || $bytes === '') {
            throw new RuntimeException('Could not read uploaded replacement image.', 422);
        }

        $category = $visibility === 'private'
            ? ObjectStorageService::CATEGORY_CANVAS_IMAGE
            : ObjectStorageService::CATEGORY_DESIGNER_ASSET;

        $ext = strtolower($file->getClientOriginalExtension() ?: 'png');
        $prefix = $visibility === 'private' ? 'designer/canvas-images' : 'designer/recovered-assets';
        $key = $prefix . '/' . Str::uuid() . '.' . $ext;

        $stored = $this->storeVerifiedImage(
            bytes: $bytes,
            key: $key,
            category: $category,
            requirePng: false,
            diskOverride: $visibility === 'private' ? $this->objectStorage->privateDisk() : $this->objectStorage->publicDisk(),
            context: [
                'metadata' => [
                    'processing_type' => 'admin_template_repair',
                    'original_filename' => $file->getClientOriginalName(),
                ],
            ]
        );

        $url = $visibility === 'private'
            ? '/api/v1/storage/' . $stored['key']
            : ($stored['storage_object']->public_url ?: $this->objectStorage->publicUrl($stored['disk'], $stored['key']));

        return [
            'url' => $url,
            'disk' => $stored['disk'],
            'key' => $stored['key'],
            'storage_object' => $stored['storage_object'],
        ];
    }

    /**
     * Inspect a template read-only for the production audit & recovery commands.
     *
     * @return array<string, mixed>
     */
    public function auditTemplateReadOnly(DesignTemplate $template, ?string $snapshotDir = null): array
    {
        $refs = $this->collectTemplateImageInventory($template);
        $validR2 = 0;
        $legacyMagnificUrls = 0;
        $recoverable = 0;
        $missing = 0;
        $diskMismatches = [];
        $validationErrors = [];
        $items = [];

        foreach ($refs as $ref) {
            $value = (string) $ref['value'];
            $decoded = rawurldecode($value);
            $magnificId = $this->extractMagnificId($decoded) ?? $this->extractMagnificId($value);

            if ($magnificId !== null || $this->isTemporaryProviderUrl($decoded)) {
                $legacyMagnificUrls++;
                $canRecover = $this->findVerifiedMagnificBackupSource($magnificId, $snapshotDir) !== null;
                if ($canRecover) {
                    $recoverable++;
                } else {
                    $missing++;
                }
                $items[] = array_merge($ref, [
                    'status' => $canRecover ? 'legacy_magnific_recoverable' : 'legacy_magnific_missing',
                    'magnific_id' => $magnificId,
                ]);
                continue;
            }

            if (preg_match('~^(?:data:image/|blob:)~i', $value)) {
                $validationErrors[] = "{$ref['section']}: embedded data/blob image at {$ref['json_path']}";
                $items[] = array_merge($ref, ['status' => 'validation_error_embedded']);
                continue;
            }

            if ($this->isSignedOrExpiringUrl($value)) {
                $validationErrors[] = "{$ref['section']}: expiring signed URL persisted at {$ref['json_path']}";
                $items[] = array_merge($ref, ['status' => 'validation_error_signed_url']);
                continue;
            }

            $extracted = $this->extractStorageKeyFromReference($value);
            if ($extracted === null) {
                if (preg_match('~^https?://~i', $value)) {
                    $validationErrors[] = "{$ref['section']}: unpersisted external URL at {$ref['json_path']}";
                    $missing++;
                    $items[] = array_merge($ref, ['status' => 'missing_external_url']);
                } else {
                    $validationErrors[] = "{$ref['section']}: invalid image reference at {$ref['json_path']}";
                    $items[] = array_merge($ref, ['status' => 'validation_error_invalid']);
                }
                continue;
            }

            $key = $extracted['key'];
            $declaredDisk = $ref['storage_disk'] ?? null;
            $preferPublic = !$this->isPrivateKey($key);
            $resolvedDisk = $this->objectStorage->resolveReadableDisk(is_string($declaredDisk) ? $declaredDisk : null, $key, $preferPublic);

            if ($resolvedDisk === null) {
                $missing++;
                $items[] = array_merge($ref, ['status' => 'missing_storage_object', 'object_key' => $key]);
                continue;
            }

            if (is_string($declaredDisk) && $declaredDisk !== '' && !$this->areEquivalentDisks($declaredDisk, $resolvedDisk)) {
                $diskMismatches[] = [
                    'section' => $ref['section'],
                    'json_path' => $ref['json_path'],
                    'object_key' => $key,
                    'declared_disk' => $declaredDisk,
                    'actual_disk' => $resolvedDisk,
                ];
            }

            if ($this->objectStorage->isR2Disk($resolvedDisk) || $resolvedDisk === 'public' || $resolvedDisk === 'local') {
                $validR2++;
            }

            $items[] = array_merge($ref, [
                'status' => 'valid',
                'object_key' => $key,
                'resolved_disk' => $resolvedDisk,
            ]);
        }

        // Check template's top-level storage_disk mismatch with thumbnail_url
        if (!empty($template->thumbnail_url)) {
            $thumbRef = $this->extractStorageKeyFromReference((string) $template->thumbnail_url);
            if ($thumbRef !== null && !empty($template->storage_disk)) {
                $thumbDisk = $this->objectStorage->resolveReadableDisk($template->storage_disk, $thumbRef['key'], true);
                if ($thumbDisk !== null && !$this->areEquivalentDisks($template->storage_disk, $thumbDisk)) {
                    $diskMismatches[] = [
                        'section' => 'thumbnail_url',
                        'json_path' => 'thumbnail_url',
                        'object_key' => $thumbRef['key'],
                        'declared_disk' => $template->storage_disk,
                        'actual_disk' => $thumbDisk,
                    ];
                }
            }
        }

        return [
            'template_id' => $template->id,
            'name' => $template->name,
            'is_active' => (bool) $template->is_active,
            'image_count' => count($refs),
            'valid_r2_references' => $validR2,
            'legacy_magnific_urls' => $legacyMagnificUrls,
            'recoverable_images' => $recoverable,
            'missing_images' => $missing,
            'disk_mismatches' => $diskMismatches,
            'validation_errors' => $validationErrors,
            'affected' => ($legacyMagnificUrls > 0 || $missing > 0 || !empty($diskMismatches) || !empty($validationErrors)),
            'items' => $items,
        ];
    }

    /**
     * Find a verified non-paid backup PNG for a legacy Magnific UUID (read-only check).
     * Never hits external paid APIs.
     *
     * @return array{source_type: string, disk?: string, key?: string, path?: string}|null
     */
    public function findVerifiedMagnificBackupSource(?string $magnificId, ?string $snapshotDir = null): ?array
    {
        if (!$magnificId) {
            return null;
        }

        $key = "designer/removed-backgrounds/magnific-{$magnificId}.png";

        // 1. Check existing R2 / local storage first (including r2_private backups)
        foreach ([ObjectStorageService::DISK_R2_PUBLIC, ObjectStorageService::DISK_R2_PRIVATE, 'public', 'local'] as $disk) {
            try {
                if (Storage::disk($disk)->exists($key)) {
                    return ['source_type' => 'storage', 'disk' => $disk, 'key' => $key];
                }
            } catch (Throwable) {
                // Skip unconfigured disks safely in read-only audit
            }
        }

        // 2. Check repository verified Magnific backup assets directory
        $resourceCopy = resource_path("template-assets/magnific/{$magnificId}.png");
        if (is_file($resourceCopy) && is_readable($resourceCopy) && filesize($resourceCopy) > 0) {
            return ['source_type' => 'local_file', 'path' => $resourceCopy];
        }

        // 3. Check optional snapshot directory backup (read-only)
        if ($snapshotDir && is_dir($snapshotDir)) {
            foreach (["{$magnificId}.png", "magnific-{$magnificId}.png"] as $candidate) {
                $full = rtrim($snapshotDir, '/\\') . DIRECTORY_SEPARATOR . $candidate;
                if (is_file($full) && is_readable($full) && filesize($full) > 0) {
                    return ['source_type' => 'local_file', 'path' => $full];
                }
            }
        }

        return null;
    }

    private function findTrackedStorageObject(string $objectKey, ?string $disk = null): ?StorageObject
    {
        $query = StorageObject::withTrashed()->where('key_hash', hash('sha256', ltrim($objectKey, '/')));
        if ($disk) {
            $query->where('disk', $disk);
        }
        return $query->latest()->first();
    }

    private function isStorageDiskMismatch(string $declaredDisk, string $actualDisk): bool
    {
        return $declaredDisk !== $actualDisk;
    }

    private function areEquivalentDisks(string $a, string $b): bool
    {
        if ($a === $b) {
            return true;
        }
        $publicPair = [ObjectStorageService::DISK_R2_PUBLIC, 'public'];
        $privatePair = [ObjectStorageService::DISK_R2_PRIVATE, 'local'];
        if (in_array($a, $publicPair, true) && in_array($b, $publicPair, true)) {
            return true;
        }
        if (in_array($a, $privatePair, true) && in_array($b, $privatePair, true)) {
            return true;
        }
        return false;
    }
}
