<?php

namespace Tests\Feature;

use App\Http\Requests\Admin\Products\PackagingRules;
use App\Models\Product;
use App\Services\Shipping\Carriers\AustraliaPostService;
use App\Services\Shipping\ParcelPlan;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Validator;
use Tests\TestCase;

class ProductPackagingTest extends TestCase
{
    private const BOX = [
        'mode' => 'manual', 'unit_g' => 300, 'length' => 20, 'width' => 12,
        'height' => 8, 'empty_g' => 100, 'capacity' => 10,
    ];

    public function test_packaging_can_be_disabled_and_invalid_inputs_are_rejected(): void
    {
        $valid = fn ($pack) => Validator::make(['packaging' => $pack], PackagingRules::rules())->passes();
        self::assertTrue($valid(null));
        self::assertTrue($valid(self::BOX));
        self::assertFalse($valid([]));
        foreach (['unit_g' => 0, 'empty_g' => -1, 'capacity' => 1.5, 'height' => 106, 'mode' => 'gsm'] as $key => $value) {
            self::assertFalse($valid([$key => $value] + self::BOX));
        }
    }

    public function test_selected_gsm_and_default_stock_use_finished_area_and_one_tare_per_box(): void
    {
        $product = new Product(['width_mm' => 90, 'height_mm' => 55, 'packaging' =>
            ['mode' => 'gsm', 'gsm' => 350, 'capacity' => 1000] + self::BOX]);
        $product->setRelation('shipping', null);
        $items = [
            ['quantity' => 1000, 'parcel' => $product->parcelMeasurements()],
            ['quantity' => 100, 'parcel' => $product->parcelMeasurements(['gsm' => 250])],
        ];
        [$boxes] = ParcelPlan::split($items);
        self::assertEquals([1.833, 0.224], array_column($boxes, 'weight'));
        self::assertEquals([8, 8], array_column($boxes, 'height'));
    }

    public function test_identical_full_boxes_are_quoted_once_and_partial_box_is_charged_separately(): void
    {
        config(['cache.default' => 'array', 'auspost.enabled' => true, 'auspost.key' => 'test', 'auspost.from' => '5095']);
        Http::fake(['*' => Http::sequence()
            ->push(['services' => ['service' => [
                ['code' => 'AUS_PARCEL_REGULAR', 'price' => '20'],
                ['code' => 'AUS_PARCEL_EXPRESS', 'price' => '30'],
            ]]])
            ->push(['services' => ['service' => [['code' => 'AUS_PARCEL_REGULAR', 'price' => '12']]]])]);
        $parcel = (new Product(['packaging' => self::BOX]))->parcelMeasurements();
        $items = [['quantity' => 12, 'parcel' => $parcel], ['quantity' => 10, 'parcel' => $parcel]];
        $quotes = app(AustraliaPostService::class)->quote('0800', $items, 1);
        Http::assertSentCount(2);
        Http::assertSent(fn ($r) => (float) $r['weight'] === 3.1 && (int) $r['height'] === 8);
        Http::assertSent(fn ($r) => (float) $r['weight'] === 0.7);
        self::assertCount(1, $quotes);
        self::assertSame(52.0, $quotes[0]['price_inc_gst']);
    }

    public function test_heavy_boxes_split_at_22_kg_and_legacy_items_stay_separate(): void
    {
        $parcel = (new Product(['packaging' => ['unit_g' => 10000] + self::BOX]))->parcelMeasurements();
        [$boxes, $legacy] = ParcelPlan::split([['quantity' => 5, 'parcel' => $parcel], ['quantity' => 1]]);
        self::assertSame([2, 1], array_column($boxes, 'quantity'));
        self::assertEquals([20.1, 10.1], array_column($boxes, 'weight'));
        self::assertCount(1, $legacy);
    }
}
