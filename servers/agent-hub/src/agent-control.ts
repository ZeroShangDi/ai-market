import copyText from './resources/agent-control.json';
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
  tasks?: Array<{ id: string; status: string }>;
  id: string; busy?: boolean; ready?: boolean; readinessReason?: string; messages: Array<{ id?: string; role: string; text: string }>;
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
      throw new AgentControlError(write ? copyText.writeUnknown : copyText.readFailed, write ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED');
    }
    const write = action !== 'session.read' && action !== 'agent.status';
    let value: any;
    try { value = await response.json(); }
    catch { throw new AgentControlError(write ? copyText.writeUnverified : copyText.badResult, write ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new AgentControlError(copyText.invalidReceipt, write ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED');
    }
    if (!response.ok || value.error) throw new AgentControlError(value.error || copyText.unavailable, value.code || (write && response.status >= 500 ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED'));
    if (['unknown', 'blocked', 'failed'].includes(value.status)) throw new AgentControlError(value.message || copyText.unknown, value.status === 'unknown' ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED');
    if (action === 'session.stop' || action === 'session.send') {
      if (value.sessionId !== undefined && value.sessionId !== sessionId) {
        throw new AgentControlError(copyText.mismatch, 'OUTCOME_UNKNOWN');
      }
      if (value.ok === false || value.accepted === false || value.success === false ||
          ['denied', 'rejected', 'refused', 'error'].includes(value.status)) {
        throw new AgentControlError(copyText.rejected);
      }
    }
    return value;
  }
  getStatus(): Promise<AgentStatus> { return this.call('agent.status'); }
  async createSession(title: string, firstMessage: string): Promise<AgentSession> {
    const result = await this.call('session.create', { id: randomUUID(), title, firstMessage });
    if (typeof result.id !== 'string' || !result.id) throw new AgentControlError(copyText.missingSession, 'OUTCOME_UNKNOWN');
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
  async stopSession(sessionId: string): Promise<void> {
    const receipt = await this.call('session.stop', {}, sessionId);
    if (receipt.status === 'accepted' || receipt.status === 'stopped' ||
        receipt.ok === true || receipt.accepted === true || receipt.success === true) return;
    // Codex turn/interrupt returns an empty successful RPC result.
    if (['codex', 'codex-cli'].includes(this.config.agentId) && !Object.keys(receipt).length) return;
    throw new AgentControlError(copyText.stopUnknown, 'OUTCOME_UNKNOWN');
  }
  async upload(sessionId: string, attachment: { buffer: Buffer; name: string; mime: string }): Promise<string> {
    const result = await this.call('session.upload', { id: randomUUID(), name: attachment.name, data: attachment.buffer.toString('base64') }, sessionId);
    if (!result.id) throw new AgentControlError(copyText.missingFile);
    return result.id;
  }
}
export function waitForSession(control: AgentControl, sessionId: string, timeoutMs = 30000, signal?: AbortSignal, onPrompt?: HandleAgentPrompt) {
  return waitForView(control, sessionId, undefined, signal, onPrompt, timeoutMs);
}

export function waitForReply(control: AgentControl, sessionId: string, baseline = '', signal?: AbortSignal, onPrompt?: HandleAgentPrompt, before?: SessionView) {
  return waitForView(control, sessionId, baseline, signal, onPrompt, 30000, before);
}

// Resolve a pre-existing prompt before taking the baseline. A follow-up is never an implicit answer.
async function waitForView(control: AgentControl, sessionId: string, baseline?: string, signal?: AbortSignal, onPrompt?: HandleAgentPrompt, timeoutMs = 30000, before?: SessionView): Promise<SessionView> {
  const existing = new Set(before?.tasks?.map(task => task.id));
  // The native user row identifies the submitted request across automatic child turns.
  let waitingForChild = false;
  let provisionalReply: string | undefined;
  let owner: string | undefined;
  let followDeadline = 0;
  let deadline = Date.now() + timeoutMs;
  let failedReads = 0;
  let failedTurn: string | undefined;
  let pending: { id: string; cancel: AbortController; error?: unknown } | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      let view: SessionView;
      try {
        view = await control.readSession(sessionId, signal);
        failedReads = 0;
      } catch (error) {
        signal?.throwIfAborted();
        // Only retry observation of a submitted turn. Never reissue a write.
        if (baseline === undefined || !(error instanceof AgentControlError) || error.code !== 'CONTROL_FAILED') throw error;
        if (++failedReads > 12) throw new AgentControlError(copyText.resultMissing, 'OUTCOME_UNKNOWN');
        await delay(Math.min(10000, 500 * 2 ** failedReads), undefined, { signal });
        continue;
      }
      if (pending && pending.id !== view.pendingInput?.id) {
        pending.cancel.abort();
        pending = undefined;
      }
      if (view.waitingForInput) {
        deadline = Date.now() + timeoutMs;
        // A restored native request may disappear before its turn has finished.
        // Do not let a queued follow-up consume the old turn's reply.
        if (baseline === undefined && view.answer?.complete === false) baseline = '';
        const prompt = view.pendingInput;
        if (!prompt || !onPrompt) throw new AgentControlError(view.inputReason || copyText.pending, 'NEEDS_USER_INPUT');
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
      } else if (baseline === undefined) {
        if (!view.busy && view.ready !== false) return view;
        if (view.busy) deadline = Date.now() + timeoutMs;
        if (Date.now() >= deadline) throw new AgentControlError(copyText.loading, 'SESSION_NOT_READY');
      } else if (view.answer.fingerprint !== baseline) {
        // The bridge can briefly report interruption before the final snapshot arrives.
        // Re-read only the same turn. Never resend or accept a later turn as its result.
        if (failedTurn !== undefined && failedTurn !== view.answer.fingerprint)
          throw new AgentControlError(copyText.previousUnknown, 'OUTCOME_UNKNOWN');
        if (view.answer.failed) {
          if (failedTurn !== undefined) throw new AgentControlError(copyText.failed);
          failedTurn = view.answer.fingerprint;
          await delay(800, undefined, { signal });
          continue;
        }
        const children = view.tasks?.filter(task => !existing.has(task.id));
        const running = children?.some(task => task.status === 'running');
        // A child may have finished before the first observation. Its parent's last answer
        // alone cannot establish ownership of a final result.
        if (!waitingForChild && children?.length && !running && view.answer.complete) {
          throw new AgentControlError(copyText.backgroundUnknown, 'OUTCOME_UNKNOWN');
        }
        if (running || waitingForChild) {
          const user = view.messages.filter(row => row.role === 'user').at(-1)?.id;
          if (!waitingForChild) {
            waitingForChild = true;
            owner = user;
            followDeadline = Date.now() + 30 * 60 * 1000;
          }
          if ((owner && owner !== user) || Date.now() > followDeadline) {
            throw new AgentControlError(copyText.finalUnknown, 'OUTCOME_UNKNOWN');
          }
          // A running tool may finish inside the same native turn. Only a completed
          // interim reply requires a different follow-up fingerprint.
          if (running && view.answer.complete) provisionalReply = view.answer.fingerprint;
          if (!view.tasks || running || view.busy || view.answer.fingerprint === provisionalReply) {
            await delay(800, undefined, { signal });
            continue;
          }
        }
        if (view.answer.complete) {
          if (!view.answer.text) throw new AgentControlError(copyText.noReply);
          return view;
        }
      }
      await delay(800, undefined, { signal });
    }
  } finally { pending?.cancel.abort(); }
}
