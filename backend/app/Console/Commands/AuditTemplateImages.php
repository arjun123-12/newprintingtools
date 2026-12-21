<?php

namespace App\Console\Commands;

use App\Models\DesignTemplate;
use App\Services\Designer\TemplateImageService;
use Illuminate\Console\Command;
use Illuminate\Support\Str;

class AuditTemplateImages extends Command
{
    protected $signature = 'templates:audit-images
        {--json : Output full structured audit report as JSON}
        {--snapshots= : Read archived template responses under storage/framework/testing instead of the database}';

    protected $description = 'Read-only production audit of template image references, R2 persistence, Magnific URLs, disk mismatches, and validation errors';

    public function handle(TemplateImageService $templateImages): int
    {
        $summary = [
            'total_templates' => 0,
            'valid_r2_references' => 0,
            'legacy_magnific_urls' => 0,
            'recoverable_images' => 0,
            'missing_images' => 0,
            'affected_template_ids' => [],
            'storage_disk_mismatches' => [],
            'validation_errors' => [],
            'templates' => [],
        ];

        $snapshotFolder = $this->option('snapshots');
        if ($snapshotFolder !== null) {
            if (!preg_match('/^[a-zA-Z0-9_-]+$/D', (string) $snapshotFolder)) {
                $this->error('Invalid snapshots folder name.');
                return self::INVALID;
            }

            $files = glob(storage_path("framework/testing/{$snapshotFolder}/*.json.gz")) ?: [];
            foreach ($files as $file) {
                $decoded = json_decode((string) gzdecode((string) file_get_contents($file)), true);
                $data = $decoded['data'] ?? null;
                if (!is_array($data) || empty($data['id']) || !Str::isUuid((string) $data['id'])) {
                    continue;
                }
                $virtual = new DesignTemplate();
                $virtual->forceFill([
                    'id' => $data['id'],
                    'name' => $data['name'] ?? 'Snapshot Template',
                    'is_active' => (bool) ($data['is_active'] ?? true),
                    'canvas_json' => $data['canvas_json'] ?? null,
                    'back_canvas_json' => $data['back_canvas_json'] ?? null,
                    'artwork_config' => $data['artwork_config'] ?? null,
                    'thumbnail_url' => $data['thumbnail_url'] ?? null,
                    'storage_disk' => $data['storage_disk'] ?? null,
                ]);
                $virtual->setRelation('pages', collect($data['pages'] ?? [])->map(function ($pageData) {
                    return (object) ['canvas_json' => is_array($pageData) ? ($pageData['canvas_json'] ?? $pageData) : null];
                }));
                $this->recordTemplateAudit($summary, $templateImages->auditTemplateReadOnly($virtual));
            }
        } else {
            foreach (DesignTemplate::query()->with('pages')->lazyById(25) as $template) {
                $this->recordTemplateAudit($summary, $templateImages->auditTemplateReadOnly($template));
            }
        }

        $summary['affected_template_ids'] = array_values(array_unique($summary['affected_template_ids']));

        if ($this->option('json')) {
            $this->line((string) json_encode($summary, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));
            return self::SUCCESS;
        }

        $this->info('Template Image Persistence Audit (Read-Only)');
        $this->table(
            ['Metric', 'Count'],
            [
                ['Total Templates', $summary['total_templates']],
                ['Valid R2 / Storage References', $summary['valid_r2_references']],
                ['Legacy Magnific URLs', $summary['legacy_magnific_urls']],
                ['Recoverable Images (Verified Backup Exists)', $summary['recoverable_images']],
                ['Missing Images', $summary['missing_images']],
                ['Affected Templates', count($summary['affected_template_ids'])],
                ['Storage Disk Mismatches', count($summary['storage_disk_mismatches'])],
                ['Validation Errors', count($summary['validation_errors'])],
            ]
        );

        if (!empty($summary['affected_template_ids'])) {
            $this->warn('Affected template IDs: ' . implode(', ', $summary['affected_template_ids']));
        }

        if (!empty($summary['validation_errors'])) {
            foreach ($summary['validation_errors'] as $err) {
                $this->line(" - Validation Error [{$err['template_id']}]: {$err['message']}");
            }
        }

        if (!empty($summary['storage_disk_mismatches'])) {
            foreach ($summary['storage_disk_mismatches'] as $mismatch) {
                $this->line(" - Disk Mismatch [{$mismatch['template_id']}]: {$mismatch['object_key']} (declared={$mismatch['declared_disk']}, actual={$mismatch['actual_disk']})");
            }
        }

        return self::SUCCESS;
    }

    /**
     * @param array<string, mixed> $summary
     * @param array<string, mixed> $result
     */
    private function recordTemplateAudit(array &$summary, array $result): void
    {
        $summary['total_templates']++;
        $summary['valid_r2_references'] += (int) $result['valid_r2_references'];
        $summary['legacy_magnific_urls'] += (int) $result['legacy_magnific_urls'];
        $summary['recoverable_images'] += (int) $result['recoverable_images'];
        $summary['missing_images'] += (int) $result['missing_images'];

        if (!empty($result['affected'])) {
            $summary['affected_template_ids'][] = $result['template_id'];
        }

        foreach ($result['disk_mismatches'] as $mismatch) {
            $summary['storage_disk_mismatches'][] = array_merge($mismatch, [
                'template_id' => $result['template_id'],
            ]);
        }

        foreach ($result['validation_errors'] as $msg) {
            $summary['validation_errors'][] = [
                'template_id' => $result['template_id'],
                'message' => $msg,
            ];
        }

        if (!empty($result['affected'])) {
            $summary['templates'][] = $result;
        }
    }
}
