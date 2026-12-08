<?php

namespace App\Providers;

use App\Services\Cache\AppCacheService;
use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->app->singleton(AppCacheService::class);
    }

    public function boot(): void
    {
        AppCacheService::registerModelInvalidation();
    }
}
