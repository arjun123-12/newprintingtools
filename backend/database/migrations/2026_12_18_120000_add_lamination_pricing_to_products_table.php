<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        if (Schema::hasTable('products') && !Schema::hasColumn('products', 'lamination_pricing')) {
            Schema::table('products', function (Blueprint $table) {
                $table->json('lamination_pricing')->nullable()->after('folding_pricing');
            });
        }
    }

    public function down(): void
    {
        if (Schema::hasTable('products') && Schema::hasColumn('products', 'lamination_pricing')) {
            Schema::table('products', function (Blueprint $table) {
                $table->dropColumn('lamination_pricing');
            });
        }
    }
};
