<?php

namespace App\Http\Controllers\Api\V1\Designer;

use App\Http\Controllers\Controller;
use App\Models\DesignTemplate;
use App\Models\Product;
use App\Services\Cache\AppCacheService;
use App\Models\StorageObject;
use App\Services\Designer\TemplateImageService;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Storage;

class DesignerController extends Controller
{
    /**
     * Return active templates belonging to a product.
     */
    public function templates(Request $request, ?string $productId = null): JsonResponse
    {
        $summary = $request->boolean('summary');
        $cacheKey = 'templates:list:' . json_encode(['product' => $productId ?? '', 'summary' => $summary]);

        $payload = app(AppCacheService::class)->remember(
            AppCacheService::NS_TEMPLATES,
            $cacheKey,
            300,
            function () use ($productId, $summary) {
                $query = DesignTemplate::query()->where('is_active', true);

                if (!empty($productId) && $productId !== 'all' && $productId !== 'default' && $productId !== 'general') {
                    $product = Product::query()
                        ->select('id')
                        ->where('id', $productId)
                        ->orWhere('slug', $productId)
                        ->first();

                    if (!$product) {
                        return ['not_found' => true];
                    }

                    $query->where('product_id', $product->id);
                }

                if ($summary) {
                    $templates = $query->latest()->get([
                        'id', 'product_id', 'name', 'category', 'width_mm', 'height_mm',
                        'bleed_mm', 'safe_area_mm', 'artwork_config', 'thumbnail_url',
                    ])->map(function (DesignTemplate $template) {
                        $config = $template->artwork_config ?? [];
                        $config['width'] = $config['width'] ?? (float) $template->width_mm;
                        $config['height'] = $config['height'] ?? (float) $template->height_mm;
                        $config['bleed'] = $config['bleed'] ?? (float) $template->bleed_mm;
                        $config['safe_area'] = $config['safe_area'] ?? (float) $template->safe_area_mm;

                        return [
                            'id' => $template->id,
                            'product_id' => $template->product_id,
                            'name' => $template->name,
                            'category' => $template->category,
                            'artwork_config' => $config,
                            'thumbnail_url' => $template->thumbnail_url,
                        ];
                    })->values()->all();
                } else {
                    $templates = $query->with([
                        'product:id,name,slug,print_sides,width_mm,height_mm,margin_mm,bleed_mm,safe_area_mm,print_layout,artwork_module',
                        'pages.productSide',
                        'categories:id,name,slug',
                    ])->latest()->get()->toArray();
                }

                return ['not_found' => false, 'data' => $templates];
            }
        );

        if (!empty($payload['not_found'])) {
            return response()->json([
                'success' => false,
                'message' => 'Product not found.',
            ], 404);
        }

        return response()->json([
            'success' => true,
            'data' => $payload['data'],
        ])->header('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    }

    public function gallery(Request $request): JsonResponse
    {
        $filters = $request->validate([
            'category' => ['nullable', 'string', 'max:255'],
            'search' => ['nullable', 'string', 'max:255'],
            'page' => ['sometimes', 'integer', 'min:1'],
            'per_page' => ['sometimes', 'integer', 'min:1', 'max:48'],
        ]);

        $cacheKey = 'templates:gallery:' . json_encode($filters);
        $data = app(AppCacheService::class)->remember(
            AppCacheService::NS_TEMPLATES,
            $cacheKey,
            300,
            function () use ($filters) {
                $category = mb_strtolower(explode(' ', $filters['category'] ?? '')[0]);
                $search = mb_strtolower($filters['search'] ?? '');
                $categoryProduct = null;

                if ($category !== '') {
                    $escapedCat = strtr($category, ['!' => '!!', '%' => '!%', '_' => '!_']);
                    $likeCat = "%{$escapedCat}%";
                    $categoryProduct = Product::query()
                        ->select('id', 'name', 'category_id')
                        ->where(function ($q) use ($likeCat) {
                            $q->whereRaw("LOWER(name) LIKE ? ESCAPE '!'", [$likeCat])
                                ->orWhereHas('category', fn ($cq) => $cq->whereRaw("LOWER(name) LIKE ? ESCAPE '!'", [$likeCat]))
                                ->orWhereHas('categories', fn ($cq) => $cq->whereRaw("LOWER(name) LIKE ? ESCAPE '!'", [$likeCat]));
                        })
                        ->latest()
                        ->first();
                }

                $query = DesignTemplate::query()
                    ->join('products', 'products.id', '=', 'design_templates.product_id')
                    ->whereNull('products.deleted_at')
                    ->where('design_templates.is_active', true);

                if ($categoryProduct) {
                    $query->where('design_templates.product_id', $categoryProduct->id);
                }

                $nameExpression = "LOWER(CONCAT(design_templates.name, ' ', products.name))";
                $terms = array_filter([$categoryProduct ? '' : $category, $search], fn (string $term) => $term !== '');
                foreach ($terms as $term) {
                    $escaped = strtr($term, ['!' => '!!', '%' => '!%', '_' => '!_']);
                    $query->whereRaw("$nameExpression LIKE ? ESCAPE '!'", ["%$escaped%"]);
                }

                $page = $query
                    ->orderByDesc('products.created_at')
                    ->orderBy('products.id')
                    ->orderByDesc('design_templates.created_at')
                    ->orderBy('design_templates.id')
                    ->simplePaginate($filters['per_page'] ?? 24, [
                        'design_templates.id',
                        'design_templates.product_id',
                        'design_templates.name',
                        'design_templates.thumbnail_url',
                        'design_templates.width_mm',
                        'design_templates.height_mm',
                        'design_templates.artwork_config',
                        'products.name as gallery_product_name',
                    ]);

                return [
                    'items' => $page->getCollection()->map(function (DesignTemplate $template): array {
                        $config = $template->artwork_config ?? [];

                        return [
                            'template' => [
                                'id' => $template->id,
                                'name' => $template->name,
                                'thumbnail_url' => $template->thumbnail_url,
                                'artwork_config' => [
                                    'width' => $config['width'] ?? (float) $template->width_mm,
                                    'height' => $config['height'] ?? (float) $template->height_mm,
                                    'unit' => $config['unit'] ?? 'mm',
                                ],
                            ],
                            'product' => ['id' => $template->product_id, 'name' => $template->gallery_product_name],
                        ];
                    })->values()->all(),
                    'category_product' => $categoryProduct?->only(['id', 'name']),
                    'next_page' => $page->hasMorePages() ? $page->currentPage() + 1 : null,
                ];
            }
        );

        return response()->json([
            'success' => true,
            'data' => $data,
        ])->header('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    }

    /**
     * Return a single active template belonging to a product for customers.
     */
    public function showTemplate(string $productId, string $templateId): JsonResponse
    {
        $template = app(AppCacheService::class)->remember(
            AppCacheService::NS_TEMPLATES,
            "templates:show:{$productId}:{$templateId}",
            300,
            function () use ($productId, $templateId) {
                $templateQuery = DesignTemplate::query()
                    ->where('id', $templateId)
                    ->where('is_active', true);

                if (!empty($productId) && !in_array($productId, ['default', 'standalone', 'all', 'general'], true)) {
                    $product = Product::query()
                        ->select('id')
                        ->where('id', $productId)
                        ->orWhere('slug', $productId)
                        ->first();

                    if ($product) {
                        $templateQuery->where(function ($q) use ($product) {
                            $q->where('product_id', $product->id)->orWhereNull('product_id');
                        });
                    }
                }

                return $templateQuery->with([
                    'product:id,name,slug,print_sides,width_mm,height_mm,margin_mm,bleed_mm,safe_area_mm,print_layout,artwork_module',
                    'pages.productSide',
                    'categories:id,name,slug',
                ])->first()?->toArray();
            }
        );

        if (!$template) {
            return response()->json([
                'success' => false,
                'message' => 'Template not found or inactive for this product.',
            ], 404);
        }

        return response()->json([
            'success' => true,
            'data' => $template,
        ])->header('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    }

    /**
     * Serve a generated background-removal image through Laravel.
     *
     * Direct /storage URLs can bypass Laravel's CORS middleware when they are
     * served as static files. Fabric.js loads canvas images with anonymous
     * CORS, so these files must be returned through an API route.
     */
    public function serveRemovedBackground(string $filename)
    {
        $decodedFilename = rawurldecode($filename);

        // Only a single file name is accepted. This blocks directory
        // traversal, encoded slashes, backslashes and null-byte injection.
        if (
            $decodedFilename === '' ||
            $decodedFilename !== basename($decodedFilename) ||
            str_contains($decodedFilename, '..') ||
            str_contains($decodedFilename, '/') ||
            str_contains($decodedFilename, '\\') ||
            str_contains($decodedFilename, "\0")
        ) {
            return response()->json([
                'success' => false,
                'message' => 'Invalid background image filename.',
            ], 400);
        }

        $extension = strtolower(pathinfo($decodedFilename, PATHINFO_EXTENSION));
        $allowedExtensions = ['png', 'jpg', 'jpeg', 'webp'];

        if (!in_array($extension, $allowedExtensions, true)) {
            return response()->json([
                'success' => false,
                'message' => 'Unsupported background image format.',
            ], 415);
        }

        $relativePath = 'designer/removed-backgrounds/' . $decodedFilename;
        $isExplicitPrivate = StorageObject::query()
            ->where('key_hash', hash('sha256', $relativePath))
            ->where('visibility', StorageObject::VISIBILITY_PRIVATE)
            ->where('status', StorageObject::STATUS_STORED)
            ->exists();

        if ($isExplicitPrivate) {
            return response()->json([
                'success' => false,
                'message' => 'This private asset requires an authenticated signed URL.',
            ], 403);
        }

        $objectStorage = app(ObjectStorageService::class);
        $resolvedDisk = $objectStorage->resolveReadableDisk(null, $relativePath, true);

        if (!$resolvedDisk) {
            return response()->json([
                'success' => false,
                'message' => 'Removed background image not found.',
            ], 404);
        }

        $mimeType = match ($extension) {
            'png' => 'image/png',
            'jpg', 'jpeg' => 'image/jpeg',
            'webp' => 'image/webp',
            default => 'application/octet-stream',
        };

        return $objectStorage->streamResponse(
            disk: $resolvedDisk,
            key: $relativePath,
            mimeType: $mimeType,
            downloadFilename: $decodedFilename,
            inline: true,
            cors: true
        );
    }

    public function serveStorage(string $path)
    {
        $rawPath = urldecode($path);

        // Prevent directory traversal and null byte injections
        if (str_contains($rawPath, '..') || str_contains($rawPath, "\0") || str_contains($rawPath, '\\')) {
            return response()->json([
                'success' => false,
                'message' => 'Invalid storage path.',
            ], 403);
        }

        $cleanPath = ltrim(preg_replace('#^(storage/|storage/app/public/|public/storage/)?#i', '', trim($rawPath)), '/');

        // Block strictly private archival/export paths or explicit private StorageObjects from unauthenticated public serving
        $lowerClean = strtolower($cleanPath);
        $blockedPrefixes = TemplateImageService::PRIVATE_PATH_PREFIXES;
        foreach ($blockedPrefixes as $blocked) {
            if (str_starts_with($lowerClean, $blocked)) {
                return response()->json([
                    'success' => false,
                    'message' => 'This private asset requires an authenticated signed URL.',
                ], 403);
            }
        }

        $isPrivateTracked = StorageObject::query()
            ->where('key_hash', hash('sha256', $cleanPath))
            ->where('visibility', StorageObject::VISIBILITY_PRIVATE)
            ->where('status', StorageObject::STATUS_STORED)
            ->exists();
        if ($isPrivateTracked) {
            return response()->json([
                'success' => false,
                'message' => 'This private asset requires an authenticated signed URL.',
            ], 403);
        }

        // Only expose permitted designer/product storage directories
        $topDir = explode('/', $cleanPath)[0] ?? '';
        $allowedDirectories = [
            'designer',
            'templates',
            'artworks',
            'products',
            'categories',
            'banners',
            'fonts',
            'proofs',
            'images',
            'uploads',
        ];

        if (!in_array(strtolower($topDir), $allowedDirectories, true)) {
            return response()->json([
                'success' => false,
                'message' => 'Access to this storage directory is not permitted.',
            ], 403);
        }

        $objectStorage = app(ObjectStorageService::class);
        $preferPublic = !str_starts_with($lowerClean, 'designer/canvas-images/')
            && !str_starts_with($lowerClean, 'designer/psd-assets/')
            && !str_starts_with($lowerClean, 'designer/processed/')
            && !str_starts_with($lowerClean, 'images/');

        $resolvedDisk = $objectStorage->resolveReadableDisk(null, $cleanPath, $preferPublic);

        if (!$resolvedDisk) {
            return response()->json([
                'success' => false,
                'message' => 'Storage asset not found.',
            ], 404);
        }

        $extension = strtolower(pathinfo($cleanPath, PATHINFO_EXTENSION));
        $mimeType = match ($extension) {
            'svg' => 'image/svg+xml',
            'png' => 'image/png',
            'jpg', 'jpeg' => 'image/jpeg',
            'webp' => 'image/webp',
            'gif' => 'image/gif',
            'pdf' => 'application/pdf',
            'tif', 'tiff' => 'image/tiff',
            'woff2' => 'font/woff2',
            'woff' => 'font/woff',
            'ttf' => 'font/ttf',
            'otf' => 'font/otf',
            default => Storage::disk($resolvedDisk)->mimeType($cleanPath) ?: 'application/octet-stream',
        };

        return $objectStorage->streamResponse(
            disk: $resolvedDisk,
            key: $cleanPath,
            mimeType: $mimeType,
            downloadFilename: basename($cleanPath),
            inline: true,
            cors: true
        );
    }

    /**
     * Secure same-origin image proxy for external & local artwork assets.
     * Prevents browser canvas tainting by ensuring CORS headers are always attached.
     */
    public function proxyImage(Request $request)
    {
        $target = (string) ($request->query('url') ?? $request->query('path') ?? '');
        $target = trim($target);

        if (empty($target)) {
            return response()->json([
                'success' => false,
                'message' => 'Missing url or path parameter.',
            ], 400);
        }

        // Public template exports that only retained a temporary provider URL.
        // Match the entire URL and asset ID. Never substitute another image.
        if (preg_match('~^https://api\.magnific\.com/v1/ai/beta/images/download/([a-f0-9-]{36})/high\.png$~D', $target, $match)) {
            $storage = app(ObjectStorageService::class);
            foreach (['png', 'jpg', 'jpeg', 'webp'] as $extension) {
                $key = 'designer/removed-backgrounds/magnific-' . $match[1] . '.' . $extension;
                if ($disk = $storage->resolveReadableDisk(null, $key, false)) {
                    $mime = Storage::disk($disk)->mimeType($key) ?: match ($extension) {
                        'jpg', 'jpeg' => 'image/jpeg',
                        'webp' => 'image/webp',
                        default => 'image/png',
                    };
                    if (str_starts_with($mime, 'image/')) {
                        return $storage->streamResponse($disk, $key, $mime, inline: true, cors: true);
                    }
                }
            }
            $copy = resource_path('template-assets/magnific/' . $match[1] . '.png');
            if (is_file($copy) && is_readable($copy)) {
                return response()->stream(function () use ($copy): void {
                    $stream = fopen($copy, 'rb');
                    if (is_resource($stream)) {
                        fpassthru($stream);
                        fclose($stream);
                    }
                }, 200, [
                    'Content-Type' => 'image/png',
                    'X-Content-Type-Options' => 'nosniff',
                    'Access-Control-Allow-Origin' => '*',
                    'Cache-Control' => 'public, max-age=86400',
                ]);
            }
        }

        // Old templates also contain absolute first-party image URLs. Resolve
        // their keys through storage instead of making an HTTP call back to nginx.
        $cdn = rtrim((string) config('filesystems.disks.r2_public.url'), '/');
        $publicCdn = $cdn !== '' && str_starts_with($target, $cdn . '/');
        if (!preg_match('/[?&](?:signature|X-Amz-Signature)=/i', $target)) {
            if ($publicCdn) {
                $target = '/storage/' . substr(explode('?', $target, 2)[0], strlen($cdn) + 1);
            } elseif (preg_match('~^https?://(?:(?:www|artwork)\.)?(?:erryimprints|printecommerce)\.com\.au/((?:(?:api/v1/)?storage/|public/storage/)?(?:designer/(?!proxy-image)|templates/|images/|products/)[^?#]+)(?:\?[^#]*)?$~iD', $target, $match)) {
                $target = '/' . $match[1];
            }
        }

        // 1. Direct local / R2 storage path or URL
        if (
            str_starts_with($target, '/') ||
            str_starts_with($target, 'storage/') ||
            str_starts_with($target, 'products/') ||
            preg_match('#^https?://(localhost|127\.0\.0\.1)(:\d+)?/(?:api/v1/)?storage/(.+)$#i', $target, $localMatches)
        ) {
            $storageRelative = isset($localMatches[3])
                ? $localMatches[3]
                : preg_replace('#^/?(?:(?:api/v1/)?storage/(?:app/public/)?|public/storage/)?#i', '', $target);

            $relative = ltrim(rawurldecode((string) $storageRelative), '/');

            if (str_contains($relative, '..') || str_contains($relative, "\0") || str_contains($relative, '\\')) {
                return response()->json(['success' => false, 'message' => 'Invalid asset path.'], 403);
            }

            $lowerRelative = strtolower($relative);
            foreach (TemplateImageService::PRIVATE_PATH_PREFIXES as $blocked) {
                if (str_starts_with($lowerRelative, $blocked)) {
                    return response()->json(['success' => false, 'message' => 'This private asset cannot be proxied.'], 403);
                }
            }
            if (StorageObject::query()
                ->where('key_hash', hash('sha256', $relative))
                ->where('visibility', StorageObject::VISIBILITY_PRIVATE)
                ->where('status', StorageObject::STATUS_STORED)
                ->exists()) {
                return response()->json(['success' => false, 'message' => 'This private asset cannot be proxied.'], 403);
            }

            $publicRoot = realpath(storage_path('app/public'));
            $localFilePath = $publicRoot && $relative !== ''
                ? realpath($publicRoot . DIRECTORY_SEPARATOR . $relative)
                : false;

            if ($publicRoot !== false && $localFilePath !== false) {
                $rootPrefix = $publicRoot . DIRECTORY_SEPARATOR;
                $insidePublicStorage = DIRECTORY_SEPARATOR === '\\'
                    ? strncasecmp($localFilePath, $rootPrefix, strlen($rootPrefix)) === 0
                    : str_starts_with($localFilePath, $rootPrefix);

                if (!$insidePublicStorage) {
                    return response()->json(['success' => false, 'message' => 'Asset is outside public storage.'], 403);
                }
            }

            if ($localFilePath !== false && is_file($localFilePath)) {
                $ext = strtolower(pathinfo($localFilePath, PATHINFO_EXTENSION));
                $fontMimes = [
                    'otf' => 'font/otf',
                    'ttf' => 'font/ttf',
                    'woff' => 'font/woff',
                    'woff2' => 'font/woff2',
                ];
                $mimeType = $fontMimes[$ext] ?? (mime_content_type($localFilePath) ?: 'image/png');
                if (!$this->isProxyAssetType($mimeType)) {
                    return response()->json(['success' => false, 'message' => 'Unsupported asset type.'], 415);
                }
                return response()->file($localFilePath, [
                    'X-Content-Type-Options' => 'nosniff',
                    'Content-Security-Policy' => "sandbox; default-src 'none'; style-src 'unsafe-inline'",
                    'Content-Type' => $mimeType,
                    'Access-Control-Allow-Origin' => '*',
                    'Access-Control-Allow-Methods' => 'GET, HEAD, OPTIONS',
                    'Access-Control-Allow-Headers' => '*',
                    'Cache-Control' => 'public, max-age=86400',
                ]);
            }

            // R2 / faked / legacy Laravel disk fallback for stored relative paths
            $objectStorage = app(ObjectStorageService::class);
            $preferPublic = !str_starts_with($lowerRelative, 'designer/canvas-images/')
                && !str_starts_with($lowerRelative, 'designer/psd-assets/')
                && !str_starts_with($lowerRelative, 'designer/processed/')
                && !str_starts_with($lowerRelative, 'images/');
            if ($publicCdn) {
                // A public CDN URL must never select the private bucket.
                $resolvedDisk = null;
                foreach (['r2_public', 'public'] as $publicDisk) {
                    try {
                        if (Storage::disk($publicDisk)->exists($relative)) {
                            $resolvedDisk = $publicDisk;
                            break;
                        }
                    } catch (\Throwable) {
                        // The local public copy may still exist during migration.
                    }
                }
            } else {
                $resolvedDisk = $objectStorage->resolveReadableDisk(null, $relative, $preferPublic);
            }
            if ($resolvedDisk && $resolvedDisk !== 'local') {
                $ext = strtolower(pathinfo($relative, PATHINFO_EXTENSION));
                $fontMimes = [
                    'otf' => 'font/otf',
                    'ttf' => 'font/ttf',
                    'woff' => 'font/woff',
                    'woff2' => 'font/woff2',
                    'svg' => 'image/svg+xml',
                ];
                $mimeType = $fontMimes[$ext] ?? (Storage::disk($resolvedDisk)->mimeType($relative) ?: 'image/png');
                if (!$this->isProxyAssetType($mimeType)) {
                    return response()->json(['success' => false, 'message' => 'Unsupported asset type.'], 415);
                }
                return $objectStorage->streamResponse(
                    disk: $resolvedDisk,
                    key: $relative,
                    mimeType: $mimeType,
                    downloadFilename: basename($relative),
                    inline: true,
                    cors: true
                );
            }
            return response()->json(['success' => false, 'message' => 'Image missing from template storage.'], 404);
        }

        // 2. Validate URL domain against allowed artwork & storage origins
        if (!preg_match('#^https?://#i', $target)) {
            return response()->json([
                'success' => false,
                'message' => 'Invalid image URL provided.',
            ], 400);
        }

        $allowedHosts = array_filter([
            'erryimprints.com.au',
            'artwork.erryimprints.com.au',
            'artwork.printecommerce.com.au',
            'printecommerce.com.au',
            parse_url(config('app.url', ''), PHP_URL_HOST),
            parse_url(config('filesystems.disks.r2.url', ''), PHP_URL_HOST),
            parse_url(config('filesystems.disks.r2_public.url', ''), PHP_URL_HOST),
            parse_url(config('filesystems.disks.r2_private.endpoint', ''), PHP_URL_HOST),
            parse_url(config('filesystems.disks.s3.url', ''), PHP_URL_HOST),
            // Trusted stock-image providers. The boundary-safe suffix check
            // below also permits their CDN subdomains, such as
            // cdn.pixabay.com and images.pexels.com.
            'pixabay.com',
            'pexels.com',
            'freepik.com',
            'flaticon.com',
            'b2bpic.net',
            'magnific.com',
            'downloadscdn6.magnific.com',
        ]);

        if (env('ALLOWED_IMAGE_PROXY_DOMAINS')) {
            $extraDomains = array_values(array_filter(array_map(
                static fn (string $domain): string => strtolower(trim($domain)),
                explode(',', (string) env('ALLOWED_IMAGE_PROXY_DOMAINS'))
            )));
            $allowedHosts = array_merge($allowedHosts, $extraDomains);
        }

        $isAllowedOrigin = static function ($uri) use ($allowedHosts): bool {
            $host = strtolower($uri->getHost());
            if (!in_array($uri->getScheme(), ['http', 'https'], true)
                || $uri->getUserInfo() !== ''
                || !in_array($uri->getPort(), [null, 80, 443], true)
                || in_array($host, ['localhost', '127.0.0.1'], true)
                || filter_var(trim($host, '[]'), FILTER_VALIDATE_IP)) {
                return false;
            }

            foreach ($allowedHosts as $allowed) {
                $allowed = strtolower(trim((string) $allowed));
                if ($allowed !== '' && ($host === $allowed || str_ends_with($host, '.' . $allowed))) {
                    return true;
                }
            }
            return false;
        };

        try {
            $isAllowedHost = $isAllowedOrigin(new \GuzzleHttp\Psr7\Uri($target));
        } catch (\InvalidArgumentException) {
            $isAllowedHost = false;
        }

        if (!$isAllowedHost) {
            return response()->json([
                'success' => false,
                'message' => 'Requested image domain is not in the allowed storage whitelist.',
            ], 403);
        }

        try {
            $response = \Illuminate\Support\Facades\Http::timeout(10)->withOptions([
                'allow_redirects' => [
                    'max' => 3,
                    'protocols' => ['http', 'https'],
                    'on_redirect' => static function ($request, $response, $uri) use ($isAllowedOrigin): void {
                        if (!$isAllowedOrigin($uri)) {
                            throw new \RuntimeException('Redirect destination is not an approved asset origin.');
                        }
                    },
                ],
            ])->get($target);

            if (!$response->successful()) {
                return response()->json([
                    'success' => false,
                    'message' => 'Failed to fetch remote image from storage provider.',
                ], $response->status());
            }

            $contentType = $response->header('Content-Type') ?? 'image/png';

            if (!$this->isProxyAssetType($contentType)) {
                return response()->json(['success' => false, 'message' => 'Unsupported asset type.'], 415);
            }

            return response($response->body(), 200, [
                'X-Content-Type-Options' => 'nosniff',
                'Content-Security-Policy' => "sandbox; default-src 'none'; style-src 'unsafe-inline'",
                'Content-Type' => $contentType,
                'Access-Control-Allow-Origin' => '*',
                'Access-Control-Allow-Methods' => 'GET, HEAD, OPTIONS',
                'Access-Control-Allow-Headers' => '*',
                'Cache-Control' => 'public, max-age=86400',
            ]);
        } catch (\Throwable $e) {
            return response()->json([
                'success' => false,
                'message' => 'Could not load the requested image asset.',
            ], 500);
        }
    }

    private function isProxyAssetType(string $contentType): bool
    {
        $mime = strtolower(trim(explode(';', $contentType)[0]));

        return str_starts_with($mime, 'image/')
            || str_starts_with($mime, 'font/')
            || in_array($mime, ['application/octet-stream', 'application/font-woff', 'application/x-font-ttf', 'application/vnd.ms-fontobject'], true);
    }
}
