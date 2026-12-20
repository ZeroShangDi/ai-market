import type { AgentLinkClient, IncomingMessage, ReplySource } from './agent-link.js';
import type { DialogueAttachment } from './dialogue.js';
import type { AgentRegistry } from './agents.js';
import type { VoiceTranscriber } from './voice.js';
import type { ConversationMode, TurnRouter, TurnKind } from './routing/index.js';
import { loadConversationPlugin } from './conversation-plugin.js';
import { cleanForSpeech } from './skills.js';
import { AgentControlError } from './agent-control.js';

import { collectOutputs } from './outputs.js';
import { prepareMedia } from './media.js';

interface ActivityLease {
  count: number;
  timer?: ReturnType<typeof setInterval>;
  updates: Promise<void>;
}

/** Chat envelope adapter. Media is downloaded and forwarded to the dialogue backend. */
export class ChatService {
  private link: AgentLinkClient | null = null;
  private readonly lifetime = new AbortController();
  private readonly turns = new Map<string, { agent: string; signal: AbortSignal }>();
  async stopTurn(agent: string, id: string) {
    const turn = this.turns.get(id);
    if (!turn || turn.agent !== agent || !this.agents.has(agent)) return false;
    return await this.agents.get(agent).agent?.stopTurn?.(turn.signal) || false;
  }
  private readonly activity = new Map<string, ActivityLease>();

  constructor(
    private readonly agents: AgentRegistry,
    private readonly transcriber: VoiceTranscriber | null = null,
    private readonly router: TurnRouter | null = null,
    private readonly mode: ConversationMode = 'auto'
  ) {}

  attach(link: AgentLinkClient): void {
    this.link = link;
  }

  stop(): void { this.lifetime.abort(); }

  async routeText(text: string) {
    const turn = { kind: 'text' as TurnKind, text, fromVoice: false, attachments: [] };
    const entry = this.agents.get();
    return this.router ? this.router.route(turn, this.mode, entry.dialogue.name !== 'unconfigured') : null;
  }

  async voiceTurn(text: string, agentId?: string, onText?: (text: string) => Promise<void>, signal?: AbortSignal): Promise<string> {
    const turn = { kind: 'voice' as TurnKind, text, fromVoice: true, attachments: [] };
    const entry = this.agents.get(agentId);
    const route = this.router ? await this.router.route(turn, this.mode, entry.dialogue.name !== 'unconfigured') : null;
    let pending = '', spoken = 0;
    const emit = async (value: string) => {
      const clean = cleanForSpeech(value).slice(0, Math.max(0, 1200 - spoken));
      if (clean) { spoken += clean.length; await onText?.(clean); }
    };
    const receive = onText ? async (chunk: string) => {
      pending += chunk;
      // Keep incomplete Markdown constructs together before applying the speech guard.
      if ((pending.match(/```/g)?.length || 0) % 2 || /\[[^\]]*$|\]\([^)]*$/.test(pending)) return;
      const stop = Math.max(pending.lastIndexOf('。'), pending.lastIndexOf('！'), pending.lastIndexOf('？'), pending.lastIndexOf('\n'));
      if (stop >= 0) { const sentence = pending.slice(0, stop + 1); pending = pending.slice(stop + 1); await emit(sentence); }
    } : undefined;
    const result = await loadConversationPlugin().run({
      turn: { text, fromVoice: true, attachments: [] }, route, mode: this.mode, direct: entry.dialogue, agent: entry.agent,
      onPrompt: this.link ? ((prompt, cancel) => this.link!.requestPrompt(entry.id, prompt, cancel)) : undefined,
      onText: receive, signal
    });
    if (pending) await emit(pending);
    return cleanForSpeech(result.text);
  }

  async handle(message: IncomingMessage): Promise<void> {
    if (message.direction !== 'in') return;
    this.turns.set(message.id, { agent: message.agent || '', signal: AbortSignal.any([this.lifetime.signal]) });
    const key = message.agent || '';
    let current: ActivityLease | undefined;
    const publish = (lease: ActivityLease, state: 'thinking' | 'idle') => {
      lease.updates = lease.updates.then(async () => {
        try { await this.link?.setActivity?.(message.agent, state); } catch { /* Diagnostics cannot block the conversation. */ }
      });
      return lease.updates;
    };
    try {
      await this.handleTurn(message, async () => {
        if (current) return;
        current = this.activity.get(key) || { count: 0, updates: Promise.resolve() };
        this.activity.set(key, current);
        current.count++;
        if (current.count === 1) {
          const lease = current;
          lease.timer = setInterval(() => { void publish(lease, 'thinking'); }, 30000);
          await publish(lease, 'thinking');
        }
      });
    }
    finally {
      this.turns.delete(message.id);
      if (current && --current.count === 0) {
        clearInterval(current.timer);
        await publish(current, 'idle');
        if (current.count === 0 && this.activity.get(key) === current) this.activity.delete(key);
      }
    }
  }

  private async handleTurn(message: IncomingMessage, startActivity: () => Promise<void>): Promise<void> {
    if (message.direction !== 'in') return;
    if (message.agent && !this.agents.has(message.agent)) {
      await this.reply('此 Agent 已停用，请刷新好友列表。', undefined, message.agent);
      return;
    }
    const type = message.type || 'text';
    const text = message.text.trim();
    let attachments: DialogueAttachment[] = [];
    if (message.attachments?.length) {
      try {
        for (const item of message.attachments) {
          const file = await this.link!.download(item.id);
          attachments.push({ buffer: file.buffer, name: item.name, mime: item.mime || file.mime });
        }
      } catch (error) {
        await this.reply(`附件下载失败：${(error as Error).message.slice(0, 100)}`, undefined, message.agent);
        return;
      }
    }
    let media;
    try { media = await prepareMedia(type, text, attachments, this.transcriber); }
    catch (error) {
      await this.reply((error as Error).message, undefined, message.agent);
      return;
    }
    attachments = media.attachments;
    if (!media.text && !attachments.length) return;
    const turn = {
      kind: (type === 'audio' ? 'voice' : type) as TurnKind,
      text: media.text,
      fromVoice: type === 'audio',
      attachments: attachments.length ? message.attachments || [] : []
    };
    const entry = this.agents.get(message.agent);
    let markedRead = false;
    const onAccepted = async () => {
      if (!markedRead && this.link) {
        try { await this.link.markRead([message.id]); markedRead = true; }
        catch { /* Receipt delivery failure never changes backend execution or replays input. */ }
      }
      await startActivity();
    };
    try {
      const route = this.router ? await this.router.route(turn, this.mode, entry.dialogue.name !== 'unconfigured') : null;
      const started = Date.now();
      const result = await loadConversationPlugin().run({
        turn: { text: turn.text, fromVoice: turn.fromVoice, attachments }, route, mode: this.mode,
        direct: entry.dialogue, agent: entry.agent, onAccepted, signal: this.turns.get(message.id)!.signal,
        onPrompt: this.link ? ((prompt, cancel) => this.link!.requestPrompt(entry.id, prompt, cancel)) : undefined,
        notify: (text) => this.reply(text, { target: 'agent', backend: 'router', reason: 'acknowledgement' }, entry.id)
      });
      const source: ReplySource = { target: result.target, backend: result.backend, ...(route?.reason ? { reason: route.reason } : {}) };
      if (route?.reply === 'voice') await this.replyWithVoice(result.text, source, entry.id);
      else await this.reply(result.text, source, entry.id);
      if (result.target === 'agent' && route?.target !== 'read') {
        for (const output of collectOutputs(entry.workspace, result.text, started)) {
          try {
            const attachment = await this.link!.upload(output.buffer, output.name, output.mime);
            await this.link!.send('', [attachment.id], source, entry.id);
          } catch {
            await this.reply('有附件未能送达，请在原会话查看。', source, entry.id);
          }
        }
      }
    } catch (error) {
      this.lifetime.signal.throwIfAborted();
      const detail = (error as Error).message.slice(0, 120);
      await this.reply(error instanceof AgentControlError && error.code === 'NEEDS_USER_INPUT' ? detail : `我这边暂时没接上：${detail}`, undefined, entry.id);
    }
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
