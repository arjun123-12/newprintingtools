<?php

namespace App\Services\Cache;

use App\Models\Category;
use App\Models\DesignAsset;
use App\Models\DesignAssetCategory;
use App\Models\DesignTemplate;
use App\Models\DesignTemplatePage;
use App\Models\PricingMatrix;
use App\Models\Product;
use App\Models\ProductAttribute;
use App\Models\ProductAttributeValue;
use App\Models\ProductImage;
use App\Models\ProductPrintArea;
use App\Models\ProductSide;
use App\Models\ProductVariant;
use App\Models\SpinReward;
use App\Models\SpinRewardCategory;
use App\Models\SpinWinSetting;
use Illuminate\Contracts\Cache\Repository;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;
use Throwable;

class AppCacheService
{
    public const NS_PRODUCTS = 'products';
    public const NS_CATEGORIES = 'categories';
    public const NS_PRICING = 'pricing';
    public const NS_TEMPLATES = 'templates';
    public const NS_DESIGN_ASSETS = 'design_assets';
    public const NS_SPIN_WIN = 'spin_win';
    public const NS_REPORTS = 'reports';

    /** @var array<string, int> */
    private static array $localVersions = [];

    private static bool $fallbackLogged = false;

    /**
     * Resolve active cache store cleanly (falls back safely if Redis daemon/driver is unavailable).
     */
    protected function store(): Repository
    {
        $configured = config('cache.default', 'file');

        try {
            return Cache::store($configured);
        } catch (Throwable $e) {
            $this->logFallbackOnce($configured, $e);
            return Cache::store('file');
        }
    }

    protected function logFallbackOnce(string $driver, Throwable $e): void
    {
        if (self::$fallbackLogged) {
            return;
        }
        self::$fallbackLogged = true;
        Log::warning("Cache store [{$driver}] unreachable, falling back safely.", [
            'message' => $e->getMessage(),
        ]);
    }

    public function versionKey(string $namespace): string
    {
        return "print_ec:ns_ver:{$namespace}";
    }

    public function getNamespaceVersion(string $namespace): int
    {
        if (isset(self::$localVersions[$namespace])) {
            return self::$localVersions[$namespace];
        }

        try {
            $ver = (int) $this->store()->get($this->versionKey($namespace), 1);
            if ($ver < 1) {
                $ver = 1;
            }
            self::$localVersions[$namespace] = $ver;
            return $ver;
        } catch (Throwable $e) {
            $this->logFallbackOnce((string) config('cache.default'), $e);
            return 1;
        }
    }

    public function buildKey(string $namespace, string $key): string
    {
        $ver = $this->getNamespaceVersion($namespace);
        $normalized = hash('sha256', $key);
        return "print_ec:{$namespace}:v{$ver}:{$normalized}";
    }

    /**
     * Cache value under a versioned namespace key without depending on tag support.
     *
     * @template T
     * @param callable(): T $callback
     * @return T
     */
    public function remember(string $namespace, string $key, int $ttlSeconds, callable $callback): mixed
    {
        $fullKey = $this->buildKey($namespace, $key);

        try {
            return $this->store()->remember($fullKey, $ttlSeconds, $callback);
        } catch (Throwable $e) {
            $this->logFallbackOnce((string) config('cache.default'), $e);
            return $callback();
        }
    }

    /**
     * Atomically invalidate one or more namespaces by bumping their version counter.
     *
     * @param string|array<int, string> $namespaces
     */
    public function invalidate(string|array $namespaces): void
    {
        foreach ((array) $namespaces as $namespace) {
            $current = self::$localVersions[$namespace] ?? 1;
            try {
                $store = $this->store();
                $vKey = $this->versionKey($namespace);
                $existing = (int) $store->get($vKey, $current);
                $next = max($current, $existing) + 1;
                $store->forever($vKey, $next);
                self::$localVersions[$namespace] = $next;
            } catch (Throwable $e) {
                $this->logFallbackOnce((string) config('cache.default'), $e);
                self::$localVersions[$namespace] = $current + 1;
            }
        }
    }

    public static function resetLocalState(): void
    {
        self::$localVersions = [];
        self::$fallbackLogged = false;
    }

    /**
     * Wire automatic Eloquent model event invalidation across catalog, pricing, templates, and assets.
     */
    public static function registerModelInvalidation(): void
    {
        $bind = static function (string $modelClass, array $namespaces): void {
            if (!class_exists($modelClass)) {
                return;
            }
            $flush = static function () use ($namespaces): void {
                app(self::class)->invalidate($namespaces);
            };
            $modelClass::saved($flush);
            $modelClass::deleted($flush);
            if (method_exists($modelClass, 'restored')) {
                $modelClass::restored($flush);
            }
        };

        $catalogNamespaces = [self::NS_PRODUCTS, self::NS_PRICING, self::NS_TEMPLATES];
        foreach ([
            Product::class,
            ProductImage::class,
            ProductVariant::class,
            ProductSide::class,
            ProductPrintArea::class,
            ProductAttribute::class,
            ProductAttributeValue::class,
            PricingMatrix::class,
        ] as $model) {
            $bind($model, $catalogNamespaces);
        }

        $bind(Category::class, [self::NS_CATEGORIES, self::NS_PRODUCTS, self::NS_TEMPLATES]);
        $bind(DesignTemplate::class, [self::NS_TEMPLATES]);
        $bind(DesignTemplatePage::class, [self::NS_TEMPLATES]);
        $bind(DesignAsset::class, [self::NS_DESIGN_ASSETS]);
        $bind(DesignAssetCategory::class, [self::NS_DESIGN_ASSETS]);
        $bind(SpinWinSetting::class, [self::NS_SPIN_WIN]);
        $bind(SpinRewardCategory::class, [self::NS_SPIN_WIN]);
        $bind(SpinReward::class, [self::NS_SPIN_WIN]);
    }
}
