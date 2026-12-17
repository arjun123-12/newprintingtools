<?php

namespace App\Services\Invoice;

use App\Enums\OrderStatus;
use App\Enums\PaymentStatus;
use App\Models\Invoice;
use App\Models\Order;
use App\Services\Order\ManualOrderService;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

final class InvoicePaymentLink
{
    public static function generate(Order $order): array
    {
        if (!$order->invoice) {
            // The invoice ledger also lists manual orders before their first invoice is issued.
            DB::transaction(function () use ($order) {
                $locked = Order::lockForUpdate()->findOrFail($order->id);
                $order->setRawAttributes($locked->getAttributes(), true);
                $order->load('invoice');
                self::check($order);
                if (!$order->invoice) {
                    $number = 'INV-' . Str::replaceStart('PO-', '', $order->order_number);
                    if (Invoice::where('invoice_number', $number)->exists()) {
                        $number .= '-' . Str::upper(Str::random(6));
                    }
                    $order->setRelation('invoice', $order->invoice()->create([
                        'invoice_number' => $number,
                        'status' => 'issued',
                        'issued_at' => today(),
                        'due_at' => today()->addDays(14),
                    ]));
                }
            });
        }
        self::check($order);
        $expires = now()->addDays(30)->endOfDay();
        $token = self::sign($order, $expires->timestamp);

        return [rtrim(ManualOrderService::getLiveFrontendUrl(), '/') . '/invoices/pay/' . $token, $expires];
    }

    private static function sign(Order $order, int $expiry): string
    {
        $prefix = $order->invoice->id . '.' . $expiry;
        $payload = json_encode(['invoice-payment', $prefix, $order->id, $order->invoice->invoice_number,
            $order->total_inc_gst, $order->user_id, $order->billing_address, $order->shipping_address], JSON_THROW_ON_ERROR);

        return $prefix . '.' . hash_hmac('sha256', $payload, config('app.key'));
    }

    public static function resolve(string $token): Order
    {
        abort_unless(preg_match('/^([a-f0-9-]{36})\.(\d{10})\.[a-f0-9]{64}$/D', $token, $parts)
            && (int) $parts[2] > now()->timestamp, 404);
        $invoice = Invoice::with('order')->findOrFail($parts[1]);
        $order = $invoice->order;
        abort_unless($order, 404);
        $order->setRelation('invoice', $invoice);
        abort_unless(hash_equals(self::sign($order, (int) $parts[2]), $token), 404);
        self::check($order, true);

        return $order;
    }

    private static function check(Order $order, bool $allowPaid = false): void
    {
        abort_if(in_array($order->status, [OrderStatus::CANCELLED, OrderStatus::REFUNDED], true)
            || in_array($order->invoice?->status, ['void', 'cancelled', 'refunded'], true)
            || (!$allowPaid && $order->invoice?->status === 'paid')
            || !in_array($order->payment_status, $allowPaid
                ? [PaymentStatus::UNPAID, PaymentStatus::FAILED, PaymentStatus::PAID]
                : [PaymentStatus::UNPAID, PaymentStatus::FAILED], true)
            || (float) $order->total_inc_gst <= 0, 422, 'This invoice is unavailable for payment.');
    }
}
