<?php

namespace App\Http\Controllers\Api\V1\Admin\DesignTemplates;

use App\Http\Controllers\Controller;
use App\Models\Category;
use App\Models\DesignTemplate;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class DesignTemplateController extends Controller
{
    /**
     * Return templates for the admin table.
     *
     * canvas_json is excluded because it can be large.
     * Use show() to load the complete editable template.
     */
    public function index(Request $request): JsonResponse
    {
        $templates = DesignTemplate::query()
            ->select([
                'id',
                'product_id',
                'name',
                'category',
                'print_sides',
                'width_mm',
                'height_mm',
                'margin_mm',
                'bleed_mm',
                'safe_area_mm',
                'artwork_config',
                'thumbnail_url',
                'is_active',
                'created_at',
                'updated_at',
            ])
            ->with([
                'product:id,name,slug,print_sides,width_mm,height_mm,margin_mm,bleed_mm,safe_area_mm,print_layout,artwork_module',
                'categories:id,name,slug',
            ])
            ->when(
                $request->filled('product_id'),
                function ($query) use ($request) {
                    $query->where(
                        'product_id',
                        (string) $request->input('product_id')
                    );
                }
            )
            ->when(
                $request->filled('category_id'),
                function ($query) use ($request) {
                    $catId = (string) $request->input('category_id');
                    $query->whereHas('categories', fn ($q) => $q->where('categories.id', $catId));
                }
            )
            ->latest()
            ->get();

        $templates->each(
            fn (DesignTemplate $template) =>
                $this->appendDocumentSettings($template)
        );

        return response()->json([
            'success' => true,
            'data' => $templates,
        ]);
    }

    /**
     * Create an editable template draft.
     */
    public function store(Request $request): JsonResponse
    {
        if ($request->has('product_id') && ($request->input('product_id') === 'default' || $request->input('product_id') === '')) {
            $request->merge(['product_id' => null]);
        }

        $validated = $request->validate([
            'product_id' => [
                'nullable',
                'uuid',
                'exists:products,id',
            ],
            'name' => [
                'required',
                'string',
                'max:255',
            ],
            'category' => [
                'nullable',
                'string',
                'max:255',
            ],
            'category_ids' => [
                'nullable',
                'array',
            ],
            'category_ids.*' => [
                'uuid',
                'exists:categories,id',
            ],
            'print_sides' => [
                'nullable',
                Rule::in(['front', 'back', 'both']),
            ],
            'width_mm' => [
                'nullable',
                'numeric',
                'gt:0',
            ],
            'height_mm' => [
                'nullable',
                'numeric',
                'gt:0',
            ],
            'margin_mm' => [
                'nullable',
                'numeric',
                'min:0',
            ],
            'bleed_mm' => [
                'nullable',
                'numeric',
                'min:0',
            ],
            'safe_area_mm' => [
                'nullable',
                'numeric',
                'min:0',
            ],
            'canvas_json' => [
                'nullable',
                'array',
            ],
            'back_canvas_json' => [
                'nullable',
                'array',
            ],
            'template_json' => [
                'nullable',
                'array',
            ],
            'artwork_config' => [
                'nullable',
                'array',
            ],
            'thumbnail_url' => [
                'nullable',
                'string',
            ],
            'is_active' => [
                'sometimes',
                'boolean',
            ],
        ]);

        $defaultCanvasJson = [
            'version' => '6.0.0',
            'objects' => [],
            'background' => '#ffffff',
        ];

        $canvasJson =
            $validated['template_json']
            ?? $validated['canvas_json']
            ?? $defaultCanvasJson;

        // Prevent large Base64 images from entering MySQL.
        $this->ensureCanvasHasNoEmbeddedImages(
            $canvasJson
        );

        if (!empty($validated['back_canvas_json'])) {
            $this->ensureCanvasHasNoEmbeddedImages(
                $validated['back_canvas_json']
            );
        }

        // A Base64 thumbnail is converted to a real file.
        $thumbnailUrl = $this->handleThumbnail(
            $validated['thumbnail_url'] ?? null
        );

        $categoryIds = !empty($validated['category_ids']) && is_array($validated['category_ids'])
            ? array_values(array_unique(array_filter($validated['category_ids'])))
            : [];
        unset($validated['category_ids']);

        $categoryName = $validated['category'] ?? null;
        if (empty($categoryName) && !empty($categoryIds)) {
            $firstCat = Category::find($categoryIds[0]);
            $categoryName = $firstCat?->name ?? 'Corporate';
        }
        $categoryName = $categoryName ?? 'Corporate';

        $template = DesignTemplate::create([
            'product_id' => $validated['product_id'] ?? null,
            'name' => $validated['name'],
            'category' => $categoryName,
            'print_sides' => $validated['print_sides'] ?? 'front',
            'width_mm' => $validated['width_mm'] ?? null,
            'height_mm' => $validated['height_mm'] ?? null,
            'margin_mm' => $validated['margin_mm'] ?? 0,
            'bleed_mm' => $validated['bleed_mm'] ?? 0,
            'safe_area_mm' => $validated['safe_area_mm'] ?? 0,
            'canvas_json' => $canvasJson,
            'back_canvas_json' => $validated['back_canvas_json'] ?? null,
            'artwork_config' => $validated['artwork_config'] ?? null,
            'thumbnail_url' => $thumbnailUrl,
            'storage_disk' => $thumbnailUrl ? app(ObjectStorageService::class)->publicDisk() : null,

            // New templates remain hidden until published.
            'is_active' =>
                $validated['is_active'] ?? false,
        ]);

        if (!empty($categoryIds)) {
            $template->categories()->sync($categoryIds);
        }

        $template->load([
            'product:id,name,slug,print_sides,width_mm,height_mm,margin_mm,bleed_mm,safe_area_mm,print_layout,artwork_module',
            'categories:id,name,slug',
        ]);
        $this->appendDocumentSettings($template);

        return response()->json([
            'success' => true,
            'message' => 'Template draft created successfully.',
            'data' => $template,
        ], 201);
    }

    /**
     * Load one complete template for editing.
     */
    public function show(
        DesignTemplate $template
    ): JsonResponse {
        $template->load([
            'product:id,name,slug,print_sides,width_mm,height_mm,margin_mm,bleed_mm,safe_area_mm,print_layout,artwork_module',
            'categories:id,name,slug',
        ]);
        $this->appendDocumentSettings($template);

        return response()->json([
            'success' => true,
            'data' => $template,
        ]);
    }

    // A temporary URL can expire long before the design is reviewed. Read
    // only a referenced designer asset, never fetch a caller-supplied URL.
    public function recoverImage(Request $request, DesignTemplate $template, ObjectStorageService $storage)
    {
        $source = $request->validate(['source' => 'required|string|max:8192'])['source'];
        $pages = [$template->canvas_json, $template->back_canvas_json];
        $found = false;
        array_walk_recursive($pages, static function ($value, $key) use ($source, &$found) {
            if (in_array($key, ['src', 'source', 'originalSrc', 'sourceUrl', 'url', 'backgroundImage', 'overlayImage'], true)
                && $value === $source) {
                $found = true;
            }
        });
        abort_unless($found, 404);
        $host = strtolower((string) parse_url($source, PHP_URL_HOST));
        $path = ltrim(rawurldecode((string) parse_url($source, PHP_URL_PATH)), '/');
        parse_str((string) parse_url($source, PHP_URL_QUERY), $query);
        $key = null;
        if (isset($query['X-Amz-Signature'])) {
            foreach (['r2_private', 'r2_public'] as $disk) {
                $endpoint = strtolower((string) parse_url((string) config("filesystems.disks.$disk.endpoint"), PHP_URL_HOST));
                $bucket = (string) config("filesystems.disks.$disk.bucket");
                if (!$endpoint || !$bucket) continue;
                if ($host === "$bucket.$endpoint") $key = $path;
                if ($host === $endpoint && str_starts_with($path, "$bucket/")) $key = substr($path, strlen($bucket) + 1);
                if ($key !== null) {
                    abort_unless($this->authenticImageReference($source, $query, $disk), 403);
                    break;
                }
            }
        } elseif (isset($query['signature'], $query['key']) && $host === parse_url(config('app.url'), PHP_URL_HOST)
            && str_ends_with($path, 'signed-download')) {
            abort_unless(\Illuminate\Support\Facades\URL::hasCorrectSignature(Request::create($source)), 403);
            $key = $query['key'];
        }
        abort_unless(is_string($key) && !str_contains($key, '..') &&
            preg_match('~^(?:designer/(?:canvas-images|processed|psd-assets|photos|backgrounds|elements|frames|shapes|removed-backgrounds)|templates|images)/[^\x00-\x1f\\\\]+$~D', $key), 403);
        $disk = $storage->resolveReadableDisk(null, $key, !preg_match('~^(designer/(canvas-images|processed|psd-assets|removed-backgrounds)|images)/~', $key));
        abort_unless($disk && $disk !== 'local', 404);
        $mime = Storage::disk($disk)->mimeType($key);
        abort_unless(is_string($mime) && str_starts_with($mime, 'image/'), 415);
        $response = $storage->streamResponse($disk, $key, $mime, inline: true);
        $response->headers->set('Cache-Control', 'private, no-store');
        $response->headers->set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
        return $response;
    }

    // The caller has current template permission. Verify the original GET
    // signature at issue time so editable JSON cannot grant arbitrary reads.
    private function authenticImageReference(string $source, array $query, string $disk): bool
    {
        $config = config("filesystems.disks.$disk");
        $date = $query['X-Amz-Date'] ?? null;
        $ttl = (int) ($query['X-Amz-Expires'] ?? 0);
        if (!$config['key'] || !$config['secret'] || !is_string($date) || !preg_match('/^\d{8}T\d{6}Z$/D', $date)
            || $ttl < 1 || $ttl > 604800 || !is_string($query['X-Amz-Signature'])) {
            return false;
        }
        $start = strtotime($date);
        if (!$start || $start > time() + 300) return false;
        $uri = \GuzzleHttp\Psr7\Uri::withoutQueryValue(new \GuzzleHttp\Psr7\Uri($source), 'X-Amz-Signature');
        $signed = (new \Aws\Signature\S3SignatureV4('s3', $config['region']))->presign(
            new \GuzzleHttp\Psr7\Request('GET', $uri),
            new \Aws\Credentials\Credentials($config['key'], $config['secret']),
            $start + $ttl,
            ['start_time' => $start]
        );
        parse_str($signed->getUri()->getQuery(), $verified);
        return hash_equals($verified['X-Amz-Signature'], $query['X-Amz-Signature']);
    }

    /**
     * Update an existing editable template.
     */
    public function update(
        Request $request,
        DesignTemplate $template
    ): JsonResponse {
        if ($request->has('product_id') && ($request->input('product_id') === 'default' || $request->input('product_id') === '')) {
            $request->merge(['product_id' => null]);
        }

        $validated = $request->validate([
            'product_id' => [
                'sometimes',
                'nullable',
                'uuid',
                'exists:products,id',
            ],
            'name' => [
                'sometimes',
                'required',
                'string',
                'max:255',
            ],
            'category' => [
                'nullable',
                'string',
                'max:255',
            ],
            'category_ids' => [
                'sometimes',
                'nullable',
                'array',
            ],
            'category_ids.*' => [
                'uuid',
                'exists:categories,id',
            ],
            'print_sides' => [
                'sometimes',
                'nullable',
                Rule::in(['front', 'back', 'both']),
            ],
            'width_mm' => [
                'sometimes',
                'nullable',
                'numeric',
                'gt:0',
            ],
            'height_mm' => [
                'sometimes',
                'nullable',
                'numeric',
                'gt:0',
            ],
            'margin_mm' => [
                'sometimes',
                'nullable',
                'numeric',
                'min:0',
            ],
            'bleed_mm' => [
                'sometimes',
                'nullable',
                'numeric',
                'min:0',
            ],
            'safe_area_mm' => [
                'sometimes',
                'nullable',
                'numeric',
                'min:0',
            ],
            'canvas_json' => [
                'sometimes',
                'required_without:template_json',
                'array',
            ],
            'back_canvas_json' => [
                'sometimes',
                'nullable',
                'array',
            ],
            'template_json' => [
                'sometimes',
                'required_without:canvas_json',
                'array',
            ],
            'artwork_config' => [
                'nullable',
                'array',
            ],
            'thumbnail_url' => [
                'nullable',
                'string',
            ],
            'is_active' => [
                'sometimes',
                'boolean',
            ],
        ]);

        if (array_key_exists('template_json', $validated) && !array_key_exists('canvas_json', $validated)) {
            $validated['canvas_json'] = $validated['template_json'];
        }
        unset($validated['template_json']);

        if (
            array_key_exists(
                'canvas_json',
                $validated
            )
        ) {
            $this->ensureCanvasHasNoEmbeddedImages(
                $validated['canvas_json']
            );
        }

        if (
            array_key_exists(
                'back_canvas_json',
                $validated
            ) && !empty($validated['back_canvas_json'])
        ) {
            $this->ensureCanvasHasNoEmbeddedImages(
                $validated['back_canvas_json']
            );
        }

        $categoryIds = null;
        if ($request->has('category_ids')) {
            $categoryIds = is_array($request->input('category_ids'))
                ? array_values(array_unique(array_filter($request->input('category_ids'))))
                : [];
            unset($validated['category_ids']);
        }

        if (array_key_exists('category', $validated) && empty($validated['category']) && !empty($categoryIds)) {
            $firstCat = Category::find($categoryIds[0]);
            if ($firstCat) {
                $validated['category'] = $firstCat->name;
            }
        }

        $oldThumbnail = $template->thumbnail_url;
        if (
            array_key_exists(
                'thumbnail_url',
                $validated
            )
        ) {
            $validated['thumbnail_url'] =
                $this->handleThumbnail(
                    $validated['thumbnail_url'],
                    $template->id
                );
            if ($validated['thumbnail_url'] && $validated['thumbnail_url'] !== $oldThumbnail) {
                $validated['storage_disk'] = app(ObjectStorageService::class)->publicDisk();
            }
        }

        $template->update($validated);

        if ($oldThumbnail && $oldThumbnail !== $template->thumbnail_url) {
            $this->deleteThumbnailUrl($oldThumbnail, $template->storage_disk);
        }

        if ($categoryIds !== null) {
            $template->categories()->sync($categoryIds);
        }

        $template->refresh();
        $template->load([
            'product:id,name,slug,print_sides,width_mm,height_mm,margin_mm,bleed_mm,safe_area_mm,print_layout,artwork_module',
            'categories:id,name,slug',
        ]);
        $this->appendDocumentSettings($template);

        return response()->json([
            'success' => true,
            'message' => 'Template updated successfully.',
            'data' => $template,
        ]);
    }

    /**
     * Delete a design template.
     */
    public function destroy(
        DesignTemplate $template
    ): JsonResponse {
        $this->deleteThumbnailUrl($template->thumbnail_url, $template->storage_disk);
        $template->delete();

        return response()->json([
            'success' => true,
            'message' => 'Template deleted successfully.',
        ]);
    }

    /**
     * Delete multiple design templates in bulk.
     */
    public function bulkDestroy(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'ids' => ['required', 'array', 'min:1'],
            'ids.*' => ['required', 'string'],
        ]);

        $templates = DesignTemplate::whereIn('id', $validated['ids'])->get();
        foreach ($templates as $template) {
            $this->deleteThumbnailUrl($template->thumbnail_url, $template->storage_disk);
        }
        $count = DesignTemplate::whereIn('id', $validated['ids'])->delete();

        return response()->json([
            'success' => true,
            'message' => "{$count} template(s) deleted successfully.",
            'deleted_count' => $count,
        ]);
    }

    /**
     * Convert a Base64 thumbnail into a storage file.
     */
    private function handleThumbnail(
        ?string $thumbnailUrl,
        ?string $templateId = null
    ): ?string {
        if (empty($thumbnailUrl)) {
            return null;
        }

        // Browsers can return the empty-canvas sentinel `data:,` when a
        // large thumbnail could not be rasterized. Never persist it as a URL.
        if (str_starts_with($thumbnailUrl, 'data:') && !str_starts_with($thumbnailUrl, 'data:image/')) {
            throw ValidationException::withMessages([
                'thumbnail_url' => ['The template preview could not be generated. Please retry saving the template.'],
            ]);
        }

        // Existing storage URL does not need processing.
        if (
            !str_starts_with(
                $thumbnailUrl,
                'data:image/'
            )
        ) {
            return $thumbnailUrl;
        }

        $matched = preg_match(
            '#^data:image/(png|jpe?g|webp|svg\+xml);base64,(.+)$#si',
            $thumbnailUrl,
            $matches
        );

        if ($matched !== 1) {
            throw ValidationException::withMessages([
                'thumbnail_url' => [
                    'The thumbnail must be a PNG, JPG, JPEG, WebP or SVG image.',
                ],
            ]);
        }

        $extension = strtolower($matches[1]);

        if ($extension === 'jpeg') {
            $extension = 'jpg';
        } elseif ($extension === 'svg+xml') {
            $extension = 'svg';
        }

        $binary = base64_decode(
            $matches[2],
            true
        );

        if ($binary === false) {
            throw ValidationException::withMessages([
                'thumbnail_url' => [
                    'The thumbnail image data is invalid.',
                ],
            ]);
        }

        // Limit thumbnail size to 5 MB.
        if (strlen($binary) > 5 * 1024 * 1024) {
            throw ValidationException::withMessages([
                'thumbnail_url' => [
                    'The thumbnail must not exceed 5 MB.',
                ],
            ]);
        }

        $path =
            'templates/thumb_' .
            Str::uuid() .
            '.' .
            $extension;

        $mimeType = match ($extension) {
            'jpg' => 'image/jpeg',
            'webp' => 'image/webp',
            'svg' => 'image/svg+xml',
            default => 'image/png',
        };

        try {
            $stored = app(ObjectStorageService::class)->putContents(
                contents: $binary,
                category: ObjectStorageService::CATEGORY_TEMPLATE,
                key: $path,
                mimeType: $mimeType,
                originalName: basename($path),
                context: [
                    'owner_type' => DesignTemplate::class,
                    'owner_id' => $templateId,
                ]
            );
        } catch (\Throwable) {
            throw ValidationException::withMessages([
                'thumbnail_url' => [
                    'The thumbnail could not be stored.',
                ],
            ]);
        }

        return $stored->public_url ?: app(ObjectStorageService::class)->publicUrl($stored->disk, $path);
    }

    private function deleteThumbnailUrl(?string $thumbnailUrl, ?string $disk = null): void
    {
        if (empty($thumbnailUrl)) {
            return;
        }
        $parsedPath = (string) parse_url($thumbnailUrl, PHP_URL_PATH);
        $relative = ltrim(preg_replace('#^/?(?:api/v1/)?storage/#i', '', $parsedPath), '/');
        if ($relative !== '' && str_starts_with($relative, 'templates/')) {
            app(ObjectStorageService::class)->deleteByDiskAndKey($disk, $relative);
        }
    }

    /**
     * Reject Base64 images embedded in Fabric canvas JSON.
     *
     * Artwork image files must be stored in local storage,
     * Cloudflare R2 or S3. Only their URLs belong in JSON.
     */
    private function ensureCanvasHasNoEmbeddedImages(
        array $canvasJson
    ): void {
        $encoded = json_encode(
            $canvasJson,
            JSON_UNESCAPED_SLASHES
        );

        if ($encoded === false) {
            throw ValidationException::withMessages([
                'canvas_json' => [
                    'Canvas JSON could not be encoded.',
                ],
            ]);
        }

        array_walk_recursive($canvasJson, static function ($value, $key) {
            if (is_string($value) && in_array($key, ['src', 'source', 'originalSrc', 'sourceUrl',
                'processedUrl', 'url', 'backgroundImage', 'overlayImage'], true)
                && preg_match('~https://api\.magnific\.com/v1/ai/beta/images/download/~i', rawurldecode($value))) {
                throw ValidationException::withMessages([
                    'canvas_json' => ['Upload the temporary Magnific image before saving this template.'],
                ]);
            }
        });

        array_walk_recursive($canvasJson, function ($value, $key) {
            if (!is_string($value) || !in_array($key, ['src', 'originalSrc', 'sourceUrl',
                'processedUrl', 'backgroundImage', 'overlayImage'], true)) {
                return;
            }

            if (preg_match('~^https?://~i', $value) && !$this->isDurableImageUrl($value)) {
                throw ValidationException::withMessages([
                    'canvas_json' => ['Store each image in application storage before saving this template.'],
                ]);
            }
        });

        if (
            str_contains(
                $encoded,
                'data:image/'
            ) ||
            str_contains(
                $encoded,
                'blob:'
            )
        ) {
            throw ValidationException::withMessages([
                'canvas_json' => [
                    'Canvas images must use uploaded file URLs. Base64 and blob: images cannot be stored inside canvas JSON.',
                ],
            ]);
        }
    }

    private function isDurableImageUrl(string $url): bool
    {
        $r2PublicUrl = rtrim((string) config('filesystems.disks.r2_public.url'), '/');
        if ($r2PublicUrl !== '' && str_starts_with($url, $r2PublicUrl . '/')) {
            return true;
        }

        $parts = parse_url($url);
        if (!is_array($parts) || empty($parts['host'])) {
            return false;
        }

        if (str_ends_with(strtolower($parts['host']), '.r2.dev')) {
            return true;
        }

        $path = rawurldecode((string) ($parts['path'] ?? ''));
        if (preg_match('~^/(?:api/v1/)?storage/|^/public/storage/~i', $path) ||
            preg_match('~^/(?:api/v1/)?designer/removed-backgrounds/[^/]+$~i', $path)) {
            return true;
        }

        $isFirstPartyHost = preg_match('~(^|\.)(?:erryimprints|printecommerce)\.com\.au$~i', $parts['host']) ||
            in_array(strtolower($parts['host']), ['localhost', '127.0.0.1'], true);
        if (!$isFirstPartyHost || !str_ends_with(strtolower($path), '/designer/proxy-image')) {
            return false;
        }

        parse_str((string) ($parts['query'] ?? ''), $query);
        $storagePath = rawurldecode((string) ($query['path'] ?? ''));
        return preg_match('~^/(?:api/v1/)?storage/|^/public/storage/~i', $storagePath) === 1;
    }

    /**
     * Expose one stable settings object for the React designer. Template
     * values win; product values are only fallbacks for older templates.
     */
    private function appendDocumentSettings(
        DesignTemplate $template
    ): DesignTemplate {
        $product = $template->relationLoaded('product')
            ? $template->product
            : null;
        $artwork = is_array($template->artwork_config)
            ? $template->artwork_config
            : [];

        $width = $template->width_mm
            ?? $product?->width_mm
            ?? $artwork['width']
            ?? 90;
        $height = $template->height_mm
            ?? $product?->height_mm
            ?? $artwork['height']
            ?? 50;
        $bleed = $template->bleed_mm
            ?? $product?->bleed_mm
            ?? $artwork['bleed']
            ?? 3;
        $safeArea = $template->safe_area_mm
            ?? $product?->safe_area_mm
            ?? $artwork['safeArea']
            ?? $artwork['safe_area']
            ?? 3;
        $margin = $template->margin_mm
            ?? $product?->margin_mm
            ?? $artwork['margin']
            ?? 0;

        return $template->setAttribute('document_settings', [
            'name' => $template->name,
            'width' => (float) $width,
            'height' => (float) $height,
            'unit' => $artwork['unit'] ?? 'mm',
            'dpi' => (int) ($artwork['dpi'] ?? 300),
            'bleed' => (float) $bleed,
            'safeArea' => (float) $safeArea,
            'margin' => (float) $margin,
            'backgroundColor' =>
                $artwork['backgroundColor'] ?? '#ffffff',
            'printSides' => $template->print_sides
                ?? $product?->print_sides
                ?? 'front',
            'print_layout' => $artwork['print_layout']
                ?? $product?->print_layout
                ?? null,
        ]);
    }
}
