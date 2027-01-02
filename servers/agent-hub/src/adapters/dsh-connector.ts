import {sessionTitle} from '../session-title.js';
import copyText from './resources/dsh-connector.json';
import { formatText } from '../format-text.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

interface ConnectorCredentials {
  token: string;
  port: number;
}

export interface DshAttachment {
  buffer: Buffer;
  name: string;
  mime: string;
}

/** Native DSH host connector installed by codex-mobile-bridge. Keeps one DSH session. */
export class DshConnectorAdapter {
  readonly name = 'dsh';
  private readonly directory: string;
  private readonly workspace: string;
  private sessionId: string | null = null;
  private lastAssistantSeq = 0;
  private lock: Promise<unknown> = Promise.resolve();
  private readonly sessionFile: string;

  constructor(directory?: string, options: { workspace?: string } = {}) {
    this.directory = directory || process.env.DSH_CONNECTOR_DIR || path.join(
      process.env.HOME || os.homedir(),
      'Project', 'ai-market', 'servers', 'codex-mobile-bridge', '.local', 'desktop-sessions', 'deepseek'
    );
    this.workspace = options.workspace || process.env.DSH_AGENT_CWD || path.join(
      process.env.HOME || os.homedir(),
      'Project', 'ai-market', 'servers', 'agent-hub', 'agent-workspace'
    );
    this.sessionFile = process.env.DSH_SESSION_FILE || path.join(
      process.env.HOME || os.homedir(), '.ai-market', 'agent-hub', 'dsh-session.json'
    );
    try {
      const saved = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8')) as { id?: string };
      this.sessionId = saved.id || null;
    } catch {
      this.sessionId = null;
    }
  }

  private credentials(): ConnectorCredentials {
    const config = JSON.parse(fs.readFileSync(path.join(this.directory, 'connection.json'), 'utf8')) as { token?: string };
    const endpoint = JSON.parse(fs.readFileSync(path.join(this.directory, 'endpoint.json'), 'utf8')) as { port?: number };
    if (!config.token || !endpoint.port) throw new Error(copyText.notReady);
    return { token: config.token, port: endpoint.port };
  }

  private async call(action: string, sid: string | null, body: Record<string, unknown> = {}): Promise<any> {
    const { token, port } = this.credentials();
    const response = await fetch(`http://127.0.0.1:${port}/mobile`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, sid, body })
    });
    const value = await response.json() as any;
    if (!response.ok || value?.error) throw new Error(value?.error || formatText(copyText.connection, response.status));
    return value;
  }

  private saveSession(): void {
    if (!this.sessionId) return;
    fs.mkdirSync(path.dirname(this.sessionFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.sessionFile, JSON.stringify({ id: this.sessionId, workspace: this.workspace }, null, 2), { mode: 0o600 });
  }

  private async ensureSession(subject:string): Promise<string> {
    if (this.sessionId) {
      try {
        const detail = await this.call('detail', this.sessionId, { historyLimit: 80 });
        const rows = Array.isArray(detail?.records) ? detail.records : [];
        const assistant = rows.filter((row: any) => row?.event?.type === 'assistant/message');
        this.lastAssistantSeq = assistant.length ? Number(assistant[assistant.length - 1].event.seq) || 0 : 0;
        return this.sessionId;
      } catch {
        this.sessionId = null;
      }
    }
    const cwd = this.workspace;
    const st = fs.statSync(cwd);
    const created = await this.call('create', null, {
      projectDirectory: { cwd, device: st.dev, inode: st.ino },
      title: sessionTitle(subject,undefined,path.dirname(this.sessionFile)),
      id: randomUUID()
    });
    const id = created?.result?.id;
    if (!id) throw new Error(copyText.noSession);
    this.sessionId = String(id);
    this.lastAssistantSeq = 0;
    this.saveSession();
    if (process.env.DSH_OPEN_SESSION !== '0') {
      try { await this.call('open', this.sessionId, {}); } catch { /* desktop UI focus is best effort */ }
    }
    return this.sessionId;
  }

  private async waitForAnswer(sessionId: string): Promise<string> {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const detail = await this.call('detail', sessionId, { historyLimit: 80 });
      const rows = Array.isArray(detail?.records) ? detail.records : [];
      const messages = rows.filter((row: any) => row?.event?.type === 'assistant/message' && row?.event?.seq > this.lastAssistantSeq);
      if (messages.length) {
        const row = messages[messages.length - 1];
        this.lastAssistantSeq = Number(row.event.seq) || this.lastAssistantSeq;
        const content = row.event?.data?.message?.content;
        const text = Array.isArray(content)
          ? content.filter((part: any) => part?.type === 'text').map((part: any) => part.text).join('\n')
          : String(content || '');
        if (text.trim()) return text.trim();
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(copyText.timeout);
  }

  async reply(text: string, attachments: DshAttachment[] = []): Promise<string> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => { release = resolve; });
    await previous.catch(() => {});
    try {
      const sessionId = await this.ensureSession(text);
      const images: Array<{ url: string; name: string }> = [];
      const files: string[] = [];
      for (const attachment of attachments) {
        if (attachment.mime.startsWith('image/')) {
          images.push({ url: `data:${attachment.mime};base64,${attachment.buffer.toString('base64')}`, name: attachment.name });
        } else {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-attach-'));
          const file = path.join(dir, attachment.name.replace(/[^\w.\-]+/g, '_'));
          fs.writeFileSync(file, attachment.buffer);
          files.push(file);
        }
      }
      let prompt = text.trim();
      if (files.length) prompt += '\n'+JSON.stringify({attachments:files});
      await this.call('send', sessionId, {
        text: prompt,
        id: randomUUID(),
        mode: 'send',
        resolvedImages: images
      });
      return await this.waitForAnswer(sessionId);
    } finally {
      release();
    }
  }
}
