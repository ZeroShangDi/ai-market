import copyText from './resources/agents.json';
import type { DialogueBackend } from './dialogue.js';

/** 一个桌面可接入的 Agent；一条链路里可以有多条。 */
export interface AgentDescriptor {
  id: string;
  name: string;
  icon: string;
  kind?: string;
  state?: 'ready' | 'stopped' | 'error';
}

export interface AgentEntry extends AgentDescriptor {
  /** 该 Agent 的主对话后端（聊天与任务都走它） */
  dialogue: DialogueBackend;
  /** 任务/工具后端；纯 LLM 条目为 null */
  agent: DialogueBackend | null;
  controllerProvider?: string;
  workspace?: string;
  character?: string;
}

/** 按 id 取 Agent；未知 id 回落到第一个，保证旧客户端可用。 */
export class AgentRegistry {
  private readonly entries = new Map<string, AgentEntry>();
  private readonly order: string[] = [];

  constructor(list: AgentEntry[]) {
    for (const entry of list) {
      if (this.entries.has(entry.id)) continue;
      this.entries.set(entry.id, entry);
      this.order.push(entry.id);
    }

  }

  get(id?: string): AgentEntry {
    const key = id || this.order[0];
    const entry = this.entries.get(key);
    if (!entry) throw new Error(copyText.unavailable);
    return entry;
  }

  replace(list: AgentEntry[]): void {
    this.entries.clear();
    this.order.length = 0;
    for (const entry of list) {
      this.entries.set(entry.id, entry);
      this.order.push(entry.id);
    }
  }

  setState(id: string, state: 'ready' | 'stopped' | 'error'): void {
    const entry = this.entries.get(id);
    if (entry) entry.state = state;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  list(): AgentDescriptor[] {
    return this.order.map((id) => {
      const entry = this.entries.get(id)!;
      return {
        id: entry.id,
        name: entry.name,
        icon: entry.icon,
        kind: entry.kind,
        state: entry.state || 'ready'
      };
    });
  }

  workspaceOf(id?: string): string | undefined {
    return this.get(id).workspace;
  }
}
