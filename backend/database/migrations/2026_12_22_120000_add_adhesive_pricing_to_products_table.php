<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        if (Schema::hasTable('products') && !Schema::hasColumn('products', 'adhesive_pricing')) {
            Schema::table('products', function (Blueprint $table) {
                $table->json('adhesive_pricing')->nullable()->after('lamination_pricing');
            });
        }
    }

    public function down(): void
    {
        if (Schema::hasTable('products') && Schema::hasColumn('products', 'adhesive_pricing')) {
            Schema::table('products', function (Blueprint $table) {
                $table->dropColumn('adhesive_pricing');
            });
        }
    }
};
