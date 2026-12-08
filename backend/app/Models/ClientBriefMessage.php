<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class ClientBriefMessage extends Model
{
    protected $fillable = ['client_brief_id', 'author', 'message', 'attachment_path', 'attachment_disk', 'attachment_name', 'attachment_mime_type'];

    protected $appends = ['attachment_url'];

    public function getAttachmentUrlAttribute(): ?string
    {
        if (!$this->attachment_path) {
            return null;
        }

        $storage = app(\App\Services\Storage\ObjectStorageService::class);
        if ($storage->isR2Disk($this->attachment_disk)) {
            return $storage->presignedDownloadUrl($this->attachment_disk, $this->attachment_path, $this->attachment_name, 15, true);
        }

        return url('/storage/' . ltrim($this->attachment_path, '/'));
    }

    public function clientBrief(): BelongsTo
    {
        return $this->belongsTo(ClientBrief::class);
    }
}
