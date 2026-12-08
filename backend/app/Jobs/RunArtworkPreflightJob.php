<?php

namespace App\Jobs;

use App\Models\Artwork;
use App\Services\Artwork\ArtworkValidationService;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Queue\SerializesModels;

class RunArtworkPreflightJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $tries = 2;
    public int $timeout = 180;

    public function __construct(
        public readonly string $artworkId
    ) {
        $this->onQueue('media');
    }

    public function handle(ArtworkValidationService $validationService): void
    {
        $artwork = Artwork::find($this->artworkId);
        if (!$artwork) {
            return;
        }

        $validationService->inspectArtwork($artwork);
    }
}
