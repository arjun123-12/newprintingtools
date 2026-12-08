<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    /**
     * Run the migrations.
     */
    public function up(): void
    {
        if (!Schema::hasTable('storage_objects')) {
            Schema::create('storage_objects', function (Blueprint $table) {
                $table->uuid('id')->primary();
                $table->string('disk', 32)->index(); // r2_public, r2_private, public, local
                $table->string('bucket', 128)->nullable();
                $table->string('object_key', 1024);
                $table->char('key_hash', 64);
                $table->string('visibility', 16)->default('private')->index(); // public | private
                $table->string('category', 64)->index();
                $table->foreignId('user_id')->nullable()->constrained('users')->nullOnDelete();
                $table->string('session_id', 255)->nullable()->index();
                $table->string('owner_type', 128)->nullable();
                $table->string('owner_id', 64)->nullable();
                $table->string('original_name', 255);
                $table->string('mime_type', 150)->default('application/octet-stream');
                $table->string('extension', 24)->nullable();
                $table->unsignedBigInteger('size_bytes')->nullable();
                $table->char('checksum_sha256', 64)->nullable()->index();
                $table->string('etag', 128)->nullable();
                $table->string('public_url', 2048)->nullable();
                $table->string('status', 24)->default('stored')->index(); // pending, stored, replaced, deleted
                $table->json('metadata')->nullable();
                $table->timestamp('uploaded_at')->nullable();
                $table->uuid('replaced_by_id')->nullable();
                $table->timestamps();
                $table->softDeletes();

                $table->unique(['disk', 'key_hash'], 'storage_objects_disk_key_unique');
                $table->index(['owner_type', 'owner_id'], 'storage_objects_owner_index');
            });
        }

        $tableAdditions = [
            'design_exports' => ['storage_disk' => fn (Blueprint $t) => $t->string('storage_disk', 32)->nullable()->after('file_path')],
            'design_images' => ['storage_disk' => fn (Blueprint $t) => $t->string('storage_disk', 32)->nullable()->after('upscaled_path')],
            'customer_uploads' => ['storage_disk' => fn (Blueprint $t) => $t->string('storage_disk', 32)->nullable()->after('file_path')],
            'client_brief_files' => ['storage_disk' => fn (Blueprint $t) => $t->string('storage_disk', 32)->nullable()->after('file_path')],
            'client_brief_messages' => ['attachment_disk' => fn (Blueprint $t) => $t->string('attachment_disk', 32)->nullable()->after('attachment_path')],
            'customer_enquiries' => ['attachment_disk' => fn (Blueprint $t) => $t->string('attachment_disk', 32)->nullable()->after('attachment_path')],
            'customer_enquiry_messages' => ['attachment_disk' => fn (Blueprint $t) => $t->string('attachment_disk', 32)->nullable()->after('attachment_path')],
            'design_assets' => ['storage_disk' => fn (Blueprint $t) => $t->string('storage_disk', 32)->nullable()->after('file_path')],
            'design_templates' => ['storage_disk' => fn (Blueprint $t) => $t->string('storage_disk', 32)->nullable()->after('thumbnail_url')],
            'product_images' => [
                'storage_disk' => fn (Blueprint $t) => $t->string('storage_disk', 32)->nullable()->after('url'),
                'storage_path' => fn (Blueprint $t) => $t->string('storage_path', 1024)->nullable()->after('storage_disk'),
            ],
        ];

        foreach ($tableAdditions as $tableName => $columns) {
            if (!Schema::hasTable($tableName)) {
                continue;
            }
            Schema::table($tableName, function (Blueprint $table) use ($tableName, $columns) {
                foreach ($columns as $columnName => $definition) {
                    if (!Schema::hasColumn($tableName, $columnName)) {
                        $definition($table);
                    }
                }
            });
        }
    }

    /**
     * Reverse the migrations.
     */
    public function down(): void
    {
        $tableDrops = [
            'design_exports' => ['storage_disk'],
            'design_images' => ['storage_disk'],
            'customer_uploads' => ['storage_disk'],
            'client_brief_files' => ['storage_disk'],
            'client_brief_messages' => ['attachment_disk'],
            'customer_enquiries' => ['attachment_disk'],
            'customer_enquiry_messages' => ['attachment_disk'],
            'design_assets' => ['storage_disk'],
            'design_templates' => ['storage_disk'],
            'product_images' => ['storage_disk', 'storage_path'],
        ];

        foreach ($tableDrops as $tableName => $columns) {
            if (!Schema::hasTable($tableName)) {
                continue;
            }
            Schema::table($tableName, function (Blueprint $table) use ($tableName, $columns) {
                $existing = array_values(array_filter($columns, fn (string $col) => Schema::hasColumn($tableName, $col)));
                if ($existing !== []) {
                    $table->dropColumn($existing);
                }
            });
        }

        Schema::dropIfExists('storage_objects');
    }
};
