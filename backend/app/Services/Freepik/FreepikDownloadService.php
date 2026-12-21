<?php

namespace App\Services\Freepik;

use App\Models\StorageObject;
use App\Services\Designer\TemplateImageService;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use RuntimeException;
use Throwable;

class FreepikDownloadService
{
    public function __construct(
        protected FreepikClient $client,
        protected FreepikResourceService $resourceService
    ) {
    }

    /**
     * Download a Freepik asset into permanent application storage.
     *
     * Fabric.js must receive the stored URL, not a temporary Freepik URL.
     */
    public function useAsset(string $id, ?string $requestedFormat = null): array
    {
        $details = $this->resourceService->getDetails($id);
        $format = $this->resolveRequestedFormat($requestedFormat, $details);
        $isPsd = $format === 'psd';
        $downloadEndpoint = $isPsd
            ? "/resources/{$id}/download/psd"
            : "/resources/{$id}/download";

        $response = null;

        try {
            $response = $this->client
                ->client()
                ->get($downloadEndpoint);
        } catch (Throwable $exception) {
            Log::error('Freepik download request failed.', [
                'resource_id' => $id,
                'format' => $format,
                'error' => $exception->getMessage(),
            ]);

            throw new RuntimeException(
                'Could not connect to the Freepik download API.',
                502,
                $exception
            );
        }

        if (!$response->successful()) {
            Log::warning('Freepik download request was unsuccessful.', [
                'resource_id' => $id,
                'format' => $format,
                'status' => $response->status(),
                'body' => Str::limit($response->body(), 1000),
            ]);

            throw new RuntimeException(
                $this->getFreepikDownloadErrorMessage($response, $isPsd),
                $this->normaliseHttpStatus($response->status())
            );
        }

        $remoteUrl = $this->extractDownloadUrl($response);

        // Some download endpoints return the file directly instead of JSON.
        if ($remoteUrl === null && !$this->isJsonResponse($response)) {
            $storedAsset = $isPsd
                ? $this->storePsdBytes(
                    $response->body(),
                    "designer/freepik/{$id}"
                )
                : $this->storeRasterBytes(
                    $response->body(),
                    (string) ($response->header('Content-Type') ?? ''),
                    "designer/freepik/{$id}",
                    [
                        'source_provider' => 'freepik',
                        'source_provider_asset_id' => (string) $id,
                        'source_asset_name' => $details['title'] ?? $details['name'] ?? null,
                    ]
                );
        } elseif ($remoteUrl !== null) {
            $storedAsset = $isPsd
                ? $this->storeRemotePsd(
                    $remoteUrl,
                    "designer/freepik/{$id}"
                )
                : $this->storeRemoteImage(
                    $remoteUrl,
                    "designer/freepik/{$id}",
                    metadata: [
                        'source_provider' => 'freepik',
                        'source_provider_asset_id' => (string) $id,
                        'source_asset_name' => $details['title'] ?? $details['name'] ?? null,
                        'source_url' => $this->sanitizedSourceUrl($remoteUrl),
                    ]
                );
        } elseif ($isPsd) {
            // Never silently replace a requested layered PSD with a preview.
            throw new RuntimeException(
                'Freepik did not return an original PSD download URL. Check that your API account can download PSD resources.',
                422
            );
        } else {
            $previewUrl = $this->getRasterPreviewUrl($details);

            if ($previewUrl === null) {
                throw new RuntimeException(
                    'Could not retrieve a renderable Freepik image URL.',
                    404
                );
            }

            $storedAsset = $this->storeRemoteImage(
                $previewUrl,
                "designer/freepik/{$id}",
                metadata: [
                    'source_provider' => 'freepik',
                    'source_provider_asset_id' => (string) $id,
                    'source_asset_name' => $details['title'] ?? $details['name'] ?? null,
                    'source_url' => $this->sanitizedSourceUrl($previewUrl),
                ]
            );
        }

        return [
            'id' => (string) $id,
            'url' => $storedAsset['url'],
            'file_url' => $storedAsset['url'],
            'original_url' => $storedAsset['url'],
            'file_path' => $storedAsset['path'],
            'mime_type' => $storedAsset['mime_type'],
            'file_format' => $isPsd ? 'psd' : $storedAsset['extension'],
            'title' => $details['title']
                ?? $details['name']
                ?? 'Freepik Asset',
            'type' => $isPsd
                ? 'psd'
                : ($details['content_type']
                    ?? $details['type']
                    ?? 'photo'),
            'provider' => 'freepik',
            'provider_asset_id' => (string) $id,
        ];
    }

    /**
     * Remove an image background using Magnific and permanently save the
     * short-lived result returned by Magnific with deduplication and integrity checks.
     */
    public function removeBackground(
        string $imageUrl,
        string $visibility = StorageObject::VISIBILITY_PUBLIC,
        bool $forceRefresh = false,
        ?int $userId = null
    ): array {
        $apiKey = (string) config('services.magnific.api_key');
        $apiUrl = rtrim(
            (string) config(
                'services.magnific.api_url',
                'https://api.magnific.com/v1'
            ),
            '/'
        );

        if ($apiKey === '') {
            throw new RuntimeException(
                'Magnific API key is not configured.',
                500
            );
        }

        $this->ensurePublicHttpUrl($imageUrl);

        $objectStorage = app(ObjectStorageService::class);
        $templateImages = app(TemplateImageService::class);
        $isPrivate = $visibility === StorageObject::VISIBILITY_PRIVATE;
        if ($isPrivate && (!$userId || $userId < 1)) {
            throw new RuntimeException(
                'Authentication is required to store a private image.',
                401
            );
        }

        $targetDisk = $isPrivate ? $objectStorage->privateDisk() : $objectStorage->publicDisk();
        $targetCategory = $isPrivate
            ? ObjectStorageService::CATEGORY_CANVAS_IMAGE
            : ObjectStorageService::CATEGORY_DESIGNER_ASSET;
        $inputUrlHash = hash('sha256', $imageUrl);

        if (!$forceRefresh && ($cached = $this->findVerifiedRemovedBackground($inputUrlHash, $targetDisk, $templateImages, $imageUrl, $userId))) {
            return $cached;
        }

        $execute = function () use ($imageUrl, $apiKey, $apiUrl, $isPrivate, $targetDisk, $targetCategory, $inputUrlHash, $forceRefresh, $userId, $templateImages): array {
            if (!$forceRefresh && ($cached = $this->findVerifiedRemovedBackground($inputUrlHash, $targetDisk, $templateImages, $imageUrl, $userId))) {
                return $cached;
            }

            try {
                $http = Http::acceptJson()
                    ->asForm()
                    ->withHeaders([
                        'x-magnific-api-key' => $apiKey,
                    ])
                    ->connectTimeout(20)
                    ->timeout(120)
                    ->retry(2, 500);

                if (app()->environment('local')) {
                    $http = $http->withoutVerifying();
                }

                $response = $http->post(
                    $apiUrl . '/ai/beta/remove-background',
                    ['image_url' => $imageUrl]
                );
            } catch (Throwable $exception) {
                Log::error('Magnific remove-background connection failed.', [
                    'error' => $exception->getMessage(),
                ]);

                throw new RuntimeException(
                    'Could not connect to the Magnific API.',
                    502,
                    $exception
                );
            }

            if ($response->failed()) {
                Log::error('Magnific remove-background request failed.', [
                    'status' => $response->status(),
                ]);

                throw new RuntimeException(
                    $this->getApiErrorMessage($response),
                    $this->normaliseHttpStatus($response->status())
                );
            }

            $payload = $response->json();

            if (!is_array($payload)) {
                throw new RuntimeException(
                    'Magnific returned an invalid JSON response.',
                    502
                );
            }

            // Support both top-level and { data: {...} } response formats.
            $data = isset($payload['data']) && is_array($payload['data'])
                ? $payload['data']
                : $payload;

            $temporaryUrl = $data['high_resolution']
                ?? $data['url']
                ?? $data['preview']
                ?? null;

            if (!is_string($temporaryUrl) || $temporaryUrl === '') {
                Log::error('Magnific response has no result URL.');

                throw new RuntimeException(
                    'Magnific did not return a processed image URL.',
                    502
                );
            }

            $magnificId = $this->magnificImageId($temporaryUrl);
            $directory = $isPrivate ? 'designer/private-removed-backgrounds' : 'designer/removed-backgrounds';

            // Magnific result URLs expire quickly, so validate and persist immediately to R2.
            $storedImage = $this->storeRemoteImage(
                remoteUrl: $temporaryUrl,
                directory: $directory,
                forcedExtension: 'png',
                diskName: $targetDisk,
                metadata: [
                    'source_provider' => 'magnific',
                    'source_provider_asset_id' => $magnificId,
                    'source_url' => $this->sanitizedSourceUrl($temporaryUrl),
                    'input_url_hash' => $inputUrlHash,
                    'processing_type' => 'remove_background',
                ],
                category: $targetCategory,
                userId: $userId,
                deterministicFilename: $magnificId
                    ? ($isPrivate
                        ? "magnific-{$magnificId}-user-{$userId}.png"
                        : "magnific-{$magnificId}.png")
                    : null
            );

            return [
                'url' => $storedImage['url'],
                'file_url' => $storedImage['url'],
                'file_path' => $storedImage['path'],
                'object_key' => $storedImage['path'],
                'disk' => $storedImage['disk'],
                'storage_disk' => $storedImage['disk'],
                'storage_object_id' => $storedImage['storage_object_id'] ?? null,
                'mime_type' => $storedImage['mime_type'],
                'width' => $storedImage['width'] ?? null,
                'height' => $storedImage['height'] ?? null,
                'size_bytes' => $storedImage['size_bytes'] ?? null,
                'checksum_sha256' => $storedImage['checksum_sha256'] ?? null,
                'reused' => $storedImage['reused'] ?? false,
                'original' => $data['original'] ?? $imageUrl,
            ];
        };

        try {
            return Cache::lock("magnific:remove-bg:{$targetDisk}:{$inputUrlHash}", 30)
                ->block(15, $execute);
        } catch (Throwable $e) {
            if ($e instanceof RuntimeException && ($e->getCode() >= 400 || str_contains($e->getMessage(), 'Magnific') || str_contains($e->getMessage(), 'PNG') || str_contains($e->getMessage(), 'storage'))) {
                throw $e;
            }

            return $execute();
        }
    }

    private function findVerifiedRemovedBackground(
        string $inputUrlHash,
        string $targetDisk,
        TemplateImageService $templateImages,
        string $originalImageUrl,
        ?int $userId
    ): ?array {
        $query = StorageObject::query()
            ->where('disk', $targetDisk)
            ->where('status', StorageObject::STATUS_STORED)
            ->where('metadata->processing_type', 'remove_background')
            ->where('metadata->input_url_hash', $inputUrlHash);

        // Private results can be reused only by their owner. Public results are
        // intentionally shared because their visibility is public by design.
        if ($targetDisk === ObjectStorageService::DISK_R2_PRIVATE) {
            $query->where('user_id', $userId);
        }

        $existing = $query->latest('uploaded_at')->first();

        if (!$existing || !$templateImages->verifyStoredObjectOnDisk($existing->disk, $existing->object_key, $existing->size_bytes)) {
            return null;
        }

        $url = str_starts_with(strtolower($existing->object_key), 'designer/removed-backgrounds/')
            ? route('designer.removed-backgrounds.show', ['filename' => basename($existing->object_key)])
            : ($existing->visibility === StorageObject::VISIBILITY_PRIVATE
                ? app(ObjectStorageService::class)->presignedDownloadUrl($existing->disk, $existing->object_key, basename($existing->object_key), 15, true)
                : ($existing->public_url ?: app(ObjectStorageService::class)->publicUrl($existing->disk, $existing->object_key)));

        return [
            'url' => $url,
            'file_url' => $url,
            'file_path' => $existing->object_key,
            'object_key' => $existing->object_key,
            'disk' => $existing->disk,
            'storage_disk' => $existing->disk,
            'storage_object_id' => $existing->id,
            'mime_type' => $existing->mime_type ?: 'image/png',
            'width' => $existing->metadata['width'] ?? null,
            'height' => $existing->metadata['height'] ?? null,
            'size_bytes' => $existing->size_bytes,
            'checksum_sha256' => $existing->checksum_sha256,
            'reused' => true,
            'original' => $originalImageUrl,
        ];
    }

    /**
     * Download a remote raster image and save it reliably to durable object storage.
     */
    private function storeRemoteImage(
        string $remoteUrl,
        string $directory,
        ?string $forcedExtension = null,
        ?string $diskName = null,
        array $metadata = [],
        string $category = ObjectStorageService::CATEGORY_DESIGNER_ASSET,
        ?int $userId = null,
        ?string $deterministicFilename = null
    ): array {
        $this->ensurePublicHttpUrl($remoteUrl);

        try {
            $http = Http::accept('image/*')
                ->connectTimeout(20)
                ->timeout(120)
                ->retry(2, 500);

            if (app()->environment('local')) {
                $http = $http->withoutVerifying();
            }

            $response = $http->get($remoteUrl);
        } catch (Throwable $exception) {
            throw new RuntimeException(
                'Could not download the remote image.',
                502,
                $exception
            );
        }

        if ($response->failed()) {
            throw new RuntimeException(
                'The remote image download failed with status '
                    . $response->status()
                    . '.',
                502
            );
        }

        $body = $response->body();
        $templateImages = app(TemplateImageService::class);
        $validatedMeta = $templateImages->validateImageBinary(
            $body,
            $forcedExtension === 'png',
            $this->maximumAssetBytes()
        );

        $extension = $forcedExtension ?? $validatedMeta['extension'];
        $filename = $deterministicFilename ?: (Str::uuid() . '.' . $extension);
        $path = trim($directory, '/') . '/' . $filename;
        $objectStorage = app(ObjectStorageService::class);
        $disk = $diskName !== null && trim($diskName) !== ''
            ? trim($diskName)
            : $objectStorage->publicDisk();

        $stored = $templateImages->storeVerifiedImage(
            bytes: $body,
            key: $path,
            category: $category,
            requirePng: $forcedExtension === 'png',
            diskOverride: $disk,
            context: [
                'user_id' => $userId,
                'metadata' => $metadata,
            ]
        );

        $storageObject = $stored['storage_object'];
        $resolvedUrl = match (true) {
            $directory === 'designer/removed-backgrounds' => route('designer.removed-backgrounds.show', ['filename' => basename($stored['key'])]),
            $category === ObjectStorageService::CATEGORY_CANVAS_IMAGE && $stored['disk'] === ObjectStorageService::DISK_R2_PRIVATE
                => $objectStorage->presignedDownloadUrl($stored['disk'], $stored['key'], basename($stored['key']), 15, true),
            default => $storageObject->public_url ?: $objectStorage->publicUrl($stored['disk'], $stored['key']),
        };

        return [
            'path' => $stored['key'],
            'url' => $resolvedUrl,
            'disk' => $stored['disk'],
            'storage_object_id' => $storageObject->id,
            'mime_type' => $stored['mime_type'],
            'extension' => $extension,
            'width' => $stored['width'],
            'height' => $stored['height'],
            'size_bytes' => $stored['size_bytes'],
            'checksum_sha256' => $stored['checksum_sha256'],
            'reused' => $stored['reused'],
        ];
    }

    /**
     * Download an original PSD. Freepik may return either a raw PSD or a ZIP
     * containing the PSD, so both formats are handled without exposing the
     * provider API key to the browser.
     */
    private function storeRemotePsd(string $remoteUrl, string $directory): array
    {
        $this->ensurePublicHttpUrl($remoteUrl);

        try {
            $http = Http::accept('*/*')
                ->connectTimeout(20)
                ->timeout(300)
                ->retry(2, 750);

            if (app()->environment('local')) {
                $http = $http->withoutVerifying();
            }

            $response = $http->get($remoteUrl);
        } catch (Throwable $exception) {
            throw new RuntimeException(
                'Could not download the original PSD file.',
                502,
                $exception
            );
        }

        if ($response->failed()) {
            throw new RuntimeException(
                'The original PSD download failed with status '
                    . $response->status()
                    . '.',
                502
            );
        }

        return $this->storePsdBytes($response->body(), $directory);
    }

    private function storePsdBytes(string $body, string $directory): array
    {
        if ($body === '') {
            throw new RuntimeException('The downloaded PSD is empty.', 502);
        }

        if (strlen($body) > $this->maximumAssetBytes()) {
            throw new RuntimeException(
                'The downloaded PSD exceeds the configured file-size limit.',
                422
            );
        }

        if (substr($body, 0, 4) === "PK\x03\x04") {
            $body = $this->extractPsdFromZip($body);
        }

        if (substr($body, 0, 4) !== '8BPS') {
            throw new RuntimeException(
                'Freepik returned a preview or unsupported file instead of an original PSD.',
                422
            );
        }

        $path = trim($directory, '/')
            . '/'
            . Str::uuid()
            . '.psd';
        $disk = (string) config('filesystems.default', 'public');

        if (!Storage::disk($disk)->put($path, $body)) {
            throw new RuntimeException(
                'The downloaded PSD could not be stored.',
                500
            );
        }

        return [
            'path' => $path,
            'url' => Storage::disk($disk)->url($path),
            'mime_type' => 'image/vnd.adobe.photoshop',
            'extension' => 'psd',
        ];
    }

    private function extractPsdFromZip(string $zipBytes): string
    {
        if (!class_exists(\ZipArchive::class)) {
            throw new RuntimeException(
                'PHP ZipArchive is required to extract Freepik PSD downloads.',
                500
            );
        }

        $temporaryPath = tempnam(sys_get_temp_dir(), 'freepik_psd_');

        if ($temporaryPath === false) {
            throw new RuntimeException(
                'Could not create a temporary file for PSD extraction.',
                500
            );
        }

        try {
            if (file_put_contents($temporaryPath, $zipBytes) === false) {
                throw new RuntimeException(
                    'Could not prepare the PSD archive for extraction.',
                    500
                );
            }

            $zip = new \ZipArchive();
            $opened = $zip->open($temporaryPath);

            if ($opened !== true) {
                throw new RuntimeException(
                    'The downloaded PSD archive is invalid.',
                    422
                );
            }

            try {
                for ($index = 0; $index < $zip->numFiles; $index++) {
                    $stat = $zip->statIndex($index);
                    $name = is_array($stat) ? (string) ($stat['name'] ?? '') : '';
                    $size = is_array($stat) ? (int) ($stat['size'] ?? 0) : 0;

                    if (!preg_match('/\.psd$/i', $name)) {
                        continue;
                    }

                    if ($size <= 0 || $size > $this->maximumAssetBytes()) {
                        throw new RuntimeException(
                            'The PSD inside the archive exceeds the configured file-size limit.',
                            422
                        );
                    }

                    $psdBytes = $zip->getFromIndex($index);

                    if (
                        !is_string($psdBytes)
                        || substr($psdBytes, 0, 4) !== '8BPS'
                    ) {
                        throw new RuntimeException(
                            'The archive does not contain a valid PSD file.',
                            422
                        );
                    }

                    return $psdBytes;
                }
            } finally {
                $zip->close();
            }
        } finally {
            @unlink($temporaryPath);
        }

        throw new RuntimeException(
            'The downloaded archive does not contain a PSD file.',
            422
        );
    }

    private function storeRasterBytes(
        string $body,
        string $contentType,
        string $directory,
        array $metadata = []
    ): array {
        $mimeType = strtolower(trim(explode(';', $contentType)[0]));
        $allowedMimeTypes = [
            'image/jpeg' => 'jpg',
            'image/png' => 'png',
            'image/webp' => 'webp',
            'image/gif' => 'gif',
        ];

        if (!isset($allowedMimeTypes[$mimeType])) {
            throw new RuntimeException(
                'Freepik returned an unsupported image format.',
                422
            );
        }

        if ($body === '' || strlen($body) > $this->maximumAssetBytes()) {
            throw new RuntimeException(
                'The downloaded image is empty or exceeds the configured file-size limit.',
                422
            );
        }

        $extension = $allowedMimeTypes[$mimeType];
        $path = trim($directory, '/')
            . '/'
            . Str::uuid()
            . '.'
            . $extension;
        $disk = app(ObjectStorageService::class)->publicDisk();

        $storageObject = app(ObjectStorageService::class)->putContents(
            contents: $body,
            category: ObjectStorageService::CATEGORY_DESIGNER_ASSET,
            key: $path,
            mimeType: $mimeType,
            originalName: basename($path),
            context: [
                'disk' => $disk,
                'metadata' => $metadata,
            ]
        );

        return [
            'path' => $path,
            'url' => $storageObject->public_url ?: app(ObjectStorageService::class)->publicUrl($disk, $path),
            'mime_type' => $mimeType,
            'extension' => $extension,
        ];
    }

    private function sanitizedSourceUrl(string $url): ?string
    {
        $parts = parse_url($url);
        if (empty($parts['host']) || !in_array(strtolower((string) ($parts['scheme'] ?? '')), ['http', 'https'], true)) {
            return null;
        }

        return strtolower((string) $parts['scheme']) . '://' . strtolower($parts['host'])
            . ($parts['port'] ?? null ? ':' . $parts['port'] : '')
            . ($parts['path'] ?? '/');
    }

    private function magnificImageId(string $url): ?string
    {
        return preg_match('~^https://api\.magnific\.com/v1/ai/beta/images/download/([a-f0-9-]{36})/~i', $url, $match)
            ? $match[1]
            : null;
    }

    private function resolveRequestedFormat(
        ?string $requestedFormat,
        array $details
    ): ?string {
        $candidate = strtolower(trim((string) (
            $requestedFormat
            ?? $details['content_type']
            ?? $details['type']
            ?? $details['image']['type']
            ?? ''
        )));

        return str_contains($candidate, 'psd') ? 'psd' : null;
    }

    private function extractDownloadUrl(Response $response): ?string
    {
        if (!$this->isJsonResponse($response)) {
            return null;
        }

        $candidates = [
            $response->json('data.url'),
            $response->json('data.download_url'),
            $response->json('url'),
            $response->json('download_url'),
        ];

        foreach ($candidates as $candidate) {
            if (is_string($candidate) && filter_var($candidate, FILTER_VALIDATE_URL)) {
                return $candidate;
            }
        }

        return null;
    }

    private function isJsonResponse(Response $response): bool
    {
        return str_contains(
            strtolower((string) ($response->header('Content-Type') ?? '')),
            'json'
        );
    }

    private function maximumAssetBytes(): int
    {
        $megabytes = max(
            1,
            (int) config('services.freepik.max_download_mb', 100)
        );

        return $megabytes * 1024 * 1024;
    }

    private function getFreepikDownloadErrorMessage(
        Response $response,
        bool $isPsd
    ): string {
        $message = $response->json('message')
            ?? $response->json('error.message')
            ?? $response->json('error')
            ?? null;

        if (is_string($message) && $message !== '') {
            return $message;
        }

        return $isPsd
            ? 'Freepik could not provide the original PSD. Verify your download entitlement and API plan.'
            : 'Freepik could not provide the requested asset.';
    }

    private function getRasterPreviewUrl(array $details): ?string
    {
        $url = $details['image']['source']['url']
            ?? $details['preview']['url']
            ?? $details['image']['url']
            ?? null;

        return is_string($url) && $url !== '' ? $url : null;
    }

    private function isUnsupportedArtworkUrl(string $url): bool
    {
        $path = (string) parse_url($url, PHP_URL_PATH);

        return preg_match('/\.(zip|eps|ai|rar)$/i', $path) === 1;
    }

    private function ensurePublicHttpUrl(string $url): void
    {
        if (!filter_var($url, FILTER_VALIDATE_URL)) {
            throw new RuntimeException(
                'The image URL is invalid.',
                422
            );
        }

        $scheme = strtolower((string) parse_url($url, PHP_URL_SCHEME));
        $host = strtolower((string) parse_url($url, PHP_URL_HOST));

        if (!in_array($scheme, ['http', 'https'], true)) {
            throw new RuntimeException(
                'The image must use an HTTP or HTTPS URL.',
                422
            );
        }

        if (
            $host === ''
            || $host === 'localhost'
            || $host === '127.0.0.1'
            || $host === '::1'
        ) {
            throw new RuntimeException(
                'Magnific requires a publicly accessible image URL.',
                422
            );
        }

        if (
            filter_var($host, FILTER_VALIDATE_IP)
            && !filter_var(
                $host,
                FILTER_VALIDATE_IP,
                FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE
            )
        ) {
            throw new RuntimeException(
                'Private network image URLs are not allowed.',
                422
            );
        }
    }

    private function getApiErrorMessage(Response $response): string
    {
        $message = $response->json('message')
            ?? $response->json('error.message')
            ?? $response->json('error')
            ?? null;

        return is_string($message) && $message !== ''
            ? $message
            : 'Magnific failed to remove the image background.';
    }

    private function normaliseHttpStatus(int $status): int
    {
        return $status >= 400 && $status <= 599
            ? $status
            : 502;
    }
}
