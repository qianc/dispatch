// The desktop menu's width (DISP-283): the user drags its edge; each browser keeps its own.

export const SIDEBAR_DEFAULT = 248;
export const SIDEBAR_MIN = 180;
export const SIDEBAR_MAX = 420;
/** How far one arrow key press moves the edge (Shift: ×4). */
export const SIDEBAR_STEP = 16;
const KEY = 'dispatch:sidebar-width';

export const clampSidebar = (w: number) => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)));

/** The saved width, or the default when none is saved (or storage is off). */
export function savedSidebarWidth(): number {
  try {
    const w = Number.parseFloat(localStorage.getItem(KEY) ?? '');
    return Number.isFinite(w) ? clampSidebar(w) : SIDEBAR_DEFAULT;
  } catch {
    return SIDEBAR_DEFAULT;
  }
}

/** Saves a width; the default is saved as no entry, so a later default change applies. */
export function saveSidebarWidth(w: number) {
  try {
    if (w === SIDEBAR_DEFAULT) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, String(w));
  } catch { /* memory only */ }
}

/** The width after a key press on the handle, or null for keys the handle does not use. */
export function sidebarKeyWidth(w: number, key: string, shift: boolean): number | null {
  const step = shift ? SIDEBAR_STEP * 4 : SIDEBAR_STEP;
  switch (key) {
    case 'ArrowLeft': return clampSidebar(w - step);
    case 'ArrowRight': return clampSidebar(w + step);
    case 'Home': return SIDEBAR_MIN;
    case 'End': return SIDEBAR_MAX;
    case 'Enter': return SIDEBAR_DEFAULT;
    default: return null;
  }
}
