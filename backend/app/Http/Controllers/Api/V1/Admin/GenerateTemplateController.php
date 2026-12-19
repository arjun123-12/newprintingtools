<?php

namespace App\Http\Controllers\Api\V1\Admin;

use App\Http\Controllers\Controller;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Validator;
use App\Services\Storage\ObjectStorageService;
use Illuminate\Support\Str;

class GenerateTemplateController extends Controller
{
    public function __invoke(Request $request): JsonResponse
    {
        $input = $request->validate([
            'messages' => ['required', 'array', 'min:1', 'max:20'],
            'messages.*.role' => ['required', 'string', 'in:user,assistant'],
            'messages.*.content' => ['required', 'string', 'max:1500'],
            'current_layout' => ['nullable', 'array'],
            'current_layout.background' => ['nullable', 'string', 'max:7'],
            'current_layout.elements' => ['nullable', 'array', 'max:32'],
            'width_mm' => ['required', 'numeric', 'min:20', 'max:1500'],
            'height_mm' => ['required', 'numeric', 'min:20', 'max:1500'],
            'name' => ['nullable', 'string', 'max:120'],
        ]);

        $apiKey = config('services.openai.api_key');
        if (!is_string($apiKey) || trim($apiKey) === '') {
            return response()->json([
                'success' => false,
                'message' => 'Add OPENAI_API_KEY to backend/.env, then run php artisan config:clear.',
            ], 503);
        }

        $baseUrl = rtrim((string) config('services.openai.base_url', 'https://api.openai.com/v1'), '/');
        $maxFontSizeMm = min(28, max(4, round(min((float) $input['width_mm'], (float) $input['height_mm']) * 0.14, 1)));
        $instructions = <<<'PROMPT'
Act as a helpful conversational graphic designer. Read the full conversation and current layout. Apply the latest user request, preserving unrelated content. If there is no current layout, create a polished, print-ready composition from the conversation. Return a short assistant_message and the full editable layout. The supplied page size/orientation is fixed. Use normalized percentage coordinates, 4% safe margins, compact readable text, and non-overlapping text boxes. Avoid oversized filled rectangles except the background. For a prominent photo or illustration, add one image_placeholder and write a detailed image_prompt describing only the visual asset (no text, no lettering, no watermark); the server will generate and insert the real image. Use no placeholder for text-only designs. Never return URLs, image data, code, or arbitrary Fabric properties. Colors are 6-digit hex strings; empty stroke means none. Include every schema field.
PROMPT;
        $instructions .= "\nThe page is {$input['width_mm']} x {$input['height_mm']} mm. Keep font_size_mm between 4 and {$maxFontSizeMm} to fit this page.";
        $userInput = json_encode([
            'output_format' => 'json',
            'conversation' => array_map(static fn (array $message): array => [
                'role' => $message['role'],
                'content' => trim($message['content']),
            ], $input['messages']),
            'current_layout' => $input['current_layout'] ?? null,
            'template_name' => trim((string) ($input['name'] ?? '')),
            'page_size_mm' => [
                'width' => (float) $input['width_mm'],
                'height' => (float) $input['height_mm'],
            ],
        ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);

        try {
            $response = Http::withToken($apiKey)
                ->acceptJson()
                ->timeout(max(45, (int) config('services.openai.timeout', 30)))
                ->post($baseUrl . '/responses', [
                    'model' => config('services.openai.template_model', config('services.openai.model', 'gpt-4o-mini')),
                    'instructions' => $instructions,
                    'input' => $userInput,
                    'max_output_tokens' => 5000,
            'text' => ['format' => [
                'type' => 'json_schema',
                'name' => 'ai_template_layout',
                'strict' => true,
                'schema' => [
                    'type' => 'object',
                    'additionalProperties' => false,
                    'properties' => [
                        'assistant_message' => ['type' => 'string'],
                        'background' => ['type' => 'string'],
                        'elements' => [
                            'type' => 'array',
                            'items' => [
                                'type' => 'object',
                                'additionalProperties' => false,
                                'properties' => [
                                    'type' => ['type' => 'string', 'enum' => ['text', 'rectangle', 'ellipse', 'image_placeholder']],
                                    'x' => ['type' => 'number', 'minimum' => -5, 'maximum' => 100],
                                    'y' => ['type' => 'number', 'minimum' => -5, 'maximum' => 100],
                                    'width' => ['type' => 'number', 'minimum' => 0.01, 'maximum' => 100],
                                    'height' => ['type' => 'number', 'minimum' => 0.01, 'maximum' => 100],
                                    'fill' => ['type' => 'string', 'pattern' => '^#[0-9a-fA-F]{6}$'],
                                    'stroke' => ['type' => 'string', 'pattern' => '^(#[0-9a-fA-F]{6}|)$'],
                                    'stroke_width' => ['type' => 'number', 'minimum' => 0, 'maximum' => 8],
                                    'radius' => ['type' => 'number', 'minimum' => 0, 'maximum' => 25],
                                    'text' => ['type' => 'string'],
                                    'image_prompt' => ['type' => 'string'],
                                    'font_size_mm' => ['type' => 'number', 'minimum' => 4, 'maximum' => $maxFontSizeMm],
                                    'font_family' => ['type' => 'string', 'enum' => ['Arial', 'Georgia', 'Verdana', 'Times New Roman', 'Montserrat', 'Roboto']],
                                    'font_weight' => ['type' => 'string', 'enum' => ['normal', 'bold']],
                                    'align' => ['type' => 'string', 'enum' => ['left', 'center', 'right']],
                                ],
                                'required' => ['type', 'x', 'y', 'width', 'height', 'fill', 'stroke', 'stroke_width', 'radius', 'text', 'image_prompt', 'font_size_mm', 'font_family', 'font_weight', 'align'],
                            ],
                        ],
                    ],
                    'required' => ['assistant_message', 'background', 'elements'],
                ],
            ]],
                ]);
        } catch (\Throwable $exception) {
            Log::warning('AI template generation request failed.', ['exception' => $exception::class]);
            return response()->json(['success' => false, 'message' => 'AI template service is unavailable. Check the backend key and network, then try again.'], 502);
        }

        if ($response->failed()) {
            Log::warning('AI template generation returned an error.', ['status' => $response->status()]);
            return response()->json(['success' => false, 'message' => 'OpenAI could not generate this template. Check that the API key has billing enabled and the configured model is available.'], 502);
        }

        $content = $response->json('output_text');
        if (!is_string($content) || trim($content) === '') {
            foreach ((array) $response->json('output', []) as $output) {
                foreach ((array) ($output['content'] ?? []) as $part) {
                    if (($part['type'] ?? null) === 'output_text' && is_string($part['text'] ?? null)) {
                        $content = $part['text'];
                        break 2;
                    }
                }
            }
        }

        $design = is_string($content) ? json_decode($content, true) : null;
        if (!is_array($design) || !is_array($design['elements'] ?? null)) {
            return response()->json(['success' => false, 'message' => 'AI returned an invalid layout. Please adjust the brief and try again.'], 502);
        }

        if (count($design['elements']) < 2 || count($design['elements']) > 32) {
            return response()->json(['success' => false, 'message' => 'AI returned too few or too many layout elements. Please try a simpler brief.'], 502);
        }

        $allowedTypes = ['text', 'rectangle', 'ellipse', 'image_placeholder'];
        $cleanElements = [];
        foreach ($design['elements'] as $index => $element) {
            $validator = Validator::make((array) $element, [
                'type' => ['required', 'string', 'in:' . implode(',', $allowedTypes)],
                'x' => ['required', 'numeric', 'min:-5', 'max:100'],
                'y' => ['required', 'numeric', 'min:-5', 'max:100'],
                'width' => ['required', 'numeric', 'gt:0', 'max:100'],
                'height' => ['required', 'numeric', 'gt:0', 'max:100'],
                'fill' => ['required', 'string', 'regex:/^#[0-9a-fA-F]{6}$/'],
                'stroke' => ['present', 'string', 'regex:/^(#[0-9a-fA-F]{6}|)$/'],
                'stroke_width' => ['required', 'numeric', 'min:0', 'max:8'],
                'radius' => ['required', 'numeric', 'min:0', 'max:25'],
                'text' => ['present', 'string', 'max:220'],
                'image_prompt' => ['present', 'string', 'max:1000'],
                'font_size_mm' => ['required', 'numeric', 'min:4', 'max:' . $maxFontSizeMm],
                'font_family' => ['required', 'string', 'in:Arial,Georgia,Verdana,Times New Roman,Montserrat,Roboto'],
                'font_weight' => ['required', 'string', 'in:normal,bold'],
                'align' => ['required', 'string', 'in:left,center,right'],
            ]);

            if ($validator->fails()) {
                return response()->json(['success' => false, 'message' => 'AI returned an unsupported layout element. Please try again with a simpler brief.'], 502);
            }

            $clean = $validator->validated();
            $clean['generated_image_url'] = null;
            if ($clean['type'] === 'image_placeholder' && trim($clean['image_prompt']) !== '') {
                if (collect($cleanElements)->where('generated_image_url', '!=', null)->count() >= 1) {
                    $clean['image_prompt'] = '';
                } else {
                    try {
                        $imageAspect = (float) $clean['width'] / max((float) $clean['height'], 0.01);
                        $imageSize = $imageAspect > 1.25 ? '1536x1024' : ($imageAspect < 0.8 ? '1024x1536' : '1024x1024');
                        $imageResponse = Http::withToken($apiKey)
                            ->acceptJson()
                            ->timeout(max(120, (int) config('services.openai.image_timeout', 180)))
                            ->post($baseUrl . '/images/generations', [
                                'model' => config('services.openai.image_model', 'gpt-image-2.5-flare'),
                                'prompt' => 'Create a single high-quality, print-ready visual asset for a design template. ' . trim($clean['image_prompt']) . ' No text, letters, logos, watermark, border, or mockup. Keep the subject fully inside the image.',
                                'n' => 1,
                                'size' => $imageSize,
                                'quality' => 'low',
                                'output_format' => 'png',
                            ]);

                        $imageBase64 = $imageResponse->json('data.0.b64_json');
                        $imageBytes = is_string($imageBase64) ? base64_decode($imageBase64, true) : false;
                        if ($imageResponse->failed() || !is_string($imageBytes) || $imageBytes === '') {
                            Log::warning('AI template image generation failed.', ['status' => $imageResponse->status()]);
                            return response()->json(['success' => false, 'message' => 'OpenAI could not create the design image. Check image model access, organization verification, and billing.'], 502);
                        }

                        $path = 'designer/canvas-images/' . Str::uuid() . '.png';
                        app(ObjectStorageService::class)->putContents(
                            $imageBytes,
                            ObjectStorageService::CATEGORY_CANVAS_IMAGE,
                            $path,
                            'image/png',
                            'ai-generated-design.png',
                            ['user_id' => $request->user()?->id, 'metadata' => ['source' => 'openai_image_generation', 'prompt' => trim($clean['image_prompt'])]]
                        );
                        $clean['generated_image_url'] = url('/api/v1/storage/' . $path);
                    } catch (\Throwable $exception) {
                        Log::warning('AI template image generation request failed.', ['exception' => $exception::class]);
                        return response()->json(['success' => false, 'message' => 'Could not create or store the AI image. Check OpenAI image access and application storage configuration.'], 502);
                    }
                }
            }
            $cleanElements[] = $clean;
        }

        $background = $design['background'] ?? '#ffffff';
        if (!is_string($background) || !preg_match('/^#[0-9a-fA-F]{6}$/', $background)) {
            $background = '#ffffff';
        }

        return response()->json([
            'success' => true,
            'assistant_message' => is_string($design['assistant_message'] ?? null)
                ? trim($design['assistant_message'])
                : 'I updated the layout. You can ask me to change it again.',
            'data' => ['background' => $background, 'elements' => $cleanElements],
        ]);
    }
}
