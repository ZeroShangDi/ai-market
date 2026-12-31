import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import sqlite from 'node-sqlite3-wasm';
import type { AgentDescriptor, MessageDirection, StoredMessage, StoreData } from './types.js';

export interface AppendInput {
  direction: MessageDirection;
  text: string;
  clientId?: string | null;
  [key: string]: unknown;
}

type Meta = Omit<StoreData, 'messages'>;
type Params = (string | number | null)[];

/** One durable database per desktop. History windows belong to readers, never to writes. */
export class PhoneStore {
  private db: InstanceType<typeof sqlite.Database>;
  private meta: Meta;

  constructor(readonly file: string) {}

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.inTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  load(): this {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const filename = this.file + '.sqlite';
    if (!fs.existsSync(filename)) fs.closeSync(fs.openSync(filename, 'wx', 0o600));
    this.db = new sqlite.Database(filename);
    try {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL,
            at INTEGER NOT NULL, payload TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS call_events (id TEXT PRIMARY KEY, at INTEGER NOT NULL, payload TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS call_time ON call_events(at);
          CREATE INDEX IF NOT EXISTS by_time ON messages(at);
          CREATE INDEX IF NOT EXISTS by_task ON messages(json_extract(payload,'$.source.taskId'));
          CREATE INDEX IF NOT EXISTS by_client ON messages(json_extract(payload,'$.clientId'));
          CREATE INDEX IF NOT EXISTS by_request ON messages(json_extract(payload,'$.requestId'));
        `);
        const saved = this.db.get('SELECT payload FROM metadata WHERE id=1');
        if (saved) {
          this.meta = JSON.parse(String(saved.payload));
          return;
        }
        // Keep the original file untouched. The migration marker and rows commit together.
        const legacy = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : { messages: [] };
        if (!Array.isArray(legacy?.messages)) throw new Error('INVALID_MESSAGE_ARCHIVE');
        let next = 1;
        for (const row of legacy.messages) {
          if (!row.id || !Number.isSafeInteger(row.seq) || row.seq < 1) throw new Error('INVALID_MESSAGE_ROW');
          this.insert(row);
          next = Math.max(next, row.seq + 1);
        }
        this.save({ version: 2, agents: legacy.agents ?? [], pairing: legacy.pairing ?? null,
          nextSeq: Math.max(next, Number.isSafeInteger(legacy.nextSeq) ? legacy.nextSeq : 1) });
      });
      return this;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { if (this.db.isOpen) this.db.close(); }
  private save(meta: Meta) {
    this.db.run('INSERT OR REPLACE INTO metadata VALUES (1,?)', [JSON.stringify(meta)]);
    this.meta = meta;
  }
  private insert(row: StoredMessage) {
    this.db.run('INSERT INTO messages VALUES (?,?,?,?)', [row.seq, row.id, row.at, JSON.stringify(row)]);
  }
  private update(row: StoredMessage) {
    this.db.run('UPDATE messages SET payload=? WHERE id=?', [JSON.stringify(row), row.id]);
  }
  private rows(where: string, params: Params = [], order = 'seq'): StoredMessage[] {
    return this.db.all('SELECT payload FROM messages WHERE ' + where + ' ORDER BY ' + order, params)
      .map(row => JSON.parse(String(row.payload)));
  }
  cursor() { return this.meta.nextSeq - 1; }
  after(seq: number, agent?: string) {
    return agent ? this.rows("seq>? AND json_extract(payload,'$.agent')=?", [seq,agent]) : this.rows('seq>?',[seq]);
  }
  byClient(input: AppendInput) {
    return input.clientId && this.rows("json_extract(payload,'$.clientId')=? AND json_extract(payload,'$.agent') IS ? AND json_extract(payload,'$.direction')=?",
      [input.clientId, String(input.agent ?? ''), input.direction])[0];
  }
  taskReceipt(receiptId: string, agent: string, memberId?: string) {
    const [row] = this.rows("id=? AND json_extract(payload,'$.agent')=?", [receiptId,agent]);
    const source = row?.source;
    if (row?.direction !== 'out' || source?.target !== 'agent' || source.reason !== 'acknowledgement' ||
        !source.taskId || !source.taskStatus || source.memberId !== memberId) return;
    return { id:source.taskId, status:source.taskStatus };
  }
  groupExecution(receiptId: string) {
    const [row] = this.rows("id=? AND json_extract(payload,'$.agent')='@workgroup'", [receiptId]);
    const source = row?.source;
    if (row?.direction !== 'out' || source?.target !== 'agent' || source.reason !== 'acknowledgement' ||
        source.taskStatus !== 'processing' || !source.taskId || !source.memberId) return;
    return { id:source.taskId, memberId:source.memberId };
  }
  taskRows(agent: string, id: string, member?: string) {
    return this.rows("json_extract(payload,'$.source.taskId')=? AND json_extract(payload,'$.agent')=? AND json_extract(payload,'$.source.memberId') IS ?",
      [id,agent,member ?? null], 'seq DESC');
  }
  questions(id?: string) {
    return this.rows("json_extract(payload,'$.type')='question' AND " + (id ? "json_extract(payload,'$.requestId')=?" :
      "json_extract(payload,'$.status') IN ('pending','submitted')"), id ? [id] : []);
  }

  pairing() { return this.meta.pairing; }
  setPairing(pairing: NonNullable<Meta['pairing']>) { this.save({ ...this.meta, pairing }); }
  clearPairing() { this.save({ ...this.meta, pairing: null }); }
  agents() { return this.meta.agents; }
  setAgents(agents: AgentDescriptor[]) { this.save({ ...this.meta, agents }); return agents; }
  ensureAgents(agents: AgentDescriptor[]) {
    if (!this.agents().length) this.setAgents(agents);
    const fallback = this.agents()[0]?.id;
    if (fallback) this.db.run("UPDATE messages SET payload=json_set(payload,'$.agent',?) WHERE json_extract(payload,'$.agent') IS NULL", [fallback]);
    return this.agents();
  }
  append(input: AppendInput, question?: StoredMessage): StoredMessage {
    const existing = this.byClient(input);
    if (existing) return existing;
    const message = { ...input, id: String(input.id || randomUUID()), seq: this.meta.nextSeq,
      clientId: input.clientId ?? null, at: Date.now(), read: input.direction === 'out' } as StoredMessage;
    const next = { ...this.meta, nextSeq: message.seq + 1 };
    this.transaction(() => {
      if (question) this.update(question);
      const source = message.source;
      if (source?.taskId && source.taskStatus) {
        const receipts = this.taskRows(message.agent, source.taskId, source.memberId)
          .filter(row => row.source.taskStatus && (row.source.taskStatus === 'processing') !== (source.taskStatus === 'processing'));
        for (const related of receipts) {
          if (source.taskStatus === 'processing') source.taskStatus = related.source.taskStatus;
          else {
            related.source.taskStatus = source.taskStatus;
            this.update(related);
          }
        }
      }
      this.insert(message);
      this.db.run('UPDATE metadata SET payload=? WHERE id=1', [JSON.stringify(next)]);
    });
    this.meta = next;
    return message;
  }
  recordSpeech(id: string, agent: string, text: string, callId?: string, direction?: MessageDirection) {
    if (!callId) {
      const [row] = this.rows("id=? AND json_extract(payload,'$.agent')=? AND json_extract(payload,'$.type')='audio' AND json_extract(payload,'$.direction')='in'", [id,agent]);
      if (!row) return false;
      // Retain the original media, message id and cursor. Never enqueue the transcript.
      this.update({ ...row, text });
    } else {
      const at = Date.now();
      const event = {id, agent, callId, text, at, direction, type:'audio', seq:this.cursor()};
      this.db.run('INSERT OR IGNORE INTO call_events VALUES (?,?,?)',[id,at,JSON.stringify(event)]);
    }
    return true;
  }
  // Bind literal text and scope separately. Never transfer the whole archive for a tool lookup.
  searchContext(input: {
    since:number; keyword:string; window?:string; before?:number; excludeCall?:string;
    hits:number; following:number; spanMs:number;
  }): StoredMessage[] {
    const {since,keyword,window,before,excludeCall,hits,following,spanMs} = input;
    const source = `WITH records AS (
      SELECT at,seq,0 AS channel,seq AS position,payload FROM messages
        WHERE json_extract(payload,'$.type') IN ('text','audio','file','image')
      UNION ALL
      SELECT at,json_extract(payload,'$.seq') AS seq,1 AS channel,rowid AS position,payload FROM call_events
    ) SELECT at,seq,channel,position,payload FROM records WHERE at>=?
      AND (? IS NULL OR seq < ?)
      AND (? IS NULL OR json_extract(payload,'$.callId') IS NOT ?)
      AND (? IS NULL OR json_extract(payload,'$.agent') = ?)
      AND (length(json_extract(payload,'$.text'))>0 OR json_array_length(payload,'$.attachments')>0)`;
    const scope = (at:number,agent?:string) => [at,before??null,before??null,excludeCall??null,excludeCall??null,agent||null,agent||null];
    const matches = this.db.all(source + `
      AND instr(json_extract(payload,'$.text'),?) > 0
      ORDER BY at DESC,seq DESC,channel DESC,position DESC LIMIT ?`, [...scope(since,window),keyword,hits]);
    const selected = new Map<string,typeof matches[number]>();
    for (const hit of matches) {
      selected.set(hit.channel + ':' + hit.position,hit);
      if (!keyword || !following) continue;
      const agent = JSON.parse(String(hit.payload)).agent;
      if (!agent) continue;
      const at = Number(hit.at);
      const next = this.db.all(source + `
        AND at <= ? AND (at,seq,channel,position) > (?,?,?,?)
        ORDER BY at,seq,channel,position LIMIT ?`,
        [...scope(at,agent),at+spanMs,at,Number(hit.seq),Number(hit.channel),Number(hit.position),following]);
      for (const row of next) selected.set(row.channel + ':' + row.position,row);
    }
    return [...selected.values()].sort((a,b)=>Number(a.at)-Number(b.at) || Number(a.seq)-Number(b.seq) ||
      Number(a.channel)-Number(b.channel) || Number(a.position)-Number(b.position))
      .map(row=>JSON.parse(String(row.payload)));
  }
  context(since: number) {
    const messages = this.rows("at>=? AND json_extract(payload,'$.type') IN ('text','audio','file','image')",[since]);
    const speech = this.db.all('SELECT payload FROM call_events WHERE at>=? ORDER BY at,rowid',[since])
      .map(row => JSON.parse(String(row.payload)));
    return [...messages, ...speech].sort((a,b) => a.at-b.at || a.seq-b.seq);
  }

  markRead(ids: string[]) {
    return this.transaction(() => {
      let changed = false;
      for (const id of new Set(ids)) {
        const [message] = this.rows('id=?', [id]);
        if (message?.direction === 'in' && !message.read) {
          this.update({ ...message, read: true });
          changed = true;
        }
      }
      return changed;
    });
  }
}
