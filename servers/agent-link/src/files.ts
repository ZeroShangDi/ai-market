import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Attachment } from './types.js';

interface FileIndex {
  version: 1;
  files: Record<string, Attachment>;
}

/** Local attachment store. Files are addressed by opaque UUIDs, never by user paths. */
export class FileStore {
  readonly dir: string;
  readonly file: string;
  data: FileIndex;

  constructor(dir: string) {
    this.dir = dir;
    this.file = path.join(dir, 'index.json');
    this.data = { version: 1, files: {} };
  }

  load(): this {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<FileIndex>;
      if (raw && raw.files) this.data = { version: 1, files: raw.files };
    } catch {
      // First run.
    }
    return this;
  }

  saveIndex(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  save(buffer: Buffer, name: string, mime: string): Attachment {
    const id = randomUUID();
    const safeName = String(name || 'file').slice(0, 120).replace(/[\\/\0]/g, '_');
    const safeMime = String(mime || 'application/octet-stream').slice(0, 120);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(this.dir, id), buffer, { mode: 0o600 });
    const attachment: Attachment = { id, name: safeName, mime: safeMime, size: buffer.length };
    this.data.files[id] = attachment;
    this.saveIndex();
    return attachment;
  }

  get(id: string): Attachment | undefined {
    return this.data.files[id];
  }

  pathOf(id: string): string | undefined {
    return this.data.files[id] ? path.join(this.dir, id) : undefined;
  }
}
