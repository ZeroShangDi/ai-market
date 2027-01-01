import copyText from './resources/plugins.json';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ConnectorState {
  installed: boolean;
  version: string | null;
  hostReady: boolean;
  connected: boolean;
  detail: string;
}

function cmbSessionDir(repoRoot: string, entry: string): string {
  return path.join(repoRoot, 'servers', 'codex-mobile-bridge', '.local', 'desktop-sessions', entry);
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 连接器状态。当前 DSH 复用 CMB 安装的原生连接器；
 * 其余宿主只有在连接器目录里登记后才视为已安装。
 */
export function connectorState(repoRoot: string, agentId: string, connected: boolean): ConnectorState {
  const dir = cmbSessionDir(repoRoot, agentId === 'dsh' ? 'deepseek' : agentId);
  const connection = readJson(path.join(dir, 'connection.json'));
  const endpoint = readJson(path.join(dir, 'endpoint.json'));
  const installed = Boolean(connection?.token && endpoint?.port);
  const versionFile = path.join(dir, 'version.json');
  const version = readJson(versionFile)?.version || null;
  return {
    installed,
    version: version ? String(version) : null,
    hostReady: installed,
    connected: installed && connected,
    detail: installed ? copyText.ready : copyText.missing
  };
}

/** 一套提示词，按宿主名称替换称呼；复制到 Agent 对话里即可。 */
export function connectorPrompt(agentName: string): string {
  const skill = path.resolve(__dirname, '../../../plugins/cmb-controller/install.md');
  return fs.readFileSync(skill, 'utf8').trim().replace('{agent}', () => agentName);
}

export function pluginRoot(): string {
  return path.join(os.homedir(), '.ai-market', 'connector');
}
