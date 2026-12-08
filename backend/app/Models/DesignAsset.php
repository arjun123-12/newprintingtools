<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Support\Facades\Storage;

class DesignAsset extends Model
{
    use HasFactory, HasUuids;

    protected $fillable = [
        'category_id',
        'name',
        'slug',
        'asset_type',
        'file_path',
        'storage_disk',
        'file_url',
        'thumbnail_path',
        'thumbnail_url',
        'fabric_json',
        'metadata',
        'provider',
        'provider_asset_id',
        'license_name',
        'attribution',
        'is_active',
        'sort_order',
    ];

    protected $casts = [
        'fabric_json' => 'array',
        'metadata' => 'array',
        'is_active' => 'boolean',
        'sort_order' => 'integer',
    ];

    protected $appends = [
        'path',
        'asset_url',
        'asset_thumbnail_url',
    ];
    protected $attributes = [
    'provider' => 'admin',
    'is_active' => true,
    'sort_order' => 0,
];

    public function category(): BelongsTo
    {
        return $this->belongsTo(
            DesignAssetCategory::class,
            'category_id'
        );
    }

    public function getPathAttribute(): ?string
    {
        return $this->file_path;
    }

    public function getAssetUrlAttribute(): ?string
    {
        if (!empty($this->file_url)) {
            return $this->file_url;
        }

        if (!empty($this->file_path)) {
            return app(\App\Services\Storage\ObjectStorageService::class)->publicUrl(
                $this->storage_disk ?: 'public',
                $this->file_path
            );
        }

        return null;
    }

    public function getAssetThumbnailUrlAttribute(): ?string
    {
        if (!empty($this->thumbnail_url)) {
            return $this->thumbnail_url;
        }

        if (!empty($this->thumbnail_path)) {
            return app(\App\Services\Storage\ObjectStorageService::class)->publicUrl(
                $this->storage_disk ?: 'public',
                $this->thumbnail_path
            );
        }

        return null;
    }
}