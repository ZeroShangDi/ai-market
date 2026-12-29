import fs from 'node:fs';
import path from 'node:path';
import { AgentControlError, type AgentPrompt, type AgentPromptResponse } from './agent-control.js';

export interface IncomingAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
}

export interface IncomingMessage {
  id: string;
  seq: number;
  direction: 'in' | 'out';
  text: string;
  type?: 'text' | 'image' | 'audio' | 'file' | string;
  attachments?: IncomingAttachment[];
  channelTurn?: boolean;
  clientId?: string | null;
  at: number;
  source?: ReplySource;
  device?: string;
  mentions?: string[];
  recipients?: string[];
  agent?: string;
}

export interface ReplySource {
  taskTitle?: string;
  memberId?: string;
  taskId?: string;
  taskStatus?: 'processing' | 'waiting' | 'completed' | 'failed' | 'interrupted';
  target: 'direct' | 'agent';
  backend?: string;
  reason?: string;
}

interface ClientOptions {
  baseUrl: string;
  hostToken: string;
  cursorFile: string;
  onMessage: (message: IncomingMessage) => Promise<void> | void;
  maxConcurrent?: number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/** Host side of agent-link. Polls the inbox, keeps a durable cursor, sends replies. */
export class AgentLinkClient {
  readonly baseUrl: string;
  private readonly hostToken: string;
  private readonly cursorFile: string;
  private readonly onMessage: (message: IncomingMessage) => Promise<void> | void;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  private cursor = 0;
  private running = false;
  private stopped = false;
  private loop: Promise<void> | null = null;
  private pollAbort: AbortController | null = null;
  private readonly tasks = new Set<Promise<void>>();
  private readonly accepted = new Map<string, { id: string; seq: number; agent?: string }>();
  private readonly maxConcurrent: number;

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.hostToken = options.hostToken;
    this.cursorFile = options.cursorFile;
    this.onMessage = options.onMessage;
    this.log = options.log || (() => {});
    this.maxConcurrent = Math.max(2, Math.min(16, options.maxConcurrent || 8));
    try {
      const raw = JSON.parse(fs.readFileSync(this.cursorFile, 'utf8')) as { cursor?: unknown; inFlight?: Array<{ id: string; seq: number; agent?: string }> };
      this.cursor = Number(raw.cursor) || 0;
      for (const item of raw.inFlight || []) if (item.id && Number.isFinite(item.seq)) this.accepted.set(item.id, item);
    } catch {
      this.cursor = 0;
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pollAbort?.abort();
    await this.loop?.catch(() => {});
    await Promise.allSettled([...this.tasks]);
    this.running = false;
  }

  private saveCursor(): void {
    fs.mkdirSync(path.dirname(this.cursorFile), { recursive: true, mode: 0o700 });
    const temporary = `${this.cursorFile}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ cursor: this.cursor, inFlight: [...this.accepted.values()] }), { mode: 0o600 });
    fs.renameSync(temporary, this.cursorFile);
  }

  async chatRecords(): Promise<IncomingMessage[]> {
    const response = await fetch(this.baseUrl + '/api/host/chat-records', {
      headers: { Authorization: 'Bearer ' + this.hostToken }, signal: AbortSignal.timeout(2000)
    });
    if (!response.ok) throw new Error('CHAT_RECORDS_UNAVAILABLE');
    return (await response.json() as { messages: IncomingMessage[] }).messages;
  }

  private dispatch(message: IncomingMessage): void {
    // Checkpoint acceptance before any side effect. A crash must never replay an uncertain write.
    const previous = this.cursor;
    this.cursor = Math.max(this.cursor, message.seq);
    this.accepted.set(message.id, { id: message.id, seq: message.seq, ...(message.agent ? { agent: message.agent } : {}) });
    try { this.saveCursor(); }
    catch (error) { this.cursor = previous; this.accepted.delete(message.id); throw error; }
    let interrupted = false;
    let task: Promise<void>;
    task = Promise.resolve().then(() => this.onMessage(message)).catch(error => {
      interrupted = this.stopped;
      this.log('error', `message handler failed: ${(error as Error).message}`);
    }).finally(async () => {
      if (message.channelTurn && !interrupted) {
        try {
          await fetch(this.baseUrl + '/api/host/turn-done', {
            method: 'POST', headers: { Authorization: 'Bearer ' + this.hostToken, 'Content-Type': 'application/json' },
            body: JSON.stringify({ agent: message.agent, id: message.id }), signal: AbortSignal.timeout(3000)
          });
        } catch { /* An uncertain operation must never be submitted again. */ }
      }
      this.tasks.delete(task);
      if (!interrupted) {
        this.accepted.delete(message.id);
        try { this.saveCursor(); } catch { this.log('warn', 'message completion checkpoint failed; interrupted work will not be replayed'); }
      }
    });
    this.tasks.add(task);
  }

  private async run(): Promise<void> {
    this.pollAbort = new AbortController();
    const signal = this.pollAbort.signal;
    try {
      const status = await fetch(`${this.baseUrl}/api/host/status`, { headers: { Authorization: `Bearer ${this.hostToken}` }, signal });
      if (status.ok) {
        const body = await status.json() as { cursor?: number };
        if (typeof body.cursor === 'number' && this.cursor > body.cursor) {
          this.cursor = 0;
          this.accepted.clear();
          this.saveCursor();
        }
      }
    } catch {
      // Inbox polling below will report the real connection error.
    }
    // Restarted accepted work is uncertain. Report it, but never execute it a second time.
    for (const item of [...this.accepted.values()]) {
      if (this.stopped) break;
      try { await this.send('上次处理被中断，结果需要核对；不会自动重新执行，请查看原会话。', [], { target: 'agent', taskId: item.id, taskStatus: 'interrupted' }, item.agent); }
      catch { this.log('warn', 'interrupted work notification failed'); }
      this.accepted.delete(item.id);
    }
    try { this.saveCursor(); } catch { this.log('warn', 'startup checkpoint failed'); }
    while (!this.stopped) {
      try {
        while (!this.stopped && this.tasks.size >= this.maxConcurrent) await Promise.race(this.tasks);
        if (this.stopped) break;
        const response = await fetch(`${this.baseUrl}/api/host/inbox?after=${this.cursor}&timeout=20000`, {
          headers: { Authorization: `Bearer ${this.hostToken}` }, signal
        });
        if (!response.ok) throw new Error(`inbox ${response.status}`);
        const body = await response.json() as { messages?: IncomingMessage[]; cursor?: number };
        for (const message of body.messages || []) {
          while (!this.stopped && this.tasks.size >= this.maxConcurrent) await Promise.race(this.tasks);
          if (this.stopped) break;
          if (message.seq <= this.cursor) continue;
          this.dispatch(message);
        }
        if (!this.stopped) {
          this.cursor = Math.max(this.cursor, Number(body.cursor) || 0);
          this.saveCursor();
        }
      } catch (error) {
        if (!this.stopped) {
          this.log('warn', `agent-link poll failed: ${(error as Error).message}`);
          await new Promise<void>(resolve => {
            const timer = setTimeout(done, 2000);
            function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
            signal.addEventListener('abort', done, { once: true });
            if (signal.aborted) done();
          });
        }
      }
    }
  }

  /** 同步这台桌面可接入的 Agent 列表；手机下一次轮询即可看到。 */
  async setAgents(agents: Array<{ id: string; name: string; icon: string; kind?: string; state?: string }>, managed = false): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/host/agents`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.hostToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ agents, managed }), signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error(`setAgents failed ${response.status}`);
  }

  async markRead(ids: string[]): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/host/read`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }), signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) throw new Error(`read receipt ${response.status}`);
  }

  async requestPrompt(agent: string, prompt: AgentPrompt, signal: AbortSignal): Promise<AgentPromptResponse> {
    const { id: _nativeId, kind, ...display } = prompt;
    const response = await fetch(`${this.baseUrl}/api/host/${kind}`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...display, agent, managed: true, confirmDelivery: kind === 'question' }), signal
    });
    if (!response.ok) throw new AgentControlError('手机暂时无法接收确认，请在原会话处理', 'NEEDS_USER_INPUT');
    const result = await response.json() as {
      decision?: string;
      result?: { requestId?: string; answers?: Array<{ id: string; selected: string[]; custom?: string }> };
    };
    if (kind === 'approval' && (result.decision === 'allow' || result.decision === 'deny')) {
      return { decision: result.decision === 'allow' ? 'accept' : 'decline' };
    }
    if (kind === 'question' && Array.isArray(result.result?.answers)) {
      const requestId = result.result.requestId;
      const confirm = async (delivered: boolean) => {
        if (!requestId) return;
        await fetch(`${this.baseUrl}/api/host/question-delivery`, {
          method: 'POST', headers: { Authorization: `Bearer ${this.hostToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId, delivered }), signal: AbortSignal.timeout(5000)
        }).catch(() => this.log('warn', 'question delivery receipt failed'));
      };
      return { confirm, answers: Object.fromEntries(result.result.answers.map(row =>
        [row.id, [...row.selected, ...(row.custom?.trim() ? [row.custom.trim()] : [])]])) };
    }
    throw new AgentControlError('未收到用户的有效答复', 'NEEDS_USER_INPUT');
  }

  async setActivity(agent: string | undefined, state: 'thinking' | 'idle'): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/host/activity`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent, state }), signal: AbortSignal.timeout(1500)
    });
    if (!response.ok) throw new Error(`activity ${response.status}`);
  }

  async send(text: string, attachments: string[] = [], source?: ReplySource, agent?: string): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/host/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.hostToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ text, attachments, ...(source ? { source } : {}), ...(agent ? { agent } : {}) })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`send failed ${response.status}: ${body.slice(0, 200)}`);
    }
  }

  async upload(buffer: Buffer, name: string, mime: string): Promise<IncomingAttachment> {
    const response = await fetch(`${this.baseUrl}/api/host/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.hostToken}`,
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(name),
        'X-File-Type': mime
      },
      body: buffer
    });
    if (!response.ok) throw new Error(`upload failed ${response.status}`);
    const body = await response.json() as { file: IncomingAttachment };
    return body.file;
  }

  async download(id: string): Promise<{ buffer: Buffer; mime: string; name: string }> {
    const response = await fetch(`${this.baseUrl}/api/host/files/${id}`, {
      headers: { Authorization: `Bearer ${this.hostToken}` }
    });
    if (!response.ok) throw new Error(`download failed ${response.status}`);
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      mime: response.headers.get('content-type') || 'application/octet-stream',
      name: 'file'
    };
  }
}
