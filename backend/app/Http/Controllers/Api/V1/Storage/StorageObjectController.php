<?php

namespace App\Http\Controllers\Api\V1\Storage;

use App\Http\Controllers\Controller;
use App\Models\StorageObject;
use App\Models\User;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Symfony\Component\HttpFoundation\StreamedResponse;
use Throwable;

class StorageObjectController extends Controller
{
    public function __construct(
        protected ObjectStorageService $storageService
    ) {}

    /**
     * Request a presigned PUT URL for uploading large or private files directly to R2.
     */
    public function presignUpload(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'file_name' => ['required', 'string', 'max:255'],
            'mime_type' => ['required', 'string', 'max:150'],
            'size_bytes' => ['nullable', 'integer', 'min:1'],
            'category' => ['required', 'string', 'max:64'],
            'owner_type' => ['nullable', 'string', 'max:128'],
            'owner_id' => ['nullable', 'string', 'max:64'],
            'scope' => ['nullable', 'string', 'max:64'],
            'session_id' => ['nullable', 'string', 'max:255'],
        ]);

        $user = $this->resolveUser($request);
        $sessionId = $this->resolveSessionId($request, $validated['session_id'] ?? null);
        $category = $validated['category'];

        $this->authorizeUploadCategory($user, $sessionId, $category);

        $presign = $this->storageService->createPresignedUpload(
            fileName: $validated['file_name'],
            mimeType: $validated['mime_type'],
            sizeBytes: $validated['size_bytes'] ?? null,
            category: $category,
            context: [
                'user_id' => $user?->id,
                'session_id' => $user ? null : $sessionId,
                'owner_type' => $validated['owner_type'] ?? null,
                'owner_id' => $validated['owner_id'] ?? null,
                'scope' => $validated['scope'] ?? ($user ? 'user-' . $user->id : ($sessionId ?: null)),
            ]
        );

        return response()->json([
            'success' => true,
            'data' => $presign,
        ]);
    }

    /**
     * Finalize a presigned PUT upload after client confirms R2 upload finished.
     */
    public function completeUpload(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'object_id' => ['required', 'uuid'],
            'session_id' => ['nullable', 'string', 'max:255'],
        ]);

        $object = StorageObject::findOrFail($validated['object_id']);
        $this->authorizeObjectMutation($request, $object);

        $disk = $object->disk;
        if (!Storage::disk($disk)->exists($object->object_key)) {
            return response()->json([
                'success' => false,
                'message' => 'Uploaded object was not found in storage.',
            ], 404);
        }

        $actualSize = Storage::disk($disk)->size($object->object_key);
        $actualMime = null;
        try {
            $actualMime = Storage::disk($disk)->mimeType($object->object_key);
        } catch (Throwable) {
            $actualMime = $object->mime_type;
        }

        $object->update([
            'size_bytes' => is_int($actualSize) ? $actualSize : $object->size_bytes,
            'mime_type' => $actualMime ?: $object->mime_type,
            'status' => StorageObject::STATUS_STORED,
            'uploaded_at' => now(),
            'public_url' => $object->isPublic()
                ? $this->storageService->publicUrl($disk, $object->object_key)
                : null,
        ]);

        return response()->json([
            'success' => true,
            'data' => $this->formatObjectResponse($object->fresh()),
        ]);
    }

    /**
     * Direct multipart upload through Laravel (automatically selects public/private R2 bucket).
     */
    public function upload(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'file' => ['required', 'file', 'max:102400'],
            'category' => ['required', 'string', 'max:64'],
            'owner_type' => ['nullable', 'string', 'max:128'],
            'owner_id' => ['nullable', 'string', 'max:64'],
            'scope' => ['nullable', 'string', 'max:64'],
            'session_id' => ['nullable', 'string', 'max:255'],
        ]);

        $user = $this->resolveUser($request);
        $sessionId = $this->resolveSessionId($request, $validated['session_id'] ?? null);
        $category = $validated['category'];

        $this->authorizeUploadCategory($user, $sessionId, $category);

        $object = $this->storageService->putUploadedFile(
            file: $request->file('file'),
            category: $category,
            context: [
                'user_id' => $user?->id,
                'session_id' => $user ? null : $sessionId,
                'owner_type' => $validated['owner_type'] ?? null,
                'owner_id' => $validated['owner_id'] ?? null,
                'scope' => $validated['scope'] ?? ($user ? 'user-' . $user->id : ($sessionId ?: null)),
            ]
        );

        return response()->json([
            'success' => true,
            'message' => 'File uploaded successfully.',
            'data' => $this->formatObjectResponse($object),
        ], 201);
    }

    /**
     * Return stored object metadata with access check.
     */
    public function show(Request $request, string $id): JsonResponse
    {
        $object = StorageObject::findOrFail($id);
        $this->authorizeObjectRead($request, $object);

        return response()->json([
            'success' => true,
            'data' => $this->formatObjectResponse($object),
        ]);
    }

    /**
     * Return an authenticated short-lived presigned URL for private download or inline preview.
     */
    public function presignDownload(Request $request, string $id): JsonResponse
    {
        $object = StorageObject::findOrFail($id);
        $this->authorizeObjectRead($request, $object);

        if ($object->status !== StorageObject::STATUS_STORED && $object->status !== StorageObject::STATUS_PENDING) {
            return response()->json(['success' => false, 'message' => 'File is unavailable.'], 404);
        }

        $disposition = $request->query('disposition', 'attachment') === 'inline';
        $ttl = (int) config('filesystems.r2_options.presign_download_ttl_minutes', 15);

        $url = $object->isPublic()
            ? $this->storageService->publicUrl($object->disk, $object->object_key)
            : $this->storageService->presignedDownloadUrl(
                disk: $object->disk,
                key: $object->object_key,
                downloadFilename: $object->original_name,
                ttlMinutes: $ttl,
                inline: $disposition
            );

        return response()->json([
            'success' => true,
            'data' => [
                'object_id' => $object->id,
                'url' => $url,
                'expires_in_minutes' => $object->isPublic() ? null : $ttl,
                'mime_type' => $object->mime_type,
                'file_name' => $object->original_name,
            ],
        ]);
    }

    /**
     * Stream inline preview of an authorized object.
     */
    public function preview(Request $request, string $id): StreamedResponse|JsonResponse
    {
        $object = StorageObject::findOrFail($id);
        $this->authorizeObjectRead($request, $object);

        $readableDisk = $this->storageService->resolveReadableDisk(
            $object->disk,
            $object->object_key,
            $object->isPublic()
        );

        if (!$readableDisk) {
            return response()->json(['success' => false, 'message' => 'File not found in storage.'], 404);
        }

        return $this->storageService->streamResponse(
            disk: $readableDisk,
            key: $object->object_key,
            mimeType: $object->mime_type,
            downloadFilename: $object->original_name,
            inline: true,
            cors: true
        );
    }

    /**
     * Stream secure download of an authorized object.
     */
    public function download(Request $request, string $id): StreamedResponse|JsonResponse
    {
        $object = StorageObject::findOrFail($id);
        $this->authorizeObjectRead($request, $object);

        $readableDisk = $this->storageService->resolveReadableDisk(
            $object->disk,
            $object->object_key,
            $object->isPublic()
        );

        if (!$readableDisk) {
            return response()->json(['success' => false, 'message' => 'File not found in storage.'], 404);
        }

        return $this->storageService->streamResponse(
            disk: $readableDisk,
            key: $object->object_key,
            mimeType: $object->mime_type,
            downloadFilename: $object->original_name,
            inline: false,
            cors: false
        );
    }

    /**
     * Atomically replace an existing file object and clean up the old R2 object.
     */
    public function replace(Request $request, string $id): JsonResponse
    {
        $object = StorageObject::findOrFail($id);
        $this->authorizeObjectMutation($request, $object);

        $request->validate([
            'file' => ['required', 'file', 'max:102400'],
        ]);

        $replacement = $this->storageService->replaceUploadedFile($object, $request->file('file'));

        return response()->json([
            'success' => true,
            'message' => 'File replaced successfully.',
            'data' => $this->formatObjectResponse($replacement),
        ]);
    }

    /**
     * Delete an authorized stored object from R2 and soft-delete metadata.
     */
    public function destroy(Request $request, string $id): JsonResponse
    {
        $object = StorageObject::findOrFail($id);
        $this->authorizeObjectMutation($request, $object);

        $this->storageService->deleteObject($object);

        return response()->json([
            'success' => true,
            'message' => 'File deleted successfully.',
        ]);
    }

    /**
     * Signed local PUT fallback handler when R2 is disabled in local/testing environments.
     */
    public function signedLocalUpload(Request $request, string $object): JsonResponse
    {
        $record = StorageObject::findOrFail($object);
        $rawBody = $request->getContent();
        if ($rawBody === '') {
            return response()->json(['success' => false, 'message' => 'Empty upload body.'], 422);
        }

        Storage::disk($record->disk)->put($record->object_key, $rawBody);
        $record->update([
            'size_bytes' => strlen($rawBody),
            'checksum_sha256' => hash('sha256', $rawBody),
            'status' => StorageObject::STATUS_STORED,
            'uploaded_at' => now(),
        ]);

        return response()->json(['success' => true, 'data' => ['object_id' => $record->id]]);
    }

    /**
     * Signed local GET fallback handler when R2 is disabled in local/testing environments.
     */
    public function signedLocalDownload(Request $request): StreamedResponse|JsonResponse
    {
        $disk = (string) $request->query('disk', 'local');
        $key = $this->storageService->normalizeObjectKey((string) $request->query('key', ''));
        $name = (string) $request->query('name', basename($key));
        $inline = $request->query('inline', '0') === '1';

        if (!in_array($disk, ['public', 'local'], true) || !Storage::disk($disk)->exists($key)) {
            return response()->json(['success' => false, 'message' => 'File not found.'], 404);
        }

        $mime = Storage::disk($disk)->mimeType($key) ?: 'application/octet-stream';

        return $this->storageService->streamResponse(
            disk: $disk,
            key: $key,
            mimeType: $mime,
            downloadFilename: $name,
            inline: $inline,
            cors: $inline
        );
    }

    private function formatObjectResponse(StorageObject $object): array
    {
        $ttl = (int) config('filesystems.r2_options.presign_download_ttl_minutes', 15);
        $url = $object->isPublic()
            ? ($object->public_url ?: $this->storageService->publicUrl($object->disk, $object->object_key))
            : ($object->status === StorageObject::STATUS_STORED
                ? $this->storageService->presignedDownloadUrl($object->disk, $object->object_key, $object->original_name, $ttl, true)
                : null);

        return [
            'id' => $object->id,
            'disk' => $object->disk,
            'visibility' => $object->visibility,
            'category' => $object->category,
            'object_key' => $object->object_key,
            'original_name' => $object->original_name,
            'mime_type' => $object->mime_type,
            'extension' => $object->extension,
            'size_bytes' => $object->size_bytes,
            'checksum_sha256' => $object->checksum_sha256,
            'status' => $object->status,
            'url' => $url,
            'uploaded_at' => $object->uploaded_at?->toISOString(),
        ];
    }

    private function resolveUser(Request $request): ?User
    {
        return $request->user('sanctum') ?? auth('sanctum')->user() ?? $request->user();
    }

    private function resolveSessionId(Request $request, ?string $inputSession = null): ?string
    {
        $candidate = $inputSession
            ?? $request->header('X-Session-ID')
            ?? $request->input('session_id')
            ?? ($request->hasSession() ? $request->session()->getId() : null);

        return is_string($candidate) && trim($candidate) !== '' ? trim($candidate) : null;
    }

    private function isStaff(?User $user): bool
    {
        if (!$user) {
            return false;
        }

        return $user->isSuperAdmin()
            || $user->isStaff()
            || $user->canAccessAdminPanel()
            || in_array($user->role, ['admin', 'production_manager', 'prepress_operator', 'support'], true);
    }

    private function authorizeUploadCategory(?User $user, ?string $sessionId, string $category): void
    {
        if ($this->storageService->isPublicCategory($category)) {
            if (!$this->isStaff($user)) {
                abort(403, 'Administrator or staff authentication is required to upload public catalog assets.');
            }
            return;
        }

        if ($category === ObjectStorageService::CATEGORY_PDF_EXPORT && !$user && !$sessionId) {
            abort(403, 'Authentication or session context is required.');
        }

        if (!$user && empty($sessionId)) {
            abort(401, 'Authentication or active designer session is required.');
        }
    }

    private function authorizeObjectRead(Request $request, StorageObject $object): void
    {
        if ($object->isPublic()) {
            return;
        }

        $user = $this->resolveUser($request);
        if ($this->isStaff($user)) {
            return;
        }

        if ($user && $object->user_id && (int) $user->id === (int) $object->user_id) {
            return;
        }

        $sessionId = $this->resolveSessionId($request);
        if (!$object->user_id && !empty($object->session_id) && !empty($sessionId) && hash_equals($object->session_id, $sessionId)) {
            return;
        }

        abort(403, 'You do not have permission to access this file.');
    }

    private function authorizeObjectMutation(Request $request, StorageObject $object): void
    {
        $user = $this->resolveUser($request);
        if ($this->isStaff($user)) {
            return;
        }

        if ($object->isPublic()) {
            abort(403, 'Administrator or staff authentication is required to modify public catalog assets.');
        }

        if ($user && $object->user_id && (int) $user->id === (int) $object->user_id) {
            return;
        }

        $sessionId = $this->resolveSessionId($request);
        if (!$object->user_id && !empty($object->session_id) && !empty($sessionId) && hash_equals($object->session_id, $sessionId)) {
            return;
        }

        abort(403, 'You do not have permission to modify this file.');
    }
}
