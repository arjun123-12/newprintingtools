'use client';

import React, { useEffect, useRef, useState } from 'react';
import { LoaderCircle, MessageSquarePlus, Send, Sparkles, User, X } from 'lucide-react';
import type {
  AiTemplateChatMessage,
  AiTemplateLayout,
} from '@/services/aiTemplateService';

interface AITemplatePromptModalProps {
  isOpen: boolean;
  onClose: () => void;
  onGenerate: (
    messages: AiTemplateChatMessage[],
    currentLayout: AiTemplateLayout | null,
  ) => Promise<{ assistant_message: string; layout: AiTemplateLayout }>;
}

const welcomeMessage: AiTemplateChatMessage = {
  role: 'assistant',
  content: 'Hi! Tell me what you want to design. I’ll create it on the canvas, then you can ask for changes like “make the title smaller” or “add a contact line.”',
};

export function AITemplatePromptModal({ isOpen, onClose, onGenerate }: AITemplatePromptModalProps) {
  const [messages, setMessages] = useState<AiTemplateChatMessage[]>([]);
  const [currentLayout, setCurrentLayout] = useState<AiTemplateLayout | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const transcriptEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isGenerating]);

  if (!isOpen) return null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const content = draft.trim();
    if (!content || isGenerating) return;

    const nextMessages: AiTemplateChatMessage[] = [...messages, { role: 'user', content }];
    setMessages(nextMessages);
    setDraft('');
    setError('');
    setIsGenerating(true);

    try {
      const result = await onGenerate(nextMessages, currentLayout);
      setCurrentLayout(result.layout);
      setMessages([...nextMessages, { role: 'assistant', content: result.assistant_message }]);
    } catch (reason) {
      setDraft(content);
      setError(reason instanceof Error ? reason.message : 'Could not update the template. Try again.');
    } finally {
      setIsGenerating(false);
    }
  };

  const startNewChat = () => {
    if (isGenerating) return;
    setMessages([]);
    setCurrentLayout(null);
    setDraft('');
    setError('');
  };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-950/50 p-3 sm:p-5" role="presentation">
      <section className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="ai-template-title">
        <header className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 sm:px-5">
          <div>
            <h2 id="ai-template-title" className="flex items-center gap-2 text-base font-bold text-slate-900">
              <Sparkles className="h-5 w-5 text-violet-600" /> AI Designer
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">Chat to create and refine this {currentLayout ? 'template' : 'design'}.</p>
          </div>
          <div className="flex items-center gap-1">
            <button type="button" onClick={startNewChat} disabled={isGenerating} className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50" title="Start a new design chat">
              <MessageSquarePlus className="h-4 w-4" /> <span className="hidden sm:inline">New chat</span>
            </button>
            <button type="button" onClick={onClose} disabled={isGenerating} aria-label="Close" className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 disabled:opacity-50"><X className="h-4 w-4" /></button>
          </div>
        </header>

        <div className="min-h-56 flex-1 space-y-4 overflow-y-auto bg-slate-50/70 px-4 py-4 sm:px-5" aria-live="polite">
          {(messages.length ? messages : [welcomeMessage]).map((message, index) => (
            <div key={`${message.role}-${index}`} className={`flex items-start gap-2.5 ${message.role === 'user' ? 'flex-row-reverse' : ''}`}>
              <div className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${message.role === 'user' ? 'bg-slate-800 text-white' : 'bg-violet-100 text-violet-700'}`}>
                {message.role === 'user' ? <User className="h-4 w-4" /> : <Sparkles className="h-4 w-4" />}
              </div>
              <p className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-sm leading-6 ${message.role === 'user' ? 'rounded-tr-md bg-violet-600 text-white' : 'rounded-tl-md border border-slate-200 bg-white text-slate-800'}`}>
                {message.content}
              </p>
            </div>
          ))}
          {isGenerating && (
            <div className="flex items-center gap-2.5 text-sm text-slate-500">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-violet-100 text-violet-700"><Sparkles className="h-4 w-4" /></span>
              <span className="inline-flex items-center gap-2"><LoaderCircle className="h-4 w-4 animate-spin" /> Updating the canvas…</span>
            </div>
          )}
          <div ref={transcriptEndRef} />
        </div>

        <div className="border-t border-slate-200 bg-white p-3 sm:p-4">
          <form onSubmit={submit}>
            <label htmlFor="ai-template-prompt" className="sr-only">Message the AI designer</label>
            <textarea
              id="ai-template-prompt"
              value={draft}
              onChange={(event) => setDraft(event.target.value.slice(0, 1500))}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              maxLength={1500}
              rows={3}
              placeholder={currentLayout ? 'Ask for a change to the design…' : 'Describe the card, flyer, menu, or other template you want…'}
              className="max-h-36 w-full resize-y rounded-xl border border-slate-300 px-3 py-2.5 text-sm text-slate-900 outline-none focus:border-violet-500 focus:ring-2 focus:ring-violet-100"
            />
            {error && <p role="alert" className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
            <div className="mt-2 flex items-center justify-between gap-3">
              <p className="text-[11px] text-slate-500">AI creates the layout and a matching image; text and shapes stay editable.</p>
              <button type="submit" disabled={isGenerating || !draft.trim()} className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-sm font-bold text-white hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50">
                {isGenerating ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                {currentLayout ? 'Update design' : 'Create design'}
              </button>
            </div>
          </form>
        </div>
      </section>
    </div>
  );
}
