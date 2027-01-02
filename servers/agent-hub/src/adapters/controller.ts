import {sessionTitle} from '../session-title.js';
import copyText from './resources/controller.json';
import { TaskQueue } from '../task-queue.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DialogueAttachment, DialogueBackend, DialogueMeta } from '../dialogue.js';
import { AgentControlClient, waitForReply, waitForSession } from '../agent-control.js';

export class ControllerDialogue implements DialogueBackend {
  readonly name = 'cmb';
  readonly control: AgentControlClient;
  private sessionId: string | null = null;
  readonly taskSessions = true;
  private readonly sessions = new Map<string, ControllerDialogue>();
  private current?: AbortSignal;
  private taskFile(id: string) {
    const key = createHash('sha256').update(JSON.stringify([this.config.provider,this.config.workspace,id])).digest('hex');
    return path.join(this.config.sessionFile + '.tasks', key + '.json');
  }
  private async taskReply(text: string, attachments: DialogueAttachment[], meta: DialogueMeta) {
    const { id, parent, sessionMode } = meta.task!;
    if (sessionMode === 'continue' ? !parent : sessionMode !== 'new' || parent !== undefined)
      throw new Error(copyText.invalidWindow);
    const file = this.taskFile(id);
    if (fs.existsSync(file)) throw new Error(copyText.alreadyBound);
    let root = id;
    if (parent) {
      if (!fs.existsSync(this.taskFile(parent))) throw new Error(copyText.parentMissing);
      const saved = JSON.parse(fs.readFileSync(this.taskFile(parent), 'utf8'));
      if (typeof saved.root !== 'string' || !saved.root) throw new Error(copyText.invalidBinding);
      root = saved.root;
    }
    fs.mkdirSync(path.dirname(file), { recursive:true, mode:0o700 });
    fs.writeFileSync(file, JSON.stringify({root}), { flag:'wx', mode:0o600 });
    return this.capacity.run(root, async () => {
      const child = new ControllerDialogue({ ...this.config, numbersDir: this.config.numbersDir || path.dirname(this.config.sessionFile), sessionFile: this.taskFile(root) + '.session' });
      if (parent && !child.sessionId) throw new Error(copyText.noSession);
      this.sessions.set(root, child);
      // The root queue already owns this one-shot child. Keep the dispatch ID through the native write.
      try { return await child.run(text, attachments, meta); }
      finally { this.sessions.delete(root); }
    }, meta.signal, meta.onQueued);
  }
  private readonly capacity: TaskQueue;
  async stopTurn(signal: AbortSignal): Promise<boolean> {
    for (const child of this.sessions.values()) {
      if (child.current === signal) return child.stopTurn(signal);
    }
    if (!this.sessionId || this.current !== signal) return false;
    await this.control.stopSession(this.sessionId);
    return true;
  }
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly config: { endpoint: string; token: string; provider: string; createRequiresMessage?: boolean; workspace?: string; sessionFile: string; concurrency?: number; numbersDir?:string }) {
    this.capacity = new TaskQueue(config.concurrency);
    this.control = new AgentControlClient({ ...config, agentId: config.provider });
    try {
      const saved = JSON.parse(fs.readFileSync(config.sessionFile, 'utf8'));
      if (saved.workspace === config.workspace && typeof saved.id === 'string') this.sessionId = saved.id;
    } catch { /* First connection. */ }
  }
  /** Passive reads never create, activate or send to a session. */
  async read(query: 'status' | 'history'): Promise<unknown> {
    if (!this.sessionId) return { kind: 'unbound', query };
    return { kind: 'session', query, view: await this.control.readSession(this.sessionId) };
  }
  reply(text: string, attachments: DialogueAttachment[] = [], meta: DialogueMeta = {}): Promise<string> {
    if (meta.task) return this.taskReply(text, attachments, meta);
    const operation = this.queue.catch(() => {}).then(() => this.run(text, attachments, meta));
    this.queue = operation;
    return operation;
  }
  private async run(text: string, attachments: DialogueAttachment[], meta: DialogueMeta): Promise<string> {
    meta.signal?.throwIfAborted();
    // Keep records and approvals unchanged; decorate only the outbound native turn.
    const nativeText = meta.delegatedBy === 'llm'
      ? `[Workbench:LLM${meta.fromVoice ? ':Voice' : ''} mid=${encodeURIComponent(meta.task?.id || randomUUID())}]\n${text}`
      : text;
    let initialMessageSent = false;
    if (!this.sessionId) {
      if (attachments.length && this.config.createRequiresMessage) throw new Error(copyText.unsupported);
      const created = await this.control.createSession(sessionTitle(meta.sessionSubject || text || attachments[0]?.name || '',meta.taskGroup,
        this.config.numbersDir || path.dirname(this.config.sessionFile)), nativeText);
      this.sessionId = created.id;
      initialMessageSent = created.initialMessageSent;
      fs.mkdirSync(path.dirname(this.config.sessionFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.config.sessionFile, JSON.stringify({ id: this.sessionId, workspace: this.config.workspace }), { mode: 0o600 });
    }
    if (!initialMessageSent) await this.control.prepareSession(this.sessionId);
    const before = initialMessageSent ? undefined : await waitForSession(this.control, this.sessionId, 30000, meta.signal, meta.onPrompt);
    const ids = [];
    for (const attachment of attachments) ids.push(await this.control.upload(this.sessionId, attachment));
    if (!initialMessageSent) {
      meta.signal?.throwIfAborted();
      await this.control.sendMessage(this.sessionId, nativeText, ids);
    }
    this.current = meta.signal;
    try {
      await meta.onAccepted?.();
      return (await waitForReply(this.control, this.sessionId, before?.answer.fingerprint, meta.signal, meta.onPrompt, before)).answer.text;
    }
    finally { this.current = undefined; }
  }
}
