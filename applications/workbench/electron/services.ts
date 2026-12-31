import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { ModelSettings, VoiceSettings } from './settings';

export interface PairInfo {
  qr: string;
  payload: string;
  code: string;
  expiresAt: number;
  altBaseUrl?: string;
  instance?: string;
}

export interface ServiceState {
  status: 'not-started' | 'starting' | 'running' | 'missing' | 'error';
  endpoint?: string;
  pairUrl?: string;
  detail?: string;
  pair?: PairInfo;
  agents?: Array<{ id: string; name: string; icon: string; kind?: string; state?: string }>;
  phoneOnline?: boolean;
  phoneTransport?: 'lan' | 'public' | 'offline';
  paired?: boolean;
  device?: { name: string; pairedAt: number } | null;
}

export interface LinkHandle {
  state: ServiceState;
  token: string;
  localEndpoint: string;
  ready: Promise<void>;
  stop(): Promise<void>;
}

export interface HubHandle {
  state: ServiceState;
  token: string;
  stop(): Promise<void>;
}

function exists(file: string): boolean {
  return fs.existsSync(file);
}

function stopChild(child?: ChildProcess): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

function firstLine(text: string): string {
  const lines = text.split(/\r?\n/).map((item) => item.replace(/\u001b\[[0-9;]*m/g, '').trim()).filter(Boolean);
  const hit = lines.find((line) => /EADDRINUSE|EPERM|Error:|error:|不可用|超时|failed/i.test(line));
  return (hit || lines[0] || '').slice(0, 180);
}

function readEnvFile(file: string): Record<string, string> {
  const result: Record<string, string> = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (match) result[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // optional local provider config
  }
  return result;
}

export function startAgentLink(
  repoRoot: string,
  voice?: { url?: string; token?: string; localPort?: number },
  options: {
    stopToken?: string;
    hubPort?: number;
    dataDir?: string;
    port?: number;
    publicUrl?: string;
    onBindingChanged?: (state: LinkHandle['state']) => void;
    desktopName?: string;
    agents?: Array<{ id: string; name: string; icon: string; kind?: string; state?: string }>;
  } = {}
): LinkHandle {
  const entry = path.join(repoRoot, 'servers', 'agent-link', 'bin', 'agent-link.js');
  const token = randomBytes(24).toString('base64url');
  const linkPort = options.port ?? 34120;
  let child: ChildProcess | undefined;
  let resolveReady!: () => void;
  const handle: LinkHandle = {
    state: { status: 'not-started' },
    token,
    localEndpoint: `http://127.0.0.1:${linkPort}`,
    ready: new Promise<void>((resolve) => { resolveReady = resolve; }),
    stop() { return stopChild(child); }
  };

  if (!exists(entry) || !exists(path.join(repoRoot, 'servers', 'agent-link', 'dist', 'index.js'))) {
    handle.state = { status: 'missing', detail: 'agent-link 尚未构建' };
    resolveReady();
    return handle;
  }

  const voiceArgs: string[] = [];
  const voiceUrl = voice?.url || process.env.VOICE_PUBLIC_URL || '';
  const voiceToken = voice?.token || process.env.VOICE_HOST_TOKEN || '';
  if (voiceUrl && voiceToken) voiceArgs.push('--voice-url', voiceUrl, '--voice-host-token', voiceToken);
  if (voice?.localPort) voiceArgs.push('--voice-local-port', String(voice.localPort));
  const dataArgs = options.dataDir ? ['--data-dir', options.dataDir] : [];
  const agentArgs = options.agents ? ['--agents-stdin'] : [];
  const publicArgs = options.publicUrl ? ['--public-url', options.publicUrl] : [];
  const nameArgs = options.desktopName ? ['--desktop-name', options.desktopName] : [];
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  if (options.stopToken) env.LINK_STOP_TOKEN = options.stopToken;
  if (options.hubPort) env.LINK_HUB_PORT = String(options.hubPort);
  if (options.agents) { delete env.AGENT_LINK_AGENTS; delete env.HUB_AGENTS; }
  child = spawn(process.execPath, [entry, '--port', String(linkPort), '--host-token', token, ...dataArgs, ...agentArgs, ...publicArgs, ...nameArgs, ...voiceArgs], {
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stdin?.on('error', () => { /* Process startup failure is reported by its error/exit listener. */ });
  child.stdin?.end(options.agents ? JSON.stringify({ agents: options.agents }) : undefined);
  handle.state = { status: 'starting' };
  const lines = readline.createInterface({ input: child.stdout! });
  lines.on('line', (line) => {
    const network = line.match(/^workbench-network:(https?:\/\/\S+)$/);
    if (network) {
      handle.state.endpoint = network[1];
      options.onBindingChanged?.(handle.state);
      return;
    }
    const agents = line.match(/^workbench-agents:(\[.*\])$/);
    if (agents) {
      try {
        handle.state.agents = JSON.parse(agents[1]);
        options.onBindingChanged?.(handle.state);
      } catch { /* Ignore malformed service output. */ }
      return;
    }
    const binding = line.match(/workbench-binding:(\{.*\})/);
    if (binding) {
      try {
        Object.assign(handle.state, JSON.parse(binding[1]));
        options.onBindingChanged?.(handle.state);
      } catch { /* Ignore malformed service output. */ }
    }
    const pair = line.match(/^配对页:\s*((http:\/\/127\.0\.0\.1:\d+)\/pair\?key=[0-9a-f]+)$/);
    if (pair) {
      handle.state.pairUrl = pair[1];
      handle.localEndpoint = pair[2];
    }
    const base = line.match(/局域网地址:\s*(http:\/\/\S+)/);
    if (base) {
      handle.state = { ...handle.state, status: 'running', endpoint: base[1] };
      clearTimeout(startupTimer);
      resolveReady();
    }
    const info = line.match(/^info:\s*(\{.*\})$/);
    if (info) {
      try {
        const value = JSON.parse(info[1]) as {
          baseUrl?: string; altBaseUrl?: string; instance?: string; code?: string;
          expiresAt?: number; payload?: string; qr?: string;
          agents?: Array<{ id: string; name: string; icon: string; kind?: string; state?: string }>;
          phoneOnline?: boolean;
  paired?: boolean;
          device?: { name: string; pairedAt: number } | null;
        };
        handle.state = {
          ...handle.state,
          status: 'running',
          endpoint: value.baseUrl || handle.state.endpoint,
          pair: value.qr && value.payload && value.code
            ? {
                qr: value.qr,
                payload: value.payload,
                code: value.code,
                expiresAt: Number(value.expiresAt) || 0,
                ...(value.altBaseUrl ? { altBaseUrl: value.altBaseUrl } : {}),
                ...(value.instance ? { instance: value.instance } : {})
              }
            : handle.state.pair,
          agents: value.agents || handle.state.agents,
          paired: Boolean(value.paired),
          device: value.device || null
        };
        clearTimeout(startupTimer);
        resolveReady();
      } catch {
        // 旧版 agent-link 不打印 info，按端点就绪即可
      }
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    // stderr 也包含运行期警告，不能据此清除地址或判定服务停止。
    handle.state = { ...handle.state, detail: firstLine(chunk.toString('utf8')) };
  });
  const startupTimer = setTimeout(() => {
    if (handle.state.status !== 'running') {
      handle.state = { status: 'error', detail: handle.state.detail || 'agent-link 启动超时' };
      resolveReady();
    }
  }, 12000);
  child.on('error', (error) => {
    clearTimeout(startupTimer);
    handle.state = { status: 'error', detail: error.message };
    resolveReady();
  });
  child.on('exit', (code) => {
    clearTimeout(startupTimer);
    if (handle.state.status !== 'error') handle.state = { status: 'error', detail: `agent-link 退出：${code ?? 'signal'}` };
    resolveReady();
  });
  return handle;
}


export interface VoiceHandle {
  state: ServiceState;
  token: string;
  localPort?: number;
  stop(): Promise<void>;
}

export function voiceProviderEnvironment(repoRoot: string, settings: VoiceSettings | undefined, configured: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...configured };
  if (settings?.stt === 'local-qwen' || settings?.stt === 'local-whisper') {
    const protocol = settings.stt;
    result.VOICE_STT_MODEL = configured.VOICE_STT_PROTOCOL === protocol && configured.VOICE_STT_MODEL
      ? configured.VOICE_STT_MODEL : path.join(repoRoot, 'servers', 'voice', '.models', protocol === 'local-qwen' ? 'qwen-asr' : 'whisper-small');
    result.VOICE_STT_PROTOCOL = protocol;
  } else if (settings?.stt === 'cloud' && result.VOICE_STT_PROTOCOL?.startsWith('local-')) {
    result.VOICE_STT_PROTOCOL = 'openai-http';
    delete result.VOICE_STT_MODEL;
  }
  if (settings?.tts === 'local-qwen') {
    result.VOICE_TTS_BACKEND = 'local-qwen';
    result.VOICE_TTS_MODEL_PATH ||= path.join(repoRoot, 'servers', 'voice', '.models', 'qwen-tts');
  } else if (settings?.tts === 'cloud') result.VOICE_TTS_BACKEND = 'http';
  return result;
}

export function startVoice(repoRoot: string, options: { hubUrl?: string; hubToken?: string; settings?: VoiceSettings; publicUrl?: string } = {}): VoiceHandle {
  const python = process.env.VOICE_PYTHON || path.join(repoRoot, 'servers', 'voice', '.venv', 'bin', 'python');
  const token = randomBytes(24).toString('base64url');
  let child: ChildProcess | undefined;
  const handle: VoiceHandle = { state: { status: 'not-started' }, token, stop() { return stopChild(child); } };
  if (!exists(python)) {
    handle.state = { status: 'missing', detail: 'servers/voice/.venv 未安装' };
    return handle;
  }
  const cert = process.env.VOICE_TLS_CERT || path.join(repoRoot, 'servers', 'voice', '.local', 'cert.pem');
  const key = process.env.VOICE_TLS_KEY || path.join(repoRoot, 'servers', 'voice', '.local', 'key.pem');
  const providerEnv = voiceProviderEnvironment(repoRoot, options.settings, { ...readEnvFile(process.env.VOICE_ENV_FILE || path.join(repoRoot, 'servers', 'voice', '.env')), ...process.env });
  const port = process.env.VOICE_PORT || String(options.settings?.port || 48093);
  if (options.publicUrl && exists(cert) && exists(key)) {
    try {
      const url = new URL(options.publicUrl);
      const certificate = new X509Certificate(fs.readFileSync(cert));
      if (url.protocol === 'https:' && url.pathname === '/' && certificate.checkHost(url.hostname)) {
        handle.localPort = Number(port);
      }
    } catch { /* Continue with the configured voice URL if the local certificate cannot be used. */ }
  }
  child = spawn(python, ['-m', 'voice_service.server'], {
    cwd: path.join(repoRoot, 'servers', 'voice'),
    env: {
      ...providerEnv,
      PYTHONPATH: path.join(repoRoot, 'servers', 'voice', 'src'),
      VOICE_TICKET_SECRET: process.env.VOICE_TICKET_SECRET || randomBytes(32).toString('hex'),
      VOICE_HOST_TOKEN: token,
      VOICE_BIND_HOST: '0.0.0.0',
      VOICE_PORT: port,
      ...(options.hubUrl && options.hubToken ? { VOICE_HUB_URL: options.hubUrl, VOICE_HUB_TOKEN: options.hubToken } : {}),
      ...(exists(cert) && exists(key) ? { VOICE_TLS_CERT: cert, VOICE_TLS_KEY: key } : {})
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  handle.state = { status: 'starting' };
  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    if (text.includes('Uvicorn running') || text.includes('Application startup complete')) {
      handle.state = { status: 'running', endpoint: `port ${port}` };
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    try { fs.appendFileSync('/tmp/ai-market-voice.log', text); } catch { /* best effort */ }
    if (/Uvicorn running|Application startup complete/.test(text)) {
      handle.state = { status: 'running', endpoint: `port ${port}` };
    }
  });
  child.on('exit', (code) => {
    if (handle.state.status === 'running') handle.state = { status: 'error', detail: `voice 退出：${code ?? 'signal'}` };
  });
  return handle;
}

export function startHub(
  repoRoot: string,
  link?: LinkHandle,
  model?: ModelSettings,
  voice?: { url?: string; token?: string },
  options: {
    stopToken?: string;
    port?: number;
    token?: string;
    dataDir?: string;
    agents?: unknown[];
    onBindingChanged?: (state: LinkHandle['state']) => void;
    desktopName?: string;
    conversationMode?: 'auto' | 'llm' | 'agent';
    controller?: { endpoint: string; token: string };
    cmb?: { baseUrl?: string; cookie?: string; csrf?: string; project?: string };
  } = {}
): HubHandle {
  const entry = path.join(repoRoot, 'servers', 'agent-hub', 'dist', 'index.js');
  const token = options.token || randomBytes(24).toString('base64url');
  let child: ChildProcess | undefined;
  const handle: HubHandle = {
    state: { status: 'not-started' },
    token,
    stop() { return stopChild(child); }
  };

  if (!exists(entry)) {
    handle.state = { status: 'missing', detail: 'agent-hub 尚未构建' };
    return handle;
  }

  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  if (options.stopToken) env.LINK_STOP_TOKEN = options.stopToken;
  if (link?.state.status === 'running' && link.state.endpoint) {
    env.AGENT_LINK_URL = link.localEndpoint;
    env.AGENT_LINK_HOST_TOKEN = link.token;
  }
  if (voice?.url && voice.token) {
    env.VOICE_SERVICE_URL = voice.url;
    env.VOICE_HOST_TOKEN = voice.token;
  }
  env.HUB_CONVERSATION_MODE = options.conversationMode || 'auto';
  if (model?.url && model?.key && model?.model) {
    env.HUB_LLM_URL = model.url;
    env.HUB_LLM_API_KEY = model.key;
    env.HUB_LLM_MODEL = model.model;
  }
  if (options.controller) {
    env.CMB_CONTROLLER_URL = options.controller.endpoint;
    env.CMB_CONTROLLER_TOKEN = options.controller.token;
  }
  if (options.agents) { delete env.HUB_AGENTS; delete env.AGENT_LINK_AGENTS; }
  if (options.desktopName) env.HUB_DESKTOP_NAME = options.desktopName;
  if (options.cmb?.baseUrl) env.CMB_BASE_URL = options.cmb.baseUrl;
  if (options.cmb?.cookie) env.CMB_COOKIE = options.cmb.cookie;
  if (options.cmb?.csrf) env.CMB_CSRF = options.cmb.csrf;
  if (options.cmb?.project) env.CMB_PROJECT = options.cmb.project;

  const agentArgs = options.agents ? ['--agents-stdin'] : [];
  const dataArgs = options.dataDir ? ['--data-dir', options.dataDir] : [];
  child = spawn(process.execPath, [entry, '--port', String(options.port || 0), '--host-token', token, ...agentArgs, ...dataArgs], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin?.on('error', () => { /* Process startup failure is reported by its exit listener. */ });
  child.stdin?.end(options.agents ? JSON.stringify({ agents: options.agents }) : undefined);
  handle.state = { status: 'starting' };
  let buffer = '';
  const timer = setTimeout(() => {
    if (handle.state.status === 'starting') handle.state = { status: 'error', detail: 'agent-hub 启动超时' };
  }, 10000);
  child.stdout?.on('data', (chunk: Buffer) => {
    if (handle.state.status !== 'starting') return;
    buffer += chunk.toString('utf8');
    const match = buffer.match(/agent-hub listening on (http:\/\/[^\s]+)/);
    if (match) {
      clearTimeout(timer);
      handle.state = { status: 'running', endpoint: match[1] };
    }
  });
  // A single failed turn also writes diagnostics to stderr. It does not
  // invalidate the endpoint, and raw diagnostics do not belong in the UI.
  child.stderr?.resume();
  child.once('error', () => {
    clearTimeout(timer);
    handle.state = { status: 'error', detail: 'agent-hub 进程异常' };
  });
  child.once('exit', (code) => {
    clearTimeout(timer);
    handle.state = { status: 'error', detail: `agent-hub 退出：${code ?? 'signal'}` };
  });
  return handle;
}
