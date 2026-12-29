import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { PromptQuestion } from './types.js';
import type { WebSocket } from 'ws';

export interface Turn {
  requestId: string;
  text: string;
  attachments?: string[];
  kind?: string;
  duration?: number;
}
type Row = Turn & { id: string; at: number; state: 'queued'|'running'|'done'; result?: Record<string, unknown>; ack?: boolean };
export function problem(code: string) { return Object.assign(new Error(code), { code }); }
export function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_.-]{1,96}$/.test(id);
}
export function heartbeat(ws: WebSocket) {
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const timer = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    if (ws.readyState === 1) ws.ping();
  }, 25000);
  ws.once('close', () => clearInterval(timer));
  ws.on('error', () => ws.terminate());
}

export function validAnswers(list: PromptQuestion[], answers: any) {
  return Array.isArray(answers) && answers.length === list.length && list.every(q => {
    const matches = answers.filter(a => a?.id === q.id);
    const row = matches[0];
    if (matches.length !== 1 || !Array.isArray(row.selected)) return false;
    const allowed = new Set(q.options?.map(option => option.label));
    return (q.multiSelect || row.selected.length <= 1)
      && new Set(row.selected).size === row.selected.length
      && (!allowed.size || row.selected.every((value: string) => allowed.has(value)))
      && row.selected.every((v: unknown) => typeof v === 'string' && v.trim() && v.length <= 20000)
      && (row.custom === undefined || typeof row.custom === 'string' && row.custom.length <= 20000)
      && (row.selected.length || row.custom?.trim());
  });
}

// One ordered journal per authenticated conversation. Commit before dispatch, never retry an uncertain write.
export class Channel {
  private rows: Row[];
  private active = false;
  private closed = false;
  private last = '';
  constructor(private file: string, private online: () => boolean,
    private execute: (job: Turn & { id: string }) => Promise<Record<string, unknown>>,
    private emit: (event: any) => void) {
    this.rows = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    for (const row of this.rows) if (row.state === 'running') {
      row.state = 'done';
      row.result = { type: 'error', requestId: row.requestId, code: 'OUTCOME_UNKNOWN' };
    }
    this.save();
  }
  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify(this.rows), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  status() {
    return { online: this.online(), pending: this.rows.filter(r => r.state === 'queued').length,
      queuedId: this.rows.find(r => r.state === 'queued')?.requestId || null,
      running: this.rows.find(r => r.state === 'running')?.requestId || null };
  }
  trace(event: string, requestId: string, code?: string) {
    try {
      const trace = path.join(path.dirname(this.file), 'events.ndjson');
      if (fs.existsSync(trace) && fs.statSync(trace).size > 1024 * 1024) fs.renameSync(trace, trace + '.old');
      const ref = createHash('sha256').update(requestId).digest('hex').slice(0, 12);
      const at = Date.now();
      const elapsed = at - (this.rows.find(r => r.requestId === requestId)?.at ?? at);
      fs.appendFileSync(trace, JSON.stringify({ at, ref, event, elapsed, code }) + '\n', { mode: 0o600 });
    } catch { /* Diagnostics never affect dispatch. */ }
  }
  hasOutput(requestId: string, fileId: string) {
    const list = this.rows.find(row => row.requestId === requestId)?.result?.attachments;
    return Array.isArray(list) && list.some(item => item.id === fileId);
  }
  history() { return structuredClone(this.rows); }
  progress(requestId: string, type: 'notification' | 'accepted', text?: string) {
    if (this.status().running !== requestId) return;
    this.trace(type, requestId);
    this.emit({ type, requestId, ...(text ? { text } : {}) });
  }
  announce(requestId: string) {
    const index = this.rows.filter(r => r.state === 'queued').findIndex(r => r.requestId === requestId);
    if (index < 0) return false;
    this.emit({ type: 'queued', requestId, position: index + 1 });
    if (!this.online()) this.emit({ type: 'waiting_agent', requestId });
    return true;
  }
  enqueue(turn: Turn) {
    if (!validId(turn.requestId)) throw problem('INVALID_MESSAGE');
    const prior = this.rows.find(r => r.requestId === turn.requestId);
    if (prior) {
      if (turn.text !== prior.text || JSON.stringify(turn.attachments || []) !== JSON.stringify(prior.attachments || [])
        || turn.kind !== prior.kind) throw problem('ID_CONFLICT');
      return prior;
    }
    if (this.rows.filter(r => r.state !== 'done').length >= 100) throw problem('QUEUE_FULL');
    const row: Row = { ...turn, id: randomUUID(), at: Date.now(), state: 'queued' };
    this.rows = this.rows.filter(r => r.state !== 'done' || r.at > Date.now() - 7 * 86400000);
    this.rows.push(row);
    try { this.save(); } catch (e) { this.rows.pop(); throw e; }
    this.emit({ type: 'received', requestId: row.requestId });
    this.trace('queued', row.requestId);
    return row;
  }
  ack(id: string) {
    const row = this.rows.find(r => r.requestId === id && r.result);
    if (!row) throw problem('NOT_FOUND');
    this.trace('ack', id);
    row.ack = true;
    this.save();
  }
  cancel(id: string) {
    const row = this.rows.find(r => r.requestId === id && r.state === 'queued');
    if (!row) return false;
    this.finish(row, { type: 'error', code: 'CANCELLED' });
    return true;
  }
  private finish(row: Row, result: Record<string, unknown>) {
    row.state = 'done';
    row.result = { ...result, requestId: row.requestId };
    this.save();
    this.trace(String(result.type), row.requestId, result.code as string | undefined);
    if (result.code === 'CANCELLED') this.emit({ type: 'cancelled', requestId: row.requestId });
    this.emit(row.result);
  }
  close() { this.closed = true; }
  async tick() {
    if (this.closed) return;
    const status = this.status();
    const key = JSON.stringify(status);
    if (key !== this.last) {
      this.last = key;
      this.emit({ type: 'status', ...status });
    }
    if (this.active) return;
    const row = this.rows.find(r => r.state === 'queued');
    if (!row) return;
    if (Date.now() - row.at > 86400000) return this.finish(row, { type: 'error', code: 'EXPIRED' });
    if (!status.online) return;
    this.active = true;
    try {
      row.state = 'running';
      try { this.save(); } catch (error) { row.state = 'queued'; throw error; }
      this.trace('running', row.requestId);
      this.emit({ type: 'running', requestId: row.requestId });
      let result;
      try { result = await this.execute(row); }
      catch (error: any) {
        const code = error?.code;
        result = { type: 'error', code: ['SESSION_NOT_READY','NEEDS_USER_INPUT','OUTCOME_UNKNOWN','UNAVAILABLE','CANCELLED','VOICE_UNAVAILABLE'].includes(code) ? code : 'AGENT_FAILED' };
      }
      this.finish(row, result);
    } finally { this.active = false; }
  }
}
