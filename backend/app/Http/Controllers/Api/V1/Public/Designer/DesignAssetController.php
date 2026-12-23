<?php

namespace App\Http\Controllers\Api\V1\Public\Designer;

use App\Http\Controllers\Controller;
use App\Models\DesignAsset;
use App\Models\DesignAssetCategory;
use App\Services\Cache\AppCacheService;
use Illuminate\Http\Request;
use Illuminate\Http\JsonResponse;

class DesignAssetController extends Controller
{
    public function index(Request $request): JsonResponse
    {
        $query = DesignAsset::with('category')
            ->where('is_active', true)
            ->whereDoesntHave('category', fn ($category) => $category->where('slug', 'template-images'));

        if ($request->has('search')) {
            $query->where('name', 'like', '%' . $request->search . '%');
        }
        
        if ($request->filled('asset_type') && $request->asset_type !== 'all') {
            $types = array_filter(explode(',', (string) $request->asset_type));
            if (count($types) > 1) {
                $query->whereIn('asset_type', $types);
            } elseif (count($types) === 1) {
                $query->where('asset_type', reset($types));
            }
        }

        if ($request->asset_type === 'text' && $request->has('font_files')) {
            $patterns = ['%.ttf', '%.otf', '%.woff', '%.woff2', '%.eot'];
            $fontFiles = $request->boolean('font_files');
            if (!$fontFiles) {
                // Old folder uploads also registered accompanying files as text assets.
                $query->whereNull('metadata->fontFileName');
            }
            $query->where(function ($paths) use ($patterns, $fontFiles) {
                if (!$fontFiles) $paths->whereNull('file_path')->orWhere(function ($nonFonts) use ($patterns) {
                    foreach ($patterns as $pattern) $nonFonts->whereRaw('LOWER(file_path) NOT LIKE ?', [$pattern]);
                });
                else foreach ($patterns as $pattern) $paths->orWhereRaw('LOWER(file_path) LIKE ?', [$pattern]);
            });
        }

        if ($request->has('category_id')) {
            $query->where('category_id', $request->category_id);
        }

        $perPage = $request->input('per_page', 24);
        
        // Sorting
        $sort = $request->input('sort', 'sort_order');
        if ($sort === 'newest') {
            $query->orderBy('created_at', 'desc');
        } elseif ($sort === 'oldest') {
            $query->orderBy('created_at', 'asc');
        } else {
            $query->orderBy('sort_order', 'asc')->orderBy('created_at', 'desc');
        }

        $cacheKey = 'assets:index:' . json_encode($request->only([
            'search', 'asset_type', 'font_files', 'category_id', 'per_page', 'sort', 'page',
        ]));

        $assets = app(AppCacheService::class)->remember(
            AppCacheService::NS_DESIGN_ASSETS,
            $cacheKey,
            300,
            fn () => $query->paginate($perPage)->toArray()
        );

        return response()->json([
            'success' => true,
            'data' => $assets,
        ])->header('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    }

    public function show(DesignAsset $asset): JsonResponse
    {
        if (!$asset->is_active || $asset->category?->slug === 'template-images') {
            return response()->json(['success' => false, 'message' => 'Asset not found or inactive.'], 404);
        }

        $data = app(AppCacheService::class)->remember(
            AppCacheService::NS_DESIGN_ASSETS,
            "assets:show:{$asset->id}",
            300,
            fn () => $asset->load('category')->toArray()
        );

        return response()->json([
            'success' => true,
            'data' => $data,
        ])->header('Cache-Control', 'public, max-age=60, stale-while-revalidate=120');
    }

    public function categories(Request $request): JsonResponse
    {
        $assetType = (string) $request->input('asset_type', '');
        $categories = app(AppCacheService::class)->remember(
            AppCacheService::NS_DESIGN_ASSETS,
            "assets:categories:{$assetType}",
            600,
            function () use ($request) {
                $query = DesignAssetCategory::where('is_active', true)
                    ->where('slug', '!=', 'template-images');

                if ($request->has('asset_type')) {
                    $query->where('asset_type', $request->asset_type);
                }

                return $query->orderBy('sort_order')->get()->toArray();
            }
        );

        return response()->json([
            'success' => true,
            'data' => $categories,
        ])->header('Cache-Control', 'public, max-age=60, stale-while-revalidate=120');
    }
}
