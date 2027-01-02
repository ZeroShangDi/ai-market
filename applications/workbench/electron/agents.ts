import fs from 'node:fs';
import path from 'node:path';
import type { WorkbenchSettings } from './settings';
import type { ControllerClient } from './controller';

export interface AgentCatalogItem {
  id: string; name: string; icon: string; vendor: string; surface: string; createRequiresMessage: boolean; autoConnect?: boolean;
}
// Supported agents are declared by the controller plugin; discovery belongs to it.
const { installGuidance } = require(path.resolve(__dirname, '../../../plugins/cmb-controller/workspace-guidance.cjs'));
const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../plugins/cmb-controller/plugin.json'), 'utf8'));
export const AGENT_CATALOG: AgentCatalogItem[] = manifest.agents;
let clients: ControllerClient[] = [];
export function setControllerClients(value: ControllerClient[]): void { clients = value; }

export interface AgentView {
  id: string; name: string; icon: string; vendor: string; kind: string; entry: string; surface: string;
  createRequiresMessage: boolean; autoConnect: boolean; installed: boolean; installationKnown: boolean; installHint: string;
  connected: boolean; connectHint: string;
  workspace: string; character: string;
}

export function workspaceFor(settings: WorkbenchSettings, id: string): string {
  return settings.agents[id]?.workspace?.trim() || path.join(settings.workspaceRoot, `${id}-workspace`);
}
export function listAgents(settings: WorkbenchSettings): AgentView[] {
  return AGENT_CATALOG.map(item => {
    const override = settings.agents[item.id] || {};
    const client = clients.find(row => row.id === item.id);
    const installed = Boolean(client?.installed);
    return {
      id: item.id, name: override.name?.trim() || item.name, icon: override.icon || item.icon,
      createRequiresMessage: item.createRequiresMessage, vendor: item.vendor, kind: 'cmb-controller', entry: item.id, surface: item.surface,
      autoConnect: item.autoConnect !== false, installed, installationKnown: Boolean(client), installHint: installed ? '' : '未安装',
      connected: Boolean(client?.available), connectHint: client?.reason || '正在检查控制器',
      workspace: workspaceFor(settings, item.id), character: override.character || 'whale'
    };
  });
}
export function installedAgents(settings: WorkbenchSettings): AgentView[] {
  return listAgents(settings).filter(agent => agent.installed);
}
export function hubAgentConfig(settings: WorkbenchSettings) {
  return installedAgents(settings).map(agent => ({
    id: agent.id, name: agent.name, icon: agent.icon, kind: agent.kind, entry: agent.entry,
    workspace: agent.workspace, character: agent.character, createRequiresMessage: agent.createRequiresMessage
  }));
}
export function ensureWorkspaces(settings: WorkbenchSettings): void {
  for (const agent of installedAgents(settings)) {
    try {
      fs.mkdirSync(agent.workspace, { recursive: true });
      installGuidance(settings.workspaceRoot, agent.id, agent.workspace, { name: agent.name, permission: settings.permission });
    } catch { console.warn('workspace_setup_failed', agent.id); }
  }
}
