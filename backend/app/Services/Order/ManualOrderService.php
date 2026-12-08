<?php

namespace App\Services\Order;

use App\Enums\OrderStatus;
use App\Enums\PaymentStatus;
use App\Models\Artwork;
use App\Models\ArtworkVersion;
use App\Models\CustomerRewardLedger;
use App\Models\Order;
use App\Models\OrderActivity;
use App\Models\OrderItem;
use App\Models\OrderReviewLink;
use App\Models\Product;
use App\Models\User;
use App\Services\Notification\OrderNotificationService;
use Exception;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;

class ManualOrderService
{
    public function __construct(
        protected OrderNotificationService $notificationService
    ) {}

    /**
     * Create (or reuse) a small customer-facing JPEG preview while retaining the
     * original uploaded artwork unchanged for print production.
     */
    public static function ensureCustomerProofPreview(string $disk, string $storagePath): ?array
    {
        if ((!function_exists('imagecreatefromstring') || !function_exists('imagejpeg')) && !class_exists(\Imagick::class)) {
            return null;
        }

        $disk = config("filesystems.disks.{$disk}") ? $disk : config('filesystems.default', 'public');
        $directory = trim(dirname($storagePath), '.\\/');
        $basename = pathinfo($storagePath, PATHINFO_FILENAME);
        $previewPath = ($directory !== '' ? $directory . '/' : '') . $basename . '.customer-preview.jpg';

        try {
            $storage = Storage::disk($disk);
            if ($storage->exists($previewPath)) {
                return ['storage_path' => $previewPath, 'disk' => $disk];
            }
            if (!$storage->exists($storagePath)) {
                return null;
            }

            $sourceBytes = $storage->get($storagePath);
            $imageInfo = @getimagesizefromstring($sourceBytes);
            if (!$imageInfo || empty($imageInfo[0]) || empty($imageInfo[1])) {
                return null;
            }

            [$width, $height] = [(int) $imageInfo[0], (int) $imageInfo[1]];
            $mime = strtolower((string) ($imageInfo['mime'] ?? ''));
            if (!in_array($mime, ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp'], true)) {
                return null;
            }

            // Avoid attempting to decode pathological images that could exhaust
            // the API worker. The full original remains available to staff.
            if ($width * $height > 120_000_000) {
                return null;
            }

            if (class_exists(\Imagick::class)) {
                $image = new \Imagick();
                $image->setResourceLimit(\Imagick::RESOURCETYPE_MEMORY, 256 * 1024 * 1024);
                $image->setResourceLimit(\Imagick::RESOURCETYPE_MAP, 256 * 1024 * 1024);
                $image->setResourceLimit(\Imagick::RESOURCETYPE_DISK, 512 * 1024 * 1024);
                $image->readImageBlob($sourceBytes);
                $image->setIteratorIndex(0);
                $image->setImageBackgroundColor('white');
                $image = $image->mergeImageLayers(\Imagick::LAYERMETHOD_FLATTEN);
                $image->thumbnailImage(2000, 2000, true, true);
                $image->setImageFormat('jpeg');
                $image->setImageCompressionQuality(82);
                $image->stripImage();
                $previewBytes = $image->getImageBlob();
                $image->clear();
                $image->destroy();
            } else {
                $memoryLimit = trim((string) ini_get('memory_limit'));
                $limitBytes = self::parseIniMemoryLimit($memoryLimit);
                $estimatedBytes = ($width * $height * 8) + strlen($sourceBytes) + memory_get_usage(true);
                if ($width * $height > 80_000_000 || ($limitBytes > 0 && $estimatedBytes > (int) ($limitBytes * 0.85))) {
                    return null;
                }

                $source = @imagecreatefromstring($sourceBytes);
                if ($source === false) {
                    return null;
                }

                $maxDimension = 2000;
                $scale = min(1, $maxDimension / $width, $maxDimension / $height);
                $targetWidth = max(1, (int) round($width * $scale));
                $targetHeight = max(1, (int) round($height * $scale));
                $preview = imagecreatetruecolor($targetWidth, $targetHeight);
                $white = imagecolorallocate($preview, 255, 255, 255);
                imagefill($preview, 0, 0, $white);
                imagecopyresampled($preview, $source, 0, 0, 0, 0, $targetWidth, $targetHeight, $width, $height);

                ob_start();
                $encoded = imagejpeg($preview, null, 82);
                $previewBytes = ob_get_clean();
                imagedestroy($source);
                imagedestroy($preview);

                if (!$encoded || !is_string($previewBytes) || $previewBytes === '') {
                    return null;
                }
            }

            $storage->put($previewPath, $previewBytes, [
                'visibility' => 'public',
                'ContentType' => 'image/jpeg',
                'CacheControl' => 'public, max-age=31536000, immutable',
            ]);
            return ['storage_path' => $previewPath, 'disk' => $disk];
        } catch (\Throwable $exception) {
            Log::warning('Unable to generate customer proof preview.', [
                'storage_path' => $storagePath,
                'error' => $exception->getMessage(),
            ]);
            return null;
        }
    }

    private static function parseIniMemoryLimit(string $value): int
    {
        if ($value === '' || $value === '-1') {
            return 0;
        }

        $number = (float) $value;
        $unit = strtolower(substr($value, -1));
        return (int) ($number * match ($unit) {
            'g' => 1024 ** 3,
            'm' => 1024 ** 2,
            'k' => 1024,
            default => 1,
        });
    }

    /**
     * Create a new manual order as a draft.
     */
    public function createManualOrder(?User $staffUser, array $data): Order
    {
        // 1. Resolve customer
        $customer = $this->resolveCustomer($data);

        // 2. Authoritative calculations on server
        $calculated = $this->calculateTotals($data['items'] ?? [], $data['delivery_method'] ?? 'standard', $data['shipping_fee'] ?? null);

        // 3. Generate unique order number
        $orderNumber = $this->generateOrderNumber();

        // 4. Save in DB transaction
        return DB::transaction(function () use ($staffUser, $customer, $calculated, $orderNumber, $data) {
            $order = Order::create([
                'order_number' => $orderNumber,
                'client_brief_id' => $data['client_brief_id'] ?? null,
                'user_id' => $customer->id,
                'status' => OrderStatus::DRAFT,
                'payment_status' => PaymentStatus::UNPAID,
                'subtotal_ex_gst' => $calculated['subtotal_ex_gst'],
                'gst_amount' => $calculated['gst_amount'],
                'shipping_fee_inc_gst' => $calculated['shipping_fee_inc_gst'],
                'discount_amount' => $calculated['discount_amount'],
                'total_inc_gst' => $calculated['total_inc_gst'],
                'currency' => 'AUD',
                'delivery_method' => $data['delivery_method'] ?? 'Standard delivery (Free)',
                'shipping_address' => [
                    'name' => $data['customer_name'] ?? $customer->name,
                    'email' => $data['customer_email'] ?? $customer->email,
                    'phone' => $data['customer_phone'] ?? $customer->phone ?? '',
                    'company' => $data['company_name'] ?? $customer->company_name ?? '',
                    'address_line_1' => $data['delivery_address'] ?? null,
                    'city' => $data['city'] ?? null,
                    'state' => $data['state'] ?? null,
                    'postcode' => $data['postcode'] ?? null,
                   'country' => $data['country'] ?? null,
                ],
                'billing_address' => [
                    'name' => $data['customer_name'] ?? $customer->name,
                    'email' => $data['customer_email'] ?? $customer->email,
                    'phone' => $data['customer_phone'] ?? $customer->phone ?? '',
                    'company' => $data['company_name'] ?? $customer->company_name ?? '',
                    'address_line_1' => trim($data['delivery_address']) ?? null,
'city' => $data['city'] ?? null,
'state' => $data['state'] ?? null,
'postcode' => $data['postcode'] ?? null,
                  'country' => $data['country'] ?? null,
                ],
                'customer_notes' => $data['customer_notes'] ?? null,
                'admin_notes' => $data['internal_notes'] ?? null,
                'order_cutoff_time' => $data['order_cutoff_time'] ?? null,
                'order_cutoff_timezone' => $data['order_cutoff_timezone'] ?? null,
                'proof_watermark_opacity' => isset($data['proof_watermark_opacity']) ? (int) $data['proof_watermark_opacity'] : null,
                'production_days' => isset($data['production_days']) ? (int) $data['production_days'] : (isset($data['turnaround_duration_value']) && ($data['turnaround_duration_unit'] ?? 'days') === 'days' ? (int) $data['turnaround_duration_value'] : null),
                'turnaround_duration_value' => isset($data['turnaround_duration_value']) ? (int) $data['turnaround_duration_value'] : (isset($data['production_days']) ? (int) $data['production_days'] : null),
                'turnaround_duration_unit' => $data['turnaround_duration_unit'] ?? (isset($data['turnaround_duration_value']) || isset($data['production_days']) ? 'days' : null),
                'turnaround_day_type' => $data['turnaround_day_type'] ?? 'business',
                'turnaround_started_at' => !empty($data['turnaround_started_at']) ? \Carbon\Carbon::parse($data['turnaround_started_at']) : (!empty($data['start_clock_now']) ? now() : null),
                'estimated_completion_at' => !empty($data['estimated_completion_at']) ? \Carbon\Carbon::parse($data['estimated_completion_at']) : null,
                'current_proof_version' => 1,
            ]);

            // If start_clock_now or started_at was set without explicit completion, calculate it
            if ($order->turnaround_started_at && !$order->estimated_completion_at && $order->turnaround_duration_value) {
                $order->estimated_completion_at = $order->calculateEstimatedCompletion($order->turnaround_started_at);
                $order->save();
            }

            // Save order line items
            foreach ($calculated['items'] as $itemData) {
                OrderItem::create([
                    'order_id' => $order->id,
                    'product_id' => $itemData['product_id'],
                    'product_name' => $itemData['product_name'],
                    'product_sku' => $itemData['product_sku'],
                    'quantity' => $itemData['quantity'],
                    'unit_price_ex_gst' => $itemData['unit_price_ex_gst'],
                    'unit_price_inc_gst' => round($itemData['unit_price_ex_gst'] * 1.10, 4),
                    'total_price_inc_gst' => $itemData['line_total_inc_gst'],
                    'options_snapshot' => $itemData['options'] ?? [],
                    'production_status' => !empty($itemData['options']['non_production']) ? 'completed' : 'queued',
                ]);
            }

            // Create initial activity log
            OrderActivity::record(
                $order->id,
                'draft_created',
                'Draft created by ' . ($staffUser?->name ?: 'System'),
                $staffUser ? 'staff' : 'system',
                $staffUser
            );

            return $order->load(['items.product', 'user', 'activities']);
        });
    }

    /**
     * Update an existing manual order.
     */
    public function updateManualOrder(Order $order, User $staffUser, array $data): Order
    {
        if (in_array($order->status, [OrderStatus::IN_PRODUCTION, OrderStatus::DISPATCHED, OrderStatus::DELIVERED])) {
            throw ValidationException::withMessages([
                'order' => ['This order is already in production or completed and cannot be edited.'],
            ]);
        }

        $calculated = $this->calculateTotals(
            $data['items'] ?? [],
            $data['delivery_method'] ?? ($order->delivery_method ?? 'standard'),
            $data['shipping_fee'] ?? null
        );
        $reward = $order->applied_reward_code
            ? CustomerRewardLedger::where('reward_code', $order->applied_reward_code)
                ->where(function ($query) use ($order) {
                    $query->where('status', 'active')
                        ->orWhere(function ($redeemed) use ($order) {
                            $redeemed->where('status', 'redeemed')->where('redeemed_order_id', $order->id);
                        });
                })
                ->first()
            : null;
        if ($reward && (int) $reward->user_id !== (int) $order->user_id && (string) $reward->order_id !== (string) $order->id) {
            $reward = null;
        }
        if ($reward && (!$reward->expires_at || !$reward->expires_at->isPast())) {
            $targetSubtotal = 0.0;
            $targetUnit = 0.0;
            foreach ($calculated['items'] as $item) {
                if (in_array($reward->reward_type, ['product_discount', 'free_product'], true)
                    && trim((string) $reward->target_product) !== ''
                    && str_contains(mb_strtolower(trim((string) $item['product_name'])), mb_strtolower(trim((string) $reward->target_product)))) {
                    $targetSubtotal += (float) $item['line_total_inc_gst'];
                    $targetUnit += (float) $item['line_total_inc_gst'] / max(1, (int) $item['quantity']);
                }
            }
            $baseTotal = (float) $calculated['subtotal_ex_gst'] + (float) $calculated['gst_amount'] + (float) $calculated['shipping_fee_inc_gst'];
            $discount = match ($reward->reward_type) {
                'product_discount' => $targetSubtotal * min(100, max(0, (float) $reward->value)) / 100,
                'free_product' => min($targetSubtotal, $targetUnit),
                'print_credit' => min($baseTotal, (float) $reward->value),
                default => 0.0,
            };
            $calculated['discount_amount'] = round(min($baseTotal, max(0, $discount)), 2);
            $calculated['total_inc_gst'] = round(max(0, $baseTotal - $calculated['discount_amount']), 2);
        }

        return DB::transaction(function () use ($order, $staffUser, $calculated, $data) {
            $shippingAddress = $order->shipping_address ?? [];
           if (!empty($data['delivery_address'])) {
    $shippingAddress['address_line_1'] = trim($data['delivery_address']);

    unset(
        $shippingAddress['city'],
        $shippingAddress['state'],
        $shippingAddress['postcode'],
        $shippingAddress['country']
    );
}
            if (!empty($data['customer_email'])) {
                $shippingAddress['email'] = $data['customer_email'];
            }
            if (!empty($data['customer_name'])) {
                $shippingAddress['name'] = $data['customer_name'];
            }
            if (isset($data['customer_phone'])) {
                $shippingAddress['phone'] = $data['customer_phone'];
            }
            if (isset($data['company_name'])) {
                $shippingAddress['company'] = $data['company_name'];
            }

            $billingAddress = $order->billing_address ?? [];
            if (!empty($data['delivery_address'])) {
                $billingAddress['address_line_1'] = $data['delivery_address'];
            }
            if (!empty($data['customer_email'])) {
                $billingAddress['email'] = $data['customer_email'];
            }
            if (!empty($data['customer_name'])) {
                $billingAddress['name'] = $data['customer_name'];
            }
            if (isset($data['customer_phone'])) {
                $billingAddress['phone'] = $data['customer_phone'];
            }
            if (isset($data['company_name'])) {
                $billingAddress['company'] = $data['company_name'];
            }

            $order->update([
                'subtotal_ex_gst' => $calculated['subtotal_ex_gst'],
                'gst_amount' => $calculated['gst_amount'],
                'shipping_fee_inc_gst' => $calculated['shipping_fee_inc_gst'],
                'discount_amount' => $calculated['discount_amount'],
                'total_inc_gst' => $calculated['total_inc_gst'],
                'delivery_method' => $data['delivery_method'] ?? $order->delivery_method,
                'shipping_address' => $shippingAddress,
                'billing_address' => $billingAddress,
                'customer_notes' => array_key_exists('customer_notes', $data) ? $data['customer_notes'] : $order->customer_notes,
                'admin_notes' => array_key_exists('internal_notes', $data) ? $data['internal_notes'] : $order->admin_notes,
                'order_cutoff_time' => array_key_exists('order_cutoff_time', $data) ? $data['order_cutoff_time'] : $order->order_cutoff_time,
                'order_cutoff_timezone' => array_key_exists('order_cutoff_timezone', $data) ? $data['order_cutoff_timezone'] : $order->order_cutoff_timezone,
                'proof_watermark_opacity' => array_key_exists('proof_watermark_opacity', $data) ? (int) $data['proof_watermark_opacity'] : $order->proof_watermark_opacity,
                'production_days' => array_key_exists('production_days', $data) ? (int) $data['production_days'] : (array_key_exists('turnaround_duration_value', $data) && ($data['turnaround_duration_unit'] ?? 'days') === 'days' ? (int) $data['turnaround_duration_value'] : $order->production_days),
                'turnaround_duration_value' => array_key_exists('turnaround_duration_value', $data) ? ($data['turnaround_duration_value'] !== null ? (int) $data['turnaround_duration_value'] : null) : $order->turnaround_duration_value,
                'turnaround_duration_unit' => array_key_exists('turnaround_duration_unit', $data) ? $data['turnaround_duration_unit'] : $order->turnaround_duration_unit,
                'turnaround_day_type' => array_key_exists('turnaround_day_type', $data) ? $data['turnaround_day_type'] : $order->turnaround_day_type,
                'turnaround_started_at' => array_key_exists('turnaround_started_at', $data) ? ($data['turnaround_started_at'] ? \Carbon\Carbon::parse($data['turnaround_started_at']) : null) : (!empty($data['start_clock_now']) ? now() : $order->turnaround_started_at),
                'estimated_completion_at' => array_key_exists('estimated_completion_at', $data) ? ($data['estimated_completion_at'] ? \Carbon\Carbon::parse($data['estimated_completion_at']) : null) : $order->estimated_completion_at,
            ]);

            // If turnaround fields updated and started_at is present but no explicit estimated completion, recalculate
            if (
                (array_key_exists('turnaround_duration_value', $data) || array_key_exists('turnaround_started_at', $data) || !empty($data['start_clock_now'])) &&
                !array_key_exists('estimated_completion_at', $data) &&
                $order->turnaround_started_at &&
                $order->turnaround_duration_value
            ) {
                $order->estimated_completion_at = $order->calculateEstimatedCompletion($order->turnaround_started_at);
                $order->save();
            }

            // Replace line items if provided
            if (!empty($data['items'])) {
                $previousItems = $order->items()->get()->keyBy('id');
                $order->items()->delete();
                foreach ($calculated['items'] as $index => $itemData) {
                    $sourceItem = $data['items'][$index] ?? [];
                    $previousItem = !empty($sourceItem['id'])
                        ? $previousItems->get($sourceItem['id'])
                        : null;
                    OrderItem::create([
                        'order_id' => $order->id,
                        'product_id' => $itemData['product_id'],
                        'product_name' => $itemData['product_name'],
                        'product_sku' => $itemData['product_sku'],
                        'quantity' => $itemData['quantity'],
                        'unit_price_ex_gst' => $itemData['unit_price_ex_gst'],
                        'unit_price_inc_gst' => round($itemData['unit_price_ex_gst'] * 1.10, 4),
                        'total_price_inc_gst' => $itemData['line_total_inc_gst'],
                        'options_snapshot' => $itemData['options'] ?? [],
                        'artwork_id' => $previousItem?->artwork_id,
                        'designer_canvas_state' => $previousItem?->designer_canvas_state,
                        'production_status' => !empty($itemData['options']['non_production']) ? 'completed' : 'queued',
                    ]);
                }
            }

            OrderActivity::record(
                $order->id,
                'order_updated',
                'Order details updated by ' . ($staffUser->name ?: 'Staff'),
                'staff',
                $staffUser
            );

            return $order->load(['items.product', 'user', 'activities', 'artworks.versions']);
        });
    }

    /**
     * Get authoritative live frontend domain (never localhost).
     */
    public static function getLiveFrontendUrl(): string
    {
        $envUrl = env('LIVE_SITE_URL') ?: env('FRONTEND_STORE_URL');
        if (!empty($envUrl) && !str_contains($envUrl, 'localhost') && !str_contains($envUrl, '127.0.0.1')) {
            return rtrim($envUrl, '/');
        }

        $configUrl = config('app.frontend_url');
        if (!empty($configUrl) && !str_contains($configUrl, 'localhost') && !str_contains($configUrl, '127.0.0.1')) {
            return rtrim($configUrl, '/');
        }

        return 'https://www.erryimprints.com.au';
    }

    /**
     * Get authoritative live public HTTPS URL for stored public files (never localhost).
     */
    public static function formatLivePublicStorageUrl(string $storagePath): string
    {
        $cleanPath = ltrim($storagePath, '/');
        $cleanPath = preg_replace('#^/?(storage/|public/storage/)?#i', '', $cleanPath);

        $configuredPublic = env('LIVE_STORAGE_URL')
            ?: config('filesystems.disks.r2_public.url')
            ?: env('CLOUDFLARE_R2_PUBLIC_URL');
        if (!empty($configuredPublic) && !str_contains($configuredPublic, 'localhost') && !str_contains($configuredPublic, '127.0.0.1')) {
            return rtrim($configuredPublic, '/') . '/' . $cleanPath;
        }

        return rtrim(static::getLiveFrontendUrl(), '/') . '/storage/' . $cleanPath;
    }

    /**
     * Upload proof files and attach them as a version to the order and order item.
     * Supports multiple files (e.g. Front and Back files, JPG/SVG/PNG/PDF).
     */
    public function uploadProofFiles(Order $order, User $staffUser, array $uploadedFiles, ?int $versionNumber = null, ?string $orderItemId = null, array $labels = [], ?int $productionDays = null): ArtworkVersion
    {
        return DB::transaction(function () use ($order, $staffUser, $uploadedFiles, $versionNumber, $orderItemId, $labels, $productionDays) {
            $orderItem = $orderItemId
                ? $order->items()->where('id', $orderItemId)->first()
                : null;

            // Give each order item its own Artwork and version history.
            $artwork = $orderItem?->artwork_id
                ? Artwork::find($orderItem->artwork_id)
                : null;

            if (!$artwork && $orderItem) {
                $artwork = Artwork::create([
                    'order_id' => $order->id,
                    'user_id' => $order->user_id,
                    'product_id' => $orderItem->product_id,
                    'name' => 'Proof for ' . $orderItem->product_name . ' — ' . $order->order_number,
                    'source_type' => 'upload',
                    'current_version' => 1,
                    'proof_status' => 'ready',
                ]);
                $orderItem->artwork_id = $artwork->id;
                $orderItem->save();
            }

            // Preserve legacy order-level uploads when no line item was specified.
            $artwork ??= Artwork::firstOrCreate(
                ['order_id' => $order->id],
                [
                    'user_id' => $order->user_id,
                    'name' => 'Proof for Order ' . $order->order_number,
                    'source_type' => 'upload',
                    'current_version' => 1,
                    'proof_status' => 'ready',
                ]
            );

            // Determine version number
            $targetVersion = $versionNumber ?: (($artwork->current_version ?: 1) + (ArtworkVersion::where('artwork_id', $artwork->id)->exists() ? 1 : 0));

            $objectStorage = app(\App\Services\Storage\ObjectStorageService::class);
            $disk = $objectStorage->publicDisk();
            $processedFiles = [];
            $primaryUrl = null;
            $primaryThumb = null;

            foreach ($uploadedFiles as $index => $file) {
                if ($file instanceof UploadedFile) {
                    $originalName = $file->getClientOriginalName();
                    if (!empty($labels[$index])) {
                        $label = ucfirst(strtolower(trim($labels[$index])));
                    } elseif (str_contains(strtolower($originalName), 'back')) {
                        $label = 'Back';
                    } elseif (str_contains(strtolower($originalName), 'front')) {
                        $label = 'Front';
                    } else {
                        $label = ($index === 1 && count($uploadedFiles) === 2) ? 'Back' : 'Front';
                    }
                    $safeFilename = 'proof_' . $order->order_number . '_v' . $targetVersion . '_' . Str::slug(pathinfo($originalName, PATHINFO_FILENAME)) . '_' . Str::random(6) . '.' . $file->getClientOriginalExtension();
                    $proofKey = 'proofs/' . $order->id . '/' . $safeFilename;
                    $storedProof = $objectStorage->putUploadedFile(
                        file: $file,
                        category: \App\Services\Storage\ObjectStorageService::CATEGORY_PROOF,
                        customKey: $proofKey,
                        context: [
                            'disk' => $disk,
                            'user_id' => $staffUser->id,
                            'owner_type' => Order::class,
                            'owner_id' => (string) $order->id,
                        ]
                    );
                    $storagePath = $storedProof->object_key;
                    $url = static::formatLivePublicStorageUrl($storagePath);
                    $preview = static::ensureCustomerProofPreview($disk, $storagePath);
                    $previewUrl = $preview
                        ? static::formatLivePublicStorageUrl($preview['storage_path'])
                        : null;

                    $processedFiles[] = [
                        'label' => $label,
                        'file_name' => $originalName,
                        'storage_path' => $storagePath,
                        'url' => $url,
                        'preview_storage_path' => $preview['storage_path'] ?? null,
                        'preview_url' => $previewUrl,
                        'file_size_bytes' => $file->getSize(),
                        'mime_type' => $file->getMimeType(),
                    ];

                    if (!$primaryUrl || $label === 'Front') {
                        $primaryUrl = $url;
                        $primaryThumb = $previewUrl ?: $url;
                    }
                } elseif (is_array($file) && !empty($file['url'])) {
                    // Pre-uploaded or existing reference
                    $processedFiles[] = $file;
                    $isBack = ($file['label'] ?? '') === 'Back';
                    if (!$primaryUrl || !$isBack) {
                        $primaryUrl = $file['url'];
                        $primaryThumb = $file['url'];
                    }
                }
            }

            // Save new ArtworkVersion record
            $version = ArtworkVersion::create([
                'artwork_id' => $artwork->id,
                'version_number' => $targetVersion,
                'file_name' => $processedFiles[0]['file_name'] ?? ('Proof V' . $targetVersion),
                'file_size_bytes' => $processedFiles[0]['file_size_bytes'] ?? 0,
                'mime_type' => $processedFiles[0]['mime_type'] ?? 'image/jpeg',
                'storage_disk' => $disk,
                'storage_path' => $processedFiles[0]['storage_path'] ?? null,
                'proof_pdf_url' => $primaryUrl,
                'thumbnail_url' => $primaryThumb,
                'proof_files' => $processedFiles,
                'is_approved' => false,
                'uploaded_by' => $staffUser->id,
                'change_summary' => 'Proof V' . $targetVersion . ' uploaded by ' . ($staffUser->name ?: 'Staff'),
            ]);

            // Update Artwork pointers
            $artwork->update([
                'current_version' => $targetVersion,
                'proof_pdf_url' => $primaryUrl,
                'thumbnail_url' => $primaryThumb,
                'proof_status' => 'ready',
                'review_status' => 'pending_review',
            ]);

            // Attach legacy order-level uploads to the first line when no line was given.
            $orderItem ??= $order->items()->first();
            if ($orderItem) {
                $orderItem->artwork_id = $artwork->id;
                $orderItem->save();

                if (empty($artwork->product_id) && !empty($orderItem->product_id)) {
                    $artwork->update(['product_id' => $orderItem->product_id]);
                }
            }

            $order->update([
                'current_proof_version' => $targetVersion,
                ...($productionDays !== null ? ['production_days' => $productionDays] : []),
                // If revision uploaded after changes requested, reset status to artwork_review
                'status' => $order->status === OrderStatus::DRAFT ? OrderStatus::DRAFT : OrderStatus::ARTWORK_REVIEW,
            ]);

            OrderActivity::record(
                $order->id,
                'artwork_uploaded',
                'Proof V' . $targetVersion . ' uploaded by ' . ($staffUser->name ?: 'Staff'),
                'staff',
                $staffUser,
                ['version' => $targetVersion, 'files_count' => count($processedFiles)]
            );

            return $version;
        });
    }

    /**
     * Generate or regenerate a cryptographically secure customer review link.
     */
    public function generateReviewLink(Order $order, ?User $staffUser = null): OrderReviewLink
    {
        return DB::transaction(function () use ($order, $staffUser) {
            // Revoke any existing active links for this order
            OrderReviewLink::where('order_id', $order->id)
                ->where('status', 'active')
                ->update([
                    'status' => 'revoked',
                    'revoked_at' => now(),
                    'revoked_by' => $staffUser?->id,
                ]);

            // Generate cryptographically secure unguessable 48-char random token
            $token = Str::random(48);
            $tokenHash = hash('sha256', $token);

            $link = OrderReviewLink::create([
                'order_id' => $order->id,
                'token' => $token,
                'token_hash' => $tokenHash,
                'status' => 'active',
                'expires_at' => null,
                'created_by' => $staffUser?->id,
            ]);

            OrderActivity::record(
                $order->id,
                'review_link_generated',
                'Customer review link generated by ' . ($staffUser ? $staffUser->name : 'System'),
                $staffUser ? 'staff' : 'system',
                $staffUser
            );

            return $link;
        });
    }

    /**
     * Revoke customer review link.
     */
    public function revokeReviewLink(Order $order, User $staffUser): bool
    {
        return $this->deactivateReviewLink($order, $staffUser)['deactivated'];
    }

    /** Deactivate the customer's link and email them about it. */
    public function deactivateReviewLink(Order $order, User $staffUser): array
    {
        $updated = OrderReviewLink::where('order_id', $order->id)
            ->where('status', 'active')
            ->update([
                'status' => 'revoked',
                'revoked_at' => now(),
                'revoked_by' => $staffUser->id,
            ]);

        $notificationSent = false;
        if ($updated > 0) {
            OrderActivity::record(
                $order->id,
                'review_link_revoked',
                'Customer review link revoked by ' . ($staffUser->name ?: 'Staff'),
                'staff',
                $staffUser
            );

            $order->loadMissing('user');
            $customerEmail = $order->shipping_address['email']
                ?? $order->billing_address['email']
                ?? $order->user?->email;
            if ($customerEmail) {
                $notificationSent = $this->notificationService->sendReviewLinkDeactivated($order, $customerEmail);
            }
        }

        return ['deactivated' => $updated > 0, 'notification_sent' => $notificationSent];
    }

    /**
     * Send order proof for customer review.
     */
    public function sendForApproval(Order $order, User $staffUser): array
    {
        return DB::transaction(function () use ($order, $staffUser) {
            // Ensure active link exists
            $link = $order->activeReviewLink;
            if (!$link || !$link->isValid()) {
                $link = $this->generateReviewLink($order, $staffUser);
            }

            // Update order status to artwork_review
            $order->update([
                'status' => OrderStatus::ARTWORK_REVIEW,
            ]);

            $baseUrl = static::getLiveFrontendUrl();
            $reviewUrl = "{$baseUrl}/orders/review/{$link->token}";
            $customerEmail = $order->shipping_address['email'] ?? $order->user?->email;

            // Dispatch customer email
            $sent = false;
            if (!empty($customerEmail)) {
                $sent = $this->notificationService->sendProofReviewInvitation($order, $reviewUrl, $customerEmail);
            }

            OrderActivity::record(
                $order->id,
                'customer_notified',
                'Proof V' . ($order->current_proof_version ?? 1) . ' sent to customer (' . $customerEmail . ') by ' . ($staffUser->name ?: 'Staff'),
                'staff',
                $staffUser,
                ['email' => $customerEmail, 'email_sent' => $sent]
            );

            return [
                'success' => true,
                'review_url' => $reviewUrl,
                'token' => $link->token,
                'email_sent' => $sent,
                'order' => $order->fresh(['items.product', 'activities', 'artworks.versions', 'activeReviewLink']),
            ];
        });
    }

    /**
     * Send review or payment reminder to customer with frequency limits (max once every 24h).
     */
    public function sendReminder(Order $order, User $staffUser): array
    {
        if ($order->reminder_sent_at && $order->reminder_sent_at->isAfter(now()->subHours(24))) {
            throw ValidationException::withMessages([
                'reminder' => ['A reminder was already sent in the last 24 hours. Next reminder can be sent after ' . $order->reminder_sent_at->addHours(24)->toDayDateTimeString() . '.'],
            ]);
        }

        $link = $order->activeReviewLink;
        if (!$link || !$link->isValid()) {
            $link = $this->generateReviewLink($order, $staffUser);
        }

        $baseUrl = static::getLiveFrontendUrl();
        $reviewUrl = "{$baseUrl}/orders/review/{$link->token}";
        $customerEmail = $order->shipping_address['email'] ?? $order->user?->email;


        $type = $order->status === OrderStatus::PENDING_PAYMENT || $order->status === OrderStatus::APPROVED ? 'payment' : 'approval';
        if ($type === 'payment' && (float) $order->total_inc_gst <= 0) {
            throw ValidationException::withMessages([
                'payment' => ['Set a price greater than zero before sending a payment link.'],
            ]);
        }
        $sent = $this->notificationService->sendProofReminder($order, $reviewUrl, $customerEmail, $type);

        $order->update([
            'reminder_sent_at' => now(),
        ]);

        OrderActivity::record(
            $order->id,
            'reminder_sent',
            ucfirst($type) . ' reminder sent to customer (' . $customerEmail . ') by ' . ($staffUser->name ?: 'Staff'),
            'staff',
            $staffUser,
            ['type' => $type, 'email' => $customerEmail, 'success' => $sent]
        );

        return [
            'success' => true,
            'message' => 'Reminder dispatched successfully to ' . $customerEmail,
            'email_sent' => $sent,
        ];
    }

    /**
     * Advance order to production when proof is approved and payment verified.
     */
    public function moveToProduction(Order $order, ?User $staffUser = null): Order
    {
        // Security check: Must have approved proof and paid status
        if ($order->payment_status !== PaymentStatus::PAID) {
            throw ValidationException::withMessages([
                'order' => ['Order cannot be moved to production until payment has been verified as paid.'],
            ]);
        }

        if (empty($order->approved_proof_version)) {
            throw ValidationException::withMessages([
                'order' => ['Order cannot be moved to production until the customer has approved a proof version.'],
            ]);
        }

        $updateData = [
            'status' => OrderStatus::IN_PRODUCTION,
        ];

        // Start turnaround clock when order enters production if duration is set and clock not yet started
        if (!$order->turnaround_started_at && ($order->turnaround_duration_value || $order->production_days)) {
            $startedAt = now();
            $updateData['turnaround_started_at'] = $startedAt;
            if (!$order->estimated_completion_at) {
                $updateData['estimated_completion_at'] = $order->calculateEstimatedCompletion($startedAt);
            }
        }

        $order->update($updateData);

        // Update line items production status
        $order->items()->update(['production_status' => 'printing']);

        OrderActivity::record(
            $order->id,
            'in_production',
            'Order moved to production by ' . ($staffUser ? $staffUser->name : 'System'),
            $staffUser ? 'staff' : 'system',
            $staffUser
        );

        return $order->fresh(['items.product', 'activities']);
    }

    /**
     * Resolve existing or create new customer.
     */
    protected function resolveCustomer(array $data): User
    {
        if (!empty($data['user_id'])) {
            $user = User::find($data['user_id']);
            if ($user) {
                return $user;
            }
        }

        $email = strtolower(trim($data['customer_email'] ?? ''));
        if (empty($email)) {
            throw ValidationException::withMessages([
                'customer_email' => ['Customer email is required.'],
            ]);
        }

        $user = User::where('email', $email)->first();
        if ($user) {
            return $user;
        }

        // Create new customer record with secure random password
        return User::create([
            'name' => $data['customer_name'] ?? 'Customer',
            'email' => $email,
            'phone' => $data['customer_phone'] ?? null,
            'company_name' => $data['company_name'] ?? null,
            'role' => User::ROLE_CUSTOMER,
            'password' => bcrypt(Str::random(24)),
            'is_active' => true,
        ]);
    }

    /**
     * Authoritative server-side calculations.
     */
    public function calculateTotals(array $items, string $deliveryMethod = 'standard', ?float $customShippingFee = null): array
    {
        $calculatedItems = [];
        $subtotalExGst = 0.00;

        foreach ($items as $item) {
            $product = null;
            if (!empty($item['product_id'])) {
                $product = Product::find($item['product_id']);
            }

            $productName = $product ? $product->name : ($item['product_name'] ?? 'Custom Print Product');
            $productSku = $product ? ($product->sku ?: 'PRD-' . strtoupper(substr(str_replace('-', '', $product->id), 0, 8))) : 'MANUAL-PRD';
            $quantity = max(1, (int) ($item['quantity'] ?? 1));
            
            // Support both direct line/lot price (e.g. 1000 cards for $100) or unit price
            if (isset($item['price'])) {
                $lineTotalExGst = round((float) $item['price'], 2);
                $unitPriceExGst = $quantity > 0 ? round($lineTotalExGst / $quantity, 4) : $lineTotalExGst;
            } elseif (isset($item['line_total_ex_gst'])) {
                $lineTotalExGst = round((float) $item['line_total_ex_gst'], 2);
                $unitPriceExGst = $quantity > 0 ? round($lineTotalExGst / $quantity, 4) : $lineTotalExGst;
            } elseif (isset($item['unit_price_ex_gst'])) {
                $unitPriceExGst = (float) $item['unit_price_ex_gst'];
                $lineTotalExGst = round($quantity * $unitPriceExGst, 2);
            } else {
                $lineTotalExGst = $product ? (float) $product->base_price : 100.00;
                $unitPriceExGst = $quantity > 0 ? round($lineTotalExGst / $quantity, 4) : $lineTotalExGst;
            }

            $lineTotalIncGst = round($lineTotalExGst * 1.10, 2);
            $subtotalExGst += $lineTotalExGst;

            $productId = null;
            if ($product) {
                $productId = $product->id;
            } elseif (!empty($item['product_id']) && Product::where('id', $item['product_id'])->exists()) {
                $productId = $item['product_id'];
            }

            $options = $item['options'] ?? [];
            if (empty($options['specifications']) && !empty($item['specifications'])) {
                $options['specifications'] = $item['specifications'];
            }
            if (empty($options['specifications'])) {
                $options['specifications'] = 'Standard Specifications';
            }

            $calculatedItems[] = [
                'product_id' => $productId,
                'product_name' => $productName,
                'product_sku' => $productSku,
                'quantity' => $quantity,
                'unit_price_ex_gst' => $unitPriceExGst,
                'line_total_ex_gst' => $lineTotalExGst,
                'line_total_inc_gst' => $lineTotalIncGst,
                'options' => $options,
            ];
        }

        // Determine shipping fee
        $shippingFee = 0.00;
        if ($customShippingFee !== null) {
            $shippingFee = max(0.00, $customShippingFee);
        } else {
            $methodLower = strtolower($deliveryMethod);
            if (str_contains($methodLower, 'express')) {
                $shippingFee = 15.00;
            } elseif (str_contains($methodLower, 'standard') || str_contains($methodLower, 'pickup')) {
                $shippingFee = 0.00;
            }
        }

        // Australian 10% GST on taxable supply
        $gstAmount = round(($subtotalExGst + $shippingFee) * 0.10, 2);
        $totalIncGst = round($subtotalExGst + $shippingFee + $gstAmount, 2);

        return [
            'items' => $calculatedItems,
            'subtotal_ex_gst' => round($subtotalExGst, 2),
            'shipping_fee_inc_gst' => round($shippingFee, 2),
            'gst_amount' => $gstAmount,
            'discount_amount' => 0.00,
            'total_inc_gst' => $totalIncGst,
            'currency' => 'AUD',
        ];
    }

    /**
     * Generate unique professional manual order number.
     * Format: MO-00XXXX
     */
    protected function generateOrderNumber(): string
    {
        do {
            $number = 'MO-' . str_pad((string) random_int(1000, 99999), 6, '0', STR_PAD_LEFT);
        } while (Order::where('order_number', $number)->exists());

        return $number;
    }

    /**
     * Resolve carrier tracking URL if safe and supported by the project.
     * Returns null if unsupported or missing tracking number.
     */
    public static function resolveCarrierTrackingUrl(?string $carrier, ?string $trackingNumber): ?string
    {
        if (empty($carrier) || empty($trackingNumber)) {
            return null;
        }

        $tracking = trim((string) $trackingNumber);
        $c = strtolower(trim((string) $carrier));

        if (str_contains($c, 'couriers please') || str_contains($c, 'couriersplease')) {
            return 'https://www.couriersplease.com.au/tools-track?trackingCode=' . urlencode($tracking);
        }

        if (str_contains($c, 'australia post') || str_contains($c, 'auspost') || str_contains($c, 'eparcel')) {
            return 'https://auspost.com.au/mypost/track/#/details/' . urlencode($tracking);
        }

        if (str_contains($c, 'startrack')) {
            return 'https://startrack.com.au/track/details/' . urlencode($tracking);
        }

        if (str_contains($c, 'tnt')) {
            return 'https://www.tnt.com/express/en_au/site/tracking.html?cons=' . urlencode($tracking);
        }

        if (str_contains($c, 'sendle')) {
            return 'https://track.sendle.com/tracking?ref=' . urlencode($tracking);
        }

        if (str_contains($c, 'toll') || str_contains($c, 'team global express')) {
            return 'https://online.tollgroup.com/trackandtrace/index.do?consignmentNo=' . urlencode($tracking);
        }

        if (filter_var($carrier, FILTER_VALIDATE_URL) && str_starts_with($carrier, 'https://')) {
            return $carrier;
        }

        return null;
    }

    /**
     * Update order production and shipping status with audit history and customer notification.
     */
    public function updateProductionStatus(
        Order $order,
        string $newStatus,
        User $adminUser,
        ?string $carrier = null,
        ?string $trackingNumber = null
    ): Order {
        $allowedStatuses = array_merge(
            array_keys(OrderStatus::WORKFLOW_SEQUENCE),
            array_map(fn (OrderStatus $case) => $case->value, OrderStatus::cases())
        );

        if (!in_array($newStatus, $allowedStatuses, true)) {
            throw ValidationException::withMessages([
                'status' => "Invalid order status '{$newStatus}'.",
            ]);
        }

        $isHandedOver = in_array($newStatus, ['handed_over_to_courier', 'dispatched'], true);
        if ($isHandedOver) {
            $effectiveCarrier = !empty($carrier) ? trim($carrier) : trim((string) $order->shipping_carrier);
            $effectiveTracking = !empty($trackingNumber) ? trim($trackingNumber) : trim((string) $order->tracking_number);

            if (empty($effectiveCarrier) || empty($effectiveTracking)) {
                throw ValidationException::withMessages([
                    'tracking_number' => 'Carrier name and tracking number are required when status is "Handed over to courier".',
                ]);
            }
        }

        $currentStatusVal = $order->status instanceof OrderStatus ? $order->status->value : (string) $order->status;
        $statusChanged = ($currentStatusVal !== $newStatus);

        $carrierChanged = ($carrier !== null && trim((string) $carrier) !== (string) $order->shipping_carrier);
        $trackingChanged = ($trackingNumber !== null && trim((string) $trackingNumber) !== (string) $order->tracking_number);

        // No change made - skip duplicate notifications and activity logs
        if (!$statusChanged && !$carrierChanged && !$trackingChanged) {
            return $order;
        }

        // Apply status and shipping updates
        $statusEnum = OrderStatus::tryFrom($newStatus);
        $order->status = $statusEnum ?? $newStatus;

        if ($carrier !== null) {
            $order->shipping_carrier = trim($carrier) ?: null;
        }
        if ($trackingNumber !== null) {
            $order->tracking_number = trim($trackingNumber) ?: null;
        }
        if ($statusChanged && in_array($newStatus, ['in_production', 'printing', 'cutting_and_finishing'], true)) {
            if (!$order->turnaround_started_at && ($order->turnaround_duration_value || $order->production_days)) {
                $order->turnaround_started_at = now();
                if (!$order->estimated_completion_at) {
                    $order->estimated_completion_at = $order->calculateEstimatedCompletion($order->turnaround_started_at);
                }
            }
        }

        $order->save();

        // Keep each product's production status aligned when staff change an
        // order-level workflow status from the order table/detail screen.
        if ($statusChanged) {
            $itemProductionStatus = match ($newStatus) {
                'approved' => 'approved',
                'in_production', 'production_started', 'printing' => 'printing',
                'cutting_in_progress' => 'cutting_in_progress',
                'cutting_and_finishing' => 'cutting_and_finishing',
                'production_completed', 'quality_check_and_packaging' => 'quality_check_and_packaging',
                'ready_for_pickup' => 'ready_for_pickup',
                'ready_for_shipping' => 'ready_for_shipping',
                'dispatched' => 'dispatched',
                'handed_over_to_courier' => 'handed_over_to_courier',
                'delivered' => 'delivered',
                'collected' => 'collected',
                'cancelled' => 'cancelled',
                default => null,
            };

            if ($itemProductionStatus !== null) {
                $order->items()->update(['production_status' => $itemProductionStatus]);
            }
        }

        $statusLabel = OrderStatus::WORKFLOW_SEQUENCE[$newStatus]
            ?? ($statusEnum ? $statusEnum->label() : ucwords(str_replace('_', ' ', $newStatus)));

        // Record timestamp, admin identity, and status into OrderActivity
        OrderActivity::record(
            $order->id,
            'order_status_updated',
            "Order status updated to \"{$statusLabel}\" by {$adminUser->name}.",
            'staff',
            $adminUser,
            [
                'old_status' => $currentStatusVal,
                'new_status' => $newStatus,
                'status_label' => $statusLabel,
                'shipping_carrier' => $order->shipping_carrier,
                'tracking_number' => $order->tracking_number,
                'updated_by_id' => $adminUser->id,
                'updated_by_name' => $adminUser->name,
                'updated_at' => now()->toIso8601String(),
            ]
        );

        // Send customer notification on any update performed by admin
        $link = $order->activeReviewLink;
        if (!$link) {
            $link = $this->generateReviewLink($order, $adminUser);
        }

        $baseUrl = static::getLiveFrontendUrl();
        $secureTrackingUrl = "{$baseUrl}/orders/review/{$link->token}";
        $carrierTrackingUrl = self::resolveCarrierTrackingUrl($order->shipping_carrier, $order->tracking_number);

        $this->notificationService->sendOrderStatusUpdate(
            $order,
            $newStatus,
            $secureTrackingUrl,
            $carrierTrackingUrl
        );

        return $order->fresh(['activities', 'activeReviewLink', 'items']);
    }

    /**
     * Update order turnaround settings and calculate/override estimated completion.
     */
    public function updateTurnaround(Order $order, User $staffUser, array $data): Order
    {
        $durationValue = array_key_exists('turnaround_duration_value', $data)
            ? ($data['turnaround_duration_value'] !== null ? (int) $data['turnaround_duration_value'] : null)
            : (array_key_exists('duration_value', $data) ? ($data['duration_value'] !== null ? (int) $data['duration_value'] : null) : $order->turnaround_duration_value);

        $durationUnit = array_key_exists('turnaround_duration_unit', $data)
            ? $data['turnaround_duration_unit']
            : (array_key_exists('duration_unit', $data) ? $data['duration_unit'] : $order->turnaround_duration_unit);

        $dayType = array_key_exists('turnaround_day_type', $data)
            ? $data['turnaround_day_type']
            : (array_key_exists('day_type', $data) ? $data['day_type'] : ($order->turnaround_day_type ?: 'business'));

        $startedAt = null;
        if (!empty($data['start_clock_now'])) {
            $startedAt = now();
        } elseif (array_key_exists('turnaround_started_at', $data)) {
            $startedAt = $data['turnaround_started_at'] ? \Carbon\Carbon::parse($data['turnaround_started_at']) : null;
        } elseif (array_key_exists('started_at', $data)) {
            $startedAt = $data['started_at'] ? \Carbon\Carbon::parse($data['started_at']) : null;
        } else {
            $startedAt = $order->turnaround_started_at;
        }

        $estimatedCompletion = null;
        if (array_key_exists('estimated_completion_at', $data) && !empty($data['estimated_completion_at'])) {
            $estimatedCompletion = \Carbon\Carbon::parse($data['estimated_completion_at']);
        } else {
            // Calculate automatically if duration exists
            if ($durationValue) {
                $order->turnaround_duration_value = $durationValue;
                $order->turnaround_duration_unit = $durationUnit ?: 'days';
                $order->turnaround_day_type = $dayType ?: 'business';
                $order->turnaround_started_at = $startedAt ?: now();
                $estimatedCompletion = $order->calculateEstimatedCompletion($order->turnaround_started_at);
            }
        }

        $order->update([
            'turnaround_duration_value' => $durationValue,
            'turnaround_duration_unit' => $durationUnit ?: ($durationValue ? 'days' : null),
            'turnaround_day_type' => $dayType ?: 'business',
            'turnaround_started_at' => $startedAt,
            'estimated_completion_at' => $estimatedCompletion,
            'production_days' => ($durationUnit === 'days' && $durationValue) ? $durationValue : $order->production_days,
        ]);

        OrderActivity::record(
            $order->id,
            'turnaround_updated',
            "Turnaround updated by {$staffUser->name}: " .
            ($durationValue ? "{$durationValue} {$durationUnit} ({$dayType})" : "Custom deadline") .
            ($estimatedCompletion ? " (Est. completion: " . $estimatedCompletion->setTimezone($order->order_cutoff_timezone ?: 'Australia/Sydney')->format('d M Y, h:i A') . ")" : ""),
            'staff',
            $staffUser,
            [
                'duration_value' => $durationValue,
                'duration_unit' => $durationUnit,
                'day_type' => $dayType,
                'started_at' => $startedAt?->toIso8601String(),
                'estimated_completion_at' => $estimatedCompletion?->toIso8601String(),
            ]
        );

        return $order->fresh(['activities', 'activeReviewLink', 'items']);
    }
}

