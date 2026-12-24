import { randomUUID } from 'node:crypto';
import type { AgentLinkClient, IncomingMessage, ReplySource } from './agent-link.js';
import type { DialogueAttachment, CallHistory } from './dialogue.js';
import type { AgentRegistry } from './agents.js';
import type { VoiceTranscriber } from './voice.js';
import type { ConversationMode, TurnRouter, TurnKind } from './routing/index.js';
import { loadConversationPlugin } from './conversation-plugin.js';
import { cleanForSpeech } from './skills.js';
import { AgentControlError } from './agent-control.js';

import { collectOutputs } from './outputs.js';
import { runMessage } from './routing/index.js';
import { prepareMedia } from './media.js';

interface ActivityLease {
  count: number;
  timer?: ReturnType<typeof setInterval>;
  updates: Promise<void>;
}

/** Chat envelope adapter. Media is downloaded and forwarded to the dialogue backend. */
export class ChatService {
  // One paired user's automatic conversations. Keep only bounded, completed exchanges in memory.
  private readonly recent: Array<CallHistory[number] & { at: number; id?: string; voice: boolean }> = [];

  private async transcript(current?: IncomingMessage) {
    if (this.mode !== 'auto') return { history: [] };
    const cutoff = Date.now() - 86400000;
    let stored: IncomingMessage[] | undefined;
    try { stored = await this.link?.chatRecords?.(); } catch { /* 离线时仅使用本次运行的上下文。 */ }
    const prior = stored?.filter(m => m.text && (!current || (m.id !== current.id && m.seq < current.seq)));
    const records = prior?.map(m => ({
        text: m.text, at: m.at, window: m.agent, role: m.direction === 'in' ? 'user' as const : 'assistant' as const,
        content: JSON.stringify({ at: m.at, window: m.agent, mentions: m.mentions,
          sender: m.direction === 'in' ? '用户' : m.source?.memberId || (m.source?.target === 'agent' ? m.agent : '总控'),
          reason: m.source?.reason, task: m.source?.taskId, status: m.source?.taskStatus, text: m.text })
      }));
    const rows = [...(records || []), ...this.recent.filter(m => !records || m.voice)]
      .filter(m => m.at >= cutoff).sort((a,b) => a.at - b.at);
    const history: CallHistory = [];
    let remaining = 64000;
    for (const row of rows.reverse()) {
      const content = row.content;
      if (content.length > remaining) break;
      history.unshift({ role: row.role, content });
      remaining -= content.length;
    }
    return { history, chatRecords: prior, searchChat: records && ((keyword: string, window?: string) =>
      loadConversationPlugin().searchHistory(records, keyword, window)) };
  }
  private readonly interactions = new Map<string, { agentId: string; origin: string }>();
  private readonly ledgers = new WeakMap<import('./agents.js').AgentEntry, Map<string, Map<string, unknown>>>();
  private taskIndex() {
    const index = [];
    for (const { id } of this.agents.list()) {
      for (const [origin, tasks] of this.ledgers.get(this.agents.get(id)) || []) {
        for (const [key, value] of tasks) {
          const task = value as { title: string; status: string };
          index.push({ id: key, agentId: id, origin, title: task.title, status: task.status });
        }
      }
    }
    return index;
  }
  private context(entry: import('./agents.js').AgentEntry, origin = entry.id, taskId: string = randomUUID()) {
    let windows = this.ledgers.get(entry);
    if (!windows) this.ledgers.set(entry, windows = new Map());
    let tasks = windows.get(origin);
    if (!tasks) windows.set(origin, tasks = new Map());
    return {
      tasks, taskId, origin, boundId: entry.id, interactions: this.interactions,
      binding: { name: entry.name, provider: entry.controllerProvider || entry.agent?.name || '',
        workspace: entry.workspace, execute: !!entry.agent, read: !!entry.agent?.read },
      history: [] as CallHistory
    };
  }
  private remember(entry: import('./agents.js').AgentEntry, text: string, answer: string, id?: string) {
    if (this.mode !== 'auto' || !entry.dialogue.request || this.lifetime.signal.aborted) return;
    const meta = { at: Date.now(), voice: !id };
    if (!id || !this.recent.some(row => row.id === id))
      this.recent.push({ ...meta, id, role: 'user', content: loadConversationPlugin().excerpt(text, 4000) });
    this.recent.push({ ...meta, role: 'assistant', content: loadConversationPlugin().excerpt(answer, 4000) });
    this.recent.splice(0, Math.max(0, this.recent.length - 500));
  }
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

  private checkTarget(entry: import('./agents.js').AgentEntry) {
    if (this.agents.get(entry.id) !== entry || (entry.state && entry.state !== 'ready')) {
      throw new Error('当前 Agent 已变更或不可用，请刷新后重试');
    }
  }

  async voiceTurn(text: string, agentId?: string, onText?: (text: string) => Promise<void>, signal?: AbortSignal, callId?: string, history: CallHistory = []): Promise<string> {
    const entry = this.agents.get(agentId);
    const shared = { ...this.context(entry), ...await this.transcript() };
    const turn = { kind: 'voice' as TurnKind, text, fromVoice: true, attachments: [], ...shared,
      history: callId && history.length
        ? [...shared.history.filter(row => !history.some(item => item.role === row.role &&
            (item.content === row.content || row.content.endsWith('] ' + item.content)))), ...history]
        : shared.history };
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
    const route = await loadConversationPlugin().plan(turn, entry.dialogue, this.mode, signal, receive)
      ?? (this.router ? await this.router.route(turn, this.mode, entry.dialogue.name !== 'unconfigured') : null);
    signal?.throwIfAborted();
    if (route?.report) this.checkTarget(entry);
    if (route?.target === 'agent' && this.link && entry.agent && typeof callId === 'string' && callId) {
      const plugin = loadConversationPlugin();
      const speak = async (value: string, noticeId = randomUUID()) => {
        try { await this.transcriber?.speak?.(callId, cleanForSpeech(value), noticeId); }
        catch { /* The paired conversation remains available after hangup. */ }
      };
      const link = this.link;
      let acknowledged = false;
      let acknowledge!: (value: string) => void;
      const receipt = new Promise<string>(resolve => { acknowledge = resolve; });
      const work = plugin.run({
        liveCall: true,
        turn, route, mode: this.mode, direct: entry.dialogue, agent: entry.agent,
        signal: this.lifetime.signal,
        notify: async value => {
          acknowledged = true;
          acknowledge(cleanForSpeech(value));
        },
        onPrompt: (prompt, cancel) => {
          const id = randomUUID();
          void speak(plugin.promptSpeech(prompt), id);
          return link.requestPrompt(entry.id, prompt, cancel).finally(() => {
            void this.transcriber?.withdraw?.(callId, id).catch(() => {});
          });
        }
      });
      const deliver = async (value: string, status: ReplySource['taskStatus']) => {
        await Promise.all([acknowledged && speak(value), this.reply(value, {
          target: 'agent', backend: entry.agent!.name, reason: route.reason,
          taskId: turn.taskId, taskStatus: status
        }, entry.id)]);
      };
      void work.then(result => { this.remember(entry, text, result.text); return deliver(result.text, result.waiting ? 'waiting' : 'completed'); }, error => {
        const detail = error instanceof AgentControlError ? error.message.slice(0, 160) : '请查看桌面会话。';
        const value = '这次任务没能正常返回结果。' + detail;
        acknowledge(value);
        return deliver(value, error?.code === 'OUTCOME_UNKNOWN' ? 'interrupted' : 'failed');
      }).catch(() => console.warn('task_delivery_failed'));
      return receipt;
    }
    const result = await loadConversationPlugin().run({
      turn, route, mode: this.mode, direct: entry.dialogue, agent: entry.agent,
      onPrompt: this.link ? ((prompt, cancel) => this.link!.requestPrompt(entry.id, prompt, cancel)) : undefined,
      onText: receive, signal
    });
    if (pending) await emit(pending);
    this.remember(entry, text, result.text);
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
    const group = message.agent === '@workgroup';
    const broadcast = group && message.mentions?.length === 1 && message.mentions[0] === '@all';
    const coordinator = group && Array.isArray(message.mentions) &&
      (!message.mentions.length || (message.mentions.length === 1 && message.mentions[0] === '@coordinator'));
    let selected = message.agent;
    if (broadcast && (!message.recipients?.length || this.mode === 'llm')) {
      await this.reply(this.mode === 'llm' ? '仅 LLM 模式不能向全体成员派发任务。' : '当前没有可用的工作群成员。', undefined, message.agent);
      return;
    }
    if (group && !broadcast) {
      const members = this.agents.list().filter(row => row.state === 'ready');
      if (coordinator) {
        selected = this.agents.list().find(row => this.agents.get(row.id).dialogue.request)?.id;
        if (!selected || this.mode === 'agent') {
          const reason = !selected ? '未配置可用的总控模型' : '仅 Agent 模式需要直接 @ 成员';
          await this.reply(reason + '，请配置模型并切换到自动模式。', undefined, message.agent);
          return;
        }
      } else {
        const choice = loadConversationPlugin().resolveGroupMention(message.mentions, members);
        if ('error' in choice) {
          await this.reply('请重新选择一位在线成员。', undefined, message.agent);
          return;
        }
        selected = choice.agentId;
      }
    }
    if (!broadcast && selected && !this.agents.has(selected)) {
      await this.reply('此 Agent 已停用，请刷新好友列表。', undefined, message.agent);
      return;
    }
    const recipients = broadcast ? [...new Set(message.recipients)] : [selected];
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
    const transcript = broadcast ? {} : await this.transcript(message);
    let markedRead = false;
    const onAccepted = async () => {
      if (!markedRead && this.link) {
        markedRead = true;
        try { await this.link.markRead([message.id]); }
        catch { /* Receipt delivery failure never changes backend execution or replays input. */ }
      }
      await startActivity();
    };
    const deliver = async (id?: string) => {
      const taskId = broadcast ? message.id + ':' + id : message.id;
      if (broadcast && (!id || !this.agents.list().some(row => row.id === id && row.state === 'ready'))) {
        await this.reply('该成员已离线，未派发。', { memberId: id, target: 'agent', taskId, taskStatus: 'failed' }, message.agent);
        return;
      }
      let entry = this.agents.get(id);
      const origin = group ? '@workgroup' : entry.id;
      const member: { memberId?: string } = group && !coordinator ? { memberId: entry.id } : {};
      const candidates = new Map((coordinator ? this.agents.list() : []).map(item => [item.id, this.agents.get(item.id)]));
      const index = coordinator ? this.taskIndex() : undefined;
      const turn = {
        ...this.context(entry, origin, taskId), ...transcript,
        coordinator, broadcast, index,
        directory: coordinator ? [...candidates.values()].map(item => ({
          id: item.id, name: item.name, ready: !item.state || item.state === 'ready',
          execute: !!item.agent, read: !!item.agent?.read
        })) : undefined,
        kind: (type === 'audio' ? 'voice' : type) as TurnKind,
        text: media.text,
        fromVoice: type === 'audio',
        attachments: attachments.length ? message.attachments || [] : []
      };
      let handedOff = false;
      try {
        const { result, route, started } = await runMessage(this.router, {
          turn: { ...turn, attachments }, checkTarget: () => this.checkTarget(entry), mode: this.mode,
          selectAgent: (agentId, key) => {
            const target = candidates.get(agentId);
            if (!coordinator || !target?.agent) throw new Error('当前成员无法接收任务');
            this.checkTarget(target);
            entry = target;
            member.memberId = agentId;
            const scope = index?.find(item => item.agentId === agentId && item.id === key)?.origin || origin;
            turn.tasks = this.context(target, scope, taskId).tasks;
            return { agent: target.agent, tasks: turn.tasks };
          },
          direct: entry.dialogue, agent: coordinator ? null : entry.agent, onAccepted, signal: this.turns.get(message.id)!.signal,
          onPrompt: this.link ? ((prompt, cancel) => this.link!.requestPrompt(origin, group ? { ...prompt, title: entry.name + ' · ' + prompt.title } : prompt, cancel)) : undefined,
          notify: (text) => {
            handedOff = true;
            return this.reply(text, { ...member, target: 'agent', backend: 'router', reason: 'acknowledgement',
              taskId, taskStatus: 'processing' }, origin);
          }
        });
        this.remember(entry, turn.text, result.text, message.id);
        const source: ReplySource = { ...(result.target === 'agent' ? member : {}), target: result.target, backend: result.backend, ...(route?.reason ? { reason: route.reason } : {}) };
        if ((broadcast && result.target === 'agent') || handedOff || route?.reason === 'fc-call') Object.assign(source, { taskId, taskStatus: result.waiting ? 'waiting' : 'completed' });
        if (route?.reply === 'voice') await this.replyWithVoice(result.text, source, origin);
        else await this.reply(result.text, source, origin);
        if (result.target === 'agent' && route?.target !== 'read') {
          for (const output of collectOutputs(entry.workspace, result.text, started)) {
            try {
              const attachment = await this.link!.upload(output.buffer, output.name, output.mime);
              await this.link!.send('', [attachment.id], source, origin);
            } catch {
              await this.reply('有附件未能送达，请在原会话查看。', source, origin);
            }
          }
        }
      } catch (error) {
        this.lifetime.signal.throwIfAborted();
        const detail = (error as Error).message.slice(0, 120);
        const tracked = turn.tasks.has(taskId);
        if (!tracked && /工具参数|本轮未派发/.test(detail)) {
          const notice = '本轮委派参数校验未通过，没有发送给 Agent。';
          this.remember(entry, turn.text, notice, message.id);
          await this.reply(notice, broadcast ? { ...member, target: 'agent', taskId, taskStatus: 'failed' } : undefined, origin);
          return;
        }
        await this.reply(error instanceof AgentControlError && error.code === 'NEEDS_USER_INPUT' ? detail : `我这边暂时没接上：${detail}`,
          broadcast || (member.memberId && coordinator) || handedOff || tracked ? { ...member, target: 'agent', taskId, taskStatus: error instanceof AgentControlError && error.code === 'OUTCOME_UNKNOWN' ? 'interrupted' : 'failed' } : undefined, origin);
      }
    };
    if (!broadcast) return deliver(selected);
    const outcomes = await Promise.allSettled(recipients.map(deliver));
    const failed = outcomes.find(row => row.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async reply(text: string, source?: ReplySource, agent?: string): Promise<void> {
    if (!this.link) throw new Error('agent-link is not attached');
    await this.link.send(loadConversationPlugin().excerpt(text, 4000), [], source, agent);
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
      await this.link.send(loadConversationPlugin().excerpt(text, 4000), [attachment.id], source, agent);
    } catch {
      await this.reply(text, source, agent);
    }
  }
}
