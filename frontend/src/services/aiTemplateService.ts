import { getAuthToken } from '@/utils/storageHelper';

const API_URL = (
  process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:8000/api/v1'
).replace(/\/$/, '');

export interface AiTemplateElement {
  type: 'text' | 'rectangle' | 'ellipse' | 'image_placeholder';
  image_prompt?: string;
  generated_image_url?: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  fill: string;
  stroke: string;
  stroke_width: number;
  radius: number;
  text: string;
  font_size_mm: number;
  font_family: string;
  font_weight: 'normal' | 'bold';
  align: 'left' | 'center' | 'right';
}

export interface AiTemplateLayout {
  background: string;
  elements: AiTemplateElement[];
}

export interface AiTemplateChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiTemplateChatResult {
  assistant_message: string;
  layout: AiTemplateLayout;
}

export async function generateAiTemplate(input: {
  messages: AiTemplateChatMessage[];
  current_layout?: AiTemplateLayout | null;
  name?: string;
  width_mm: number;
  height_mm: number;
}): Promise<AiTemplateChatResult> {
  const token = getAuthToken();
  const response = await fetch(`${API_URL}/admin/design-templates/generate`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(input),
  });

  const result = await response.json().catch(() => null);
  if (!response.ok || result?.success === false || !result?.data) {
    throw new Error(result?.message || 'Could not generate an AI template.');
  }

  return {
    assistant_message: typeof result.assistant_message === 'string'
      ? result.assistant_message
      : 'I updated the layout. You can ask me to change it again.',
    layout: result.data as AiTemplateLayout,
  };
}
