<?php

namespace App\Services\Product;

use App\Models\Product;
use App\Models\ProductImage;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Http\UploadedFile;

class ProductImageService
{
    public function __construct(
        protected ObjectStorageService $storageService
    ) {}

    /**
     * Store a new public image for a product (r2_public or local public fallback).
     */
    public function storeImage(string $productId, array $data, UploadedFile $imageFile): ProductImage
    {
        $stored = $this->storageService->putUploadedFile(
            file: $imageFile,
            category: ObjectStorageService::CATEGORY_PRODUCT_IMAGE,
            context: [
                'owner_type' => Product::class,
                'owner_id' => $productId,
                'scope' => $productId,
            ]
        );

        $url = $stored->public_url ?: $this->storageService->publicUrl($stored->disk, $stored->object_key);

        $data['product_id'] = $productId;
        $data['url'] = $url;
        $data['storage_disk'] = $stored->disk;
        $data['storage_path'] = $stored->object_key;

        $image = ProductImage::create($data);

        // Also update product's featured_image_url if this is a front image
        $side = $data['side'] ?? 'front';
        if ($side === 'front') {
            $product = Product::find($productId);
            if ($product) {
                $isFeatured = !empty($data['is_featured']);
                if ($isFeatured || empty($product->featured_image_url)) {
                    $product->update([
                        'featured_image_url' => $url,
                    ]);
                }
            }
        }

        return $image;
    }
}
