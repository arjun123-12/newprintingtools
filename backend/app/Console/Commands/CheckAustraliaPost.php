<?php

namespace App\Console\Commands;

use App\Services\Shipping\Carriers\AustraliaPostService;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Http;

class CheckAustraliaPost extends Command
{
    protected $signature = 'auspost:check {postcode=0800}';
    protected $description = 'Check PAC configuration and request a fresh 1 kg quote without booking a shipment';

    public function handle(AustraliaPostService $post): int
    {
        $to = trim($this->argument('postcode'));
        if (!preg_match('/^\d{4}$/D', $to)) {
            $this->error('Use a four-digit postcode.');
            return self::FAILURE;
        }
        $this->line('Config cached: '.(app()->configurationIsCached() ? 'yes' : 'no'));
        $this->line('Enabled: '.(config('auspost.enabled') ? 'yes' : 'no'));
        $this->line('Key present: '.(trim((string) config('auspost.key')) !== '' ? 'yes' : 'no'));
        $this->line('Origin: '.config('auspost.from'));
        // Isolate this process from saved quotes without clearing the application cache.
        config(['cache.default' => 'array']);
        Http::globalResponseMiddleware(function ($response) {
            $this->line('PAC HTTP status: '.$response->getStatusCode());
            return $response;
        });
        $rates = $post->quote($to, [], 1);
        if (!$rates) {
            $this->error('No live quote. Check the latest AusPost PAC warning in the Laravel log.');
            return self::FAILURE;
        }
        foreach ($rates as $rate) {
            $this->info($rate['id'].' AUD '.number_format($rate['price_inc_gst'], 2));
        }
        return self::SUCCESS;
    }
}
