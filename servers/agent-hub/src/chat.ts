import type { AgentLinkClient, IncomingMessage, ReplySource } from './agent-link.js';
import type { DialogueAttachment, DialogueBackend } from './dialogue.js';
import type { AgentRegistry } from './agents.js';
import type { VoiceTranscriber } from './voice.js';
import type { TurnRouter, TurnKind } from './routing/index.js';
import { cleanForSpeech } from './skills.js';

const DEFAULT_MEDIA_TEXT: Record<string, string> = {
  image: '用户发来一张图片，请查看附件。',
  audio: '用户发来一段语音，请查看附件。',
  file: '用户发来一个文件，请查看附件。'
};

/** Chat envelope adapter. Media is downloaded and forwarded to the dialogue backend. */
export class ChatService {
  private link: AgentLinkClient | null = null;

  constructor(
    private readonly agents: AgentRegistry,
    private readonly transcriber: VoiceTranscriber | null = null,
    private readonly router: TurnRouter | null = null
  ) {}

  attach(link: AgentLinkClient): void {
    this.link = link;
  }

  async routeText(text: string) {
    const turn = { kind: 'text' as TurnKind, text, fromVoice: false, attachments: [] };
    return this.router ? this.router.route(turn) : null;
  }

  async voiceTurn(text: string, agentId?: string): Promise<string> {
    const turn = { kind: 'voice' as TurnKind, text, fromVoice: true, attachments: [] };
    const route = this.router ? await this.router.route(turn) : null;
    const entry = this.agents.get(agentId);
    const backend = route?.target === 'agent' && entry.agent ? entry.agent : entry.dialogue;
    const answer = await backend.reply(`[语音] ${text}`, [], { fromVoice: true, needsSearch: route?.needsSearch, needsTask: route?.needsTask });
    return cleanForSpeech(answer);
  }

  async handle(message: IncomingMessage): Promise<void> {
    if (message.direction !== 'in') return;
    if (message.agent && !this.agents.has(message.agent)) {
      await this.reply('此 Agent 已停用，请刷新好友列表。', undefined, message.agent);
      return;
    }
    const type = message.type || 'text';
    const text = message.text.trim();
    let attachments: DialogueAttachment[] = [];
    if (type !== 'text' && message.attachments?.length) {
      try {
        for (const item of message.attachments) {
          const file = await this.link!.download(item.id);
          attachments.push({ buffer: file.buffer, name: item.name, mime: item.mime || file.mime });
        }
      } catch (error) {
        await this.reply(`附件下载失败：${(error as Error).message.slice(0, 100)}`);
        return;
      }
    }
    let finalText = text;
    if (type === 'audio' && attachments.length && this.transcriber) {
      try {
        finalText = await this.transcriber.transcribe(attachments[0].buffer, attachments[0].mime);
        attachments = [];
      } catch (error) {
        await this.reply(`语音转写失败：${(error as Error).message.slice(0, 100)}`);
        return;
      }
    }
    if (!finalText && !attachments.length) return;
    const turn = {
      kind: (type === 'audio' ? 'voice' : type) as TurnKind,
      text: finalText || DEFAULT_MEDIA_TEXT[type] || '',
      fromVoice: type === 'audio',
      attachments: message.attachments || []
    };
    const route = this.router ? await this.router.route(turn) : null;
    const entry = this.agents.get(message.agent);
    try {
      const usedAgent = route?.target === 'agent' && entry.agent ? entry.agent : null;
      const backend = usedAgent || entry.dialogue;
      const source = this.sourceFor(backend.name, usedAgent, route?.reason);
      const answer = await backend.reply(
        usedAgent && turn.fromVoice ? `[语音] ${turn.text}` : turn.text,
        attachments,
        { fromVoice: turn.fromVoice, needsSearch: route?.needsSearch, needsTask: route?.needsTask }
      );
      if (route?.reply === 'voice') await this.replyWithVoice(answer, source, entry.id);
      else await this.reply(answer, source, entry.id);
    } catch (error) {
      await this.reply(`我这边暂时没接上：${(error as Error).message.slice(0, 120)}`, undefined, entry.id);
    }
  }

  /** 按实际使用的后端标注来源；路由降级回 LLM 时不冒充桌面 Agent。 */
  private sourceFor(backend: string, usedAgent: DialogueBackend | null, reason?: string): ReplySource {
    const target = usedAgent || backend === 'dsh' || backend === 'cmb' ? 'agent' : 'direct';
    return { target, backend, ...(reason ? { reason } : {}) };
  }

  private async reply(text: string, source?: ReplySource, agent?: string): Promise<void> {
    if (!this.link) throw new Error('agent-link is not attached');
    await this.link.send(text.slice(0, 4000), [], source, agent);
  }

  private async replyWithVoice(text: string, source?: ReplySource, agent?: string): Promise<void> {
    if (!this.link) throw new Error('agent-link is not attached');
    if (!this.transcriber) {
      await this.reply(text, source, agent);
      return;
    }
    try {
      const audio = await this.transcriber.synthesize(cleanForSpeech(text));
      const attachment = await this.link.upload(audio, 'reply.wav', 'audio/wav');
      // Keep the readable answer in chat; only the spoken copy is normalized.
      await this.link.send(text.slice(0, 4000), [attachment.id], source, agent);
    } catch {
      await this.reply(text, source, agent);
    }
  }
}
