<?php

namespace App\Http\Controllers\Api\V1\Public;

use App\Enums\PaymentStatus;
use App\Models\Order;
use App\Services\Invoice\InvoicePaymentLink;
use App\Services\Payments\PaymentGatewayService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;

class InvoicePaymentController
{
    private function email(Order $order): ?string
    {
        return data_get($order->billing_address, 'email') ?: data_get($order->shipping_address, 'email') ?: $order->user?->email;
    }

    private function paid(Order $order): bool
    {
        return $order->payment_status === PaymentStatus::PAID || $order->invoice->status === 'paid';
    }

    public function show(string $token): JsonResponse
    {
        $order = InvoicePaymentLink::resolve($token);
        $invoice = $order->invoice;

        return response()->json([
            'number' => $invoice->invoice_number,
            'issued' => ($invoice->issued_at ?? $invoice->created_at)?->toDateString(),
            'due' => $invoice->due_at?->toDateString(),
            'paid' => $this->paid($order),
            'customer' => data_get($order->billing_address, 'company_name') ?: data_get($order->billing_address, 'name') ?: $order->user?->name,
            'email' => $this->email($order),
            'subtotal' => (float) $order->subtotal_ex_gst,
            'gst' => (float) $order->gst_amount,
            'shipping' => (float) $order->shipping_fee_inc_gst,
            'total' => (float) $order->total_inc_gst,
            'items' => $order->items->map(fn ($item) => [
                'name' => $item->product_name,
                'date' => data_get($item->options_snapshot, 'service_date'),
                'description' => data_get($item->options_snapshot, 'description'),
                'qty' => $item->quantity,
                'rate' => (float) $item->unit_price_ex_gst,
                'amount' => round($item->quantity * $item->unit_price_ex_gst, 2),
            ]),
        ]);
    }

    public function session(string $token, PaymentGatewayService $gateway): JsonResponse
    {
        $order = InvoicePaymentLink::resolve($token);
        abort_if($this->paid($order), 409);
        $session = $gateway->createSession($order, $this->email($order));
        abort_if(empty($session['enabled']) || empty($session['authkey']), 503);
        Cache::put('invoice-session:' . hash('sha256', $session['authkey']), $token, now()->addMinutes(15));

        return response()->json(['authkey' => $session['authkey'], 'script' => $session['client_script_url']]);
    }

    public function pay(Request $request, string $token, PaymentGatewayService $gateway): JsonResponse
    {
        $authKey = $request->validate(['authkey' => 'required|string|max:512'])['authkey'];
        $order = InvoicePaymentLink::resolve($token);
        $lock = Cache::lock('invoice-payment:' . $order->id, 120);
        abort_unless($lock->get(), 423);

        try {
            $order = InvoicePaymentLink::resolve($token);
            abort_if($this->paid($order), 409);
            $key = 'invoice-session:' . hash('sha256', $authKey);
            abort_unless(Cache::get($key) === $token, 422);
            Cache::forget($key);
            $result = $gateway->processPayment($order, $authKey, $order->user, true);
            abort_unless(!empty($result['paid']), 402);

            return response()->json(['paid' => true, 'receipt' => $result['receipt_number'] ?? null]);
        } finally {
            $lock->release();
        }
    }
}
