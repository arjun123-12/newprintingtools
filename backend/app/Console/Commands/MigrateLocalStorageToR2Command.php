<?php

namespace App\Console\Commands;

use App\Models\Artwork;
use App\Models\ClientBriefFile;
use App\Models\ClientBriefMessage;
use App\Models\CustomerEnquiry;
use App\Models\CustomerEnquiryMessage;
use App\Models\CustomerUpload;
use App\Models\DesignAsset;
use App\Models\DesignExport;
use App\Models\DesignImage;
use App\Models\ProductImage;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Storage;
use RecursiveDirectoryIterator;
use RecursiveIteratorIterator;
use Throwable;

class MigrateLocalStorageToR2Command extends Command
{
    protected $signature = 'r2:migrate-local
        {--dry-run : Simulate migration without uploading or updating records}
        {--bucket=all : Scope migration to all, public, or private}
        {--limit=0 : Optional maximum number of files to process}
        {--update-db : Update storage_disk columns on matching database records without modifying local files}';

    protected $description = 'Safely migrate existing local files in storage/app into Cloudflare R2 public/private buckets without deleting local files.';

    public function handle(ObjectStorageService $storage): int
    {
        $dryRun = (bool) $this->option('dry-run');
        $bucketFilter = strtolower((string) $this->option('bucket'));
        $limit = max(0, (int) $this->option('limit'));
        $updateDb = (bool) $this->option('update-db');

        if (!in_array($bucketFilter, ['all', 'public', 'private'], true)) {
            $this->error('Invalid --bucket option. Use all, public, or private.');
            return self::FAILURE;
        }

        if (!$dryRun) {
            foreach (['r2_public', 'r2_private'] as $disk) {
                if (($bucketFilter === 'all' || ($bucketFilter === 'public' && $disk === 'r2_public') || ($bucketFilter === 'private' && $disk === 'r2_private'))
                    && !$storage->hasR2Credentials($disk)) {
                    $this->error("Cloudflare R2 credentials are incomplete for disk [{$disk}]. Check backend/.env or pass --dry-run.");
                    return self::FAILURE;
                }
            }
        }

        $stats = [
            'scanned' => 0,
            'public_matched' => 0,
            'private_matched' => 0,
            'uploaded' => 0,
            'would_upload' => 0,
            'already_in_r2' => 0,
            'db_updated' => 0,
            'errors' => 0,
        ];

        $roots = [
            ['disk' => 'public', 'path' => storage_path('app/public')],
            ['disk' => 'local', 'path' => storage_path('app')],
        ];

        $seenKeys = [];

        foreach ($roots as $root) {
            $basePath = $root['path'];
            if (!is_dir($basePath)) {
                continue;
            }

            $iterator = new RecursiveIteratorIterator(
                new RecursiveDirectoryIterator($basePath, RecursiveDirectoryIterator::SKIP_DOTS)
            );

            foreach ($iterator as $fileInfo) {
                if (!$fileInfo->isFile()) {
                    continue;
                }

                $fullPath = $fileInfo->getPathname();
                $relative = ltrim(str_replace(['\\', str_replace('\\', '/', $basePath)], ['/', ''], str_replace('\\', '/', $fullPath)), '/');

                if ($root['disk'] === 'local' && (str_starts_with($relative, 'public/') || str_starts_with($relative, 'temp/') || str_starts_with($relative, 'icc/'))) {
                    continue;
                }
                if ($relative === '.gitignore' || basename($relative) === '.DS_Store') {
                    continue;
                }
                if (isset($seenKeys[$relative])) {
                    continue;
                }
                $seenKeys[$relative] = true;

                [$targetVisibility, $category] = $this->classifyPath($relative);
                if ($bucketFilter !== 'all' && $bucketFilter !== $targetVisibility) {
                    continue;
                }

                $stats['scanned']++;
                if ($targetVisibility === 'public') {
                    $stats['public_matched']++;
                } else {
                    $stats['private_matched']++;
                }

                $targetDisk = $targetVisibility === 'public'
                    ? ObjectStorageService::DISK_R2_PUBLIC
                    : ObjectStorageService::DISK_R2_PRIVATE;

                if ($dryRun) {
                    $stats['would_upload']++;
                    if ($stats['would_upload'] <= 25) {
                        $this->line(sprintf('[DRY-RUN] %s -> %s (%s)', $relative, $targetDisk, $category));
                    }
                } else {
                    try {
                        if (Storage::disk($targetDisk)->exists($relative)) {
                            $stats['already_in_r2']++;
                        } else {
                            $mime = @mime_content_type($fullPath) ?: 'application/octet-stream';
                            $storage->putLocalFile(
                                localFilePath: $fullPath,
                                category: $category,
                                key: $relative,
                                mimeType: $mime,
                                originalName: basename($relative),
                                context: [
                                    'disk' => $targetDisk,
                                    'metadata' => ['migrated_from' => $root['disk']],
                                ]
                            );
                            $stats['uploaded']++;
                        }

                        if ($updateDb) {
                            $stats['db_updated'] += $this->syncDbRecordsForPath($relative, $targetDisk, $targetVisibility, $storage);
                        }
                    } catch (Throwable $e) {
                        $stats['errors']++;
                        $this->warn("Failed [{$relative}]: {$e->getMessage()}");
                    }
                }

                if ($limit > 0 && $stats['scanned'] >= $limit) {
                    break 2;
                }
            }
        }

        $this->newLine();
        $this->table(
            ['Metric', 'Count'],
            collect($stats)->map(fn ($v, $k) => [$k, $v])->values()->all()
        );

        if ($dryRun) {
            $this->info('Dry run complete. No files were uploaded and no existing local files or database rows were modified.');
        } else {
            $this->info('Migration pass complete. Existing local files were preserved intact.');
        }

        return $stats['errors'] > 0 ? self::FAILURE : self::SUCCESS;
    }

    /**
     * Classify a local relative path into [public|private, ObjectStorageService category].
     */
    private function classifyPath(string $relative): array
    {
        $lower = strtolower($relative);

        return match (true) {
            str_starts_with($lower, 'products/') => ['public', ObjectStorageService::CATEGORY_PRODUCT_IMAGE],
            str_starts_with($lower, 'categories/') => ['public', ObjectStorageService::CATEGORY_CATEGORY_IMAGE],
            str_starts_with($lower, 'banners/') => ['public', ObjectStorageService::CATEGORY_BANNER],
            str_starts_with($lower, 'fonts/'),
            str_starts_with($lower, 'designer/text/') => ['public', ObjectStorageService::CATEGORY_FONT],
            str_starts_with($lower, 'templates/'),
            str_starts_with($lower, 'artworks/thumb_') => ['public', ObjectStorageService::CATEGORY_TEMPLATE],
            str_starts_with($lower, 'proofs/') => ['public', ObjectStorageService::CATEGORY_PROOF],
            str_starts_with($lower, 'designer/frames/'),
            str_starts_with($lower, 'designer/shapes/'),
            str_starts_with($lower, 'designer/elements/'),
            str_starts_with($lower, 'designer/photos/'),
            str_starts_with($lower, 'designer/backgrounds/'),
            str_starts_with($lower, 'designer/thumbnails/'),
            str_starts_with($lower, 'designer/freepik/') => ['public', ObjectStorageService::CATEGORY_DESIGNER_ASSET],

            str_starts_with($lower, 'exports/') => ['private', ObjectStorageService::CATEGORY_PDF_EXPORT],
            str_starts_with($lower, 'saved-designs/') => ['private', ObjectStorageService::CATEGORY_SAVED_DESIGN],
            str_starts_with($lower, 'designer/private-psd-originals/'),
            str_starts_with($lower, 'psd/') => ['private', ObjectStorageService::CATEGORY_PSD_FILE],
            str_starts_with($lower, 'designer/canvas-images/'),
            str_starts_with($lower, 'designer/processed/'),
            str_starts_with($lower, 'designer/psd-assets/'),
            str_starts_with($lower, 'designer/removed-backgrounds/') => ['private', ObjectStorageService::CATEGORY_CANVAS_IMAGE],
            str_starts_with($lower, 'client-briefs/') => ['private', ObjectStorageService::CATEGORY_CLIENT_BRIEF],
            str_starts_with($lower, 'enquiries/') => ['private', ObjectStorageService::CATEGORY_ENQUIRY_ATTACHMENT],
            str_starts_with($lower, 'orders/') => ['private', ObjectStorageService::CATEGORY_ORDER_ATTACHMENT],
            str_starts_with($lower, 'web-projects/') => ['private', ObjectStorageService::CATEGORY_WEB_PROJECT],
            str_starts_with($lower, 'images/') => ['private', ObjectStorageService::CATEGORY_UPSCALED_IMAGE],
            default => ['private', ObjectStorageService::CATEGORY_CUSTOMER_ARTWORK],
        };
    }

    private function syncDbRecordsForPath(string $relative, string $disk, string $visibility, ObjectStorageService $storage): int
    {
        $updated = 0;

        $updated += ProductImage::where('storage_path', $relative)
            ->orWhere('url', 'like', "%/storage/{$relative}")
            ->update([
                'storage_disk' => $disk,
                'storage_path' => $relative,
            ]);

        $updated += DesignAsset::where('file_path', $relative)
            ->orWhere('thumbnail_path', $relative)
            ->update(['storage_disk' => $disk]);

        $updated += Artwork::where('storage_path', $relative)
            ->update(['storage_disk' => $disk]);

        $updated += DesignExport::where('file_path', $relative)
            ->update(['storage_disk' => $disk]);

        $updated += DesignImage::where('original_path', $relative)
            ->orWhere('upscaled_path', $relative)
            ->update(['storage_disk' => $disk]);

        $updated += CustomerUpload::where('file_path', $relative)
            ->update(['storage_disk' => $disk]);

        $updated += ClientBriefFile::where('file_path', $relative)
            ->update(['storage_disk' => $disk]);

        $updated += ClientBriefMessage::where('attachment_path', $relative)
            ->update(['attachment_disk' => $disk]);

        $updated += CustomerEnquiry::where('attachment_path', $relative)
            ->update(['attachment_disk' => $disk]);

        $updated += CustomerEnquiryMessage::where('attachment_path', $relative)
            ->update(['attachment_disk' => $disk]);

        if ($visibility === 'public') {
            $publicUrl = $storage->publicUrl($disk, $relative);
            ProductImage::where('storage_path', $relative)->update(['url' => $publicUrl]);
        }

        return $updated;
    }
}
