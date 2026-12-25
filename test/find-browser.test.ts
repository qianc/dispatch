// DISP-317: the browser a worker drives for a planning session's `look` and `publish_page`.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { findBrowser } from '../src/worker/browser.ts';

describe('findBrowser', () => {
  let home: string;
  let bin: string;
  const program = (file: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '#!/bin/sh\n');
    chmodSync(file, 0o755);
    return file;
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsp-fb-home-'));
    bin = join(home, 'bin');
    mkdirSync(bin);
  });

  it('takes BROWSER_PATH first, and nothing else when that does not exist', () => {
    const own = program(join(home, 'my-browser'));
    program(join(bin, 'google-chrome'));
    expect(findBrowser({ BROWSER_PATH: own, PATH: bin }, home)).toBe(own);
    expect(findBrowser({ BROWSER_PATH: join(home, 'gone'), PATH: bin }, home)).toBeNull();
  });

  it('then google-chrome, chromium and chromium-browser on PATH, in that order', () => {
    expect(findBrowser({ PATH: bin }, home)).toBeNull();
    const last = program(join(bin, 'chromium-browser'));
    expect(findBrowser({ PATH: `/nonexistent:${bin}` }, home)).toBe(last);
    const second = program(join(bin, 'chromium'));
    expect(findBrowser({ PATH: bin }, home)).toBe(second);
    const first = program(join(home, 'later-on-path', 'google-chrome'));
    expect(findBrowser({ PATH: `${bin}:${join(home, 'later-on-path')}` }, home)).toBe(first);
  });

  it('skips a folder or a file that is not a program', () => {
    mkdirSync(join(bin, 'google-chrome'));
    writeFileSync(join(bin, 'chromium'), 'notes');
    chmodSync(join(bin, 'chromium'), 0o644);
    expect(findBrowser({ PATH: bin }, home)).toBeNull();
  });

  it("then Playwright's newest Chromium, by number", () => {
    const cache = join(home, '.cache', 'ms-playwright');
    program(join(cache, 'chromium-999', 'chrome-linux', 'chrome'));
    const newest = program(join(cache, 'chromium-1259', 'chrome-linux64', 'chrome'));
    // a newer one whose download was cut off, and what is no full browser
    mkdirSync(join(cache, 'chromium-1300'), { recursive: true });
    program(join(cache, 'chromium_headless_shell-1400', 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
    expect(findBrowser({ PATH: bin }, home)).toBe(newest);
    const onPath = program(join(bin, 'chromium'));
    expect(findBrowser({ PATH: bin }, home)).toBe(onPath);
  });
});
