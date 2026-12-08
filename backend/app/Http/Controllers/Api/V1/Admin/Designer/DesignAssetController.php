<?php

namespace App\Http\Controllers\Api\V1\Admin\Designer;

use App\Http\Controllers\Controller;
use App\Models\DesignAsset;
use App\Models\DesignAssetCategory;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Storage;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class DesignAssetController extends Controller
{
    private const ASSET_TYPES = [
        'text',
        'photo',
        'frame',
        'shape',
        'element',
        'background',
    ];

    /**
     * Display all design assets.
     */
    public function index(Request $request): JsonResponse
    {
        $query = DesignAsset::query()
            ->with([
                'category:id,name,slug,asset_type,is_active,sort_order',
            ]);

        if ($request->filled('search')) {
            $search = trim((string) $request->input('search'));

            $query->where(function ($builder) use ($search) {
                $builder
                    ->where('name', 'like', "%{$search}%")
                    ->orWhere('slug', 'like', "%{$search}%")
                    ->orWhere('provider', 'like', "%{$search}%");
            });
        }

        if ($request->filled('asset_type')) {
            $query->where(
                'asset_type',
                strtolower(trim((string) $request->input('asset_type')))
            );
        }

        if ($request->filled('category_id')) {
            $query->where(
                'category_id',
                $request->input('category_id')
            );
        }

        if ($request->has('is_active')) {
            $isActive = filter_var(
                $request->input('is_active'),
                FILTER_VALIDATE_BOOLEAN,
                FILTER_NULL_ON_FAILURE
            );

            if ($isActive !== null) {
                $query->where('is_active', $isActive);
            }
        }

        $perPage = min(
            max((int) $request->input('per_page', 40), 1),
            100
        );

        $assets = $query
            ->orderBy('sort_order')
            ->orderByDesc('created_at')
            ->orderBy('id')
            ->paginate($perPage)
            ->withQueryString();

        return response()->json([
            'success' => true,
            'data' => $assets,
        ]);
    }

    /**
     * Store a new design asset.
     */
    public function store(Request $request): JsonResponse
    {
        $this->normalizeRequest($request);

        $validated = $request->validate([
            'category_id' => [
                'nullable',
                'string',
                Rule::exists('design_asset_categories', 'id'),
            ],

            'name' => [
                'required',
                'string',
                'max:255',
            ],

            'slug' => [
                'required',
                'string',
                'max:255',
                Rule::unique('design_assets', 'slug'),
            ],

            'asset_type' => [
                'required',
                'string',
                Rule::in(self::ASSET_TYPES),
            ],

            'file' => [
                'required_without:fabric_json',
                'nullable',
                'file',
                'extensions:jpg,jpeg,png,webp,gif,svg,pdf,tif,tiff,ttf,otf,woff,woff2,eot,zip,json,txt,csv,psd,ai,eps',
                'max:102400',
            ],

            'thumbnail' => [
                'nullable',
                'file',
                'extensions:jpg,jpeg,png,webp,gif,svg',
                'max:10240',
            ],

            'fabric_json' => [
                'nullable',
                'array',
            ],

            'metadata' => [
                'nullable',
                'array',
            ],

            'provider' => [
                'nullable',
                'string',
                'max:100',
            ],

            'provider_asset_id' => [
                'nullable',
                'string',
                'max:255',
            ],

            'license_name' => [
                'nullable',
                'string',
                'max:255',
            ],

            'attribution' => [
                'nullable',
                'string',
            ],

            'is_active' => [
                'sometimes',
                'boolean',
            ],

            'sort_order' => [
                'sometimes',
                'integer',
                'min:0',
            ],
        ]);

        $category = !empty($validated['category_id'])
            ? $this->getAndValidateCategory(
                $validated['category_id'],
                $validated['asset_type']
            )
            : null;

        $storage = app(ObjectStorageService::class);
        $filePath = null;
        $thumbnailPath = null;
        $storedDisk = $storage->publicDisk();

        $fontLock = null;
        try {
            if ($validated['asset_type'] === 'text' && $request->hasFile('file') && $this->isFontFile($request->file('file')->getClientOriginalName())) {
                $fontLock = \Illuminate\Support\Facades\Cache::lock('designer-font-upload', 120);
                $fontLock->block(8);
                $hash = hash_file('sha256', $request->file('file')->getRealPath()) ?: null;
                $this->assertUniqueFont($validated, $hash, null);
                $validated['metadata'] = $validated['metadata'] ?? [];
                $validated['metadata']['_font_upload_sha256'] = $hash;
            }

            if ($request->hasFile('file')) {
                $uploadedFile = $request->file('file');
                $ext = strtolower($uploadedFile->getClientOriginalExtension());
                $dir = $this->getStorageDirectory($validated['asset_type']);
                $customKey = !empty($ext)
                    ? $dir . '/' . \Illuminate\Support\Str::random(40) . '.' . $ext
                    : $dir . '/' . \Illuminate\Support\Str::random(40);
                $uploadCategory = ($validated['asset_type'] === 'text' && $this->isFontFile($uploadedFile->getClientOriginalName()))
                    ? ObjectStorageService::CATEGORY_FONT
                    : ObjectStorageService::CATEGORY_DESIGNER_ASSET;
                $stored = $storage->putUploadedFile(
                    file: $uploadedFile,
                    category: $uploadCategory,
                    customKey: $customKey,
                    context: [
                        'user_id' => $request->user()?->id,
                        'owner_type' => DesignAsset::class,
                    ]
                );
                $filePath = $stored->object_key;
                $storedDisk = $stored->disk;
            }

            if ($request->hasFile('thumbnail')) {
                $thumbFile = $request->file('thumbnail');
                $thumbExt = strtolower($thumbFile->getClientOriginalExtension()) ?: 'png';
                $thumbKey = $this->getThumbnailDirectory($validated['asset_type']) . '/' . \Illuminate\Support\Str::random(40) . '.' . $thumbExt;
                $storedThumb = $storage->putUploadedFile(
                    file: $thumbFile,
                    category: ObjectStorageService::CATEGORY_DESIGNER_ASSET,
                    customKey: $thumbKey,
                    context: [
                        'user_id' => $request->user()?->id,
                        'owner_type' => DesignAsset::class,
                    ]
                );
                $thumbnailPath = $storedThumb->object_key;
                $storedDisk = $storedThumb->disk;
            }

            $asset = DesignAsset::create([
                'category_id' => $category->id,
                'name' => $validated['name'],
                'slug' => $validated['slug'],
                'asset_type' => $validated['asset_type'],

                'file_path' => $filePath,
                'storage_disk' => ($filePath || $thumbnailPath) ? $storedDisk : null,
                'file_url' => $filePath
                    ? $storage->publicUrl($storedDisk, $filePath)
                    : null,

                'thumbnail_path' => $thumbnailPath,
                'thumbnail_url' => $thumbnailPath
                    ? $storage->publicUrl($storedDisk, $thumbnailPath)
                    : null,

                'fabric_json' => $validated['fabric_json'] ?? null,
                'metadata' => $validated['metadata'] ?? null,
              'provider' => $validated['provider'] ?? 'admin',
                'provider_asset_id' =>
                    $validated['provider_asset_id'] ?? null,
                'license_name' => $validated['license_name'] ?? null,
                'attribution' => $validated['attribution'] ?? null,
                'is_active' => $validated['is_active'] ?? true,
                'sort_order' => $validated['sort_order'] ?? 0,
            ]);

            $asset->load('category');

            return response()->json([
                'success' => true,
                'message' => 'Design asset created successfully.',
                'data' => $asset,
            ], 201);
        } catch (\Throwable $exception) {
            $this->deleteStoredFile($filePath);
            $this->deleteStoredFile($thumbnailPath);

            throw $exception;
        } finally {
            $fontLock?->release();
        }
    }

    /**
     * Display one design asset.
     */
    public function show(DesignAsset $asset): JsonResponse
    {
        $asset->load('category');

        return response()->json([
            'success' => true,
            'data' => $asset,
        ]);
    }

    /**
     * Update a design asset.
     */
    public function update(
        Request $request,
        DesignAsset $asset
    ): JsonResponse {
        $this->normalizeRequest($request);

        $validated = $request->validate([
            'category_id' => [
                'nullable',
                'string',
                Rule::exists('design_asset_categories', 'id'),
            ],

            'name' => [
                'sometimes',
                'required',
                'string',
                'max:255',
            ],

            'slug' => [
                'sometimes',
                'required',
                'string',
                'max:255',
                Rule::unique('design_assets', 'slug')
                    ->ignore($asset->getKey()),
            ],

            'asset_type' => [
                'sometimes',
                'required',
                'string',
                Rule::in(self::ASSET_TYPES),
            ],

            'file' => [
                'nullable',
                'file',
                'extensions:jpg,jpeg,png,webp,gif,svg,pdf,tif,tiff,ttf,otf,woff,woff2,eot,zip,json,txt,csv,psd,ai,eps',
                'max:102400',
            ],

            'thumbnail' => [
                'nullable',
                'file',
                'extensions:jpg,jpeg,png,webp,gif,svg',
                'max:10240',
            ],

            'fabric_json' => [
                'sometimes',
                'nullable',
                'array',
            ],

            'metadata' => [
                'sometimes',
                'nullable',
                'array',
            ],

            'provider' => [
                'sometimes',
                'nullable',
                'string',
                'max:100',
            ],

            'provider_asset_id' => [
                'sometimes',
                'nullable',
                'string',
                'max:255',
            ],

            'license_name' => [
                'sometimes',
                'nullable',
                'string',
                'max:255',
            ],

            'attribution' => [
                'sometimes',
                'nullable',
                'string',
            ],

            'is_active' => [
                'sometimes',
                'boolean',
            ],

            'sort_order' => [
                'sometimes',
                'integer',
                'min:0',
            ],
        ]);

        $assetType = $validated['asset_type']
            ?? $asset->asset_type;

        $categoryId = $validated['category_id']
            ?? $asset->category_id;

        if (!empty($categoryId)) {
            $this->getAndValidateCategory(
                $categoryId,
                $assetType
            );
        }

        $oldFilePath = $asset->file_path;
        $oldThumbnailPath = $asset->thumbnail_path;

        $newFilePath = null;
        $newThumbnailPath = null;

        $fontValues = array_replace($asset->only(['name', 'fabric_json', 'metadata']), $validated);
        $fontLock = null;
        try {
            $fontFile = $request->file('file');
            $fontPath = $fontFile?->getClientOriginalName() ?? $oldFilePath;
            $familyChanged = $this->fontFamily($fontValues) !== $this->fontFamily($asset->only(['name', 'fabric_json', 'metadata']));
            if ($assetType === 'text' && $this->isFontFile($fontPath) && ($fontFile || $familyChanged)) {
                $fontLock = \Illuminate\Support\Facades\Cache::lock('designer-font-upload', 120);
                $fontLock->block(8);
                $hash = $fontFile ? (hash_file('sha256', $fontFile->getRealPath()) ?: null) : null;
                $this->assertUniqueFont($fontValues, $hash, $asset->id);
                if ($fontFile) {
                    $validated['metadata'] = $fontValues['metadata'] ?? [];
                    $validated['metadata']['_font_upload_sha256'] = $hash;
                }
            }

            $storage = app(ObjectStorageService::class);
            if ($request->hasFile('file')) {
                $uploadedFile = $request->file('file');
                $ext = strtolower($uploadedFile->getClientOriginalExtension());
                $dir = $this->getStorageDirectory($assetType);
                $customKey = !empty($ext)
                    ? $dir . '/' . \Illuminate\Support\Str::random(40) . '.' . $ext
                    : $dir . '/' . \Illuminate\Support\Str::random(40);
                $uploadCategory = ($assetType === 'text' && $this->isFontFile($uploadedFile->getClientOriginalName()))
                    ? ObjectStorageService::CATEGORY_FONT
                    : ObjectStorageService::CATEGORY_DESIGNER_ASSET;
                $stored = $storage->putUploadedFile(
                    file: $uploadedFile,
                    category: $uploadCategory,
                    customKey: $customKey,
                    context: [
                        'user_id' => $request->user()?->id,
                        'owner_type' => DesignAsset::class,
                        'owner_id' => $asset->id,
                    ]
                );
                $newFilePath = $stored->object_key;
                $validated['file_path'] = $newFilePath;
                $validated['storage_disk'] = $stored->disk;
                $validated['file_url'] = $stored->public_url;
            }

            if ($request->hasFile('thumbnail')) {
                $thumbFile = $request->file('thumbnail');
                $thumbExt = strtolower($thumbFile->getClientOriginalExtension()) ?: 'png';
                $thumbKey = $this->getThumbnailDirectory($assetType) . '/' . \Illuminate\Support\Str::random(40) . '.' . $thumbExt;
                $storedThumb = $storage->putUploadedFile(
                    file: $thumbFile,
                    category: ObjectStorageService::CATEGORY_DESIGNER_ASSET,
                    customKey: $thumbKey,
                    context: [
                        'user_id' => $request->user()?->id,
                        'owner_type' => DesignAsset::class,
                        'owner_id' => $asset->id,
                    ]
                );
                $newThumbnailPath = $storedThumb->object_key;
                $validated['thumbnail_path'] = $newThumbnailPath;
                $validated['storage_disk'] = $storedThumb->disk;
                $validated['thumbnail_url'] = $storedThumb->public_url;
            }

            unset($validated['file'], $validated['thumbnail']);

            $asset->update($validated);

            if ($newFilePath && $oldFilePath !== $newFilePath) {
                $this->deleteStoredFile($oldFilePath);
            }

            if (
                $newThumbnailPath &&
                $oldThumbnailPath !== $newThumbnailPath
            ) {
                $this->deleteStoredFile($oldThumbnailPath);
            }

            return response()->json([
                'success' => true,
                'message' => 'Design asset updated successfully.',
                'data' => $asset->fresh()->load('category'),
            ]);
        } catch (\Throwable $exception) {
            $this->deleteStoredFile($newFilePath);
            $this->deleteStoredFile($newThumbnailPath);

            throw $exception;
        } finally {
            $fontLock?->release();
        }
    }

    /**
     * Delete one design asset.
     */
    public function destroy(DesignAsset $asset): JsonResponse
    {
        $filePath = $asset->file_path;
        $thumbnailPath = $asset->thumbnail_path;

        $asset->delete();

        $this->deleteStoredFile($filePath);
        $this->deleteStoredFile($thumbnailPath);

        return response()->json([
            'success' => true,
            'message' => 'Design asset deleted successfully.',
        ]);
    }

    /**
     * Delete multiple design assets.
     */
    public function bulkDestroy(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'ids' => [
                'required',
                'array',
                'min:1',
            ],
            'ids.*' => [
                'required',
                'distinct',
                'string',
                Rule::exists('design_assets', 'id'),
            ],
        ]);

        return $this->deleteAssets(DesignAsset::whereIn('id', $validated['ids'])->get());
    }

    public function destroyAllText(): JsonResponse
    {
        return $this->deleteAssets(
            DesignAsset::where('asset_type', 'text')->lazyById(250)
        );
    }

    private function deleteAssets(iterable $assets): JsonResponse
    {
        $deletedCount = 0;

        foreach ($assets as $asset) {
            $filePath = $asset->file_path;
            $thumbnailPath = $asset->thumbnail_path;

            if ($asset->delete()) {
                $deletedCount++;

                $this->deleteStoredFile($filePath);
                $this->deleteStoredFile($thumbnailPath);
            }
        }

        return response()->json([
            'success' => true,
            'message' => "{$deletedCount} asset(s) deleted successfully.",
            'deleted_count' => $deletedCount,
        ]);
    }

    /**
     * Ensure the selected category exists, is active, and matches
     * the selected asset type.
     */
    private function isFontFile(?string $path): bool
    {
        return in_array(strtolower(pathinfo($path ?? '', PATHINFO_EXTENSION)), ['ttf', 'otf', 'woff', 'woff2', 'eot'], true);
    }

    private function fontFamily(array $values): string
    {
        $family = data_get($values, 'fabric_json.fontFamily') ?: data_get($values, 'metadata.textStyle.fontFamily')
            ?: data_get($values, 'metadata.fontFamily') ?: ($values['name'] ?? '');
        $family = str_replace([chr(34), chr(39)], '', explode(',', (string) $family, 2)[0]);
        return mb_strtolower(trim(preg_replace('/\s+/u', ' ', $family) ?? ''));
    }

    private function assertUniqueFont(array $values, ?string $hash, ?string $excludeId): void
    {
        $family = $this->fontFamily($values);
        $query = DesignAsset::query()->where('asset_type', 'text');
        if ($excludeId !== null) {
            $query->whereKeyNot($excludeId);
        }

        foreach ($query->select(['id', 'name', 'file_path', 'fabric_json', 'metadata'])->cursor() as $asset) {
            if (!$this->isFontFile($asset->file_path)) continue;
            $existingHash = data_get($asset->metadata, '_font_upload_sha256');
            if ($hash && !$existingHash) {
                $path = Storage::disk('public')->path($asset->file_path);
                $existingHash = is_readable($path) ? hash_file('sha256', $path) : null;
            }
            if (($family !== '' && $family === $this->fontFamily($asset->only(['name', 'fabric_json', 'metadata']))) || ($hash && $hash === $existingHash)) {
                throw \Illuminate\Validation\ValidationException::withMessages([
                    'duplicate_font' => "This font is already uploaded as {$asset->name}.",
                ]);
            }
        }
    }

    private function getAndValidateCategory(
        string $categoryId,
        string $assetType
    ): DesignAssetCategory {
        $category = DesignAssetCategory::findOrFail($categoryId);

        if ($category->asset_type !== $assetType) {
            throw ValidationException::withMessages([
                'category_id' => [
                    "The selected category belongs to {$category->asset_type}, not {$assetType}.",
                ],
            ]);
        }

        if (!$category->is_active) {
            throw ValidationException::withMessages([
                'category_id' => [
                    'The selected asset category is inactive.',
                ],
            ]);
        }

        return $category;
    }

    /**
     * Normalize JSON and multipart/form-data request values.
     */
    private function normalizeRequest(Request $request): void
    {
        $normalized = [];

        if ($request->has('name')) {
            $normalized['name'] = trim(
                (string) $request->input('name')
            );
        }

        if ($request->has('slug')) {
            $normalized['slug'] = strtolower(
                trim((string) $request->input('slug'))
            );
        }

        if ($request->has('asset_type')) {
            $normalized['asset_type'] = strtolower(
                trim((string) $request->input('asset_type'))
            );
        }

        if ($request->has('category_id')) {
            $catId = trim((string) $request->input('category_id'));
            $normalized['category_id'] = ($catId !== '' && $catId !== 'null' && $catId !== 'undefined') ? $catId : null;
        }

        foreach (['fabric_json', 'metadata'] as $jsonField) {
            if (!$request->has($jsonField)) {
                continue;
            }

            $value = $request->input($jsonField);

            if (is_string($value)) {
                $decoded = json_decode($value, true);

                if (json_last_error() === JSON_ERROR_NONE) {
                    $normalized[$jsonField] = $decoded;
                }
            }
        }

        if ($request->has('is_active')) {
            $value = $request->input('is_active');

            if (is_bool($value)) {
                $normalized['is_active'] = $value;
            } elseif (in_array($value, ['true', '1', 1], true)) {
                $normalized['is_active'] = true;
            } elseif (in_array($value, ['false', '0', 0], true)) {
                $normalized['is_active'] = false;
            }
        }

        if ($request->has('sort_order')) {
            $normalized['sort_order'] =
                (int) $request->input('sort_order');
        }

        if ($normalized !== []) {
            $request->merge($normalized);
        }
    }

    /**
     * Get asset storage directory.
     */
    private function getStorageDirectory(
        string $assetType
    ): string {
        $folder = match ($assetType) {
            'photo' => 'photos',
            'frame' => 'frames',
            'shape' => 'shapes',
            'element' => 'elements',
            'background' => 'backgrounds',
            'text' => 'text',
            default => 'assets',
        };

        return "designer/{$folder}";
    }

    /**
     * Get thumbnail storage directory.
     */
    private function getThumbnailDirectory(
        string $assetType
    ): string {
        $folder = match ($assetType) {
            'photo' => 'photos',
            'frame' => 'frames',
            'shape' => 'shapes',
            'element' => 'elements',
            'background' => 'backgrounds',
            'text' => 'text',
            default => 'assets',
        };

        return "designer/{$folder}/thumbnails";
    }

    /**
     * Safely delete a file from public R2 / local storage.
     */
    private function deleteStoredFile(?string $path): void
    {
        if (!empty($path)) {
            app(ObjectStorageService::class)->deleteByDiskAndKey(null, $path);
        }
    }
}
