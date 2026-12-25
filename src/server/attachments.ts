// Images kept as files: from agent tool results under DATA_DIR/attachments/<session>/, and images
// added to items under DATA_DIR/attachments/items/<item>/. Also the pages of planning sessions, under
// DATA_DIR/attachments/pages/<session>/.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sniffImage } from '../shared/chatImages.ts';

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const FILE = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
const PAGE_FILE = /^[0-9a-f-]{36}\.(html|png|jpg|gif|webp)$/;
const TYPE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export class Attachments {
  readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'attachments');
  }

  save(sessionId: number, images: { media_type: string; data: string }[]) {
    return images.flatMap((img) => {
      const ext = EXT[img.media_type];
      if (!ext) return [];
      const name = `${randomUUID()}.${ext}`;
      mkdirSync(join(this.dir, String(sessionId)), { recursive: true });
      writeFileSync(join(this.dir, String(sessionId), name), Buffer.from(img.data, 'base64'));
      return [{ url: `/api/sessions/${sessionId}/attachments/${name}`, media_type: img.media_type }];
    });
  }

  /** Store an item image. The type comes from the content, never from the name or header. */
  saveItemImage(itemId: number, data: Buffer): { file: string; mime: string } | null {
    const mime = sniffImage(data);
    if (!mime) return null;
    const file = `${randomUUID()}.${EXT[mime]}`;
    mkdirSync(join(this.dir, 'items', String(itemId)), { recursive: true });
    writeFileSync(join(this.dir, 'items', String(itemId), file), data);
    return { file, mime };
  }

  async readItemImage(itemId: number, file: string): Promise<Buffer | null> {
    if (!FILE.test(file)) return null;
    try {
      return await readFile(join(this.dir, 'items', String(itemId), file));
    } catch {
      return null;
    }
  }

  deleteItemImage(itemId: number, file: string) {
    if (FILE.test(file)) rmSync(join(this.dir, 'items', String(itemId), file), { force: true });
  }

  /**
   * Store an image the owner pasted into a chat (DISP-34), before the message goes: also the
   * first message of a new chat, which has no session yet. Sending it claims it for the session.
   * Images never sent are removed after a day.
   */
  savePendingImage(data: Buffer): { file: string; mime: string } | null {
    const mime = sniffImage(data);
    if (!mime) return null;
    const dir = join(this.dir, 'pending');
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(dir)) {
      try {
        if (Date.now() - statSync(join(dir, f)).mtimeMs > 24 * 3600_000) rmSync(join(dir, f), { force: true });
      } catch {
        // gone already
      }
    }
    const file = `${randomUUID()}.${EXT[mime]}`;
    writeFileSync(join(dir, file), data);
    return { file, mime };
  }

  /** The pasted images a message names: all waiting to be sent, or already in this session. */
  canClaim(sessionId: number | null, files: string[]): string | null {
    return files.find((f) => !FILE.test(f) || !(existsSync(join(this.dir, 'pending', f)) || (sessionId !== null && existsSync(join(this.dir, String(sessionId), f))))) ?? null;
  }

  /** Move sent images from the waiting area into the session's folder. */
  claim(sessionId: number, files: string[]) {
    mkdirSync(join(this.dir, String(sessionId)), { recursive: true });
    for (const f of files) {
      if (FILE.test(f) && existsSync(join(this.dir, 'pending', f))) renameSync(join(this.dir, 'pending', f), join(this.dir, String(sessionId), f));
    }
  }

  /** Store a version of a planning session's page (DISP-317), under pages/<session>/. */
  savePage(sessionId: number, data: Buffer): string {
    const file = `${randomUUID()}.${EXT[sniffImage(data) ?? ''] ?? 'html'}`;
    mkdirSync(join(this.dir, 'pages', String(sessionId)), { recursive: true });
    writeFileSync(join(this.dir, 'pages', String(sessionId), file), data);
    return file;
  }

  deletePage(sessionId: number, file: string) {
    if (PAGE_FILE.test(file)) rmSync(join(this.dir, 'pages', String(sessionId), file), { force: true });
  }

  async readPage(sessionId: number, file: string): Promise<{ type: string; data: Buffer } | null> {
    if (!PAGE_FILE.test(file)) return null;
    try {
      return { type: TYPE[file.split('.')[1]] ?? 'text/html; charset=utf-8', data: await readFile(join(this.dir, 'pages', String(sessionId), file)) };
    } catch {
      return null;
    }
  }

  /** null for names that are not ours (no path tricks). */
  async read(sessionId: number, name: string): Promise<{ type: string; data: Buffer } | null> {
    const m = name.match(FILE);
    if (!m) return null;
    try {
      return { type: TYPE[m[1]], data: await readFile(join(this.dir, String(sessionId), name)) };
    } catch {
      return null;
    }
  }
}
