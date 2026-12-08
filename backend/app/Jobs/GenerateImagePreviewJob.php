<?php

namespace App\Jobs;

use App\Services\Storage\ImagePreviewService;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Queue\SerializesModels;

class GenerateImagePreviewJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $tries = 3;
    public int $timeout = 120;

    public function __construct(
        public readonly string $storageObjectId
    ) {
        $this->onQueue('media');
    }

    public function handle(ImagePreviewService $previewService): void
    {
        $previewService->generateForStorageObject($this->storageObjectId);
    }
}
