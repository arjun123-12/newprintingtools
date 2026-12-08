<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\MorphTo;
use Illuminate\Database\Eloquent\SoftDeletes;

class StorageObject extends Model
{
    use HasUuids, SoftDeletes;

    public const VISIBILITY_PUBLIC = 'public';
    public const VISIBILITY_PRIVATE = 'private';

    public const STATUS_PENDING = 'pending';
    public const STATUS_STORED = 'stored';
    public const STATUS_REPLACED = 'replaced';
    public const STATUS_DELETED = 'deleted';

    protected $fillable = [
        'disk',
        'bucket',
        'object_key',
        'key_hash',
        'visibility',
        'category',
        'user_id',
        'session_id',
        'owner_type',
        'owner_id',
        'original_name',
        'mime_type',
        'extension',
        'size_bytes',
        'checksum_sha256',
        'etag',
        'public_url',
        'status',
        'metadata',
        'uploaded_at',
        'replaced_by_id',
    ];

    protected $casts = [
        'size_bytes' => 'integer',
        'metadata' => 'array',
        'uploaded_at' => 'datetime',
    ];

    protected static function booted(): void
    {
        static::saving(function (StorageObject $object) {
            if (!empty($object->object_key)) {
                $normalized = ltrim(str_replace('\\', '/', $object->object_key), '/');
                $object->object_key = $normalized;
                $object->key_hash = hash('sha256', $normalized);
            }
        });
    }

    public function user(): BelongsTo
    {
        return $this->belongsTo(User::class);
    }

    public function owner(): MorphTo
    {
        return $this->morphTo();
    }

    public function isPublic(): bool
    {
        return $this->visibility === self::VISIBILITY_PUBLIC;
    }

    public function isPrivate(): bool
    {
        return !$this->isPublic();
    }
}
