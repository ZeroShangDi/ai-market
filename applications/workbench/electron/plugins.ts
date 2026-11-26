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
    detail: installed ? '连接器已就绪' : '未检测到连接器'
  };
}

/** 一套提示词，按宿主名称替换称呼；复制到 Agent 对话里即可。 */
export function connectorPrompt(agentName: string): string {
  return [
    `请帮我给 ${agentName} 安装「AI Market 连接器」，让本机 Workbench 能把手机消息转交给你。`,
    '',
    '要求：',
    '1. 先读取 AI Market Workbench 提供的连接器目录（Workbench → Agent 详情 → 连接器），确认安装说明和版本。',
    '2. 按说明把连接器加入当前宿主的插件/MCP 列表，只授予消息收发所需的最小权限。',
    '3. 安装完成后重启宿主，并在 Workbench 的 Agent 详情里确认状态变成「已连接」。',
    '4. 不要修改工作目录之外的文件，不要替我登录账号或保存凭据。',
    '',
    '如果连接器目录不存在，请直接告诉我缺什么，不要编造安装步骤。'
  ].join('\n');
}

export function pluginRoot(): string {
  return path.join(os.homedir(), '.ai-market', 'connector');
}
