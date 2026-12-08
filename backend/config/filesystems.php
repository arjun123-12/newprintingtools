<?php

return [

    'default' => env('FILESYSTEM_DISK', 'local'),

    'disks' => [

        'local' => [
            'driver' => 'local',
            'root' => storage_path('app'),
            'throw' => false,
        ],

        'public' => [
            'driver' => 'local',
            'root' => storage_path('app/public'),
            'url' => env('APP_URL').'/storage',
            'visibility' => 'public',
            'throw' => false,
        ],

        'r2' => [
            'driver' => 's3',
            'key' => env('R2_ACCESS_KEY_ID', env('CLOUDFLARE_R2_ACCESS_KEY_ID')),
            'secret' => env('R2_SECRET_ACCESS_KEY', env('CLOUDFLARE_R2_SECRET_ACCESS_KEY')),
            'region' => env('R2_REGION', 'auto'),
            'bucket' => env('R2_PUBLIC_BUCKET', env('CLOUDFLARE_R2_BUCKET', 'print-ecommerce-public')),
            'url' => env('R2_PUBLIC_URL', env('CLOUDFLARE_R2_PUBLIC_URL')),
            'endpoint' => env('R2_ENDPOINT', env('CLOUDFLARE_R2_ENDPOINT')),
            'use_path_style_endpoint' => env('R2_USE_PATH_STYLE_ENDPOINT', env('CLOUDFLARE_R2_USE_PATH_STYLE_ENDPOINT', false)),
            'signature_version' => 'v4',
            'request_checksum_calculation' => 'when_required',
            'response_checksum_validation' => 'when_required',
            'visibility' => 'public',
            'retain_visibility' => false,
            'throw' => false,
        ],

        'r2_public' => [
            'driver' => 's3',
            'key' => env('R2_ACCESS_KEY_ID', env('CLOUDFLARE_R2_ACCESS_KEY_ID')),
            'secret' => env('R2_SECRET_ACCESS_KEY', env('CLOUDFLARE_R2_SECRET_ACCESS_KEY')),
            'region' => env('R2_REGION', 'auto'),
            'bucket' => env('R2_PUBLIC_BUCKET', env('CLOUDFLARE_R2_BUCKET', 'print-ecommerce-public')),
            'url' => env('R2_PUBLIC_URL', env('CLOUDFLARE_R2_PUBLIC_URL')),
            'endpoint' => env('R2_ENDPOINT', env('CLOUDFLARE_R2_ENDPOINT')),
            'use_path_style_endpoint' => env('R2_USE_PATH_STYLE_ENDPOINT', env('CLOUDFLARE_R2_USE_PATH_STYLE_ENDPOINT', false)),
            'signature_version' => 'v4',
            'request_checksum_calculation' => 'when_required',
            'response_checksum_validation' => 'when_required',
            'visibility' => 'public',
            'retain_visibility' => false,
            'throw' => false,
        ],

        'r2_private' => [
            'driver' => 's3',
            'key' => env('R2_ACCESS_KEY_ID', env('CLOUDFLARE_R2_ACCESS_KEY_ID')),
            'secret' => env('R2_SECRET_ACCESS_KEY', env('CLOUDFLARE_R2_SECRET_ACCESS_KEY')),
            'region' => env('R2_REGION', 'auto'),
            'bucket' => env('R2_PRIVATE_BUCKET', 'print-ecommerce-private'),
            'endpoint' => env('R2_ENDPOINT', env('CLOUDFLARE_R2_ENDPOINT')),
            'use_path_style_endpoint' => env('R2_USE_PATH_STYLE_ENDPOINT', env('CLOUDFLARE_R2_USE_PATH_STYLE_ENDPOINT', false)),
            'signature_version' => 'v4',
            'request_checksum_calculation' => 'when_required',
            'response_checksum_validation' => 'when_required',
            'visibility' => 'private',
            'retain_visibility' => false,
            'throw' => false,
        ],

        's3' => [
            'driver' => 's3',
            'key' => env('AWS_ACCESS_KEY_ID'),
            'secret' => env('AWS_SECRET_ACCESS_KEY'),
            'region' => env('AWS_DEFAULT_REGION', 'ap-southeast-2'),
            'bucket' => env('AWS_BUCKET'),
            'url' => env('AWS_URL'),
            'endpoint' => env('AWS_ENDPOINT'),
            'use_path_style_endpoint' => env('AWS_USE_PATH_STYLE_ENDPOINT', false),
            'throw' => false,
        ],

    ],

    'r2_options' => [
        'enabled' => env('R2_ENABLED'),
        'public_disk' => 'r2_public',
        'private_disk' => 'r2_private',
        'presign_upload_ttl_minutes' => (int) env('R2_PRESIGN_UPLOAD_TTL', 15),
        'presign_download_ttl_minutes' => (int) env('R2_PRESIGN_DOWNLOAD_TTL', 15),
        'max_upload_bytes' => (int) env('R2_MAX_UPLOAD_MB', 100) * 1024 * 1024,
    ],

    'links' => [
        public_path('storage') => storage_path('app/public'),
    ],

];
