import { formatText } from './format-text.js';
import copyText from './resources/agent-link.json';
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
  callId?: string;
  media?: Array<{name: string; mime: string}>;
  query?: 'status' | 'history';
  queryTask?: {id:string;status:string};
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

interface ExecutionRef { taskId: string; memberId?: string }
function validExecution(parent: string, ref: ExecutionRef) {
  if (!ref || typeof ref.taskId !== 'string' ||
      (ref.memberId !== undefined && (typeof ref.memberId !== 'string' || !ref.memberId))) return false;
  if (ref.taskId === parent) return true;
  if (!ref.memberId) return false;
  const child = parent + ':' + ref.memberId;
  if (ref.taskId === child) return true;
  if (!ref.taskId.startsWith(child + ':')) return false;
  const suffix = ref.taskId.slice(child.length + 1);
  const attempt = Number(suffix);
  return Number.isSafeInteger(attempt) && attempt > 1 && String(attempt) === suffix;
}

interface Checkpoint {
  id: string;
  seq: number;
  agent?: string;
  readOnly?: boolean;
  voice?: boolean;
  executions?: ExecutionRef[];
}

interface ClientOptions {
  recoveryNotice?: (agent?: string) => Promise<string>;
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
  private readonly accepted = new Map<string, Checkpoint>();
  // A task retains its recovery checkpoint after acceptance, but no longer holds a planning slot.
  private readonly slots = new Map<string, { released: Promise<void>; release: () => void }>();
  // Live calls bypass the inbox. Checkpoint before the first possible native write.
  beginVoiceTask(id: string, agent: string) {
    if (this.accepted.has(id)) throw new Error('DUPLICATE_VOICE_TASK');
    this.accepted.set(id, {id, agent, seq:0, voice:true, executions:[{taskId:id}]});
    try { this.saveCursor(); }
    catch (error) { this.accepted.delete(id); throw error; }
  }

  finishVoiceTask(id: string) {
    if (!this.accepted.get(id)?.voice) return;
    this.accepted.delete(id);
    try { this.saveCursor(); }
    catch { this.log('warn','voice completion checkpoint failed'); }
  }

  recordDispatch(id: string, ref: ExecutionRef) {
    const item = this.accepted.get(id);
    if (!item || item.readOnly) return;
    const refs = item.executions ??= [];
    if (refs.some(row => row.taskId === ref.taskId && row.memberId === ref.memberId)) return;
    // A voice checkpoint starts with a provisional parent. Replace it with
    // actual accepted operations, never recover the synthetic parent as work.
    if (item.voice && refs.length===1 && refs[0].taskId===id && !refs[0].memberId) refs.pop();
    refs.push(ref);
    // The adapter already accepted the work. A storage failure must never trigger a retry.
    try { this.saveCursor(); }
    catch { this.log('warn', 'dispatch checkpoint failed'); }
  }

  releaseSlot(id: string) {
    const slot = this.slots.get(id);
    if (slot) {
      this.slots.delete(id);
      slot.release();
    }
  }
  private async capacity() {
    while (!this.stopped && this.slots.size >= this.maxConcurrent) {
      await Promise.race(Array.from(this.slots.values(), slot => slot.released));
    }
  }
  private readonly maxConcurrent: number;

  private readonly recoveryNotice?: ClientOptions['recoveryNotice'];
  constructor(options: ClientOptions) {
    this.recoveryNotice = options.recoveryNotice;
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.hostToken = options.hostToken;
    this.cursorFile = options.cursorFile;
    this.onMessage = options.onMessage;
    this.log = options.log || (() => {});
    this.maxConcurrent = Math.max(2, Math.min(16, options.maxConcurrent || 8));
    try {
      const raw = JSON.parse(fs.readFileSync(this.cursorFile, 'utf8')) as { cursor: number; inFlight?: Checkpoint[] };
      if (!Number.isSafeInteger(raw.cursor) || raw.cursor < 0 ||
          (raw.inFlight !== undefined && !Array.isArray(raw.inFlight))) throw new Error('INVALID_CURSOR');
      this.cursor = raw.cursor;
      for (const item of raw.inFlight ?? []) {
        if (typeof item.id !== 'string' || !item.id || this.accepted.has(item.id) || !Number.isSafeInteger(item.seq) || (item.voice === true ? item.seq !== 0 || !item.agent : item.seq < 1 || item.seq > raw.cursor) ||
            (item.executions !== undefined && (!Array.isArray(item.executions) || item.executions.some(ref => !validExecution(item.id, ref)))))
          throw new Error('INVALID_CHECKPOINT');
        this.accepted.set(item.id, item);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new Error(copyText.checkFailed, {cause:error});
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

  async recordSpeech(id: string, agent: string, text: string, callId?: string, direction?: 'in'|'out') {
    const response = await fetch(this.baseUrl + '/api/host/speech-record', {
      method:'POST', signal:AbortSignal.timeout(3000),
      headers:{ Authorization:'Bearer ' + this.hostToken, 'Content-Type':'application/json' },
      body: JSON.stringify({id,agent,text,callId,direction})
    });
    if (!response.ok) throw new Error('SPEECH_RECORD_FAILED');
  }

  async chatRecords(since = 0, search?: {
    keyword:string; window?:string; before?:number; excludeCall?:string;
    hits:number; following:number; spanMs:number;
  }): Promise<IncomingMessage[]> {
    const response = await fetch(this.baseUrl + '/api/host/chat-records?since=' + since, {
      method: search ? 'POST' : 'GET', body:search && JSON.stringify(search),
      headers: { Authorization: 'Bearer ' + this.hostToken, 'Content-Type':'application/json' }, signal: AbortSignal.timeout(2000)
    });
    if (!response.ok) throw new Error('CHAT_RECORDS_UNAVAILABLE');
    return (await response.json() as { messages: IncomingMessage[] }).messages;
  }

  private dispatch(message: IncomingMessage): void {
    // Checkpoint acceptance before any side effect. A crash must never replay an uncertain write.
    const previous = this.cursor;
    this.cursor = Math.max(this.cursor, message.seq);
    this.accepted.set(message.id, { id: message.id, seq: message.seq, ...(message.query ? {readOnly:true} : {}), ...(message.agent ? { agent: message.agent } : {}) });
    try { this.saveCursor(); }
    catch (error) { this.cursor = previous; this.accepted.delete(message.id); throw error; }
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    this.slots.set(message.id, { released, release });
    let interrupted = false;
    let task: Promise<void>;
    task = Promise.resolve().then(() => this.onMessage(message)).catch(error => {
      interrupted = this.stopped || !!this.accepted.get(message.id)?.executions?.length;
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
      this.releaseSlot(message.id);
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
    const pendingRecovery = [...this.accepted.values()];
    try {
      const status = await fetch(`${this.baseUrl}/api/host/status`, { headers: { Authorization: `Bearer ${this.hostToken}` }, signal });
      if (status.ok) {
        const body = await status.json() as { cursor?: number };
        if (typeof body.cursor === 'number' && this.cursor > body.cursor) {
          this.log('error', 'agent-link cursor regressed; inbox paused to prevent replay');
          return;
        }
      }
    } catch {
      // Inbox polling below will report the real connection error.
    }
    // Restarted accepted work is uncertain. Report it, but never execute it a second time.
    for (const item of pendingRecovery) {
      if (this.stopped) break;
      if (item.readOnly) {
        this.accepted.delete(item.id);
        continue;
      }
      const unresolved: ExecutionRef[] = [];
      for (const ref of item.executions?.length ? item.executions : [{ taskId:item.id }]) {
        try {
          const text = await this.recoveryNotice?.(item.agent);
          if (!text?.trim()) { unresolved.push(ref); continue; }
          await this.send(text, [],
            {target:'agent', reason:'restart-recovery', taskId:ref.taskId, memberId:ref.memberId, taskStatus:'interrupted'}, item.agent, signal);
        } catch {
          unresolved.push(ref);
          this.log('warn', 'interrupted work notification failed');
        }
      }
      if (unresolved.length) item.executions = unresolved;
      else this.accepted.delete(item.id);
    }
    try { this.saveCursor(); } catch { this.log('warn', 'startup checkpoint failed'); }
    while (!this.stopped) {
      try {
        await this.capacity();
        if (this.stopped) break;
        const response = await fetch(`${this.baseUrl}/api/host/inbox?after=${this.cursor}&timeout=20000`, {
          headers: { Authorization: `Bearer ${this.hostToken}` }, signal
        });
        if (!response.ok) throw new Error(formatText(copyText.inbox, response.status));
        const body = await response.json() as { messages?: IncomingMessage[]; cursor?: number };
        for (const message of body.messages || []) {
          await this.capacity();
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
    if (!response.ok) throw new Error(formatText(copyText.setAgents, response.status));
  }

  async markRead(ids: string[]): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/host/read`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }), signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) throw new Error(formatText(copyText.readReceipt, response.status));
  }

  async requestPrompt(agent: string, prompt: AgentPrompt, signal: AbortSignal): Promise<AgentPromptResponse> {
    const { id: _nativeId, kind, ...display } = prompt;
    const response = await fetch(`${this.baseUrl}/api/host/${kind}`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...display, agent, managed: true, confirmDelivery: kind === 'question' }), signal
    });
    if (!response.ok) throw new AgentControlError(copyText.unavailable, 'NEEDS_USER_INPUT');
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
    throw new AgentControlError(copyText.noAnswer, 'NEEDS_USER_INPUT');
  }

  async setActivity(agent: string | undefined, state: 'thinking' | 'idle'): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/host/activity`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent, state }), signal: AbortSignal.timeout(1500)
    });
    if (!response.ok) throw new Error(formatText(copyText.activity, response.status));
  }

  async send(text: string, attachments: string[] = [], source?: ReplySource, agent?: string, signal?: AbortSignal): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/host/send`, {
      signal: signal && AbortSignal.any([signal,AbortSignal.timeout(3000)]),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.hostToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ text, attachments, ...(source ? { source } : {}), ...(agent ? { agent } : {}) })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(formatText(copyText.send, response.status, body.slice(0, 200)));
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
    if (!response.ok) throw new Error(formatText(copyText.upload, response.status));
    const body = await response.json() as { file: IncomingAttachment };
    return body.file;
  }

  async download(id: string): Promise<{ buffer: Buffer; mime: string; name: string }> {
    const response = await fetch(`${this.baseUrl}/api/host/files/${id}`, {
      headers: { Authorization: `Bearer ${this.hostToken}` }
    });
    if (!response.ok) throw new Error(formatText(copyText.download, response.status));
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      mime: response.headers.get('content-type') || 'application/octet-stream',
      name: 'file'
    };
  }
}
