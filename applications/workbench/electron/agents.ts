import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AgentSettings, WorkbenchSettings } from './settings';

export interface AgentCatalogItem {
  id: string;
  name: string;
  icon: string;
  kind: 'cmb' | 'dsh-connector' | 'dsh-cli';
  entry: string;
  vendor: string;
  bins: string[];
  apps: string[];
}

/** 可接入的 Agent 目录。检测只回答"装没装"，能不能连由运行时和 CMB 配置决定。 */
export const AGENT_CATALOG: AgentCatalogItem[] = [
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    icon: 'dsh',
    kind: 'dsh-connector',
    entry: 'deepseek',
    vendor: 'DeepSeek',
    bins: ['dsh'],
    apps: ['/Applications/DeepSeek Harness.app']
  },
  {
    id: 'codex',
    name: 'Codex',
    icon: 'codex',
    kind: 'cmb',
    entry: 'codex',
    vendor: 'OpenAI',
    bins: ['codex'],
    apps: ['/Applications/Codex.app', '/Applications/Codex Desktop.app']
  },
  {
    id: 'claude',
    name: 'Claude',
    icon: 'claude',
    kind: 'cmb',
    entry: 'claude',
    vendor: 'Anthropic',
    bins: ['claude'],
    apps: ['/Applications/Claude.app']
  }
];

export interface AgentView {
  id: string;
  name: string;
  icon: string;
  vendor: string;
  kind: string;
  entry: string;
  installed: boolean;
  installHint: string;
  enabled: boolean;
  connectable: boolean;
  connectHint: string;
  workspace: string;
  character: string;
}

function hasBinary(bin: string): boolean {
  const result = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8', timeout: 4000 });
  return result.status === 0 && Boolean(String(result.stdout || '').trim());
}

export function detectInstalled(item: AgentCatalogItem): boolean {
  if (item.apps.some((app) => fs.existsSync(app))) return true;
  return item.bins.some((bin) => hasBinary(bin));
}

export function workspaceFor(settings: WorkbenchSettings, id: string): string {
  const custom = settings.agents[id]?.workspace;
  return custom && custom.trim() ? custom : path.join(settings.workspaceRoot, `${id}-workspace`);
}

function cmbReady(settings: WorkbenchSettings): boolean {
  return Boolean(settings.cmb.cookie && settings.cmb.csrf && settings.cmb.baseUrl);
}

export function listAgents(settings: WorkbenchSettings): AgentView[] {
  return AGENT_CATALOG.map((item) => {
    const override: AgentSettings = settings.agents[item.id] || {};
    const installed = detectInstalled(item);
    const enabled = override.enabled ?? installed;
    const connectable = installed && (item.kind === 'cmb' ? cmbReady(settings) : true);
    return {
      id: item.id,
      name: override.name?.trim() || item.name,
      icon: override.icon || item.icon,
      vendor: item.vendor,
      kind: item.kind,
      entry: item.entry,
      installed,
      installHint: installed ? '' : `安装 ${item.name}`,
      enabled,
      connectable,
      connectHint: !installed
        ? '未检测到安装'
        : item.kind === 'cmb' && !cmbReady(settings)
          ? '需要在设置里填写 CMB 连接'
          : '',
      workspace: workspaceFor(settings, item.id),
      character: override.character || 'whale'
    };
  });
}

export function enabledAgents(settings: WorkbenchSettings): AgentView[] {
  return listAgents(settings).filter((agent) => agent.installed && agent.enabled);
}

/** hub 的 HUB_AGENTS 配置：一种传输一个类，Agent 只是配置行。 */
export function hubAgentConfig(settings: WorkbenchSettings) {
  return enabledAgents(settings).map((agent) => ({
    id: agent.id,
    name: agent.name,
    icon: agent.icon,
    kind: agent.kind,
    entry: agent.entry,
    workspace: agent.workspace,
    character: agent.character
  }));
}

export function ensureWorkspaces(settings: WorkbenchSettings): void {
  for (const agent of enabledAgents(settings)) {
    try {
      fs.mkdirSync(agent.workspace, { recursive: true });
    } catch {
      // 目录不可写时由页面提示，不阻塞启动
    }
  }
}
