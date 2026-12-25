// The messages between the app and a planning session's page in its frame (DISP-317; the other side
// is src/server/pageBridge.ts). The page may say anything: only these shapes are taken, and all they
// do is fill in a draft or open a comment that is there already.
import { pagePin, type PageComment, type PagePin } from '../../src/shared/types.ts';

export type PageSays = { say: 'ready' } | { say: 'pick'; pin: PagePin } | { say: 'pin'; id: number };

/** What a message says, when it comes from this frame and has the right shape; else null. */
export function readSaid(event: MessageEvent, frame: Window | null): PageSays | null {
  if (!frame || event.source !== frame) return null;
  const m = event.data as { dispatch?: unknown; pin?: unknown; id?: unknown } | null;
  if (!m || typeof m !== 'object') return null;
  if (m.dispatch === 'ready') return { say: 'ready' };
  if (m.dispatch === 'pin') return Number.isInteger(m.id) ? { say: 'pin', id: m.id as number } : null;
  if (m.dispatch !== 'pick') return null;
  const pin = pagePin.safeParse(m.pin);
  return pin.success ? { say: 'pick', pin: pin.data } : null;
}

/** The place the owner tapped in the page; null for any other message. */
export function readPick(event: MessageEvent, frame: Window): PagePin | null {
  const said = readSaid(event, frame);
  return said?.say === 'pick' ? said.pin : null;
}

export interface Pin { id: number; n: number; selector: string | null; x: number; y: number }

/** The comments on one version as pins, numbered in their order. Not what they say: the page has no use for that. */
export const pinsOf = (comments: PageComment[], versionId: number): Pin[] =>
  comments.filter((c) => c.version_id === versionId).map((c, i) => ({ id: c.id, n: i + 1, selector: c.pin.selector, x: c.pin.x, y: c.pin.y }));

export const modeMessage = (commenting: boolean) => ({ dispatch: 'mode', mode: commenting ? 'comment' : 'use' });
export const pinsMessage = (pins: Pin[]) => ({ dispatch: 'pins', pins });
