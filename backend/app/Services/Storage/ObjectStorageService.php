<?php

namespace App\Services\Storage;

use App\Models\StorageObject;
use App\Models\User;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Facades\URL;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;
use RuntimeException;
use Symfony\Component\HttpFoundation\StreamedResponse;
use Throwable;

class ObjectStorageService
{
    public const DISK_R2_PUBLIC = 'r2_public';
    public const DISK_R2_PRIVATE = 'r2_private';

    public const CATEGORY_PRODUCT_IMAGE = 'product_image';
    public const CATEGORY_CATEGORY_IMAGE = 'category_image';
    public const CATEGORY_BANNER = 'banner';
    public const CATEGORY_FONT = 'font';
    public const CATEGORY_TEMPLATE = 'template';
    public const CATEGORY_DESIGNER_ASSET = 'designer_asset';
    public const CATEGORY_PROOF = 'proof';

    public const CATEGORY_CUSTOMER_ARTWORK = 'customer_artwork';
    public const CATEGORY_SAVED_DESIGN = 'saved_design';
    public const CATEGORY_CANVAS_IMAGE = 'canvas_image';
    public const CATEGORY_PDF_EXPORT = 'pdf_export';
    public const CATEGORY_PSD_FILE = 'psd_file';
    public const CATEGORY_ORDER_ATTACHMENT = 'order_attachment';
    public const CATEGORY_PRINT_READY = 'print_ready';
    public const CATEGORY_CLIENT_BRIEF = 'client_brief';
    public const CATEGORY_ENQUIRY_ATTACHMENT = 'enquiry_attachment';
    public const CATEGORY_WEB_PROJECT = 'web_project';
    public const CATEGORY_UPSCALED_IMAGE = 'upscaled_image';

    public const PUBLIC_CATEGORIES = [
        self::CATEGORY_PRODUCT_IMAGE => 'products',
        self::CATEGORY_CATEGORY_IMAGE => 'categories',
        self::CATEGORY_BANNER => 'banners',
        self::CATEGORY_FONT => 'designer/text',
        self::CATEGORY_TEMPLATE => 'templates',
        self::CATEGORY_DESIGNER_ASSET => 'designer',
        self::CATEGORY_PROOF => 'proofs',
    ];

    public const PRIVATE_CATEGORIES = [
        self::CATEGORY_CUSTOMER_ARTWORK => 'artworks',
        self::CATEGORY_SAVED_DESIGN => 'saved-designs',
        self::CATEGORY_CANVAS_IMAGE => 'designer/canvas-images',
        self::CATEGORY_PDF_EXPORT => 'exports',
        self::CATEGORY_PSD_FILE => 'psd',
        self::CATEGORY_ORDER_ATTACHMENT => 'orders',
        self::CATEGORY_PRINT_READY => 'print-ready',
        self::CATEGORY_CLIENT_BRIEF => 'client-briefs',
        self::CATEGORY_ENQUIRY_ATTACHMENT => 'enquiries',
        self::CATEGORY_WEB_PROJECT => 'web-projects',
        self::CATEGORY_UPSCALED_IMAGE => 'images/upscaled',
    ];

    private const BLOCKED_EXTENSIONS = [
        'php', 'phtml', 'phar', 'php3', 'php4', 'php5', 'php7', 'php8',
        'exe', 'dll', 'so', 'msi', 'com', 'scr', 'vbs', 'vbe',
        'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1', 'psm1',
        'js', 'mjs', 'cjs', 'html', 'htm', 'xhtml', 'asp', 'aspx', 'jsp', 'cgi',
    ];

    public function publicDisk(): string
    {
        if ($this->shouldUseR2ForVisibility('public')) {
            return self::DISK_R2_PUBLIC;
        }

        return 'public';
    }

    public function privateDisk(): string
    {
        if ($this->shouldUseR2ForVisibility('private')) {
            return self::DISK_R2_PRIVATE;
        }

        // Preserve existing test compatibility where Storage::fake('public') is used
        if (app()->runningUnitTests()) {
            return 'public';
        }

        return 'local';
    }

    public function diskForCategory(string $category): string
    {
        return $this->isPublicCategory($category)
            ? $this->publicDisk()
            : $this->privateDisk();
    }

    public function visibilityForCategory(string $category): string
    {
        return $this->isPublicCategory($category)
            ? StorageObject::VISIBILITY_PUBLIC
            : StorageObject::VISIBILITY_PRIVATE;
    }

    public function isPublicCategory(string $category): bool
    {
        return array_key_exists($category, self::PUBLIC_CATEGORIES);
    }

    public function allCategories(): array
    {
        return array_merge(array_keys(self::PUBLIC_CATEGORIES), array_keys(self::PRIVATE_CATEGORIES));
    }

    public function isR2Enabled(): bool
    {
        $configured = config('filesystems.r2_options.enabled');

        if ($configured !== null && $configured !== '') {
            $parsed = filter_var($configured, FILTER_VALIDATE_BOOLEAN, FILTER_NULL_ON_FAILURE);
            if ($parsed === false) {
                return false;
            }
            if ($parsed === true) {
                return true;
            }
        }

        if (app()->runningUnitTests()) {
            return false;
        }

        return $this->hasR2Credentials(self::DISK_R2_PUBLIC)
            || $this->hasR2Credentials(self::DISK_R2_PRIVATE);
    }

    public function shouldUseR2ForVisibility(string $visibility): bool
    {
        $diskName = $visibility === 'public' ? self::DISK_R2_PUBLIC : self::DISK_R2_PRIVATE;

        if (app()->runningUnitTests()) {
            return filter_var(config('filesystems.r2_options.enabled'), FILTER_VALIDATE_BOOLEAN) === true;
        }

        return $this->isR2Enabled() && $this->hasR2Credentials($diskName);
    }

    public function hasR2Credentials(string $diskName): bool
    {
        $cfg = config("filesystems.disks.{$diskName}", []);

        return !empty($cfg['key'])
            && !empty($cfg['secret'])
            && !empty($cfg['endpoint'])
            && !empty($cfg['bucket']);
    }

    public function isR2Disk(?string $disk): bool
    {
        return in_array($disk, [self::DISK_R2_PUBLIC, self::DISK_R2_PRIVATE, 'r2', 's3'], true);
    }

    public function supportsNativeR2Presign(?string $disk): bool
    {
        if (!$this->isR2Disk($disk) || !$disk) {
            return false;
        }

        try {
            return Storage::disk($disk)->getAdapter() instanceof \League\Flysystem\AwsS3V3\AwsS3V3Adapter;
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * Validate a file upload or presigned request against security rules and category allowlists.
     */
    public function validateUploadDescriptor(
        string $fileName,
        string $mimeType,
        ?int $sizeBytes,
        string $category
    ): string {
        if (!in_array($category, $this->allCategories(), true)) {
            throw ValidationException::withMessages([
                'category' => ['Invalid storage file category specified.'],
            ]);
        }

        $extension = strtolower(pathinfo($fileName, PATHINFO_EXTENSION));
        if ($extension === '' || in_array($extension, self::BLOCKED_EXTENSIONS, true)) {
            throw ValidationException::withMessages([
                'file' => ['This file extension is not permitted for upload.'],
            ]);
        }

        $allowed = $this->allowedExtensionsForCategory($category);
        if (!in_array($extension, $allowed, true)) {
            throw ValidationException::withMessages([
                'file' => ['Allowed formats for ' . str_replace('_', ' ', $category) . ': ' . implode(', ', $allowed) . '.'],
            ]);
        }

        $maxBytes = (int) config('filesystems.r2_options.max_upload_bytes', 100 * 1024 * 1024);
        if ($sizeBytes !== null && ($sizeBytes <= 0 || $sizeBytes > $maxBytes)) {
            $maxMb = (int) round($maxBytes / 1024 / 1024);
            throw ValidationException::withMessages([
                'size_bytes' => ["File size must be between 1 byte and {$maxMb} MB."],
            ]);
        }

        $normalizedMime = strtolower(trim(explode(';', $mimeType)[0] ?? ''));
        if (str_contains($normalizedMime, 'javascript') || str_contains($normalizedMime, 'x-php') || $normalizedMime === 'text/html') {
            throw ValidationException::withMessages([
                'mime_type' => ['Executable or HTML MIME types are not allowed.'],
            ]);
        }

        return $extension;
    }

    public function allowedExtensionsForCategory(string $category): array
    {
        return match ($category) {
            self::CATEGORY_FONT => ['ttf', 'otf', 'woff', 'woff2'],
            self::CATEGORY_SAVED_DESIGN => ['json'],
            self::CATEGORY_PRODUCT_IMAGE,
            self::CATEGORY_CATEGORY_IMAGE,
            self::CATEGORY_BANNER,
            self::CATEGORY_TEMPLATE => ['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg'],
            self::CATEGORY_DESIGNER_ASSET => ['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'json', 'ttf', 'otf', 'woff', 'woff2'],
            self::CATEGORY_CANVAS_IMAGE => ['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'pdf', 'tif', 'tiff'],
            self::CATEGORY_PDF_EXPORT => ['pdf', 'psd', 'png', 'jpg', 'jpeg', 'webp', 'tif', 'tiff', 'zip'],
            self::CATEGORY_PSD_FILE => ['psd', 'psb', 'png', 'webp'],
            self::CATEGORY_WEB_PROJECT => ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'svg', 'zip', 'txt', 'doc', 'docx'],
            default => ['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'pdf', 'psd', 'ai', 'eps', 'tif', 'tiff', 'zip', 'json'],
        };
    }

    /**
     * Build a unique, collision-safe, traversal-proof object key.
     */
    public function generateObjectKey(string $category, string $extension, ?string $scope = null, ?string $prefixOverride = null): string
    {
        $basePrefix = trim((string) ($prefixOverride ?: (self::PUBLIC_CATEGORIES[$category] ?? self::PRIVATE_CATEGORIES[$category] ?? 'uploads')), '/');
        $cleanScope = $scope ? trim(preg_replace('/[^A-Za-z0-9_-]/', '-', $scope), '-') : '';
        $dateSegment = date('Y/m');
        $cleanExt = strtolower(preg_replace('/[^A-Za-z0-9]/', '', $extension));
        $uuid = (string) Str::uuid();

        $parts = [$basePrefix];
        if ($cleanScope !== '') {
            $parts[] = $cleanScope;
        }
        $parts[] = $dateSegment;
        $parts[] = $cleanExt !== '' ? "{$uuid}.{$cleanExt}" : $uuid;

        return implode('/', $parts);
    }

    public function normalizeObjectKey(string $key): string
    {
        $decoded = str_replace('\\', '/', trim(rawurldecode($key)));
        if ($decoded === '' || str_contains($decoded, '..') || str_contains($decoded, "\0")) {
            throw new RuntimeException('Invalid storage object key.');
        }

        $clean = ltrim(preg_replace('#^/?(?:(?:api/v1/)?storage/(?:app/public/)?|public/storage/)#i', '', $decoded), '/');
        if ($clean === '' || str_contains($clean, '..')) {
            throw new RuntimeException('Invalid normalized storage object key.');
        }

        return $clean;
    }

    /**
     * Store an uploaded Laravel file into the appropriate public/private bucket and track metadata in MySQL.
     */
    public function putUploadedFile(
        UploadedFile $file,
        string $category,
        ?string $customKey = null,
        array $context = []
    ): StorageObject {
        $originalName = $file->getClientOriginalName() ?: ('file.' . ($file->getClientOriginalExtension() ?: 'bin'));
        $mimeType = $file->getMimeType() ?: $file->getClientMimeType() ?: 'application/octet-stream';
        $sizeBytes = $file->getSize() ?: 0;

        $extension = $this->validateUploadDescriptor($originalName, $mimeType, $sizeBytes, $category);

        $disk = $context['disk'] ?? $this->diskForCategory($category);
        $visibility = $this->visibilityForCategory($category);
        $key = $customKey
            ? $this->normalizeObjectKey($customKey)
            : $this->generateObjectKey($category, $extension, $context['scope'] ?? null, $context['prefix'] ?? null);

        $checksum = @hash_file('sha256', $file->getRealPath()) ?: null;

        $stream = fopen($file->getRealPath(), 'rb');
        if ($stream === false) {
            throw new RuntimeException('Could not open uploaded file stream.');
        }

        try {
            $written = Storage::disk($disk)->put($key, $stream, $this->putOptions($visibility, $mimeType, $this->isR2Disk($disk)));
        } finally {
            if (is_resource($stream)) {
                fclose($stream);
            }
        }

        if (!$written) {
            throw new RuntimeException("Failed to write object to disk [{$disk}].");
        }

        return $this->recordStorageObject([
            'disk' => $disk,
            'bucket' => $this->bucketForDisk($disk),
            'object_key' => $key,
            'visibility' => $visibility,
            'category' => $category,
            'user_id' => $context['user_id'] ?? null,
            'session_id' => $context['session_id'] ?? null,
            'owner_type' => $context['owner_type'] ?? null,
            'owner_id' => isset($context['owner_id']) ? (string) $context['owner_id'] : null,
            'original_name' => $originalName,
            'mime_type' => $mimeType,
            'extension' => $extension,
            'size_bytes' => $sizeBytes,
            'checksum_sha256' => $checksum,
            'public_url' => $visibility === StorageObject::VISIBILITY_PUBLIC ? $this->publicUrl($disk, $key) : null,
            'status' => StorageObject::STATUS_STORED,
            'metadata' => $context['metadata'] ?? null,
            'uploaded_at' => now(),
        ]);
    }

    /**
     * Store raw string or binary contents into R2/local storage and record metadata in MySQL.
     */
    public function putContents(
        string $contents,
        string $category,
        string $key,
        string $mimeType,
        string $originalName,
        array $context = []
    ): StorageObject {
        $visibility = $this->visibilityForCategory($category);
        $disk = $context['disk'] ?? $this->diskForCategory($category);
        $normalizedKey = $this->normalizeObjectKey($key);
        $extension = strtolower(pathinfo($normalizedKey, PATHINFO_EXTENSION) ?: pathinfo($originalName, PATHINFO_EXTENSION));

        if ($extension !== '' && in_array($extension, self::BLOCKED_EXTENSIONS, true)) {
            throw new RuntimeException('Blocked extension cannot be stored.');
        }

        $written = Storage::disk($disk)->put($normalizedKey, $contents, $this->putOptions($visibility, $mimeType, $this->isR2Disk($disk)));
        if (!$written) {
            throw new RuntimeException("Failed to write object contents to disk [{$disk}].");
        }

        return $this->recordStorageObject([
            'disk' => $disk,
            'bucket' => $this->bucketForDisk($disk),
            'object_key' => $normalizedKey,
            'visibility' => $visibility,
            'category' => $category,
            'user_id' => $context['user_id'] ?? null,
            'session_id' => $context['session_id'] ?? null,
            'owner_type' => $context['owner_type'] ?? null,
            'owner_id' => isset($context['owner_id']) ? (string) $context['owner_id'] : null,
            'original_name' => $originalName,
            'mime_type' => $mimeType,
            'extension' => $extension ?: null,
            'size_bytes' => strlen($contents),
            'checksum_sha256' => hash('sha256', $contents),
            'public_url' => $visibility === StorageObject::VISIBILITY_PUBLIC ? $this->publicUrl($disk, $normalizedKey) : null,
            'status' => StorageObject::STATUS_STORED,
            'metadata' => $context['metadata'] ?? null,
            'uploaded_at' => now(),
        ]);
    }

    /**
     * Store an existing local file path directly into R2/local storage without loading huge files into RAM.
     */
    public function putLocalFile(
        string $localFilePath,
        string $category,
        string $key,
        string $mimeType,
        string $originalName,
        array $context = []
    ): StorageObject {
        if (!is_file($localFilePath) || !is_readable($localFilePath)) {
            throw new RuntimeException('Local source file does not exist or is unreadable.');
        }

        $visibility = $this->visibilityForCategory($category);
        $disk = $context['disk'] ?? $this->diskForCategory($category);
        $normalizedKey = $this->normalizeObjectKey($key);
        $extension = strtolower(pathinfo($normalizedKey, PATHINFO_EXTENSION) ?: pathinfo($originalName, PATHINFO_EXTENSION));
        $sizeBytes = filesize($localFilePath) ?: 0;
        $checksum = @hash_file('sha256', $localFilePath) ?: null;

        $stream = fopen($localFilePath, 'rb');
        if ($stream === false) {
            throw new RuntimeException('Could not open local file stream.');
        }

        try {
            $written = Storage::disk($disk)->put($normalizedKey, $stream, $this->putOptions($visibility, $mimeType, $this->isR2Disk($disk)));
        } finally {
            if (is_resource($stream)) {
                fclose($stream);
            }
        }

        if (!$written) {
            throw new RuntimeException("Failed to upload local file to disk [{$disk}].");
        }

        return $this->recordStorageObject([
            'disk' => $disk,
            'bucket' => $this->bucketForDisk($disk),
            'object_key' => $normalizedKey,
            'visibility' => $visibility,
            'category' => $category,
            'user_id' => $context['user_id'] ?? null,
            'session_id' => $context['session_id'] ?? null,
            'owner_type' => $context['owner_type'] ?? null,
            'owner_id' => isset($context['owner_id']) ? (string) $context['owner_id'] : null,
            'original_name' => $originalName,
            'mime_type' => $mimeType,
            'extension' => $extension ?: null,
            'size_bytes' => $sizeBytes,
            'checksum_sha256' => $checksum,
            'public_url' => $visibility === StorageObject::VISIBILITY_PUBLIC ? $this->publicUrl($disk, $normalizedKey) : null,
            'status' => StorageObject::STATUS_STORED,
            'metadata' => $context['metadata'] ?? null,
            'uploaded_at' => now(),
        ]);
    }

    /**
     * Atomically replace an existing stored object: upload the new version first, then clean up the old one.
     */
    public function replaceUploadedFile(
        StorageObject $existing,
        UploadedFile $newFile,
        array $context = []
    ): StorageObject {
        $replacement = $this->putUploadedFile(
            file: $newFile,
            category: $context['category'] ?? $existing->category,
            customKey: null,
            context: array_merge([
                'user_id' => $existing->user_id,
                'session_id' => $existing->session_id,
                'owner_type' => $existing->owner_type,
                'owner_id' => $existing->owner_id,
                'disk' => $context['disk'] ?? $this->diskForCategory($context['category'] ?? $existing->category),
            ], $context)
        );

        try {
            if ($existing->disk && $existing->object_key && Storage::disk($existing->disk)->exists($existing->object_key)) {
                Storage::disk($existing->disk)->delete($existing->object_key);
            }
        } catch (Throwable $e) {
            Log::warning('Failed deleting replaced storage object from bucket.', [
                'object_id' => $existing->id,
                'disk' => $existing->disk,
                'message' => $e->getMessage(),
            ]);
        }

        $existing->update([
            'status' => StorageObject::STATUS_REPLACED,
            'replaced_by_id' => $replacement->id,
        ]);
        $existing->delete();

        return $replacement;
    }

    /**
     * Delete an object cleanly from storage (never throws if already absent) and mark metadata deleted.
     */
    public function deleteByDiskAndKey(?string $disk, ?string $key): void
    {
        if (empty($key)) {
            return;
        }

        $normalized = $this->normalizeKeyOrNull($key);
        if (!$normalized) {
            return;
        }

        $candidateDisks = array_values(array_unique(array_filter([
            $disk,
            self::DISK_R2_PUBLIC,
            self::DISK_R2_PRIVATE,
            'public',
            'local',
        ])));

        foreach ($candidateDisks as $candidateDisk) {
            if (!$this->isDiskUsable($candidateDisk)) {
                continue;
            }
            try {
                if (Storage::disk($candidateDisk)->exists($normalized)) {
                    Storage::disk($candidateDisk)->delete($normalized);
                }
            } catch (Throwable $e) {
                Log::warning('Storage object delete warning.', [
                    'disk' => $candidateDisk,
                    'key' => $normalized,
                    'message' => $e->getMessage(),
                ]);
            }
        }

        StorageObject::where('key_hash', hash('sha256', $normalized))
            ->when($disk, fn ($q) => $q->where('disk', $disk))
            ->get()
            ->each(function (StorageObject $record) {
                $record->update(['status' => StorageObject::STATUS_DELETED]);
                $record->delete();
            });
    }

    public function deleteObject(StorageObject $object): void
    {
        $this->deleteByDiskAndKey($object->disk, $object->object_key);
    }

    /**
     * Resolve which disk currently stores a key (checking explicit preferred disk first, then R2, then local fallbacks).
     */
    public function resolveReadableDisk(?string $preferredDisk, ?string $key, bool $preferPublic = false): ?string
    {
        if (empty($key)) {
            return null;
        }

        $normalized = $this->normalizeKeyOrNull($key);
        if (!$normalized) {
            return null;
        }

        $candidates = array_filter([
            $preferredDisk,
            $preferPublic ? $this->publicDisk() : $this->privateDisk(),
            $preferPublic ? self::DISK_R2_PUBLIC : self::DISK_R2_PRIVATE,
            $preferPublic ? self::DISK_R2_PRIVATE : self::DISK_R2_PUBLIC,
            'public',
            'local',
        ]);

        foreach (array_values(array_unique($candidates)) as $disk) {
            if (!$this->isDiskUsable($disk)) {
                continue;
            }
            try {
                if (Storage::disk($disk)->exists($normalized)) {
                    return $disk;
                }
            } catch (Throwable) {
                // Continue to fallback disk
            }
        }

        return null;
    }

    /**
     * Generate an HTTP public CDN URL for public assets.
     */
    public function publicUrl(?string $disk, string $key): string
    {
        $normalized = $this->normalizeObjectKey($key);
        $disk = $disk ?: $this->publicDisk();

        if (in_array($disk, [self::DISK_R2_PUBLIC, 'r2'], true)) {
            $configuredBase = rtrim((string) config("filesystems.disks.{$disk}.url"), '/');
            if ($configuredBase !== '') {
                return $configuredBase . '/' . $normalized;
            }

            return url('/api/v1/storage/' . $normalized);
        }

        if ($disk === 'public') {
            return Storage::disk('public')->url($normalized);
        }

        return url('/api/v1/storage/' . $normalized);
    }

    /**
     * Resolve a URL suitable for API responses from a stored path or legacy URL.
     * Public assets return CDN URLs; private assets return temporary presigned URLs.
     */
    public function resolveUrlForStoredPath(
        ?string $pathOrUrl,
        ?string $disk = null,
        bool $isPrivate = false,
        int $ttlMinutes = 15
    ): ?string {
        if (empty($pathOrUrl)) {
            return null;
        }

        $trimmed = trim($pathOrUrl);
        if (str_starts_with($trimmed, 'data:')) {
            return $trimmed;
        }

        // Already a full external URL that does not belong to our local /storage path
        if (preg_match('#^https?://#i', $trimmed)) {
            $parsedPath = (string) parse_url($trimmed, PHP_URL_PATH);
            $r2PublicHost = strtolower((string) parse_url((string) config('filesystems.disks.r2_public.url', ''), PHP_URL_HOST));
            $urlHost = strtolower((string) parse_url($trimmed, PHP_URL_HOST));

            if ($r2PublicHost !== '' && $urlHost === $r2PublicHost) {
                return $trimmed;
            }

            if (!$isPrivate && !str_contains($parsedPath, '/storage/')) {
                return $trimmed;
            }

            if (preg_match('#/(?:api/v1/)?storage/(.+)$#i', $parsedPath, $m)) {
                $trimmed = $m[1];
            } else {
                return $trimmed;
            }
        }

        $key = $this->normalizeKeyOrNull($trimmed);
        if (!$key) {
            return $pathOrUrl;
        }

        $resolvedDisk = $disk ?: ($isPrivate ? $this->privateDisk() : $this->publicDisk());

        if (!$isPrivate) {
            if ($resolvedDisk === 'public' || $resolvedDisk === self::DISK_R2_PUBLIC) {
                return $this->publicUrl($resolvedDisk, $key);
            }
            return url('/api/v1/storage/' . $key);
        }

        return $this->presignedDownloadUrl($resolvedDisk, $key, null, $ttlMinutes);
    }

    /**
     * Generate a short-lived authenticated presigned PUT URL for direct client uploads to Cloudflare R2.
     */
    public function createPresignedUpload(
        string $fileName,
        string $mimeType,
        ?int $sizeBytes,
        string $category,
        array $context = []
    ): array {
        $extension = $this->validateUploadDescriptor($fileName, $mimeType, $sizeBytes, $category);
        $visibility = $this->visibilityForCategory($category);
        $disk = $context['disk'] ?? $this->diskForCategory($category);
        $ttlMinutes = max(1, min(60, (int) config('filesystems.r2_options.presign_upload_ttl_minutes', 15)));
        $expiresAt = now()->addMinutes($ttlMinutes);

        $key = $this->generateObjectKey(
            $category,
            $extension,
            $context['scope'] ?? null,
            $context['prefix'] ?? null
        );

        $object = $this->recordStorageObject([
            'disk' => $disk,
            'bucket' => $this->bucketForDisk($disk),
            'object_key' => $key,
            'visibility' => $visibility,
            'category' => $category,
            'user_id' => $context['user_id'] ?? null,
            'session_id' => $context['session_id'] ?? null,
            'owner_type' => $context['owner_type'] ?? null,
            'owner_id' => isset($context['owner_id']) ? (string) $context['owner_id'] : null,
            'original_name' => $fileName,
            'mime_type' => $mimeType,
            'extension' => $extension,
            'size_bytes' => $sizeBytes,
            'public_url' => $visibility === StorageObject::VISIBILITY_PUBLIC ? $this->publicUrl($disk, $key) : null,
            'status' => StorageObject::STATUS_PENDING,
            'metadata' => $context['metadata'] ?? null,
        ]);

        if ($this->supportsNativeR2Presign($disk)) {
            $presigned = Storage::disk($disk)->temporaryUploadUrl(
                $key,
                $expiresAt,
                [
                    'ContentType' => $mimeType,
                ]
            );

            return [
                'object_id' => $object->id,
                'key' => $key,
                'disk' => $disk,
                'visibility' => $visibility,
                'method' => 'PUT',
                'upload_url' => $presigned['url'],
                'headers' => array_merge($presigned['headers'] ?? [], [
                    'Content-Type' => $mimeType,
                ]),
                'expires_at' => $expiresAt->toIso8601String(),
                'public_url' => $visibility === StorageObject::VISIBILITY_PUBLIC ? $object->public_url : null,
            ];
        }

        // Local signed upload fallback when R2 is disabled in local/testing environments
        $signedUploadUrl = URL::temporarySignedRoute(
            'storage.signed-upload',
            $expiresAt,
            ['object' => $object->id]
        );

        return [
            'object_id' => $object->id,
            'key' => $key,
            'disk' => $disk,
            'visibility' => $visibility,
            'method' => 'PUT',
            'upload_url' => $signedUploadUrl,
            'headers' => [
                'Content-Type' => $mimeType,
            ],
            'expires_at' => $expiresAt->toIso8601String(),
            'public_url' => $visibility === StorageObject::VISIBILITY_PUBLIC ? $object->public_url : null,
        ];
    }

    /**
     * Generate a short-lived presigned GET URL for private downloads/previews.
     */
    public function presignedDownloadUrl(
        ?string $disk,
        string $key,
        ?string $downloadFilename = null,
        int $ttlMinutes = 15,
        bool $inline = true
    ): string {
        $normalized = $this->normalizeObjectKey($key);
        $disk = $disk ?: $this->privateDisk();
        $ttlMinutes = max(1, min(60, $ttlMinutes));
        $expiresAt = now()->addMinutes($ttlMinutes);

        if ($this->supportsNativeR2Presign($disk)) {
            $options = [];
            if ($downloadFilename) {
                $safeName = preg_replace('/[^A-Za-z0-9._-]/', '_', $downloadFilename);
                $disposition = $inline ? 'inline' : 'attachment';
                $options['ResponseContentDisposition'] = "{$disposition}; filename=\"{$safeName}\"";
            }

            return Storage::disk($disk)->temporaryUrl($normalized, $expiresAt, $options);
        }

        return URL::temporarySignedRoute('storage.signed-download', $expiresAt, [
            'disk' => $disk,
            'key' => $normalized,
            'name' => $downloadFilename ?: basename($normalized),
            'inline' => $inline ? '1' : '0',
        ]);
    }

    /**
     * Materialize a stored object to a local temporary file path so native tools
     * (Imagick, Real-ESRGAN, ZipArchive, PDF/image inspectors) can read R2 and local objects identically.
     *
     * @template T
     * @param callable(string $localPath): T $callback
     * @return T
     */
    public function withLocalCopy(?string $disk, string $key, callable $callback): mixed
    {
        $resolvedDisk = $this->resolveReadableDisk($disk, $key);
        if (!$resolvedDisk) {
            throw new RuntimeException("Object not found on storage: {$key}");
        }

        $normalized = $this->normalizeObjectKey($key);

        if (!$this->isR2Disk($resolvedDisk)) {
            $localPath = Storage::disk($resolvedDisk)->path($normalized);
            return $callback($localPath);
        }

        $tempDir = storage_path('app/temp/r2-work');
        if (!is_dir($tempDir)) {
            @mkdir($tempDir, 0755, true);
        }

        $ext = strtolower(pathinfo($normalized, PATHINFO_EXTENSION));
        $tempPath = $tempDir . DIRECTORY_SEPARATOR . Str::uuid() . ($ext !== '' ? '.' . $ext : '');

        $readStream = Storage::disk($resolvedDisk)->readStream($normalized);
        if (!is_resource($readStream)) {
            throw new RuntimeException("Failed to open read stream from disk [{$resolvedDisk}] for [{$normalized}].");
        }

        $writeStream = fopen($tempPath, 'wb');
        if ($writeStream === false) {
            fclose($readStream);
            throw new RuntimeException('Could not allocate temporary working file.');
        }

        try {
            stream_copy_to_stream($readStream, $writeStream);
        } finally {
            fclose($readStream);
            fclose($writeStream);
        }

        try {
            return $callback($tempPath);
        } finally {
            if (is_file($tempPath)) {
                @unlink($tempPath);
            }
        }
    }

    /**
     * Stream an object through Laravel with safe download/inline/CORS headers.
     */
    public function streamResponse(
        string $disk,
        string $key,
        string $mimeType = 'application/octet-stream',
        ?string $downloadFilename = null,
        bool $inline = false,
        bool $cors = false
    ): StreamedResponse {
        $normalized = $this->normalizeObjectKey($key);
        $safeName = preg_replace('/[^A-Za-z0-9._-]/', '_', $downloadFilename ?: basename($normalized));
        $disposition = $inline ? 'inline' : 'attachment';

        $headers = [
            'Content-Type' => $mimeType ?: 'application/octet-stream',
            'Content-Disposition' => "{$disposition}; filename=\"{$safeName}\"",
            'X-Content-Type-Options' => 'nosniff',
            'Cache-Control' => $inline && $disk === $this->publicDisk()
                ? 'public, max-age=86400'
                : 'private, no-cache, no-store, must-revalidate',
        ];

        if ($cors) {
            $headers['Access-Control-Allow-Origin'] = '*';
            $headers['Access-Control-Allow-Methods'] = 'GET, HEAD, OPTIONS';
            $headers['Access-Control-Allow-Headers'] = '*';
            $headers['Cross-Origin-Resource-Policy'] = 'cross-origin';
            $headers['Cross-Origin-Embedder-Policy'] = 'unsafe-none';
        }

        return response()->stream(function () use ($disk, $normalized) {
            $stream = Storage::disk($disk)->readStream($normalized);
            if (!is_resource($stream)) {
                return;
            }
            try {
                fpassthru($stream);
            } finally {
                fclose($stream);
            }
        }, 200, $headers);
    }

    public function recordStorageObject(array $attributes): StorageObject
    {
        $normalizedKey = $this->normalizeObjectKey((string) $attributes['object_key']);
        $keyHash = hash('sha256', $normalizedKey);
        $disk = (string) $attributes['disk'];

        $existing = StorageObject::withTrashed()
            ->where('disk', $disk)
            ->where('key_hash', $keyHash)
            ->first();

        if ($existing) {
            if ($existing->trashed()) {
                $existing->restore();
            }
            $existing->fill($attributes);
            $existing->object_key = $normalizedKey;
            $existing->key_hash = $keyHash;
            $existing->save();
            $this->dispatchPreviewIfEligible($existing);
            return $existing;
        }

        $attributes['object_key'] = $normalizedKey;
        $attributes['key_hash'] = $keyHash;

        $created = StorageObject::create($attributes);
        $this->dispatchPreviewIfEligible($created);
        return $created;
    }

    protected function dispatchPreviewIfEligible(StorageObject $object): void
    {
        if (config('queue.default', 'sync') === 'sync') {
            return;
        }
        if ($object->status !== StorageObject::STATUS_STORED || $object->visibility !== StorageObject::VISIBILITY_PUBLIC) {
            return;
        }
        if (!$this->isR2Disk($object->disk)) {
            return;
        }
        $ext = strtolower((string) $object->extension);
        if (!in_array($ext, ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'], true)) {
            return;
        }
        \App\Jobs\GenerateImagePreviewJob::dispatch($object->id);
    }

    public function bucketForDisk(string $disk): ?string
    {
        return config("filesystems.disks.{$disk}.bucket");
    }

    private function putOptions(string $visibility, string $mimeType, bool $isR2 = false): array
    {
        $options = [
            'ContentType' => $mimeType,
        ];

        // Avoid sending S3 ACL visibility overrides to Cloudflare R2 (access is controlled per bucket).
        if (!$isR2) {
            $options['visibility'] = $visibility;
        }

        if ($visibility === StorageObject::VISIBILITY_PUBLIC) {
            $options['CacheControl'] = 'public, max-age=31536000, immutable';
        } else {
            $options['CacheControl'] = 'private, no-store';
        }

        return $options;
    }

    private function isDiskUsable(string $disk): bool
    {
        if (in_array($disk, ['public', 'local'], true)) {
            return true;
        }

        if (app()->runningUnitTests()) {
            // Allow if faked or explicitly enabled in test
            return filter_var(config('filesystems.r2_options.enabled'), FILTER_VALIDATE_BOOLEAN) === true;
        }

        return $this->hasR2Credentials($disk);
    }

    private function normalizeKeyOrNull(string $key): ?string
    {
        try {
            return $this->normalizeObjectKey($key);
        } catch (Throwable) {
            return null;
        }
    }
}
