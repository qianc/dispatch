import { useEffect, useState } from 'react';

/** Part of one of Claude's messages: the message, and the text as stored (not where it is in the message). */
export interface Quote { event_id: number; text: string }

/** Selected text as a manual test quotes it (DISP-314): 2000 characters is the most the server takes. */
export const cleanQuote = (text: string) => text.trim().replace(/\n{3,}/g, '\n\n').slice(0, 2000);

/** The part of a selection that lies in one message. */
function within(range: Range, message: Element): Range {
  const part = document.createRange();
  part.selectNodeContents(message);
  if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset);
  return part;
}

/** A range's text as it shows, like a selection's: Range.toString() has no line between two paragraphs. */
function shownText(range: Range): string {
  const el = document.createElement('div');
  el.style.cssText = 'position: fixed; left: -9999px';
  el.append(range.cloneContents());
  document.body.append(el);
  const text = el.innerText;
  el.remove();
  return text;
}

/**
 * The selection, when it has text of just one of Claude's messages. What it selects beside that
 * message is left out: a drag easily runs past its end.
 */
function selectedQuote(): Quote | null {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  // by text: a triple click can end at the start of the next message, with nothing of it selected
  const touched = [...document.querySelectorAll<HTMLElement>('[data-event-id]')].filter((m) => range.intersectsNode(m) && within(range, m).toString().trim());
  if (touched.length !== 1) return null;
  const [el] = touched;
  const inside = el.contains(range.startContainer) && el.contains(range.endContainer);
  const text = cleanQuote(inside ? sel.toString() : shownText(within(range, el)));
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
