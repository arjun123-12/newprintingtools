<?php

namespace App\Http\Controllers\Api\V1\Pricing;

use App\Http\Controllers\Controller;
use App\Services\Pricing\PricingCalculatorService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;
use InvalidArgumentException;

class PricingController extends Controller
{
    public function __construct(
        protected PricingCalculatorService $pricingCalculatorService
    ) {}

    public function calculate(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'product_id' => 'required|string',
            'quantity' => 'required|integer|min:1',
            'selected_options' => 'present|array',
            'custom_dimensions' => 'nullable|array',
        ]);

        try {
            $result = $this->pricingCalculatorService->calculate($validated);
        } catch (InvalidArgumentException $exception) {
            throw ValidationException::withMessages(['pricing' => $exception->getMessage()]);
        }

        return response()->json([
            'success' => true,
            'data' => $result,
        ]);
    }
}
