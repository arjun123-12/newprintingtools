<?php

namespace App\Services\Artwork;

use App\Services\Storage\ObjectStorageService;

class ArtworkStorageService
{
    public function __construct(
        protected ObjectStorageService $storageService
    ) {}

    /**
     * Generate a short-lived pre-signed upload URL for direct Cloudflare R2 upload.
     */
    public function generatePresignedUploadUrl(
        string $fileName,
        string $mimeType,
        ?int $sizeBytes = null,
        ?int $userId = null,
        ?string $sessionId = null,
        string $category = ObjectStorageService::CATEGORY_CUSTOMER_ARTWORK
    ): array {
        return $this->storageService->createPresignedUpload(
            fileName: $fileName,
            mimeType: $mimeType,
            sizeBytes: $sizeBytes,
            category: $category,
            context: [
                'user_id' => $userId,
                'session_id' => $userId ? null : $sessionId,
                'scope' => $userId ? 'user-' . $userId : ($sessionId ?: null),
            ]
        );
    }
}
