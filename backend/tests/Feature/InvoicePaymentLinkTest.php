<?php

namespace Tests\Feature;

use App\Enums\OrderStatus;
use App\Enums\PaymentStatus;
use App\Models\Order;
use App\Models\User;
use App\Services\Invoice\InvoicePaymentLink;
use Illuminate\Foundation\Testing\DatabaseTransactions;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class InvoicePaymentLinkTest extends TestCase
{
    use DatabaseTransactions;

    private function makeOrder(): Order
    {
        Mail::fake();
        Http::preventStrayRequests();
        $order = Order::create([
            'order_number' => 'PO-' . Str::random(9),
            'user_id' => User::factory()->create()->id,
            'status' => OrderStatus::ARTWORK_REVIEW,
            'payment_status' => PaymentStatus::UNPAID,
            'subtotal_ex_gst' => 100, 'gst_amount' => 10, 'total_inc_gst' => 110,
            'shipping_fee_inc_gst' => 0, 'discount_amount' => 0, 'currency' => 'AUD',
            'shipping_carrier' => 'Australia Post', 'admin_notes' => 'private',
            'shipping_address' => ['name' => 'Test'], 'billing_address' => ['name' => 'Test'],
        ]);
        $order->invoice()->create(['invoice_number' => 'INV-' . Str::random(8), 'status' => 'issued', 'issued_at' => today()]);
        return $order->refresh();
    }

    public function test_manual_order_without_invoice_issues_one_reusable_direct_link(): void
    {
        $order = $this->makeOrder();
        $order->invoice()->delete();
        $order->update(['order_number' => 'MO-' . Str::random(6)]);
        Sanctum::actingAs(User::factory()->admin()->create(['is_super_admin' => true, 'is_active' => true]));
        $endpoint = "/api/v1/admin/invoices/{$order->id}/payment-link";
        $url = $this->postJson($endpoint)->assertOk()->json('data.payment_url');
        $this->postJson($endpoint)->assertOk()->assertJsonPath('data.payment_url', $url);
        $this->assertSame(1, $order->invoice()->count());
        $this->assertNull($order->activeReviewLink);
        $this->getJson('/api/v1/invoice-payment/' . basename($url))->assertOk()
            ->assertJsonPath('number', 'INV-' . $order->order_number);
    }

    public function test_cancelled_order_cannot_issue_an_invoice(): void
    {
        $order = $this->makeOrder();
        $order->invoice()->delete();
        $order->update(['status' => OrderStatus::CANCELLED]);
        Sanctum::actingAs(User::factory()->admin()->create(['is_super_admin' => true, 'is_active' => true]));
        $this->postJson("/api/v1/admin/invoices/{$order->id}/payment-link")->assertStatus(422);
        $this->assertFalse($order->invoice()->exists());
    }

    public function test_invoice_link_is_independent_of_review_and_expires(): void
    {
        $order = $this->makeOrder();
        Sanctum::actingAs(User::factory()->admin()->create(['is_super_admin' => true, 'is_active' => true]));
        $url = $this->postJson("/api/v1/admin/invoices/{$order->id}/payment-link")->assertOk()->json('data.payment_url');
        $this->assertStringContainsString('/invoices/pay/', $url);
        $this->mock(\App\Services\Notification\OrderNotificationService::class)
            ->shouldReceive('sendInvoicePaymentLink')->once()
            ->withArgs(fn ($target, $link, $email) => $target->is($order) && $link === $url && $email === $order->user->email)
            ->andReturn(true);
        $this->postJson("/api/v1/admin/invoices/{$order->id}/send-payment-link")->assertOk();
        $this->assertNull($order->activeReviewLink);
        $path = '/api/v1/invoice-payment/' . basename($url);
        $this->getJson($path)->assertOk()->assertJsonPath('customer', 'Test')->assertDontSee('private');
        $this->getJson($path . 'a')->assertNotFound();
        $order->update(['total_inc_gst' => 120]);
        $this->getJson($path)->assertNotFound();
        $order->update(['total_inc_gst' => 110]);
        $this->travel(31)->days();
        $this->getJson($path)->assertNotFound();
    }

    public function test_invoice_payment_preserves_review_and_blocks_replay(): void
    {
        $order = $this->makeOrder();
        config(['services.bpoint' => ['enabled' => true, 'merchant_number' => 'test',
            'api_username' => 'test', 'api_password' => 'test', 'base_url' => 'https://gateway.test',
            'client_script_url' => 'https://gateway.test/script']]);
        Http::fake(['gateway.test/*' => Http::response(['authkey' => 'mockkey',
            'txn' => ['responseCode' => '0', 'txnNumber' => Str::random(10)]])]);
        $path = '/api/v1/invoice-payment/' . basename(InvoicePaymentLink::generate($order)[0]);
        $this->postJson("$path/payment-session")->assertOk()->assertJsonPath('authkey', 'mockkey');
        $this->postJson("$path/process-payment", ['authkey' => 'wrong'])->assertStatus(422);
        $this->postJson("$path/process-payment", ['authkey' => 'mockkey'])->assertOk()->assertJsonPath('paid', true);
        $this->assertSame(OrderStatus::ARTWORK_REVIEW, $order->refresh()->status);
        $this->assertSame('paid', $order->invoice->status);
        $this->postJson("$path/process-payment", ['authkey' => 'mockkey'])->assertStatus(409);
        $this->postJson("$path/payment-session")->assertStatus(409);
        Mail::assertNothingSent();
    }
}
