import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CallHistory } from './dialogue.js';

type Row = CallHistory[number] & { at: number; id?: string };
type Segment = { start: number; first?: string; voice: Row[] };
const defaults = { duration: 86_400_000, capacity: 64_000 };

// Agent Link owns text history. Store only the segment boundary and local call transcript.
export class ContextSession {
  private segment: Segment = { start: 0, voice: [] };
  constructor(private file?: string, private limits = defaults) {
    if (!file) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (Number.isSafeInteger(saved?.start) && Array.isArray(saved.voice) &&
          saved.voice.every((r: Row) => Number.isSafeInteger(r?.at) && typeof r.content === 'string'
            && ['user','assistant'].includes(r.role))) this.segment = saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('CONTEXT_RESTORE_FAILED');
    }
  }

  private save(next: Segment) {
    if (JSON.stringify(this.segment) === JSON.stringify(next)) return;
    this.segment = next;
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temp = this.file + '.' + randomUUID();
      writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch { console.warn('CONTEXT_SAVE_FAILED'); }
  }

  rememberVoice(exchange: CallHistory, at = Date.now()) {
    const voice = this.segment.voice.concat(exchange.map(row => ({ ...row, at, id: randomUUID() })));
    this.select([], at, voice);
  }

  select(records: Row[], now = Date.now(), voice = this.segment.voice): CallHistory {
    const { duration, capacity } = this.limits;
    const rows = [...records, ...voice].filter(row => row.at >= this.segment.start && row.at <= now)
      .sort((a,b) => a.at - b.at);
    const first = rows.findIndex(row => row.id && row.id === this.segment.first);
    let start = this.segment.start;
    let boundary = this.segment.first;
    let size = 0;
    const selected: Row[] = [];
    for (const row of rows.slice(Math.max(first, 0))) {
      if (!start || row.at - start >= duration || size + row.content.length > capacity) {
        selected.length = 0;
        size = 0;
        start = row.at;
        boundary = row.id;
      }
      if (row.content.length > capacity) continue;
      selected.push(row);
      size += row.content.length;
    }
    if (start && now - start >= duration) {
      this.save({ start: now, voice: [] });
      return [];
    }
    const keep = new Set(selected);
    this.save({ start, first: boundary, voice: voice.filter(row => keep.has(row)) });
    return selected.map(({role,content}) => ({role,content}));
  }
}
