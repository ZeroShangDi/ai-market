import { formatText } from '../format-text.js';
import copyText from './resources/cmb.json';
import { randomUUID } from 'node:crypto';
import type { AgentAdapter } from './types.js';

export interface CmbConfig {
  baseUrl: string;
  cookie: string;
  csrf: string;
  origin?: string;
  project?: string;
  /** CMB entry: desktop/codex, deepseek (DSH), claude */
  entry?: string;
  timeoutMs?: number;
}

interface CmbThread {
  id?: string;
  sequence?: number;
  status?: string;
  turns?: CmbTurn[];
}

interface CmbTurn {
  messages?: CmbMessage[];
}

interface CmbMessage {
  role?: string;
  author?: string;
  text?: string;
  content?: unknown;
  attachments?: unknown[];
}

function originOf(baseUrl: string): string {
  const url = new URL(baseUrl);
  return `${url.protocol}//${url.host}`;
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => {
    if (typeof part === 'string') return part;
    if (part && typeof part === 'object') {
      const item = part as Record<string, unknown>;
      if (typeof item.text === 'string') return item.text;
      if (typeof item.content === 'string') return item.content;
    }
    return '';
  }).filter(Boolean).join('\n');
}

/** Best-effort extraction from CMB's normalized thread view. */
export function lastAssistantText(view: CmbThread): string {
  const turns = Array.isArray(view.turns) ? view.turns : [];
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const messages = Array.isArray(turns[t].messages) ? turns[t].messages! : [];
    for (let m = messages.length - 1; m >= 0; m -= 1) {
      const message = messages[m];
      const role = String(message.role || message.author || '').toLowerCase();
      if (!['assistant', 'agent', 'bot'].includes(role)) continue;
      const text = (message.text || contentText(message.content) || '').trim();
      if (text) return text;
    }
  }
  return '';
}

/**
 * CMB HTTP adapter. CMB authenticates with a session cookie + CSRF token and
 * rejects writes without an Origin header; these are explicit config, not
 * something the hub should scrape from a browser.
 */
export class CmbAdapter implements AgentAdapter {
  readonly name = 'cmb';
  private readonly baseUrl: string;
  private readonly cookie: string;
  private readonly csrf: string;
  private readonly origin: string;
  private readonly project: string;
  private readonly entry: string;
  private readonly timeoutMs: number;

  constructor(config: CmbConfig) {
    if (!config.baseUrl || !config.cookie || !config.csrf) throw new Error(copyText.missingConfig);
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.cookie = config.cookie;
    this.csrf = config.csrf;
    this.origin = config.origin || originOf(this.baseUrl);
    this.project = config.project || '';
    this.entry = config.entry || 'desktop';
    this.timeoutMs = config.timeoutMs || 30000;
  }

  private async request(pathname: string, init: RequestInit = {}, write = false): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${this.baseUrl}${pathname}`, {
        ...init,
        headers: {
          Accept: 'application/json',
          Cookie: this.cookie,
          Origin: this.origin,
          ...(write ? { 'X-CSRF-Token': this.csrf, 'Content-Type': 'application/json' } : {}),
          ...(init.headers || {})
        },
        signal: controller.signal
      });
      if (!response.ok) {
        const body = await response.text();
        const error = new Error(formatText(copyText.request, response.status, body.slice(0, 200))) as Error & { status?: number };
        error.status = response.status;
        throw error;
      }
      return response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async createSession(input: { title?: string }): Promise<{ id: string }> {
    const query = this.entry && this.entry !== 'desktop' ? `?entry=${encodeURIComponent(this.entry)}` : '';
    const result = await this.request(`/api/sessions${query}`, {
      method: 'POST',
      body: JSON.stringify({
        title: input.title || 'AI Market',
        id: randomUUID(),
        ...(this.project ? { project: this.project } : {})
      })
    }, true);
    const id = result?.id || result?.thread?.id || result?.session?.id;
    if (!id) throw new Error(copyText.noSession);
    return { id: String(id) };
  }

  async upload(sessionId: string, buffer: Buffer, name: string, mime: string): Promise<string> {
    const id = randomUUID();
    const query = new URLSearchParams({ id, name });
    const result = await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/uploads?${query.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': mime || 'application/octet-stream' },
      body: buffer
    }, true);
    const uploaded = result?.id || result?.upload?.id || result?.attachment?.id;
    if (!uploaded) throw new Error(copyText.upload);
    return String(uploaded);
  }

  async send(input: { sessionId: string; prompt: string; attachments?: string[] }): Promise<{ runId?: string }> {
    const deadline = Date.now() + 45000;
    while (true) {
      try {
        await this.request(`/api/sessions/${encodeURIComponent(input.sessionId)}/send`, {
          method: 'POST',
          body: JSON.stringify({ text: input.prompt, id: randomUUID(), mode: 'send', attachments: input.attachments || [] })
        }, true);
        return {};
      } catch (error) {
        const status = (error as Error & { status?: number }).status;
        if (status !== 409 || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  async view(sessionId: string): Promise<CmbThread> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  async waitForReply(sessionId: string, afterText: string, timeoutMs = 90000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const view = await this.view(sessionId);
      const text = lastAssistantText(view);
      if (text && text !== afterText) return text;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(copyText.timeout);
  }
}
