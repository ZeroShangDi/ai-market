import fs from 'node:fs';
import path from 'node:path';
import type { DialogueAttachment, DialogueBackend, DialogueMeta } from '../dialogue.js';
import { AgentControlClient, waitForReply, waitForSession } from '../agent-control.js';

export class ControllerDialogue implements DialogueBackend {
  readonly name = 'cmb';
  readonly control: AgentControlClient;
  private sessionId: string | null = null;
  private current?: AbortSignal;
  async stopTurn(signal: AbortSignal): Promise<boolean> {
    if (!this.sessionId || this.current !== signal) return false;
    await this.control.stopSession(this.sessionId);
    return true;
  }
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly config: { endpoint: string; token: string; provider: string; createRequiresMessage?: boolean; workspace?: string; sessionFile: string }) {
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
    const operation = this.queue.catch(() => {}).then(() => this.run(text, attachments, meta));
    this.queue = operation;
    return operation;
  }
  private async run(text: string, attachments: DialogueAttachment[], meta: DialogueMeta): Promise<string> {
    meta.signal?.throwIfAborted();
    let initialMessageSent = false;
    if (!this.sessionId) {
      if (attachments.length && this.config.createRequiresMessage) throw new Error('此 Agent 首次会话请先发送文字，建立会话后再发送图片');
      const created = await this.control.createSession('手机陪伴', text);
      this.sessionId = created.id;
      initialMessageSent = created.initialMessageSent;
      if (initialMessageSent) await meta.onAccepted?.();
      fs.mkdirSync(path.dirname(this.config.sessionFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.config.sessionFile, JSON.stringify({ id: this.sessionId, workspace: this.config.workspace }), { mode: 0o600 });
    }
    if (!initialMessageSent) await this.control.prepareSession(this.sessionId);
    const before = initialMessageSent ? undefined : await waitForSession(this.control, this.sessionId, 30000, meta.signal, meta.onPrompt);
    const ids = [];
    for (const attachment of attachments) ids.push(await this.control.upload(this.sessionId, attachment));
    if (!initialMessageSent) {
      meta.signal?.throwIfAborted();
      await this.control.sendMessage(this.sessionId, text, ids);
      await meta.onAccepted?.();
    }
    this.current = meta.signal;
    try { return (await waitForReply(this.control, this.sessionId, before?.answer.fingerprint, meta.signal, meta.onPrompt, before)).answer.text; }
    finally { this.current = undefined; }
  }
}
