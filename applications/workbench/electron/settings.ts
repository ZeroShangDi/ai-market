import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { hasLlmConfiguration, normalizeMode } = require(path.resolve(__dirname, '../../../plugins/conversation-router/configuration.js'));

export interface ModelSettings {
  url: string;
  model: string;
  key: string;
}

export interface CmbSettings {
  baseUrl: string;
  cookie: string;
  csrf: string;
  project: string;
}

export interface AgentSettings {
  enabled?: boolean;
  name?: string;
  icon?: string;
  workspace?: string;
  character?: string;
}

export interface VoiceSettings {
  enabled: boolean;
  stt: 'local-qwen' | 'local-whisper' | 'cloud';
  tts: 'local-qwen' | 'cloud';
  port: number;
}

export interface NetworkSettings {
  port: number;
  publicUrl: string;
  voicePublicUrl: string;
}

export interface WorkbenchSettings {
  version: 2;
  desktopName: string;
  workspaceRoot: string;
  conversationMode: 'auto' | 'llm' | 'agent';
  permission: 'ask' | 'standard' | 'full';
  model: ModelSettings;
  cmb: CmbSettings;
  voice: VoiceSettings;
  network: NetworkSettings;
  agents: Record<string, AgentSettings>;
  ui: { launchAtLogin: boolean };
}

function home(): string {
  return os.homedir();
}

export function defaultSettings(): WorkbenchSettings {
  return {
    version: 2,
    desktopName: `${os.hostname()} 的工作台`,
    workspaceRoot: path.join(home(), 'AI Market'),
    conversationMode: 'agent',
    permission: 'ask',
    model: { url: '', model: '', key: '' },
    cmb: { baseUrl: 'http://127.0.0.1:8787', cookie: '', csrf: '', project: '' },
    voice: { enabled: true, stt: 'local-qwen', tts: 'local-qwen', port: 48093 },
    network: { port: 34120, publicUrl: 'http://100.87.254.68:34120', voicePublicUrl: '' },
    agents: {},
    ui: { launchAtLogin: false }
  };
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function merge(base: WorkbenchSettings, raw: Partial<WorkbenchSettings> & { version?: number }): WorkbenchSettings {
  return {
    version: 2,
    desktopName: str(raw.desktopName, base.desktopName).slice(0, 60),
    workspaceRoot: str(raw.workspaceRoot, base.workspaceRoot),
    conversationMode: raw.conversationMode === 'llm' || raw.conversationMode === 'agent' ? raw.conversationMode : (raw.conversationMode === 'auto' ? 'auto' : base.conversationMode),
    permission: !Object.prototype.hasOwnProperty.call(raw, 'permission') ? base.permission
      : raw.permission === 'standard' || raw.permission === 'full' ? raw.permission : 'ask',
    model: {
      url: str(raw.model?.url, base.model.url).trim(),
      model: str(raw.model?.model, base.model.model).trim(),
      key: str(raw.model?.key, base.model.key).trim()
    },
    cmb: {
      baseUrl: str(raw.cmb?.baseUrl, base.cmb.baseUrl).trim(),
      cookie: str(raw.cmb?.cookie, base.cmb.cookie).trim(),
      csrf: str(raw.cmb?.csrf, base.cmb.csrf).trim(),
      project: str(raw.cmb?.project, base.cmb.project).trim()
    },
    voice: {
      enabled: raw.voice?.enabled ?? base.voice.enabled,
      stt: raw.voice?.stt === 'local-whisper' || raw.voice?.stt === 'cloud' ? raw.voice.stt : (raw.voice?.stt === 'local-qwen' ? 'local-qwen' : base.voice.stt),
      tts: raw.voice?.tts === 'cloud' ? 'cloud' : (raw.voice?.tts === 'local-qwen' ? 'local-qwen' : base.voice.tts),
      port: Number(raw.voice?.port) || base.voice.port
    },
    network: {
      port: Number(raw.network?.port) || base.network.port,
      publicUrl: str(raw.network?.publicUrl, base.network.publicUrl).trim() || base.network.publicUrl,
      voicePublicUrl: str(raw.network?.voicePublicUrl, base.network.voicePublicUrl).trim()
    },
    agents: { ...base.agents, ...(raw.agents && typeof raw.agents === 'object' ? raw.agents : {}) },
    ui: { launchAtLogin: Boolean(raw.ui?.launchAtLogin ?? base.ui.launchAtLogin) }
  };
}

export function loadSettings(file: string): WorkbenchSettings {
  const defaults = defaultSettings();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<WorkbenchSettings> & { version?: number };
    const next = merge(defaults, raw);
    next.conversationMode = normalizeMode(raw.conversationMode, hasLlmConfiguration(next.model));
    return next;
  } catch {
    return defaults;
  }
}

export function validateSettings(next: WorkbenchSettings): void {
  if (next.network.publicUrl && !/^https?:\/\//i.test(next.network.publicUrl)) throw new Error('外网地址必须是 http(s)');
  if (next.network.voicePublicUrl && !/^https?:\/\//i.test(next.network.voicePublicUrl)) throw new Error('语音外网地址必须是 http(s)');
  if (!path.isAbsolute(next.workspaceRoot)) throw new Error('工作目录必须是绝对路径');
  if (next.network.port < 1024 || next.network.port > 65535) throw new Error('端口必须在 1024-65535');
  if (next.model.url && !/^https?:\/\//i.test(next.model.url)) throw new Error('模型地址必须是 http(s)');
  if (next.conversationMode !== normalizeMode(next.conversationMode, hasLlmConfiguration(next.model))) {
    throw new Error('未完整配置 LLM 时只能使用仅 Agent 模式');
  }
}

export function saveSettings(file: string, value: Partial<WorkbenchSettings> & { clearModel?: boolean }, previous: WorkbenchSettings): WorkbenchSettings {
  const next = merge(previous, value);
  // 空 Key 表示保留已保存的 Key
  if (value.clearModel === true) next.model = { url: '', model: '', key: '' };
  else if (!value.model?.key?.trim()) next.model.key = previous.model.key;
  if (!value.cmb?.cookie) next.cmb.cookie = previous.cmb.cookie;
  if (!value.cmb?.csrf) next.cmb.csrf = previous.cmb.csrf;
  next.conversationMode = normalizeMode(next.conversationMode, hasLlmConfiguration(next.model));
  validateSettings(next);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, 'w', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(next, null, 2));
  } finally {
    fs.closeSync(fd);
  }
  return next;
}

export function publicSettings(value: WorkbenchSettings) {
  return {
    version: value.version,
    desktopName: value.desktopName,
    workspaceRoot: value.workspaceRoot,
    conversationMode: normalizeMode(value.conversationMode, hasLlmConfiguration(value.model)),
    permission: value.permission,
    model: { url: value.model.url, model: value.model.model, hasKey: Boolean(value.model.key) },
    cmb: {
      baseUrl: value.cmb.baseUrl,
      project: value.cmb.project,
      hasCookie: Boolean(value.cmb.cookie),
      hasCsrf: Boolean(value.cmb.csrf)
    },
    voice: value.voice,
    network: value.network,
    agents: value.agents,
    ui: value.ui
  };
}
