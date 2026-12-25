// Text you typed and have not sent yet (DISP-317): it outlives its box, so a tap beside a sheet or a
// look at another screen does not lose it. Kept in sessionStorage: also through a reload of this tab.
import { useSyncExternalStore } from 'react';

const PREFIX = 'dispatch:draft:';
const kept = new Map<string, string | null>();
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const chatDraft = (sessionId: number) => `chat:${sessionId}`;
/** a new comment on a page of this planning session */
export const commentDraft = (sessionId: number) => `comment:${sessionId}`;
/** a change to a comment that is there already */
export const editDraft = (commentId: number) => `edit:${commentId}`;
/** what goes with the comments of this planning session */
export const remarkDraft = (sessionId: number) => `remark:${sessionId}`;

/** What was typed, or null when there is no draft. */
export function draft(key: string): string | null {
  if (!kept.has(key)) {
    let stored: string | null = null;
    try {
      stored = sessionStorage.getItem(PREFIX + key);
    } catch {
      // blocked: memory only
    }
    kept.set(key, stored);
  }
  return kept.get(key)!;
}

/** null: there is no draft any more (it was sent, or cancelled). */
export function setDraft(key: string, text: string | null) {
  kept.set(key, text);
  try {
    if (text === null) sessionStorage.removeItem(PREFIX + key);
    else sessionStorage.setItem(PREFIX + key, text);
  } catch {
    // full or blocked: memory only
  }
  for (const l of listeners) l();
}

export const useDraft = (key: string) => useSyncExternalStore(subscribe, () => draft(key), () => draft(key));
