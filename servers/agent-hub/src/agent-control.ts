import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/** Provider-independent interface used by both conversations and diagnostics. */
export interface AgentStatus {
  checking?: boolean; installed: boolean; connected: boolean; running: boolean; available: boolean; reason?: string;
  workspace?: { exists: boolean; writable: boolean };
  capabilities: { create: boolean; send: boolean; read: boolean; createRequiresMessage?: boolean };
}
export interface AgentSession { id: string; initialMessageSent: boolean }
export type AgentPrompt = { id: string; kind: 'approval'; title: string; reason: string }
  | { id: string; kind: 'question'; title: string; questions: Array<{ id: string; question: string }> };
export type AgentPromptResponse = { decision: 'accept' | 'decline' } | { answers: Record<string, string[]>; confirm?: (delivered: boolean) => Promise<void> };
export type HandleAgentPrompt = (prompt: AgentPrompt, signal: AbortSignal) => Promise<AgentPromptResponse>;
export interface SessionView {
  id: string; ready?: boolean; readinessReason?: string; messages: Array<{ id?: string; role: string; text: string }>;
  answer: { text: string; fingerprint: string; complete: boolean; failed: boolean };
  waitingForInput: boolean;
  inputReason?: string;
  pendingInput?: AgentPrompt;
}
export interface AgentControl {
  getStatus(): Promise<AgentStatus>;
  createSession(title: string, firstMessage: string): Promise<AgentSession>;
  prepareSession(sessionId: string): Promise<void>;
  sendMessage(sessionId: string, text: string, attachments?: string[]): Promise<void>;
  readSession(sessionId: string, signal?: AbortSignal): Promise<SessionView>;
  respond(sessionId: string, requestId: string, response: AgentPromptResponse): Promise<void>;
  upload(sessionId: string, attachment: { buffer: Buffer; name: string; mime: string }): Promise<string>;
  stopSession(sessionId: string): Promise<void>;
}
export class AgentControlError extends Error {
  constructor(message: string, readonly code = 'CONTROL_FAILED') { super(message); }
}
export class AgentControlClient implements AgentControl {
  constructor(private readonly config: { endpoint: string; token: string; agentId: string; workspace?: string; timeoutMs?: number }) {}
  private async call(action: string, body: Record<string, unknown> = {}, sessionId?: string, signal?: AbortSignal): Promise<any> {
    let response: Response;
    try { response = await fetch(this.config.endpoint, {
      method: 'POST', headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, agentId: this.config.agentId, sessionId, body: { ...body, ...(['agent.status', 'session.create'].includes(action) ? { workspace: this.config.workspace } : {}) } }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.config.timeoutMs || 150000)]) : AbortSignal.timeout(this.config.timeoutMs || 150000)
    }); } catch {
      signal?.throwIfAborted();
      const write = action !== 'session.read' && action !== 'agent.status';
      throw new AgentControlError(write ? '操作结果待核对，请检查原会话；不会自动重发' : '读取控制器失败，请检查连接', write ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED');
    }
    const write = action !== 'session.read' && action !== 'agent.status';
    let value: any;
    try { value = await response.json(); }
    catch { throw new AgentControlError(write ? '返回结果无法核对，请检查原会话；不会自动重发' : '控制器返回了无效结果', write ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED'); }
    if (!response.ok || value.error) throw new AgentControlError(value.error || '控制器不可用', value.code || (write && response.status >= 500 ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED'));
    if (['unknown', 'blocked', 'failed'].includes(value.status)) throw new AgentControlError(value.message || '操作结果待核对', value.status === 'unknown' ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED');
    return value;
  }
  getStatus(): Promise<AgentStatus> { return this.call('agent.status'); }
  async createSession(title: string, firstMessage: string): Promise<AgentSession> {
    const result = await this.call('session.create', { id: randomUUID(), title, firstMessage });
    if (typeof result.id !== 'string' || !result.id) throw new AgentControlError('未返回有效会话标识，创建结果待核对', 'OUTCOME_UNKNOWN');
    return result;
  }
  async prepareSession(sessionId: string): Promise<void> { await this.call('session.prepare', {}, sessionId); }
  async sendMessage(sessionId: string, text: string, attachments: string[] = []): Promise<void> {
    await this.call('session.send', { id: randomUUID(), text, mode: 'send', attachments }, sessionId);
  }
  readSession(sessionId: string, signal?: AbortSignal): Promise<SessionView> { return this.call('session.read', {}, sessionId, signal); }
  async respond(sessionId: string, requestId: string, response: AgentPromptResponse): Promise<void> {
    const payload = 'answers' in response ? { answers: response.answers } : { decision: response.decision };
    await this.call('session.respond', { requestId, operationId: randomUUID(), ...payload }, sessionId);
  }
  async stopSession(sessionId: string): Promise<void> { await this.call('session.stop', {}, sessionId); }
  async upload(sessionId: string, attachment: { buffer: Buffer; name: string; mime: string }): Promise<string> {
    const result = await this.call('session.upload', { id: randomUUID(), name: attachment.name, data: attachment.buffer.toString('base64') }, sessionId);
    if (!result.id) throw new AgentControlError('控制器未返回附件标识');
    return result.id;
  }
}
export async function waitForSession(control: AgentControl, sessionId: string, timeoutMs = 30000, resume?: { onPrompt?: HandleAgentPrompt; signal?: AbortSignal }): Promise<SessionView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await control.readSession(sessionId, resume?.signal);
    // A restarted Hub no longer has the previous prompt listener. Reattach
    // before sending new work. Diagnostics never supply an interaction handler.
    if (view.waitingForInput && view.pendingInput && resume?.onPrompt) {
      const baseline = view.answer.complete ? view.answer.fingerprint : '';
      return waitForReply(control, sessionId, baseline, resume.signal, resume.onPrompt);
    }
    if (view.waitingForInput) throw new AgentControlError(view.inputReason || '会话等待人工回答或权限确认', 'NEEDS_USER_INPUT');
    if (view.ready !== false) return view;
    await new Promise(resolve => setTimeout(resolve, 800));
  }
  throw new AgentControlError('会话未就绪，尚未发送测试消息；请在原客户端打开会话后再测试', 'NEEDS_USER_INPUT');
}

export async function waitForReply(control: AgentControl, sessionId: string, baseline = '', signal?: AbortSignal, onPrompt?: HandleAgentPrompt): Promise<SessionView> {
  let pending: { id: string; cancel: AbortController; error?: unknown } | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const view = await control.readSession(sessionId, signal);
      if (pending && pending.id !== view.pendingInput?.id) {
        pending.cancel.abort();
        pending = undefined;
      }
      if (view.waitingForInput) {
        const prompt = view.pendingInput;
        if (!prompt || !onPrompt) throw new AgentControlError(view.inputReason || 'Agent 等待人工回答或权限确认，请在原会话处理', 'NEEDS_USER_INPUT');
        if (pending?.error) throw pending.error;
        if (!pending) {
          const item = { id: prompt.id, cancel: new AbortController(), error: undefined as unknown };
          pending = item;
          void onPrompt(prompt, item.cancel.signal).then(async response => {
            let delivered = false;
            try {
              item.cancel.signal.throwIfAborted();
              signal?.throwIfAborted();
              await control.respond(sessionId, prompt.id, response);
              delivered = true;
            } finally {
              if ('answers' in response) await response.confirm?.(delivered);
            }
          }).catch(error => { if (!item.cancel.signal.aborted) item.error = error; });
        }
      } else if (view.answer.fingerprint !== baseline) {
        if (view.answer.failed) throw new AgentControlError('Agent 本轮执行未完成');
        if (view.answer.complete) {
          if (!view.answer.text) throw new AgentControlError('Agent 已结束这一轮，没有返回可转发的回复');
          return view;
        }
      }
      await delay(800, undefined, { signal });
    }
  } finally { pending?.cancel.abort(); }
}
