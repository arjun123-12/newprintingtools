<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    /**
     * Index definitions keyed by table: [indexName => [columns...]]
     *
     * @return array<string, array<string, array<int, string>>>
     */
    private function indexMap(): array
    {
        return [
            'categories' => [
                'categories_active_deleted_sort_idx' => ['is_active', 'deleted_at', 'sort_order'],
                'categories_deleted_at_idx' => ['deleted_at'],
            ],
            'products' => [
                'products_active_deleted_created_idx' => ['is_active', 'deleted_at', 'created_at'],
                'products_deleted_at_idx' => ['deleted_at'],
            ],
            'product_images' => [
                'product_images_prod_feat_sort_idx' => ['product_id', 'is_featured', 'sort_order'],
                'product_images_prod_side_idx' => ['product_id', 'side'],
            ],
            'product_sides' => [
                'product_sides_prod_sort_idx' => ['product_id', 'sort_order'],
            ],
            'design_templates' => [
                'design_templates_active_created_idx' => ['is_active', 'created_at'],
            ],
            'design_assets' => [
                'design_assets_active_type_cat_sort_idx' => ['is_active', 'asset_type', 'category_id', 'sort_order'],
            ],
            'artworks' => [
                'artworks_src_user_updated_idx' => ['source_type', 'user_id', 'updated_at'],
                'artworks_src_sess_updated_idx' => ['source_type', 'session_id', 'updated_at'],
                'artworks_created_at_idx' => ['created_at'],
            ],
            'orders' => [
                'orders_created_at_idx' => ['created_at'],
                'orders_status_created_idx' => ['status', 'created_at'],
                'orders_pay_status_created_idx' => ['payment_status', 'created_at'],
            ],
            'order_items' => [
                'order_items_prod_status_created_idx' => ['production_status', 'created_at'],
            ],
            'payments' => [
                'payments_order_status_created_idx' => ['order_id', 'status', 'created_at'],
                'payments_gateway_idx' => ['gateway'],
            ],
            'users' => [
                'users_role_created_idx' => ['role', 'created_at'],
            ],
            'design_exports' => [
                'design_exports_user_status_idx' => ['user_id', 'status'],
                'design_exports_sess_status_idx' => ['session_id', 'status'],
            ],
            'design_images' => [
                'design_images_checksum_upscale_idx' => ['file_checksum', 'upscale_status', 'upscale_factor'],
            ],
            'customer_enquiries' => [
                'customer_enquiries_product_idx' => ['product_id'],
            ],
        ];
    }

    public function up(): void
    {
        foreach ($this->indexMap() as $tableName => $indexes) {
            if (!Schema::hasTable($tableName)) {
                continue;
            }

            foreach ($indexes as $indexName => $columns) {
                $allExist = true;
                foreach ($columns as $col) {
                    if (!Schema::hasColumn($tableName, $col)) {
                        $allExist = false;
                        break;
                    }
                }
                if (!$allExist || Schema::hasIndex($tableName, $indexName)) {
                    continue;
                }

                Schema::table($tableName, function (Blueprint $table) use ($columns, $indexName): void {
                    $table->index($columns, $indexName);
                });
            }
        }
    }

    public function down(): void
    {
        foreach ($this->indexMap() as $tableName => $indexes) {
            if (!Schema::hasTable($tableName)) {
                continue;
            }

            foreach (array_keys($indexes) as $indexName) {
                if (!Schema::hasIndex($tableName, $indexName)) {
                    continue;
                }

                Schema::table($tableName, function (Blueprint $table) use ($indexName): void {
                    $table->dropIndex($indexName);
                });
            }
        }
    }
};
