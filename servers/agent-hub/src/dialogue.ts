import {sessionTitle} from './session-title.js';
import copyText from './resources/dialogue.json';
import type { LlmClient } from './llm.js';
import { loadConversationPlugin } from './conversation-plugin.js';
import type { CmbAdapter } from './adapters/cmb.js';
import type { HandleAgentPrompt } from './agent-control.js';

export interface DialogueAttachment {
  buffer: Buffer;
  name: string;
  mime: string;
}

export type CallHistory = Array<{role: 'user' | 'assistant'; content: string}>;

export interface DialogueMeta {
  systemPrompt?: string;
  onQueued?: () => void;
  sessionSubject?: string;
  taskGroup?: string;
  task?: { id: string } & (
    | { sessionMode: 'new'; parent?: never }
    | { sessionMode: 'continue'; parent: string }
  );
  history?: CallHistory;
  onText?: (text: string) => Promise<void>;
  signal?: AbortSignal;
  fromVoice?: boolean;
  /** Set by the router for this turn only. Never a permission or approval. */
  delegatedBy?: 'llm';
  onAccepted?: () => Promise<void>;
  onPrompt?: HandleAgentPrompt;
  needsSearch?: boolean;
  needsTask?: boolean;
}

export interface DialogueBackend {
  readonly name: string;
  streamRequest?: LlmClient['streamRequest'];
  request?: LlmClient['request'];
  readonly taskSessions?: boolean;
  stopTurn?(signal: AbortSignal): Promise<boolean>;
  reply(text: string, attachments?: DialogueAttachment[], meta?: DialogueMeta): Promise<string>;
  read?(query: 'status' | 'history'): Promise<unknown>;
  summarize?(text: string, prompt: string, signal?: AbortSignal): Promise<string>;
}

export class EchoDialogue implements DialogueBackend {
  readonly name = 'echo';
  async reply(text: string, attachments: DialogueAttachment[] = [], meta: DialogueMeta = {}): Promise<string> {
    return text;
  }
}

/** No silent desktop fallback when the fast model is missing. */
export class UnconfiguredDialogue implements DialogueBackend {
  readonly name = 'unconfigured';
  async reply(): Promise<string> { throw new Error(copyText.noModel); }
}

export class LlmDialogue implements DialogueBackend {
  readonly name = 'llm';
  readonly request?: LlmClient['request'];
  readonly streamRequest?: LlmClient['streamRequest'];
  constructor(private readonly llm: LlmClient) {
    this.request = llm.request?.bind(llm);
    this.streamRequest = llm.streamRequest?.bind(llm);
  }
  async reply(text: string, _attachments: DialogueAttachment[] = [], meta: DialogueMeta = {}): Promise<string> {
    const plugin = loadConversationPlugin();
    const messages = [{ role: 'system' as const, content: meta.fromVoice ? meta.systemPrompt || plugin.voicePrompt : plugin.directPrompt }, ...(meta.fromVoice ? meta.history || [] : []), { role: 'user' as const, content: text }];
    if (meta.onText) return this.llm.stream(messages, meta.onText, meta.signal);
    return this.llm.complete(messages, meta.onAccepted, meta.signal);
  }
  async summarize(text: string, prompt: string, signal?: AbortSignal): Promise<string> {
    return this.llm.complete([{ role: 'system', content: prompt }, { role: 'user', content: loadConversationPlugin().excerpt(text, 16000) }], undefined, signal);
  }
}

export class CmbDialogue implements DialogueBackend {
  readonly name = 'cmb';
  private sessionId: string | null = null;
  private lastReply = '';

  constructor(private readonly cmb: CmbAdapter) {}

  async reply(text: string, attachments: DialogueAttachment[] = [], meta: DialogueMeta = {}): Promise<string> {
    this.sessionId ||= (await this.cmb.createSession({ title: sessionTitle(meta.sessionSubject || text,meta.taskGroup) })).id;
    const ids: string[] = [];
    for (const attachment of attachments) {
      ids.push(await this.cmb.upload(this.sessionId, attachment.buffer, attachment.name, attachment.mime));
    }
    const baseline = this.lastReply;
    await this.cmb.send({ sessionId: this.sessionId, prompt: text, attachments: ids });
    await meta.onAccepted?.();
    const answer = await this.cmb.waitForReply(this.sessionId, baseline);
    this.lastReply = answer;
    return answer;
  }
}
