<?php

namespace App\Services\Shipping;

use App\Services\Shipping\Carriers\CouriersPleaseService;
use App\Services\Shipping\Carriers\AustraliaPostService;
use Illuminate\Support\Facades\Log;

class ShippingCalculatorService
{
    public function __construct(
        protected CouriersPleaseService $couriersPleaseService
    ) {}

    /**
     * Calculate shipping rates based on destination postcode, suburb, weight, and carriers.
     * CouriersPlease quotes are used dynamically when credentials and dispatch origin are configured.
     * Does not assume Sydney 2000.
     */
    public function calculateRates(string $postcode, string $state, float $totalWeightKg = 1.0, string $suburb = '', array $items = []): array
    {
        $rates = [];

        // Check if CouriersPlease has credentials and configured dispatch origin
        if ($this->couriersPleaseService->isConfigured() && $this->couriersPleaseService->isDispatchOriginConfigured() && !empty(trim($suburb)) && !empty(trim($postcode))) {
            try {
                [$boxes, $legacy] = ParcelPlan::split($items);
                $quoteItems = $legacy;
                foreach ($boxes ?? [] as $box) {
                    // CouriersPlease accepts up to ten of each parcel per row.
                    while ($box['quantity'] > 0 && count($quoteItems) <= 10) {
                        $quoteItems[] = ['quantity' => min(10, $box['quantity'])] + $box;
                        $box['quantity'] -= 10;
                    }
                }
                $cpRates = $boxes === null || count($quoteItems) > 10 ? []
                    : $this->couriersPleaseService->getDomesticQuote(trim($suburb), trim($postcode), $quoteItems);
                if (!empty($cpRates)) {
                    $rates = array_merge($rates, $cpRates);
                }
            } catch (\Exception $e) {
                Log::warning('CouriersPlease quote calculation fallback: ' . $e->getMessage());
            }
        }

        // Always ensure reliable default CouriersPlease service options are available
        if (empty($rates)) {
            $rates[] = [
                'id' => 'cp_standard',
                'carrier' => 'CouriersPlease',
                'name' => 'CouriersPlease Standard Delivery',
                'rate_card_code' => config('couriersplease.default_rate_card', 'L55'),
                'rate_card_description' => 'Domestic Standard Road Express',
                'freight_charge' => 11.36,
                'fuel_charge' => 0.00,
                'gst_charge' => 1.14,
                'price_inc_gst' => 12.50,
                'original_price' => 12.50,
                'estimated_days' => '2-4 Business Days',
                'cutoff_time' => '3:59 PM',
            ];

            $rates[] = [
                'id' => 'cp_express',
                'carrier' => 'CouriersPlease',
                'name' => 'CouriersPlease Express Priority',
                'rate_card_code' => config('couriersplease.default_rate_card', 'L55'),
                'rate_card_description' => 'Domestic Express Priority Delivery',
                'freight_charge' => 20.00,
                'fuel_charge' => 0.00,
                'gst_charge' => 2.00,
                'price_inc_gst' => 22.00,
                'original_price' => 22.00,
                'estimated_days' => '1-2 Business Days',
                'cutoff_time' => '3:59 PM',
            ];
        }

        $post = app(AustraliaPostService::class)->quote(trim($postcode), $items, $totalWeightKg);
        if ($post !== null) {
            return array_merge($rates, $post);
        }
        // Keep store rates available during an outage or before a postcode is entered.
        $rates[] = [
            'id' => 'auspost_standard',
            'carrier' => 'Australia Post',
            'name' => 'Australia Post Standard (flat rate)',
            'price_inc_gst' => 12.50,
            'estimated_days' => '3-5 Business Days',
        ];
        $rates[] = [
            'id' => 'auspost_express',
            'carrier' => 'Australia Post',
            'name' => 'Australia Post Express (flat rate)',
            'price_inc_gst' => 22.00,
            'estimated_days' => '1-2 Business Days',
        ];

        return $rates;
    }

    public function getCouriersPleaseService(): CouriersPleaseService
    {
        return $this->couriersPleaseService;
    }
}
