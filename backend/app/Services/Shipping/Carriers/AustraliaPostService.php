<?php

namespace App\Services\Shipping\Carriers;

use App\Services\Shipping\ParcelPlan;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;

class AustraliaPostService
{
    public function quote(string $postcode, array $items, float $defaultKg): ?array
    {
        $from = trim((string) config('auspost.from'));
        $key = trim((string) config('auspost.key'));
        if (!preg_match('/^\d{4}$/D', $postcode)) {
            return null;
        }
        if (!config('auspost.enabled') || !$key || !preg_match('/^\d{4}$/D', $from)) {
            Log::warning('AusPost PAC configuration incomplete', [
                'enabled' => (bool) config('auspost.enabled'), 'key_present' => $key !== '',
                'valid_origin' => (bool) preg_match('/^\d{4}$/D', $from),
            ]);
            return null;
        }

        [$boxes, $legacy] = ParcelPlan::split($items);
        if ($boxes === null) return [];
        if (!$boxes) return $this->singleQuote($from, $postcode, $key, $items, $defaultKg);

        // Only offer services that can carry every parcel in the order.
        $totals = null;
        $estimated = (bool) $legacy;
        if ($legacy) {
            $legacyRates = $this->singleQuote($from, $postcode, $key, $legacy, $defaultKg);
            if (!$legacyRates) return $legacyRates;
            $totals = array_column($legacyRates, null, 'id');
        }
        foreach ($boxes as $box) {
            $estimated = $estimated || $box['estimated'];
            $rates = $this->singleQuote($from, $postcode, $key, [['parcel' => $box, 'quantity' => 1]], $defaultKg);
            if (!$rates) return $rates;
            $current = array_column($rates, null, 'id');
            $next = [];
            foreach ($current as $id => $rate) {
                if ($totals !== null && !isset($totals[$id])) continue;
                $rate['price_inc_gst'] = round(($totals[$id]['price_inc_gst'] ?? 0) + $rate['price_inc_gst'] * $box['quantity'], 2);
                if ($estimated && !str_contains($rate['name'], '(estimated parcel)')) {
                    $rate['name'] .= ' (estimated parcel)';
                }
                $next[$id] = $rate;
            }
            $totals = $next;
        }
        return array_values($totals);
    }

    private function singleQuote(string $from, string $postcode, string $key, array $items, float $defaultKg): ?array
    {
        // Legacy items share the existing stacked estimate. Packed boxes arrive individually.
        $weight = $length = $width = $height = 0;
        $estimated = !$items || count($items) > 1;
        foreach ($items as $item) {
            $box = $item['parcel'] ?? [];
            $qty = max(1, (int) ($item['quantity'] ?? 1));
            $unit = (float) ($box['weight'] ?? 0);
            $weight += $unit > 0 ? $unit * $qty : $defaultKg;
            $l = (float) ($box['length'] ?? 0);
            $w = (float) ($box['width'] ?? 0);
            $h = (float) ($box['height'] ?? 0);
            $estimated = $estimated || !empty($box['estimated']) || min($unit, $l, $w, $h) <= 0 || $qty > 1;
            $length = max($length, $l > 0 ? $l : 30);
            $width = max($width, $w > 0 ? $w : 22);
            $height += $h > 0 ? $h * $qty : 10;
        }
        $params = [
            'from_postcode' => $from, 'to_postcode' => $postcode,
            'length' => ceil($length ?: 30), 'width' => ceil($width ?: 22),
            'height' => ceil($height ?: 10), 'weight' => ceil(round(($weight ?: $defaultKg) * 1000, 8)) / 1000,
        ];
        $cacheKey = 'pac:'.hash('sha256', json_encode($params));
        try {
            $prices = Cache::get($cacheKey);
        } catch (\Exception $error) {
            Log::warning('AusPost PAC cache read failed', ['type' => $error::class]);
            $prices = null;
        }
        if ($prices === null) {
            try {
                $response = Http::withHeaders(['AUTH-KEY' => $key])->withoutRedirecting()
                    ->connectTimeout(3)->timeout(6)
                    ->get('https://digitalapi.auspost.com.au/postage/parcel/domestic/service.json', $params);
                if (!$response->successful()) {
                    $message = $response->json('error.errorMessage');
                    Log::warning('AusPost PAC quote unavailable', [
                        'status' => $response->status(),
                        'reason' => is_string($message)
                            ? mb_substr(str_replace($key, '[redacted]', $message), 0, 200)
                            : 'No PAC error message',
                        'parcel' => $params,
                    ]);
                    // PAC also uses 404 for invalid parcel measurements and postcodes.
                    // Do not sell a rejected shipment at the outage fallback price.
                    return $response->status() === 400 || ($response->status() === 404 && is_string($message))
                        ? [] : null;
                }
                $services = $response->json('services.service');
                if (!is_array($services)) {
                    Log::warning('AusPost PAC response missing services');
                    return null;
                }
                $prices = [];
                foreach (isset($services['code']) ? [$services] : $services as $service) {
                    $price = $service['price'] ?? null;
                    if (isset($service['code']) && is_numeric($price) && $price > 0) {
                        $prices[$service['code']] = round((float) $price, 2);
                    }
                }
            } catch (\Exception $error) {
                Log::warning('AusPost PAC request failed', ['type' => $error::class]);
                return null;
            }
            try {
                Cache::put($cacheKey, $prices, 300);
            } catch (\Exception $error) {
                Log::warning('AusPost PAC cache write failed', ['type' => $error::class]);
            }
        }
        $rates = [];
        foreach (['AUS_PARCEL_REGULAR' => 'Standard', 'AUS_PARCEL_EXPRESS' => 'Express'] as $code => $label) {
            if (isset($prices[$code])) {
                $rates[] = [
                    'id' => 'auspost_'.strtolower($label),
                    'carrier' => 'Australia Post',
                    'name' => 'Australia Post '.$label.($estimated ? ' (estimated parcel)' : ''),
                    'rate_card_code' => $code,
                    'price_inc_gst' => $prices[$code],
                    'estimated_days' => $label === 'Standard' ? '3-5 Business Days' : '1-2 Business Days',
                ];
            }
        }
        return $rates;
    }
}
