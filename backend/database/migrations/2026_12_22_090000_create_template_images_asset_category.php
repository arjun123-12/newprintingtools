<?php

use App\Models\DesignAsset;
use App\Models\DesignAssetCategory;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        $category = DesignAssetCategory::firstOrCreate(
            ['slug' => 'template-images'],
            [
                'name' => 'Template Images',
                'asset_type' => 'photo',
                'description' => 'Images processed for use in design templates, including background-removed images.',
                // This category is an admin archive, not a public asset feed.
                'is_active' => false,
                'sort_order' => 999,
            ]
        );

        // Import existing background-removal outputs into the new admin view.
        if (!Schema::hasTable('storage_objects') || !Schema::hasColumn('design_assets', 'storage_disk')) {
            return;
        }

        DB::table('storage_objects')
            ->where('category', 'designer_asset')
            ->where('object_key', 'like', 'designer/removed-backgrounds/%')
            ->where('status', 'stored')
            ->orderBy('id')
            ->chunk(250, function ($objects) use ($category): void {
                foreach ($objects as $object) {
                    $filename = basename($object->object_key);
                    $slug = 'template-image-' . substr(hash('sha256', $object->disk . ':' . $object->object_key), 0, 40);

                    DesignAsset::firstOrCreate(
                        ['slug' => $slug],
                        [
                            'category_id' => $category->id,
                            'name' => 'Background removed image ' . $filename,
                            'asset_type' => 'photo',
                            'file_path' => $object->object_key,
                            'storage_disk' => $object->disk,
                            'file_url' => url('/api/v1/designer/removed-backgrounds/' . rawurlencode($filename)),
                            'metadata' => array_merge(
                                json_decode($object->metadata ?? '[]', true) ?: [],
                                ['template_images_archive' => true]
                            ),
                            'provider' => 'magnific',
                            'provider_asset_id' => null,
                            'is_active' => false,
                            'sort_order' => 0,
                        ]
                    );
                }
            });
    }

    public function down(): void
    {
        $category = DesignAssetCategory::where('slug', 'template-images')->first();
        if (!$category) {
            return;
        }

        DesignAsset::where('category_id', $category->id)
            ->where('metadata->template_images_archive', true)
            ->delete();
        if (!$category->assets()->exists()) {
            $category->delete();
        }
    }
};
