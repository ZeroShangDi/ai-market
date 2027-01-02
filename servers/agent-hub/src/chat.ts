import { EventEmitter } from 'node:events';
import copyText from './resources/chat.json';
import { ModelRequestError } from './llm.js';
import { ContextSession } from './context-session.js';
import { randomUUID } from 'node:crypto';
import type { AgentLinkClient, IncomingMessage, ReplySource } from './agent-link.js';
import type { DialogueAttachment, CallHistory } from './dialogue.js';
import type { AgentEntry, AgentRegistry } from './agents.js';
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
type StatusSnapshot = {tasks?: Array<{title:string; status:string}>; status?:string; archived?:boolean};

export class ChatService {
  readonly status = new EventEmitter<{ unavailable: [event: {
    kind: string; origin?: string; source?: ReplySource; status?: number; agentAvailable?: boolean;
    snapshot?: StatusSnapshot;
  }] }>();
  // One paired user's automatic conversations. Keep only bounded, completed exchanges in memory.
  private readonly recent: Array<CallHistory[number] & { at: number; id?: string }> = [];

  private async transcript(current?: IncomingMessage, callId?: string, searchCallId = callId, origin?: string) {
    if (this.mode !== 'auto') return { history: [] };
    const cutoff = Date.now() - 86400000;
    let stored: IncomingMessage[] | undefined;
    try { stored = await this.link?.chatRecords?.(cutoff); } catch { /* 离线时仅使用本次运行的上下文。 */ }
    const select = (rows: IncomingMessage[]) => rows.filter(m =>
      !['delegation','member-question','coordinator-answer'].includes(m.source?.reason || '') && (m.text || m.media?.length) && (!callId || m.callId !== callId) &&
      (!current || (m.id !== current.id && m.seq < current.seq)));
    const prior = stored && select(stored);
    const describe = (m: IncomingMessage) => ({
        id:m.id, text: m.text, at: m.at, window: m.agent, role: m.direction === 'in' ? 'user' as const : 'assistant' as const,
        content: JSON.stringify({ at: m.at, window: m.agent, media: m.media, mentions: m.mentions,
          sender: m.direction === 'in' ? 'user' : m.source?.memberId || (m.source?.target === 'agent' ? m.agent : 'coordinator'),
          reason: m.source?.reason, task: m.source?.taskId, status: m.source?.taskStatus, text: m.text })
      });
    const records = prior?.map(describe);
    const history: CallHistory = [];
    if (searchCallId) {
      // A call's request view is independent of the shared chat segment.
      const events = (stored ?? []).filter(m => m.callId === searchCallId && m.agent === origin && m.text && m.at >= cutoff);
      const first = events.findIndex(m => m.direction === 'in');
      if (first >= 0) {
        const opening = events[first].text.slice(0,4000);
        let remaining = 64000 - opening.length;
        for (let i = events.length - 1; i > first; i--) {
          const content = events[i].text.slice(0,4000);
          remaining -= content.length;
          if (remaining < 0) break;
          history.unshift({role:events[i].direction === 'in' ? 'user' : 'assistant', content});
        }
        history.unshift({role:'user',content:opening});
      }
    } else history.push(...this.session.select(records ?? this.recent));
    return { history, chatRecords: prior, searchChat: records && (async (keyword: string, window?: string) => {
      const archive = select(await this.link!.chatRecords(0,{
        ...loadConversationPlugin().historyLimits, keyword, window,
        before:current?.seq, excludeCall:searchCallId
      }));
      return loadConversationPlugin().searchHistory(archive.map(describe), keyword, window);
    }) };
  }
  private readonly interactions = new Map<string, { agentId: string; origin: string }>();
  private readonly ledgers = new WeakMap<AgentEntry, Map<string, Map<string, unknown>>>();
  private taskIndex() {
    const index = [];
    for (const { id } of this.agents.list()) {
      for (const [origin, tasks] of this.ledgers.get(this.agents.get(id)) || []) {
        for (const [key, value] of tasks) {
          const task = value as { root?:string; groupId?:string; assignment?:string; title: string; status: string; finished?: boolean; result?: string };
          index.push({ id: key, agentId: id, origin, root:task.root, groupId:task.groupId, assignment:task.assignment, title: task.title, status: task.status, finished: task.finished, result: task.result });
        }
      }
    }
    return index;
  }
  private environment(entry: AgentEntry) {
    return {
      id: entry.id, name: entry.name, provider: entry.controllerProvider || entry.agent?.name || '',
      workspace: entry.workspace, ready: !entry.state || entry.state === 'ready',
      execute: !!entry.agent, read: !!entry.agent?.read, stop: !!entry.agent?.stopTurn, taskSessions: !!entry.agent?.taskSessions
    };
  }
  private context(entry: AgentEntry, origin = entry.id, taskId: string = randomUUID()) {
    let windows = this.ledgers.get(entry);
    if (!windows) this.ledgers.set(entry, windows = new Map());
    let tasks = windows.get(origin);
    if (!tasks) windows.set(origin, tasks = new Map());
    return {
      tasks, taskId, origin, boundId: entry.id, interactions: this.interactions,
      trace: async (reason:string, text:string, memberId:string, key:string, taskTitle?:string) => {
        // Keep process records out of the task-state merge and preserve long originals.
        while (text.length) {
          let end = Math.min(text.length,4000);
          if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end-1])) end--;
          await this.reply(text.slice(0,end),{reason,memberId,taskId:key,taskTitle,target:'agent'},origin);
          text = text.slice(end);
        }
      },
      binding: this.environment(entry),
      history: [] as CallHistory
    };
  }
  private remember(entry: AgentEntry, text: string, answer: string, id?: string) {
    if (this.mode !== 'auto' || !entry.dialogue.request || this.lifetime.signal.aborted) return;
    if (!id) {
      this.session.rememberVoice([
        { role: 'user', content: loadConversationPlugin().excerpt(text, 4000) },
        { role: 'assistant', content: loadConversationPlugin().excerpt(answer, 4000) }
      ]);
      return;
    }
    const meta = { at: Date.now() };
    if (!this.recent.some(row => row.id === id))
      this.recent.push({ ...meta, id, role: 'user', content: loadConversationPlugin().excerpt(text, 4000) });
    this.recent.push({ ...meta, role: 'assistant', content: loadConversationPlugin().excerpt(answer, 4000) });
    this.recent.splice(0, Math.max(0, this.recent.length - 500));
  }
  private link: AgentLinkClient | null = null;
  private readonly lifetime = new AbortController();
  private readonly turns = new Map<string, { agent: string; signal: AbortSignal }>();
  private readonly active = new Map<string, { stop?: Promise<boolean>; origin: string; entry: import('./agents.js').AgentEntry; signal: AbortSignal }>();
  async stopTurn(agent: string, id: string, memberId?: string) {
    const task = this.active.get(id);
    if (!task || task.origin !== agent || !this.agents.has(task.entry.id) ||
        this.agents.get(task.entry.id) !== task.entry) return false;
    if ((agent === '@workgroup' && !memberId) || (memberId && task.entry.id !== memberId)) return false;
    if (task.signal.aborted || !task.entry.agent?.stopTurn) return false;
    // Concurrent desktop and phone commands share one native operation, even if its outcome is unknown.
    return task.stop ??= task.entry.agent.stopTurn(task.signal);
  }
  private readonly activity = new Map<string, ActivityLease>();

  constructor(
    private readonly agents: AgentRegistry,
    private readonly transcriber: VoiceTranscriber | null = null,
    private readonly router: TurnRouter | null = null,
    private readonly mode: ConversationMode = 'auto',
    private readonly session = new ContextSession()
  ) {}

  attach(link: AgentLinkClient): void {
    this.link = link;
  }

  stop(): void { this.lifetime.abort(); }

  async describeEvent(kind: string, agent?: string, voice = false, facts: Record<string, unknown> = {}) {
    if (agent && !['@coordinator','@workgroup'].includes(agent) && !this.agents.has(agent)) throw new Error('UNKNOWN_EVENT_BINDING');
    const id = agent && this.agents.has(agent) ? agent :
      this.agents.list().find(item => item.state === 'ready' && (this.agents.get(item.id).dialogue.request || this.agents.get(item.id).dialogue.summarize))?.id;
    if (!id || this.mode === 'agent' || this.agents.get(id).dialogue.name==='unconfigured') throw new Error('NO_EVENT_MODEL');
    return loadConversationPlugin().describeEvent(this.agents.get(id).dialogue, {kind,...facts}, voice, this.lifetime.signal);
  }

  private async reportEvent(kind: string, origin?: string, source?: ReplySource, facts: Record<string, unknown> = {}) {
    let text: string;
    try { text = await this.describeEvent(kind, origin, false, facts); }
    catch {
      this.status.emit('unavailable', {kind, origin, source, agentAvailable:typeof facts.agentAvailable === 'boolean' ? facts.agentAvailable : undefined});
      console.warn('event_response_unavailable', kind);
      return;
    }
    await this.reply(text, source, origin);
  }

  async routeText(text: string) {
    const turn = { kind: 'text' as TurnKind, text, fromVoice: false, attachments: [] };
    const entry = this.agents.get();
    return this.router ? this.router.route(turn, this.mode, entry.dialogue.name !== 'unconfigured') : null;
  }

  private checkTarget(entry: AgentEntry) {
    if (this.agents.get(entry.id) !== entry || (entry.state && entry.state !== 'ready')) {
      throw new Error(copyText.changed);
    }
  }

  private stepDispatcher(candidates: Map<string, AgentEntry>, model: AgentEntry, origin: string,
    parentId: string, text: string, attachments: DialogueAttachment[], fromVoice: boolean,
    lifetime: AbortSignal, onAccepted?: () => Promise<void>) {
    const attempts = new Map<string, number>();
    return async (agentId: string, prompt: string, inputs: Array<{agentId: string; text: string}>,
      session: { groupId?: string; sessionMode: 'new' | 'continue'; parentTask?: string; title?: string; criteria?: string }) => {
      lifetime.throwIfAborted();
      const target = candidates.get(agentId);
      if (!target?.agent) throw new Error(copyText.unavailable);
      this.checkTarget(target);
      const plugin = loadConversationPlugin();
      const attempt = (attempts.get(agentId) || 0) + 1;
      attempts.set(agentId, attempt);
      const taskId = parentId + ':' + agentId + (attempt > 1 ? ':' + attempt : '');
      const child = this.context(target, origin, taskId);
      const started = Date.now();
      let evidence = '';
      const source = { memberId:agentId, taskId, target:'agent' as const, backend:target.agent.name };
      const context = inputs.map(item => ({ agentId:item.agentId,
        text:plugin.excerpt(item.text, Math.floor(12000 / inputs.length)) }));
      const signal = AbortSignal.any([lifetime]);
      try {
        const result = await plugin.run({
          turn: { ...child, text: prompt, fromVoice, attachments, availableFiles: raw=>collectOutputs(target.workspace,raw,started).map(file=>file.name), collectOutputs: raw => { evidence = raw; } },
          route: { ...session, groupId:session.groupId || parentId, target:'agent', reply:'text', reason:'fc-call', needsSearch:false, needsTask:true,
            delegation: { prompt, context: context.length ? JSON.stringify({inputs:context}) : undefined } },
          direct:model.dialogue, agent:target.agent, mode:this.mode, signal, onAccepted,
          onDispatched: () => {
            this.active.set(taskId, {origin, entry:target, signal});
            this.link?.recordDispatch?.(parentId, {taskId,memberId:agentId});
            this.link?.releaseSlot?.(parentId);
            return () => this.stopTurn(origin, taskId, target.id);
          },
          notify: (value,reason='acknowledgement') => this.reply(value,{...source,reason,taskStatus:'processing'},origin),
          onPrompt: this.link ? (request,cancel) => this.link!.requestPrompt(origin,
            {...request,title:target.name+' · '+request.title},cancel) : undefined
        });
        const receipt: ReplySource = { ...source, reason: 'plan-step',
          taskStatus: result.uncertain ? 'interrupted' : result.failed ? 'failed' : result.waiting ? 'waiting' : 'completed' };
        if (this.link) await this.reply(result.text, receipt, origin);
        const deliveredFiles = await this.deliverOutputs(target, evidence, started, receipt, origin);
        // Downstream verification and review require the original deliverable.
        return { ...result, taskId, deliveredFiles, text: evidence || result.text };
      } catch (error) {
        if (this.link) await this.reportEvent('step_unverified', origin, {...source,reason:'plan-step',taskStatus:'failed'}, {member:target.name});
        throw error;
      } finally { this.active.delete(taskId); }
    };
  }

  async voiceTurn(text: string, agentId?: string, onText?: (text: string) => Promise<void>, signal?: AbortSignal, callId?: string, history: CallHistory = []): Promise<string> {
    const coordinator = agentId === '@coordinator';
    const candidates = new Map(this.agents.list().map(item=>[item.id,this.agents.get(item.id)]));
    const model = coordinator ? [...candidates.values()].find(item=>item.dialogue.request) : this.agents.get(agentId);
    if (!model || (coordinator && this.mode === 'agent')) throw new Error(copyText.modelRequired);
    let entry = model;
    const origin = coordinator ? '@coordinator' : entry.id;
    const shared = { ...this.context(entry,origin), ...await this.transcript(undefined, undefined, callId, origin), coordinator,
      directory: coordinator ? [...candidates.values()].map(item=>this.environment(item)) : undefined,
      index: coordinator ? this.taskIndex() : undefined,
      refreshIndex: coordinator ? () => this.taskIndex() : undefined };
    if (callId) await this.link?.recordSpeech?.(shared.taskId, origin, text, callId, 'in');
    const turn = { kind: 'voice' as TurnKind, liveCall:true, text, fromVoice: true, attachments: [], ...shared,
      dispatchStep: this.stepDispatcher(coordinator ? candidates : new Map([[entry.id,entry]]), model, origin, shared.taskId, text, [], true,
        this.lifetime.signal),
      // In auto mode the Hub owns the segment. A client replay has no timestamps
      // and could otherwise reintroduce expired turns or bypass the size limit.
      history: this.mode === 'auto' && entry.dialogue.request ? shared.history : callId ? history : [] };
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
    if (coordinator && route?.agentId) {
      const target = candidates.get(route.agentId);
      if (!target?.agent) throw new Error(copyText.unavailable);
      this.checkTarget(target);
      entry = target;
      const scope = shared.index?.find(task=>task.id===route.taskId && task.agentId===entry.id)?.origin || origin;
      turn.tasks = this.context(entry,scope,turn.taskId).tasks;
    } else if (coordinator && route?.target === 'agent' && route.reason !== 'fc-plan') throw new Error(copyText.noTarget);
    if (route?.report || (route && route.target !== 'direct' && !coordinator)) this.checkTarget(entry);
    if (route?.target === 'agent' && route.reason !== 'fc-stop' && this.link && (entry.agent || route.reason === 'fc-plan') && typeof callId === 'string' && callId) {
      const plugin = loadConversationPlugin();
      const speak = async (value: string, noticeId: string, contextText?: string) => {
        if (!this.transcriber?.speak) return console.warn('voice_notice_unavailable');
        try { await this.transcriber.speak(callId, cleanForSpeech(value), noticeId, contextText); }
        catch { console.warn('voice_notice_delivery_failed'); }
      };
      const link = this.link;
      let acknowledged = false;
      let acknowledge!: (value: string) => void;
      let rejectReceipt!: (reason: unknown) => void;
      const receipt = new Promise<string>((resolve,reject) => { acknowledge = resolve; rejectReceipt = reject; });
      const executionSignal = AbortSignal.any([this.lifetime.signal]);
      const record = async (suffix: string, value: string) => {
        try { await link.recordSpeech?.(turn.taskId + suffix, origin, value, callId, 'out'); }
        catch { console.warn('voice_record_failed'); }
      };
      const accept = async (value: string) => {
        if (acknowledged) return;
        acknowledged = true;
        await record(':receipt', value);
        acknowledge(cleanForSpeech(value));
      };
      link.beginVoiceTask?.(turn.taskId, origin);
      let accepting: Promise<void> | undefined;
      turn.dispatchStep = this.stepDispatcher(coordinator ? candidates : new Map([[entry.id,entry]]), model, origin, shared.taskId, text, [], true,
        this.lifetime.signal, () => accepting ??= (async () => {
          if (!acknowledged && this.mode !== 'agent') {
            try { await accept(await plugin.describeEvent(model.dialogue, {kind:'accepted',task:text.slice(0,800)}, true, executionSignal)); }
            catch { if (!acknowledged) { acknowledged = true; acknowledge(''); } }
          }
        })());
      const work = plugin.run({
        liveCall: true,
        turn, route, mode: this.mode, direct: model.dialogue, agent: entry.agent,
        signal: executionSignal,
        onNoticeUnavailable: () => {
          if (!acknowledged) { acknowledged = true; acknowledge(''); }
        },
        onDispatched: () => {
          if (!acknowledged && (this.mode==='agent' || model.dialogue.name==='unconfigured')) {
            acknowledged = true;
            acknowledge('');
          }
          link.recordDispatch?.(turn.taskId,{taskId:turn.taskId,memberId:entry.id});
          this.active.set(turn.taskId, {origin, entry, signal:executionSignal});
          return () => this.stopTurn(origin, turn.taskId, entry.id);
        },
        notify: async (value,reason) => {
          if (!acknowledged) await accept(value);
          else if (reason==='acknowledgement') await speak(value,turn.taskId+':accepted');
        },
        onPrompt: (prompt, cancel) => {
          const id = randomUUID();
          let active = true;
          if (this.mode !== 'agent') void plugin.describeEvent(model.dialogue, {kind:'pending',type:prompt.kind, question:prompt.kind === 'question' ? prompt.questions[0]?.question : undefined}, true, cancel)
            .then(value => active && !cancel?.aborted ? speak(value,id) : undefined).catch(()=>{});
          return link.requestPrompt(origin, prompt, cancel).finally(() => {
            active = false;
            void this.transcriber?.withdraw?.(callId, id).catch(() => {});
          });
        }
      });
      const deliver = async (value: string, status: ReplySource['taskStatus'], speech = value) => {
        // Older providers may only return a final result. Resolve the call once, without a phantom receipt.
        this.active.delete(turn.taskId);
        await record(':result', value);
        if (!acknowledged) {
          if (speech) acknowledge(cleanForSpeech(speech));
          else rejectReceipt(new Error('VOICE_SUMMARY_UNAVAILABLE'));
        }
        await Promise.all([acknowledged && speech && speak(speech, turn.taskId + ':result', value.slice(0,1500)), this.reply(value, {
          ...(route.reason === 'fc-plan' ? {target:'direct' as const,backend:model.dialogue.name}
            : {target:'agent' as const, memberId:entry.id, backend:entry.agent!.name}), reason: route.reason,
          taskId: turn.taskId, taskStatus: status
        }, origin)]);
      };
      void work.then(result => { return deliver(result.text, result.uncertain ? 'interrupted' : result.failed ? 'failed' : result.waiting ? 'waiting' : 'completed', result.speech); }, async error => {
        if (this.lifetime.signal.aborted) { rejectReceipt(error); return; }
        const uncertain = error?.code === 'OUTCOME_UNKNOWN';
        const kind = uncertain ? 'outcome_unknown' : 'execution_failed';
        const unavailable = (failure:unknown) => {
          this.status.emit('unavailable',{kind,origin,source:{target:'agent',memberId:entry.id,
            taskId:turn.taskId,taskStatus:uncertain ? 'interrupted' : 'failed'}});
          rejectReceipt(failure);
        };
        if (this.mode==='agent' || model.dialogue.name==='unconfigured') return unavailable(error);
        try {
          const text = await plugin.describeEvent(model.dialogue,
            {kind}, true, executionSignal);
          await deliver(text, uncertain ? 'interrupted' : 'failed');
        } catch (failure) { unavailable(failure); }
      }).finally(() => { this.active.delete(turn.taskId); link.finishVoiceTask?.(turn.taskId); }).catch(() => console.warn('task_delivery_failed'));
      return receipt;
    }
    const result = await loadConversationPlugin().run({
      turn, route, mode: this.mode, direct: model.dialogue, agent: entry.agent,
      onPrompt: this.link ? ((prompt, cancel) => this.link!.requestPrompt(origin, prompt, cancel)) : undefined,
      onText: receive, signal
    });
    if (pending) await emit(pending);
    if (callId && this.link?.recordSpeech) {
      await this.link.recordSpeech(shared.taskId + ':answer', origin, result.text, callId, 'out');
    } else if (!callId) this.remember(model, text, result.text);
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
    const multiple = group && message.mentions && message.mentions.length > 1 &&
      message.recipients?.length === message.mentions.length && message.mentions.every(id=>message.recipients?.includes(id));
    const broadcast = !!multiple || (group && message.mentions?.length === 1 && message.mentions[0] === '@all');
    const coordinator = message.agent === '@coordinator' || group && Array.isArray(message.mentions) &&
      (!message.mentions.length || (message.mentions.length === 1 && message.mentions[0] === '@coordinator'));
    let selected = message.agent;
    if (broadcast && (!message.recipients?.length || this.mode === 'llm')) {
      await this.reportEvent(this.mode === 'llm' ? 'llm_only' : 'no_members', message.agent);
      return;
    }
    if ((group || coordinator) && !broadcast) {
      const members = this.agents.list().filter(row => row.state === 'ready');
      if (coordinator) {
        selected = this.agents.list().find(row => this.agents.get(row.id).dialogue.request)?.id;
        if (!selected || this.mode === 'agent') {
          await this.reportEvent(!selected ? 'no_model' : 'agent_mode', message.agent);
          return;
        }
      } else {
        const choice = loadConversationPlugin().resolveGroupMention(message.mentions, members);
        if ('error' in choice) {
          await this.reportEvent('selectMember',message.agent);
          return;
        }
        selected = choice.agentId;
      }
    }
    if (!broadcast && selected && !this.agents.has(selected)) {
      await this.reportEvent('disabled',message.agent);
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
        await this.reportEvent('download_failed',message.agent);
        return;
      }
    }
    let media;
    try { media = await prepareMedia(type, text, attachments, this.transcriber); }
    catch (error) {
      await this.reportEvent('media_unavailable',message.agent);
      return;
    }
    if (type === 'audio' && media.text && this.link?.recordSpeech) {
      try { await this.link.recordSpeech(message.id, message.agent || this.agents.get().id, media.text); }
      catch {
        await this.reportEvent('transcriptFailed',message.agent);
        return;
      }
    }
    attachments = media.attachments;
    if (!media.text && !attachments.length) return;
    const current = await this.transcript(message);
    // Broadcast session selection needs prior task receipts, never other members' dialogue.
    const transcript = broadcast ? { chatRecords: current.chatRecords } : current;
    let broadcastIntent: Awaited<ReturnType<ReturnType<typeof loadConversationPlugin>['planBroadcast']>> | undefined;
    if (broadcast) {
      try {
        const available = recipients.filter((id): id is string => !!id && this.agents.has(id));
        const model = available.find(id => this.agents.get(id).dialogue.request) ?? available[0];
        if (!model) throw new Error(copyText.memberUnavailable);
        broadcastIntent = await loadConversationPlugin().planBroadcast(
          {text:media.text, history:current.history, query:message.query},
          this.agents.get(model).dialogue, this.mode, this.turns.get(message.id)!.signal);
        if (broadcastIntent.target === 'direct') {
          await this.link?.markRead?.([message.id]);
          await this.reply(broadcastIntent.answer!,{target:'direct',reason:'fc-direct'},message.agent);
          return;
        }
      } catch (error) {
        await this.reportEvent('broadcast_not_sent',message.agent);
        return;
      }
    }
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
      const executionSignal = AbortSignal.any([this.turns.get(message.id)!.signal]);
      const taskId = broadcast ? message.id + ':' + id : message.id;
      if (broadcast && (!id || !this.agents.list().some(row => row.id === id && row.state === 'ready'))) {
        await this.reportEvent('member_offline',message.agent, { memberId: id, target: 'agent', ...(message.query || broadcastIntent?.target === 'read' ? { reason:'member-unavailable' } : { taskId, taskStatus:'failed' as const }) }, {member:id});
        return;
      }
      let entry = this.agents.get(id);
      const origin = group || coordinator ? message.agent! : entry.id;
      const member: { memberId?: string } = group && !coordinator ? { memberId: entry.id } : {};
      const candidates = new Map((coordinator ? this.agents.list() : []).map(item => [item.id, this.agents.get(item.id)]));
      const index = coordinator ? this.taskIndex() : undefined;
      const turn = {
        ...this.context(entry, origin, taskId), ...transcript,
        coordinator, broadcast, broadcastIntent, index, query:message.query, queryTask:message.queryTask,
        refreshIndex: coordinator ? () => this.taskIndex() : undefined,
        dispatchStep: this.stepDispatcher(coordinator ? candidates : new Map([[entry.id,entry]]), entry, origin, taskId,
          media.text, attachments, type === 'audio', this.turns.get(message.id)!.signal, onAccepted),
        directory: coordinator ? [...candidates.values()].map(item => this.environment(item)) : undefined,
        kind: (type === 'audio' ? 'voice' : type) as TurnKind,
        text: media.text,
        fromVoice: type === 'audio',
        attachments: attachments.length ? message.attachments || [] : []
      };
      const received = Date.now();
      let outputEvidence: string | undefined;
      let handedOff = false;
      try {
        const { result, route, started } = await runMessage(this.router, {
          turn: { ...turn, attachments, availableFiles: (raw:string)=>collectOutputs(entry.workspace,raw,received).map(file=>file.name), collectOutputs: (raw:string) => { outputEvidence = raw; } }, checkTarget: () => this.checkTarget(entry), mode: this.mode,
          selectAgent: (agentId, key) => {
            const target = candidates.get(agentId);
            if (!coordinator || !target?.agent) throw new Error(copyText.cannotReceive);
            this.checkTarget(target);
            entry = target;
            member.memberId = agentId;
            const scope = index?.find(item => item.agentId === agentId && item.id === key)?.origin || origin;
            turn.tasks = this.context(target, scope, taskId).tasks;
            return { agent: target.agent, tasks: turn.tasks };
          },
          direct: entry.dialogue, agent: coordinator ? null : entry.agent, onAccepted,
          onDispatched: () => {
            handedOff = true;
            this.active.set(taskId, {origin, entry, signal:executionSignal});
            this.link?.recordDispatch?.(message.id, {taskId, ...member});
            this.link?.releaseSlot?.(message.id);
            return () => this.stopTurn(origin, taskId, entry.id);
          },
          signal: executionSignal,
          onPrompt: this.link ? ((prompt, cancel) => this.link!.requestPrompt(origin, group ? { ...prompt, title: entry.name + ' · ' + prompt.title } : prompt, cancel)) : undefined,
          notify: (text,reason='acknowledgement') => {
            return this.reply(text, { ...member, target: 'agent', backend: 'router', reason,
              taskId, taskStatus: 'processing' }, origin);
          }
        });
        this.remember(entry, turn.text, result.text, message.id);
        const source: ReplySource = { ...(result.target === 'agent' || route?.target === 'read' ? member : {}), target: result.target, backend: result.backend, ...(route?.reason ? { reason: route.reason } : {}) };
        if ((broadcast && route?.target === 'agent') || handedOff || route?.reason === 'fc-call' || route?.reason === 'fc-plan') Object.assign(source, { taskId, taskStatus: result.uncertain ? 'interrupted' : result.failed ? 'failed' : result.waiting ? 'waiting' : 'completed' });
        if (route?.reply === 'voice') await this.replyWithVoice(result.text, source, origin);
        else await this.reply(result.text, source, origin);
        if (outputEvidence && result.target === 'agent' && route?.target !== 'read')
          await this.deliverOutputs(entry, outputEvidence, started, source, origin);
      } catch (error) {
        this.lifetime.signal.throwIfAborted();
        console.warn('chat_turn_failed', {
          category: error instanceof ModelRequestError ? 'model' : error instanceof AgentControlError ? 'agent'
            : (error as {code?:string}).code === 'INVALID_TOOL_ARGUMENTS' ? 'routing' : 'processing',
          status: error instanceof ModelRequestError ? error.status : undefined,
          accepted: handedOff
        });
        const tracked = turn.tasks.has(taskId);
        const code = (error as {code?:string}).code;
        const uncertain = code === 'OUTCOME_UNKNOWN' || handedOff;
        const kind = uncertain ? 'outcome_unknown' : code === 'INVALID_TOOL_ARGUMENTS' ? 'invalid_tool_arguments'
          : code === 'NEEDS_USER_INPUT' ? 'pending' : 'not_dispatched';
        if (error instanceof ModelRequestError) {
          this.status.emit('unavailable',{kind:'model_failed',origin,status:error.status});
          return;
        }
        if (code === 'ROUTE_UNAVAILABLE' && error instanceof Error &&
            ['NO_PROGRESS_RESPONSE','NO_EVENT_MODEL','NO_EVENT_RESPONSE','REPORT_UNAVAILABLE'].includes(error.message)) {
          this.status.emit('unavailable',{kind:error.message,origin,...('snapshot' in error ? {snapshot:error.snapshot as StatusSnapshot} : {})});
          return;
        }
        await this.reportEvent(kind, origin,
          broadcast || (member.memberId && coordinator) || handedOff || tracked
            ? { ...member, target:'agent', taskId, taskStatus:uncertain ? 'interrupted':'failed' } : undefined,
          {reason:(error as {planReason?:string}).planReason,accepted:handedOff,mode:this.mode,agentAvailable:!!entry.agent});
      } finally {
        this.active.delete(taskId);
      }
    };
    if (!broadcast) return deliver(selected);
    const outcomes = await Promise.allSettled(recipients.map(deliver));
    const failed = outcomes.find(row => row.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async deliverOutputs(entry: AgentEntry, evidence: string, started: number, source: ReplySource, origin: string) {
    const link = this.link;
    const delivered: string[] = [];
    if (!link || !evidence) return delivered;
    for (const output of collectOutputs(entry.workspace, evidence, started)) {
      try {
        const attachment = await link.upload(output.buffer, output.name, output.mime);
        await link.send('', [attachment.id], source, origin);
        delivered.push(output.name);
      } catch {
        await this.reportEvent('attachment_failed', origin, { ...source, reason: 'attachment-error' });
      }
    }
    return delivered;
  }

  private async reply(text: string, source?: ReplySource, agent?: string): Promise<void> {
    if (!this.link) throw new Error(copyText.linkMissing);
    await this.link.send(loadConversationPlugin().excerpt(text, 4000), [], source, agent);
  }

  private async replyWithVoice(text: string, source?: ReplySource, agent?: string): Promise<void> {
    if (!this.link) throw new Error(copyText.linkMissing);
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
