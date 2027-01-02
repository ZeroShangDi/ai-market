import copyText from './resources/chat.json';
import { formatText } from './format-text.js';
import type { LinkHandle } from './services';

const MAX_FILE = 25 * 1024 * 1024;
const ID = /^[0-9a-f-]{36}$/;

/** Fixed operations only; host credentials and arbitrary URLs never cross the preload bridge. */
export class DesktopChat {
  constructor(private readonly current: () => LinkHandle | null) {}

  private async request(route: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
    const link = this.current();
    if (!link || link.state.status !== 'running') throw new Error(copyText.offline);
    const response = await fetch(`${link.localEndpoint}/api/${route}`, {
      method, headers: { Authorization: `Bearer ${link.token}`, ...(body instanceof Uint8Array ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body) }),
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) {
      const value = await response.json().catch(() => ({})) as { error?: string };
      if (value.error === 'AGENT_UNAVAILABLE') throw new Error(copyText.unavailable);
      throw new Error(value.error || formatText(copyText.serviceError, response.status));
    }
    return response;
  }

  private agent(value: unknown) {
    if (typeof value !== 'string' || !value || value.length > 40) throw new Error(copyText.select);
    return value;
  }

  async history() { return (await this.request('desktop/messages')).json(); }
  async status() { return (await this.request('desktop/link/status')).json(); }
  async send(input: { agent: string; query?: 'status' | 'history'; receiptId?: string; mentions?: string[]; text?: string; clientId: string; type?: string; attachments?: unknown[]; duration?: number }) {
    if (!input || typeof input.clientId !== 'string' || input.clientId.length > 100) throw new Error(copyText.invalidId);
    if (input.text !== undefined && (typeof input.text !== 'string' || input.text.length > 12000)) throw new Error(copyText.tooLong);
    return (await this.request(input.query ? 'desktop/query' : 'desktop/messages', 'POST', { query:input.query, receiptId:input.receiptId, agent: this.agent(input.agent), mentions: input.mentions, text: input.text || '', clientId: input.clientId,
      type: input.type, attachments: input.attachments, duration: input.duration })).json();
  }
  async stopGroup(receiptId: string) {
    if (typeof receiptId !== 'string' || !ID.test(receiptId)) throw new Error(copyText.invalidReceipt);
    const result = await (await this.request('desktop/group/stop','POST',{receiptId})).json() as {ok?:boolean};
    if (result?.ok !== true) throw new Error(copyText.stopUnknown);
  }
  async prompt(input: { agent: string; id: string; kind: string; decision?: string; answers?: unknown[] }) {
    if (!input || !ID.test(input.id)) throw new Error(copyText.invalidPending);
    const agent = this.agent(input.agent);
    if (input.kind === 'approval' && ['allow', 'deny'].includes(input.decision || '')) {
      return (await this.request('desktop/approvals/decision', 'POST', { agent, id: input.id, decision: input.decision })).json();
    }
    if (input.kind === 'question' && Array.isArray(input.answers)) {
      return (await this.request('desktop/questions/answer', 'POST', { agent, id: input.id, answers: input.answers })).json();
    }
    throw new Error(copyText.invalidAnswer);
  }
  async upload(input: { bytes: Uint8Array; name: string; mime: string }) {
    if (!input || !(input.bytes instanceof Uint8Array) || !input.bytes.length || input.bytes.length > MAX_FILE) throw new Error(copyText.invalidFile);
    if (typeof input.name !== 'string' || typeof input.mime !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(input.mime)) throw new Error(copyText.invalidType);
    return (await this.request('host/files', 'POST', input.bytes, { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(input.name.slice(0, 200)), 'X-File-Type': input.mime })).json();
  }
  async file(id: string) {
    if (!ID.test(id)) throw new Error(copyText.invalidAttachment);
    const response = await this.request(`host/files/${id}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_FILE) throw new Error(copyText.tooLarge);
    return { bytes, mime: response.headers.get('content-type') || 'application/octet-stream' };
  }
  async voice(agent: string) { return (await this.request('desktop/voice/session', 'POST', { agent: this.agent(agent) })).json(); }
}
