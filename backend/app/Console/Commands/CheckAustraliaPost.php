<?php

namespace App\Console\Commands;

use App\Models\Product;
use App\Services\Shipping\Carriers\AustraliaPostService;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Http;

class CheckAustraliaPost extends Command
{
    protected $signature = 'auspost:check {postcode=0800} {--product= : Product name or slug} {--qty=* : Quantity for each cart line} {--gsm=* : Paper GSM for each cart line}';
    protected $description = 'Check PAC using a 1 kg sample or product measurements without booking a shipment';

    public function handle(AustraliaPostService $post): int
    {
        $to = trim($this->argument('postcode'));
        if (!preg_match('/^\d{4}$/D', $to)) {
            $this->error('Use a four-digit postcode.');
            return self::FAILURE;
        }
        $items = [];
        $product = $this->option('product');
        $quantities = $this->option('qty');
        $stocks = $this->option('gsm');
        if ($stocks && (count($stocks) !== count($quantities) || array_filter($stocks, fn ($v) => !is_numeric($v) || $v <= 0))) {
            $this->error('Supply one positive --gsm per --qty.');
            return self::FAILURE;
        }
        if ($product || $quantities) {
            if (!$product || !$quantities || array_filter($quantities, fn ($q) => !ctype_digit($q) || (int) $q < 1)) {
                $this->error('Provide --product and at least one positive --qty.');
                return self::FAILURE;
            }
            $matches = Product::with('shipping')->where('name', $product)->orWhere('slug', $product)->limit(2)->get();
            if ($matches->count() !== 1) {
                $this->error('Use a unique product slug or exact product name.');
                return self::FAILURE;
            }
            foreach ($quantities as $index => $qty) {
                $box = $matches->first()->parcelMeasurements(['gsm' => $stocks[$index] ?? null]);
                $items[] = ['quantity' => (int) $qty, 'parcel' => $box];
            }
        }
        $this->line('Config cached: '.(app()->configurationIsCached() ? 'yes' : 'no'));
        $this->line('Enabled: '.(config('auspost.enabled') ? 'yes' : 'no'));
        $this->line('Key present: '.(trim((string) config('auspost.key')) !== '' ? 'yes' : 'no'));
        $this->line('Origin: '.config('auspost.from'));
        // Isolate this process from saved quotes without clearing the application cache.
        config(['cache.default' => 'array']);
        Http::globalRequestMiddleware(function ($request) {
            parse_str($request->getUri()->getQuery(), $params);
            $this->line('Parcel (kg, cm): '.json_encode(array_intersect_key($params, array_flip(['weight','length','width','height']))));
            return $request;
        });
        Http::globalResponseMiddleware(function ($response) {
            $this->line('PAC HTTP status: '.$response->getStatusCode());
            return $response;
        });
        $rates = $post->quote($to, $items, 1);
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
