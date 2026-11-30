import { randomUUID } from 'node:crypto';

/** Provider-independent interface used by both conversations and diagnostics. */
export interface AgentStatus {
  checking?: boolean; installed: boolean; connected: boolean; running: boolean; available: boolean; reason?: string;
  workspace?: { exists: boolean; writable: boolean };
  capabilities: { create: boolean; send: boolean; read: boolean; createRequiresMessage?: boolean };
}
export interface AgentSession { id: string; initialMessageSent: boolean }
export interface SessionView {
  id: string; ready?: boolean; readinessReason?: string; messages: Array<{ id?: string; role: string; text: string }>;
  answer: { text: string; fingerprint: string; complete: boolean; failed: boolean };
  waitingForInput: boolean;
}
export interface AgentControl {
  getStatus(): Promise<AgentStatus>;
  createSession(title: string, firstMessage: string): Promise<AgentSession>;
  prepareSession(sessionId: string): Promise<void>;
  sendMessage(sessionId: string, text: string, attachments?: string[]): Promise<void>;
  readSession(sessionId: string): Promise<SessionView>;
  upload(sessionId: string, attachment: { buffer: Buffer; name: string; mime: string }): Promise<string>;
  stopSession(sessionId: string): Promise<void>;
}
export class AgentControlError extends Error {
  constructor(message: string, readonly code = 'CONTROL_FAILED') { super(message); }
}
export class AgentControlClient implements AgentControl {
  constructor(private readonly config: { endpoint: string; token: string; agentId: string; workspace?: string; timeoutMs?: number }) {}
  private async call(action: string, body: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    let response: Response;
    try { response = await fetch(this.config.endpoint, {
      method: 'POST', headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, agentId: this.config.agentId, sessionId, body: { ...body, ...(['agent.status', 'session.create'].includes(action) ? { workspace: this.config.workspace } : {}) } }),
      signal: AbortSignal.timeout(this.config.timeoutMs || 150000)
    }); } catch {
      const write = ['session.create', 'session.prepare', 'session.send', 'session.upload', 'session.stop'].includes(action);
      throw new AgentControlError(write ? '操作结果待核对，请检查原会话；不会自动重发' : '读取控制器失败，请检查连接', write ? 'OUTCOME_UNKNOWN' : 'CONTROL_FAILED');
    }
    const write = ['session.create', 'session.prepare', 'session.send', 'session.upload', 'session.stop'].includes(action);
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
  readSession(sessionId: string): Promise<SessionView> { return this.call('session.read', {}, sessionId); }
  async stopSession(sessionId: string): Promise<void> { await this.call('session.stop', {}, sessionId); }
  async upload(sessionId: string, attachment: { buffer: Buffer; name: string; mime: string }): Promise<string> {
    const result = await this.call('session.upload', { id: randomUUID(), name: attachment.name, data: attachment.buffer.toString('base64') }, sessionId);
    if (!result.id) throw new AgentControlError('控制器未返回附件标识');
    return result.id;
  }
}
export async function waitForSession(control: AgentControl, sessionId: string, timeoutMs = 30000): Promise<SessionView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await control.readSession(sessionId);
    if (view.waitingForInput) throw new AgentControlError('会话等待人工回答或权限确认', 'NEEDS_USER_INPUT');
    if (view.ready !== false) return view;
    await new Promise(resolve => setTimeout(resolve, 800));
  }
  throw new AgentControlError('会话未就绪，尚未发送测试消息；请在原客户端打开会话后再测试', 'NEEDS_USER_INPUT');
}

export async function waitForReply(control: AgentControl, sessionId: string, baseline = '', timeoutMs = 180000): Promise<SessionView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await control.readSession(sessionId);
    if (view.waitingForInput) throw new AgentControlError('Agent 等待人工回答或权限确认，请在原会话处理', 'NEEDS_USER_INPUT');
    if (view.answer.fingerprint !== baseline) {
      if (view.answer.failed) throw new AgentControlError('Agent 本轮执行未完成');
      if (view.answer.complete && view.answer.text) return view;
    }
    await new Promise(resolve => setTimeout(resolve, 800));
  }
  throw new AgentControlError('等待回复超时，请检查原会话；消息不会自动重发', 'OUTCOME_UNKNOWN');
}
