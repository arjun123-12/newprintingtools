<?php

namespace App\Jobs;

use App\Mail\OfferCampaignMail;
use App\Models\OfferCampaignRecipient;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Queue\SerializesModels;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;
use Throwable;

class SendOfferCampaignEmailJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $tries = 3;
    public int $timeout = 60;

    public function __construct(
        public readonly string $recipientId,
        public readonly string $unsubscribeUrl
    ) {
        $this->onQueue('mail');
    }

    public function handle(): void
    {
        $recipient = OfferCampaignRecipient::with('campaign.offer')->find($this->recipientId);
        if (!$recipient || !$recipient->campaign) {
            return;
        }

        try {
            Mail::to($recipient->email)->send(new OfferCampaignMail($recipient->campaign, $this->unsubscribeUrl));
            $recipient->update(['status' => 'sent', 'sent_at' => now()]);
            $recipient->campaign->increment('sent_count');
        } catch (Throwable $e) {
            report($e);
            $recipient->update([
                'status' => 'failed',
                'error' => Str::limit($e->getMessage(), 1000),
            ]);
            $recipient->campaign->increment('failed_count');
        }
    }
}
