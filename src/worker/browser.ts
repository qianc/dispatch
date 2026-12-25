// The browser a planning session looks at screens and pages with (DISP-317): one that is installed
// on the worker. Dispatch installs none itself.
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const isProgram = (file: string) => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The full Chromium builds that Playwright downloaded, newest first. */
function playwrightChromiums(home: string): string[] {
  const cache = join(home, '.cache', 'ms-playwright');
  let dirs: string[] = [];
  try {
    dirs = readdirSync(cache);
  } catch {
    return []; // none downloaded
  }
  return dirs.flatMap((d) => (/^chromium-\d+$/.test(d) ? [Number(d.slice('chromium-'.length))] : [])).sort((a, b) => b - a)
    .flatMap((n) => ['chrome-linux64', 'chrome-linux'].map((sub) => join(cache, `chromium-${n}`, sub, 'chrome')));
}

/**
 * The Chrome or Chromium of this worker, or null: BROWSER_PATH (and only that, when it is set), one
 * on PATH, or the newest one that Playwright downloaded.
 */
export function findBrowser(env: NodeJS.ProcessEnv, home = homedir()): string | null {
  if (env.BROWSER_PATH) return isProgram(env.BROWSER_PATH) ? env.BROWSER_PATH : null;
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const onPath = ['google-chrome', 'chromium', 'chromium-browser'].flatMap((name) => dirs.map((d) => join(d, name)));
  return [...onPath, ...playwrightChromiums(home)].find(isProgram) ?? null;
}
