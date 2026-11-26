import type { LlmClient, ChatTurn } from './llm.js';
import type { CmbAdapter } from './adapters/cmb.js';

export interface DialogueAttachment {
  buffer: Buffer;
  name: string;
  mime: string;
}

export interface DialogueMeta {
  fromVoice?: boolean;
  needsSearch?: boolean;
  needsTask?: boolean;
}

export interface DialogueBackend {
  readonly name: string;
  reply(text: string, attachments?: DialogueAttachment[], meta?: DialogueMeta): Promise<string>;
}

export class EchoDialogue implements DialogueBackend {
  readonly name = 'echo';
  async reply(text: string, attachments: DialogueAttachment[] = [], meta: DialogueMeta = {}): Promise<string> {
    if (meta.fromVoice) text = `[语音转写] ${text}`;
    return attachments.length ? `收到 ${attachments.length} 个附件：${text.slice(0, 160)}` : `收到：${text.slice(0, 200)}`;
  }
}

const SYSTEM = `你是用户的桌面搭档。用自然简短的中文回复，通常一到三句，不用 Markdown。
不要声称执行了未执行的操作，没有结果时不要编造。`;

export class LlmDialogue implements DialogueBackend {
  readonly name = 'llm';
  private readonly history: ChatTurn[] = [{ role: 'system', content: SYSTEM }];

  constructor(private readonly llm: LlmClient) {}

  async reply(text: string): Promise<string> {
    this.history.push({ role: 'user', content: text });
    const answer = await this.llm.complete(this.history);
    this.history.push({ role: 'assistant', content: answer });
    if (this.history.length > 20) this.history.splice(1, this.history.length - 20);
    return answer;
  }
}

export class CmbDialogue implements DialogueBackend {
  readonly name = 'cmb';
  private sessionId: string | null = null;
  private lastReply = '';

  constructor(private readonly cmb: CmbAdapter) {}

  async reply(text: string, attachments: DialogueAttachment[] = [], meta: DialogueMeta = {}): Promise<string> {
    if (meta.fromVoice) text = `[语音转写] ${text}`;
    this.sessionId ||= (await this.cmb.createSession({ title: '手机陪伴' })).id;
    const ids: string[] = [];
    for (const attachment of attachments) {
      ids.push(await this.cmb.upload(this.sessionId, attachment.buffer, attachment.name, attachment.mime));
    }
    const baseline = this.lastReply;
    await this.cmb.send({ sessionId: this.sessionId, prompt: text, attachments: ids });
    const answer = await this.cmb.waitForReply(this.sessionId, baseline);
    this.lastReply = answer;
    return answer;
  }
}
