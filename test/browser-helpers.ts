import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBrowser } from '../src/worker/browser.ts';

/** The browser of this machine; without one the tests that need it are skipped, and say why. */
export const exe = findBrowser(process.env)!;
if (!exe) console.warn('No Chrome or Chromium here: the browser tests are skipped. Install one, or set BROWSER_PATH.');

/** A server on this machine that answers with `handle`, and records the paths it was asked for. */
export async function site(handle: (req: IncomingMessage, res: ServerResponse) => void) {
  const asked: string[] = [];
  let connections = 0;
  const server = createServer((req, res) => {
    asked.push(req.url!);
    handle(req, res);
  });
  server.on('connection', () => void connections++);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    /** also one that asked nothing (a preconnect) */
    connections: () => connections,
    asked, port, url: `http://localhost:${port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}

export const html = (res: ServerResponse, body: string, headers: Record<string, string> = {}) => void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(body);

/** The width and height in a JPEG's frame header. */
export function jpegSize(b: Buffer): { width: number; height: number } {
  for (let i = 2; i < b.length;) {
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xc3) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error('no JPEG');
}

/** This process's children that are still there. */
export function children(): string[] {
  const out = execFileSync('ps', ['-e', '-o', 'ppid=,stat=,args='], { encoding: 'utf8' });
  return out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`${process.pid} `) && !/^\d+ Z/.test(l) && /chrom/i.test(l));
}

/**
 * A WEB_DIST that stands in for the app: at /<page version> one page with that version in a frame,
 * from the real server with its real headers. It keeps what the page says in `got`, and has `tell`.
 * The app's frame has a sandbox of its own as well; this one has not, so the page's policy is on its own.
 */
export function standIn(): string {
  const web = mkdtempSync(join(tmpdir(), 'dsp-web-'));
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>Dispatch</title><iframe width="390" height="700"></iframe><script src="/app.js"></script>');
  writeFileSync(join(web, 'app.js'), `window.got = [];
    const frame = document.querySelector('iframe');
    addEventListener('message', (e) => window.got.push(e.data));
    window.tell = (m) => frame.contentWindow.postMessage(m, '*');
    frame.src = '/api/page-versions/' + location.pathname.slice(1) + '/content';`);
  return web;
}
