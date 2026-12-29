import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentDescriptor, MessageDirection, StoredMessage, StoreData } from './types.js';

const BASE_MESSAGES = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_MESSAGES = 2500;
const DAY_TEXT_UNITS = 2_000_000;
const RETENTION_MS = 7 * DAY_MS;

export interface AppendInput {
  direction: MessageDirection;
  text: string;
  clientId?: string | null;
  [key: string]: unknown;
}

/** JSON 文件存储：配对关系 + 双向消息。写入走临时文件 + rename。 */
export class PhoneStore {
  readonly file: string;
  data: StoreData;

  constructor(file: string) {
    this.file = file;
    this.data = { version: 2, pairing: null, agents: [], messages: [], nextSeq: 1 };
  }

  load(): this {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<StoreData>;
      if (raw && typeof raw === 'object') {
        this.data = { ...this.data, ...raw };
      }
    } catch {
      // 首次运行或文件损坏：从空状态开始，不阻塞配对
    }
    this.prune();
    return this;
  }

  save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  prune(): void {
    const now = Date.now();
    const cutoff = now - RETENTION_MS;
    const active = (row: StoredMessage) => row.type === 'question' && row.pairingId && row.pairingId === this.data.pairing?.id
      && (row.status === 'pending' || row.status === 'submitted');
    const rows = this.data.messages || [];
    // Expand only the recent suffix. Keep the existing seven-day baseline and active prompts.
    let first = Math.max(0, rows.length - BASE_MESSAGES);
    if (first > 0) {
      let remaining = DAY_TEXT_UNITS;
      for (let i = rows.length - 1; i >= Math.max(0, rows.length - DAY_MESSAGES); i--) {
        if (rows[i].at < now - DAY_MS) break;
        remaining -= rows[i].text?.length ?? 0;
        if (remaining < 0) break;
        if (i < first) first = i;
      }
    }
    this.data.messages = rows.filter((row, i) => active(row) || (row.at >= cutoff && i >= first));
  }

  pairing(): StoreData['pairing'] {
    return this.data.pairing;
  }

  setPairing(pairing: NonNullable<StoreData['pairing']>): void {
    this.data.pairing = pairing;
    this.save();
  }

  clearPairing(): void {
    this.data.pairing = null;
    this.save();
  }

  append(input: AppendInput): StoredMessage {
    if (input.clientId) {
      const existed = this.data.messages.find(
        (m) => m.direction === input.direction && m.agent === input.agent && m.clientId === input.clientId
      );
      if (existed) return existed;
    }
    const message: StoredMessage = {
      id: randomUUID(),
      seq: this.data.nextSeq++,
      direction: input.direction,
      text: input.text,
      clientId: input.clientId ?? null,
      at: Date.now(),
      read: input.direction === 'out',
      ...(input as Partial<StoredMessage>)
    };
    // append 的附加字段不能覆盖 id/seq/at 等核心字段
    message.id = message.id || randomUUID();
    const source = message.source;
    if (source?.taskId && source.taskStatus) {
      const related = this.data.messages.find(row => row.agent === message.agent && row.source?.taskId === source.taskId
        && row.source.taskStatus !== undefined && row.source.memberId === source.memberId
        && (row.source?.taskStatus === 'processing') !== (source.taskStatus === 'processing'));
      if (related?.source) {
        if (source.taskStatus === 'processing') source.taskStatus = related.source.taskStatus;
        else related.source.taskStatus = source.taskStatus;
      }
    }
    this.data.messages.push(message);
    this.prune();
    this.save();
    return message;
  }

  agents(): AgentDescriptor[] {
    return this.data.agents;
  }

  setAgents(agents: AgentDescriptor[]): AgentDescriptor[] {
    this.data.agents = agents;
    this.save();
    return this.data.agents;
  }

  /** 旧数据没有 agent 字段时归入默认 Agent。 */
  ensureAgents(agents: AgentDescriptor[]): AgentDescriptor[] {
    if (!this.data.agents.length) this.data.agents = agents;
    const fallback = this.data.agents[0]?.id;
    if (fallback) {
      for (const message of this.data.messages) {
        if (!message.agent) message.agent = fallback;
      }
    }
    this.data.version = 2;
    this.save();
    return this.data.agents;
  }

  after(seq: number, agent?: string): StoredMessage[] {
    const rows = this.data.messages.filter((m) => m.seq > seq);
    return agent ? rows.filter((m) => m.agent === agent) : rows;
  }

  markRead(ids: string[]): boolean {
    const wanted = new Set(ids);
    let changed = false;
    for (const message of this.data.messages) {
      if (message.direction === 'in' && wanted.has(message.id) && !message.read) {
        message.read = true;
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }
}
