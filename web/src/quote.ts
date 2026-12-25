import { useEffect, useState } from 'react';

/** Part of one of Claude's messages: the message, and the text as stored (not where it is in the message). */
export interface Quote { event_id: number; text: string }

/** Selected text as a manual test quotes it (DISP-314): 2000 characters is the most the server takes. */
export const cleanQuote = (text: string) => text.trim().replace(/\n{3,}/g, '\n\n').slice(0, 2000);

/** The selection, when it lies in one of Claude's messages: both ends in the same one. */
function selectedQuote(): Quote | null {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed) return null;
  const message = (n: Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>('[data-event-id]') ?? null;
  const el = message(sel.anchorNode);
  if (!el || el !== message(sel.focusNode)) return null;
  const text = cleanQuote(sel.toString());
  return text ? { event_id: Number(el.dataset.eventId), text } : null;
}

/** What is selected now in one of Claude's messages, or null. */
export function useQuote(): Quote | null {
  const [quote, setQuote] = useState<Quote | null>(null);
  useEffect(() => {
    const on = () => {
      const next = selectedQuote();
      setQuote((old) => (old?.event_id === next?.event_id && old?.text === next?.text ? old : next));
    };
    document.addEventListener('selectionchange', on);
    return () => document.removeEventListener('selectionchange', on);
  }, []);
  return quote;
}
