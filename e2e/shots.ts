// Pictures of a screen at phone and desktop width, in both themes, to look at: only with PLAN_SHOTS=<folder>.
import type { Page } from '@playwright/test';

const DIR = process.env.PLAN_SHOTS;

export async function shot(page: Page, name: string, widths: ('phone' | 'desktop')[] = ['phone', 'desktop']) {
  if (!DIR) return;
  const before = page.viewportSize()!;
  for (const at of widths) {
    // tall: the app scrolls inside its own area, so a full-page picture would show one screen of it. Not a width that a
    // test uses: the app keeps the full height per width, and would take the height after this for an open keyboard
    await page.setViewportSize(at === 'phone' ? { width: 392, height: 1500 } : { width: 1442, height: 1100 });
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(250);
      await page.screenshot({ path: `${DIR}/${name}-${at}-${theme}.png` });
    }
  }
  await page.emulateMedia({ colorScheme: null });
  await page.setViewportSize(before);
}
