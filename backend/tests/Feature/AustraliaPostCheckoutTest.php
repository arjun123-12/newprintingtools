<?php

namespace Tests\Feature;

use App\Models\Product;
use App\Services\Shipping\Carriers\AustraliaPostService;
use App\Services\Cart\CartService;
use App\Services\Checkout\CheckoutService;
use App\Services\Pricing\PricingCalculatorService;
use App\Services\Shipping\Carriers\CouriersPleaseService;
use App\Services\Shipping\ShippingCalculatorService;
use Illuminate\Support\Facades\Http;
use Tests\TestCase;

class AustraliaPostCheckoutTest extends TestCase
{
    public function test_card_print_runs_use_paper_mass_instead_of_half_a_kilo_per_card(): void
    {
        config(['cache.default' => 'array', 'auspost.enabled' => true, 'auspost.key' => 'test', 'auspost.from' => '5095']);
        Http::fake(['*' => Http::response(['services' => ['service' => [
            ['code' => 'AUS_PARCEL_REGULAR', 'price' => '24.45'],
        ]]])]);
        $product = new Product(['name' => 'Standard Business Cards', 'width_mm' => 90,
            'height_mm' => 55, 'weight_pricing' => ['unit_weight_kg' => 0.5]]);
        $product->setRelation('shipping', null);
        $items = [
            ['quantity' => 1000, 'parcel' => $product->parcelMeasurements(['gsm' => 350])],
            ['quantity' => 100, 'parcel' => $product->parcelMeasurements(['gsm_name' => '250 GSM'])],
        ];
        $rates = app(AustraliaPostService::class)->quote('0800', $items, 1);
        Http::assertSent(fn ($request) => (float) $request['weight'] === 1.857 && $request['to_postcode'] === '0800');
        self::assertSame(24.45, $rates[0]['price_inc_gst']);
        self::assertSame($items[0]['parcel']['weight'], $product->parcelMeasurements()['weight']);
        $product->name = 'Canvas Print';
        self::assertSame(0.5, $product->parcelMeasurements()['weight']);
    }

    public function test_pac_uses_product_measurements_and_caches_only_matching_quotes(): void
    {
        config(['cache.default' => 'array', 'auspost.enabled' => true, 'auspost.key' => 'test', 'auspost.from' => '5095']);
        Http::fake(['digitalapi.auspost.com.au/*' => Http::sequence()
            ->push(['services' => ['service' => [
                ['code' => 'AUS_PARCEL_REGULAR', 'price' => '16.00'],
                ['code' => 'AUS_PARCEL_EXPRESS', 'price' => '20.00'],
                ['code' => 'AUS_PARCEL_REGULAR_SATCHEL_3KG', 'price' => '1.00'],
            ]]])
            ->push([], 503)
            ->push([], 400)
            ->push(['error' => ['errorMessage' => 'The maximum weight of a parcel is 22 kg.']], 404)]);
        $carrier = $this->createMock(CouriersPleaseService::class);
        $carrier->method('isConfigured')->willReturn(false);
        $checkout = new CheckoutService(
            $this->createMock(PricingCalculatorService::class),
            new ShippingCalculatorService($carrier),
            $this->createMock(CartService::class)
        );
        $items = [['quantity' => 2, 'parcel' => ['weight' => 0.7, 'length' => 32, 'width' => 21, 'height' => 4]]];
        $quote = fn ($postcode, $subtotal) => array_column(
            $checkout->getAvailableShippingRates($postcode, 'VIC', $subtotal, '', $items), null, 'id'
        );
        $rates = $quote('3000', 50);
        self::assertSame(16.0, $rates['auspost_standard']['price_inc_gst']);
        self::assertSame(20.0, $rates['auspost_express']['price_inc_gst']);
        self::assertSame(0.0, $quote('3000', 150)['auspost_standard']['price_inc_gst']);
        Http::assertSentCount(1);
        Http::assertSent(fn ($request) => $request->hasHeader('AUTH-KEY', 'test')
            && $request['from_postcode'] === '5095' && $request['to_postcode'] === '3000'
            && (float) $request['weight'] === 1.4 && (int) $request['height'] === 8);
        self::assertStringContainsString('flat rate', $quote('3001', 50)['auspost_standard']['name']);
        self::assertArrayNotHasKey('auspost_standard', $quote('3002', 50));
        self::assertArrayNotHasKey('auspost_standard', $quote('3003', 50));
    }

    public function test_store_rates_remain_available_with_and_without_courier_quotes(): void
    {
        config(['auspost.enabled' => false]);
        foreach ([false, true] as $live) {
            $carrier = $this->createMock(CouriersPleaseService::class);
            $carrier->method('isConfigured')->willReturn($live);
            $carrier->method('isDispatchOriginConfigured')->willReturn(true);
            $carrier->method('getDomesticQuote')->willReturn([[
                'id' => 'cp_live', 'name' => 'Courier', 'price_inc_gst' => 16,
                'estimated_days' => '2 days',
            ]]);
            $checkout = new CheckoutService(
                $this->createMock(PricingCalculatorService::class),
                new ShippingCalculatorService($carrier),
                $this->createMock(CartService::class)
            );
            foreach ([149.99, 150.00] as $subtotal) {
                $rates = array_column($checkout->getAvailableShippingRates('3000', 'VIC', $subtotal, 'Melbourne'), null, 'id');
                self::assertArrayHasKey($live ? 'cp_live' : 'cp_standard', $rates);
                self::assertSame('Australia Post', $rates['auspost_standard']['carrier']);
                self::assertSame($subtotal >= 150 ? 0.0 : 12.50, $rates['auspost_standard']['price_inc_gst']);
                self::assertSame(22.0, $rates['auspost_express']['price_inc_gst']);
            }
        }
    }
}

