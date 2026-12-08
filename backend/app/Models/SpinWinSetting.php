<?php

namespace App\Models;

use App\Services\Cache\AppCacheService;
use Illuminate\Database\Eloquent\Model;

class SpinWinSetting extends Model
{
    protected $primaryKey = 'key';
    public $incrementing = false;
    protected $keyType = 'string';

    protected $fillable = [
        'key',
        'value',
    ];

    public static function get(string $key, mixed $default = null): mixed
    {
        return app(AppCacheService::class)->remember(
            AppCacheService::NS_SPIN_WIN,
            "setting:{$key}",
            600,
            static function () use ($key, $default) {
                $setting = static::find($key);
                if (! $setting) {
                    return $default;
                }

                $decoded = json_decode($setting->value, true);
                return json_last_error() === JSON_ERROR_NONE ? $decoded : $setting->value;
            }
        );
    }

    public static function set(string $key, mixed $value): void
    {
        $encoded = is_array($value) || is_object($value) ? json_encode($value) : (string) $value;
        static::updateOrCreate(['key' => $key], ['value' => $encoded]);
    }
}
