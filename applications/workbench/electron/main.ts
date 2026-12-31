import { Integrations } from './integrations';
import { startTriggers } from './triggers';
import path from 'node:path';
import fs from 'node:fs';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { safeStorage, clipboard, app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell, dialog } from 'electron';
import { startAgentLink, startHub, startVoice, type HubHandle, type LinkHandle, type VoiceHandle } from './services';
import { loadSettings, publicSettings, saveSettings, type WorkbenchSettings } from './settings';
import { installedAgents, ensureWorkspaces, hubAgentConfig, listAgents } from './agents';
import { characterActions, listCharacters, readCharacter, saveCharacter, seedCharacters } from './characters';
import { connectorPrompt } from './plugins';
import { startController } from './controller';
import { DesktopChat } from './chat';
let controller: Awaited<ReturnType<typeof startController>> | null = null;

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let hub: HubHandle | null = null;
let link: LinkHandle | null = null;
let voice: VoiceHandle | null = null;
let settings: WorkbenchSettings;
let settingsFile = '';
let repoRoot = '';
let starting: Promise<void> | null = null;
let startFailure = '';
let currentHubToken = '';

// Preserve the existing settings and pairing directory across the display-name change.
const dataDirectory = app.getPath('userData');
app.setPath('userData', dataDirectory);

const ROOT = path.resolve(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');

function resolveVoicePublicUrl(): string {
  if (settings?.network.voicePublicUrl) return settings.network.voicePublicUrl;
  if (process.env.VOICE_PUBLIC_URL) return process.env.VOICE_PUBLIC_URL;
  const port = process.env.VOICE_PORT || String(settings.voice.port);
  try {
    const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 5000 }));
    const dns = String(status?.Self?.DNSName || '').replace(/\.$/, '');
    if (dns) return `https://${dns}:${port}`;
  } catch {
    // Tailscale is optional for LAN-only chat.
  }
  try {
    const certPath = process.env.VOICE_TLS_CERT || path.join(repoRoot, 'servers', 'voice', '.local', 'cert.pem');
    const cert = new X509Certificate(fs.readFileSync(certPath));
    const host = /(?:^|, )DNS:([a-z\d.-]+)(?:$|, )/i.exec(cert.subjectAltName || '')?.[1];
    if (host) return `https://${host}:${port}`;
  } catch { /* The local voice service reports missing TLS configuration. */ }
  return `https://${os.hostname()}:${port}`;
}

function createWindow() {
  if (window) {
    window.show();
    window.focus();
    return;
  }
  window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 960,
    minHeight: 640,
    title: '统子哥',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    icon: path.join(ASSETS, 'icon.png'),
    backgroundColor: '#f6f7f9',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  void window.loadFile(path.join(ROOT, 'src', 'index.html'), process.env.WORKBENCH_PAGE ? { hash: process.env.WORKBENCH_PAGE } : undefined);
  if (process.env.WORKBENCH_SCREENSHOT) {
    window.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const image = await window!.webContents.capturePage();
          fs.writeFileSync(process.env.WORKBENCH_SCREENSHOT!, image.toPNG());
        } finally {
          app.quit();
        }
      }, Number(process.env.WORKBENCH_SCREENSHOT_DELAY || 2500));
    });
  }
  window.on('closed', () => { window = null; });
}

function debug(message: string) {
  if (process.env.WORKBENCH_DEBUG !== '1') return;
  try { fs.appendFileSync('/tmp/wb-debug.log', `${new Date().toISOString()} ${message}\n`); } catch { /* ignore */ }
}

async function startAll(): Promise<void> {
  if (starting) return starting;
  starting = (async () => {
    debug('startAll begin');
    startFailure = '';
    if (process.env.WORKBENCH_SKIP_SERVICES === '1') return;
    const voicePublicUrl = resolveVoicePublicUrl();
    controller = await startController(repoRoot, () => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('workbench:info-changed', info());
    });
    try {
      await discoverAgents();
    } catch (error) { controller.setError(error); }
    ensureWorkspaces(settings);
    const hubToken = randomBytes(24).toString('base64url');
    currentHubToken = hubToken;
    const hubPort = 34200;
    const stopToken = randomBytes(32).toString('base64url');
    if (settings.voice.enabled && process.env.WORKBENCH_SKIP_VOICE !== '1') {
      voice = startVoice(repoRoot, { hubUrl: `http://127.0.0.1:${hubPort}`, hubToken, settings: settings.voice, publicUrl: voicePublicUrl });
    }
    debug('voice started, starting link');
    const linkDataDir = process.env.WORKBENCH_LINK_DATA_DIR || path.join(app.getPath('userData'), 'agent-link');
    try { fs.mkdirSync(linkDataDir, { recursive: true, mode: 0o700 }); } catch { /* 由服务自己报错 */ }
    link = startAgentLink(
      repoRoot,
      { url: voicePublicUrl, token: voice?.token, localPort: voice?.localPort },
      {
        onBindingChanged: (state) => {
          for (const window of BrowserWindow.getAllWindows()) {
            window.webContents.send('workbench:link-changed', state);
            window.webContents.send('workbench:info-changed', info());
          }
        },
        stopToken, hubPort,
        port: settings.network.port,
        dataDir: linkDataDir,
        publicUrl: settings.network.publicUrl,
        desktopName: settings.desktopName,
        agents: installedAgents(settings).map((agent) => ({ id: agent.id, name: agent.name, icon: agent.icon, kind: agent.kind, state: 'stopped' }))
      }
    );
    debug('link spawned');
    await link.ready;
    debug('link ready');
    hub = startHub(
      repoRoot,
      link,
      settings.model,
      { url: voicePublicUrl, token: voice?.token },
      {
        stopToken,
        port: hubPort,
        token: hubToken,
        dataDir: process.env.WORKBENCH_HUB_DATA_DIR || undefined,
        agents: hubAgentConfig(settings),
        desktopName: settings.desktopName,
        conversationMode: settings.conversationMode,
        controller: controller || undefined
      }
    );
    debug('hub spawned');
  })().catch((error) => { startFailure = error?.message || '本地服务启动失败'; debug('startAll error ' + (error?.stack || error)); throw error; }).finally(() => { starting = null; for (const window of BrowserWindow.getAllWindows()) window.webContents.send('workbench:info-changed', info()); });
  return starting;
}

async function discoverAgents(): Promise<void> {
  const current = controller;
  if (!current) throw new Error(startFailure || '控制器正在启动');
  await current.call('scan');
  // Recovery previews must inspect interrupted initialization without restarting clients.
  if (process.env.WORKBENCH_SKIP_AUTO_CONNECT === '1') return;
  for (const agent of installedAgents(settings)) {
    if (agent.connected || !agent.autoConnect) continue;
    try { await current.call('enable', agent.entry, { enabled: true }); }
    catch (error) { current.setError(error, agent.entry); }
  }
}

async function stopAll(): Promise<void> {
  const handles = [hub, link, voice, controller];
  hub = null; link = null; voice = null; controller = null;
  await Promise.allSettled(handles.map(handle => handle?.stop()));
}

async function syncAgents(): Promise<void> {
  const endpoint = hub?.state.endpoint || 'http://127.0.0.1:34200';
  const response = await fetch(`${endpoint}/api/host/agents`, {
    method: 'POST', headers: { Authorization: `Bearer ${currentHubToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agents: hubAgentConfig(settings) }), signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('同步 Agent 列表失败，请稍后重试');
}

function agentViews() {
  return listAgents(settings).map((agent) => {
    const runtime = link?.state.agents?.find((item) => item.id === agent.id);
    const snapshot = controller?.snapshot();
    const client = snapshot?.clients.find(item => item.id === agent.entry);
    const connected = link?.state.status === 'running' && hub?.state.status === 'running' && runtime?.state === 'ready';
    const detail = startFailure || snapshot?.error || snapshot?.errors.get(agent.entry) || client?.reason ||
      (client?.available ? '正在同步手机好友' : '正在检测 CMB 控制器');
    return {
      ...agent,
      installed: client?.installed ?? agent.installed,
      configured: Boolean(client?.configured),
      connected, checking: Boolean(client?.checking || !client),
      running: Boolean(client?.running), available: Boolean(client?.available && !snapshot?.error),
      connectHint: connected ? '' : detail,
      runtime: runtime ? { state: runtime.state } : null,
      connector: { connected, detail }
    };
  });
}

function voiceModels() {
  const root = path.join(repoRoot, 'servers', 'voice', '.models');
  const items = [
    { id: 'asr', name: '语音识别', dir: path.join(root, 'qwen-asr') },
    { id: 'tts', name: '语音合成', dir: path.join(root, 'qwen-tts') }
  ];
  return items.map((item) => {
    let bytes = 0;
    try {
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else bytes += fs.statSync(full).size;
        }
      };
      walk(item.dir);
    } catch {
      bytes = 0;
    }
    return { id: item.id, name: item.name, installed: bytes > 0, bytes, path: item.dir };
  });
}

function info() {
  return {
    app: {
      name: '统子哥',
      version: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch
    },
    hub: hub?.state ?? { status: 'not-started' },
    link: link?.state ?? { status: 'not-started' },
    voice: voice?.state ?? { status: 'not-started' },
    settings: publicSettings(settings),
    agents: agentViews(),
    agentIcons: Object.fromEntries(['dsh', 'codex', 'claude'].map(id => [id, pathToFileURL(path.join(ASSETS, 'agents', id + '.png')).href])),
    characters: listCharacters(repoRoot),
    voiceModels: voiceModels()
  };
}

async function diagnose() {
  const result: Array<{ id: string; label: string; ok: boolean; detail: string }> = [];
  const hubState = hub?.state;
  result.push({
    id: 'hub',
    label: '本地服务',
    ok: hubState?.status === 'running',
    detail: hubState?.status === 'running' ? '运行中' : hubState?.detail || '未启动'
  });
  const linkState = link?.state;
  result.push({
    id: 'lan',
    label: '局域网',
    ok: linkState?.status === 'running',
    detail: linkState?.endpoint || linkState?.detail || '未启动'
  });
  if (settings.network.publicUrl) {
    try {
      const response = await fetch(`${settings.network.publicUrl.replace(/\/+$/, '')}/api/health`, { signal: AbortSignal.timeout(5000) });
      const body = await response.json() as { instance?: string };
      const expected = linkState?.pair?.instance;
      const ok = Boolean(response.ok && (!expected || body.instance === expected));
      result.push({ id: 'public', label: '外网', ok, detail: ok ? '已连通' : '地址可达但不是本机实例' });
    } catch (error) {
      result.push({ id: 'public', label: '外网', ok: false, detail: (error as Error).message.slice(0, 80) });
    }
  } else {
    result.push({ id: 'public', label: '外网', ok: false, detail: '未配置' });
  }
  const voiceState = voice?.state;
  result.push({
    id: 'voice',
    label: '语音',
    ok: voiceState?.status === 'running',
    detail: voiceState?.status === 'running' ? '运行中' : voiceState?.detail || '未启动'
  });
  return result;
}

async function refreshPair() {
  if (!link || !link.state.endpoint) throw new Error('配对服务未启动');
  const response = await fetch(`${link.localEndpoint}/api/host/pair`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${link.token}` }
  });
  if (!response.ok) throw new Error(`刷新失败 ${response.status}`);
  const body = await response.json() as { code: string; expiresAt: number; payload: string; qr: string; altBaseUrl?: string };
  link.state.pair = { qr: body.qr, payload: body.payload, code: body.code, expiresAt: body.expiresAt, ...(body.altBaseUrl ? { altBaseUrl: body.altBaseUrl } : {}) };
  return link.state.pair;
}

async function unpair() {
  if (!link || !link.state.endpoint) throw new Error('配对服务未启动');
  const response = await fetch(`${link.localEndpoint}/api/host/unpair`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${link.token}` }
  });
  if (!response.ok) throw new Error(`断开失败 ${response.status}`);
  await refreshPair().catch(() => undefined);
  return true;
}

async function restart(name: 'link' | 'hub' | 'voice') {
  await stopAll();
  await startAll();
  return { name, ...info() };
}

function createTray() {
  const image = nativeImage.createFromPath(path.join(ASSETS, 'tray.png')).resize({ width: 18, height: 18 });
  tray = new Tray(image);
  tray.setToolTip('统子哥');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开统子哥', click: createWindow },
    { type: 'separator' },
    { label: '退出', click: () => { app.quit(); } }
  ]));
  tray.on('double-click', createWindow);
}

// One owner per Electron profile, including its tray, controller and service ports.
const ownsProfile = app.requestSingleInstanceLock();
if (!ownsProfile) app.quit();
app.on('second-instance', () => {
  if (window?.isMinimized()) window.restore();
  if (app.isReady()) createWindow();
});

app.whenReady().then(async () => {
  if (!ownsProfile) return;
  // Electron caches the macOS keychain service on first use. Initialize it
  // under the original package identity before changing the display name.
  if (process.platform === 'darwin') safeStorage.isEncryptionAvailable();
  app.setName('统子哥');
  app.setAppUserModelId('com.aimarket.workbench');
  repoRoot = path.resolve(ROOT, '..', '..');
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  settings = loadSettings(settingsFile);
  try { app.setLoginItemSettings({ openAtLogin: settings.ui.launchAtLogin }); } catch { /* 平台不支持时忽略 */ }
  const triggerRoot = path.join(path.dirname(settingsFile), 'triggers');
  try {
    const manager = new Integrations(triggerRoot,path.join(repoRoot,'plugins'),safeStorage);
    app.once('before-quit',()=>manager.close());
    const triggers = await startTriggers(triggerRoot, id => installedAgents(settings).some(a => a.id === id),
      async (binding, text, onAccepted, context) => {
        const agent = installedAgents(settings).find(a => a.id === binding.agentId);
        if (!controller || !agent?.connected) throw Object.assign(new Error(), { code: 'UNAVAILABLE' });
        // Load the same built adapter as Agent Hub, keeping the controller token in the main process.
        const { ControllerDialogue } = require(path.join(repoRoot, 'servers/agent-hub/dist/adapters/controller.js'));
        const dialogue = new ControllerDialogue({
          endpoint: controller.endpoint, token: controller.token, provider: agent.entry,
          createRequiresMessage: agent.createRequiresMessage, workspace: binding.workspace,
          sessionFile: path.join(triggerRoot, binding.id + '.json')
        });
        const { runMessage, configuredRouter, configuredDialogue } = require(path.join(repoRoot, 'servers/agent-hub/dist/routing/index.js'));
        const { UnconfiguredDialogue } = require(path.join(repoRoot, 'servers/agent-hub/dist/dialogue.js'));
        const router = configuredRouter(settings.model);
        const direct = configuredDialogue(settings.model) || new UnconfiguredDialogue();
        const { collectOutputs } = require(path.join(repoRoot, 'servers/agent-hub/dist/outputs.js'));
        const { cleanForSpeech } = require(path.join(repoRoot, 'servers/agent-hub/dist/skills.js'));
        const { prepareMedia } = require(path.join(repoRoot, 'servers/agent-hub/dist/media.js'));
        const { createVoiceTranscriber } = require(path.join(repoRoot, 'servers/agent-hub/dist/voice.js'));
        const transcriber = voice?.state.status === 'running' && ['audio', 'voiceText'].includes(context.kind || '')
          ? createVoiceTranscriber(resolveVoicePublicUrl(), voice.token) : null;
        const turn = await prepareMedia(context.kind, text, context.files, transcriber);
        context.setStop(() => dialogue.stopTurn(context.signal));
        let accepted = false;
        const { started, result, route } = await runMessage(router, {
          turn: { ...turn, kind: turn.fromVoice ? 'voice' : context.kind || 'text' },
          mode: settings.conversationMode, direct, agent: dialogue,
          notify: async (text: string) => context.notify(text),
          signal: context.signal, onPrompt: context.onPrompt,
          onAccepted: async () => { if (!accepted) onAccepted(); accepted = true; }
        });
        if (result.target === 'agent' && route?.target !== 'read') for (const file of collectOutputs(binding.workspace, result.text, started)) {
          context.addOutput(file.buffer, file.name, file.mime);
        }
        if (transcriber && turn.fromVoice) {
          try {
            const speech = cleanForSpeech(result.text);
            if (speech && speech.length <= 180) {
              const audio = await transcriber.synthesize(speech);
              if (audio.length <= 8 * 1024 * 1024) context.addOutput(audio, 'reply.wav', 'audio/wav');
            }
          } catch { /* Preserve the complete text when local TTS is unavailable. */ }
        }
        return result.text;
      }, 34210, id => Boolean(controller && !controller.snapshot().error && installedAgents(settings).some(a => a.id === id && a.connected)), manager);
    ipcMain.handle('triggers:list', triggers.list);
    ipcMain.handle('triggers:create', (_, input) => triggers.manage('create',input));
    ipcMain.handle('triggers:manage', (_, action, input) => triggers.manage(action,input));
    ipcMain.handle('triggers:copy', (_, id) => {
      const secret = triggers.secret(id);
      if (!secret) throw new Error('触发器不存在');
      clipboard.writeText(secret);
    });
    ipcMain.handle('triggers:remove', (_, id) => triggers.remove(id));
  } catch {
    ipcMain.handle('triggers:list', () => { throw new Error('无法读取触发器配置'); });
  }
  seedCharacters(repoRoot);
  ensureWorkspaces(settings);
  void startAll().catch(() => { /* Show startup failure in Agent state. */ });
  createWindow();
  createTray();

  async function testRequest(pathname: string, body?: unknown) {
    if (!hub?.state.endpoint) throw new Error('本地 Agent 服务正在启动，请稍后重试');
    const response = await fetch(`${hub.state.endpoint}${pathname}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${currentHubToken}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000)
    });
    const value = await response.json() as any;
    if (!response.ok) throw new Error(value.error || '读取测试结果失败');
    return value;
  }
  ipcMain.handle('workbench:agent:test:start', (_event, id: string) => {
    const agent = listAgents(settings).find(item => item.id === id);
    if (!agent) throw new Error('未知 Agent');
    return testRequest('/api/host/agent-tests', { agentId: agent.entry, workspace: agent.workspace });
  });
  ipcMain.handle('workbench:agent:test:read', (_event, id: string) => {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('无效测试标识');
    return testRequest(`/api/host/agent-tests/${id}`);
  });
  const chat = new DesktopChat(() => link);
  const chatHandler = (name: string, handler: (input: any) => unknown) => ipcMain.handle(`workbench:chat:${name}`, (event, input) => {
    if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('无效聊天窗口');
    return handler(input);
  });
  chatHandler('history', () => chat.history());
  chatHandler('status', () => chat.status());
  chatHandler('send', input => chat.send(input));
  chatHandler('stop-group', async receiptId => {
    const choice = await dialog.showMessageBox(window!, {type:'question', message:'停止这条回执对应的任务？',
      buttons:['取消','请求停止'],defaultId:0,cancelId:0});
    if (choice.response !== 1) return false;
    await chat.stopGroup(receiptId);
    return true;
  });
  chatHandler('prompt', input => chat.prompt(input));
  chatHandler('upload', input => chat.upload(input));
  chatHandler('file', id => chat.file(id));
  chatHandler('voice', agent => chat.voice(agent));
  chatHandler('save-file', async ({ id, name }) => {
    const file = await chat.file(id);
    const choice = await dialog.showSaveDialog(window!, { defaultPath: path.basename(String(name || '附件')) });
    if (choice.canceled || !choice.filePath) return false;
    await fs.promises.writeFile(choice.filePath, file.bytes);
    return true;
  });
  ipcMain.handle('workbench:info', () => info());
  ipcMain.handle('workbench:agents:refresh', async () => {
    await discoverAgents();
    ensureWorkspaces(settings);
    await syncAgents();
    return info();
  });
  ipcMain.handle('workbench:agent:connect', async (_event, id: string) => {
    const agent = installedAgents(settings).find(item => item.id === id);
    const current = controller;
    if (!agent || !current) throw new Error('找不到已安装的 Agent');
    if (agent.entry === 'codex') {
      await current.call('clients');
      const client = current.snapshot().clients.find(item => item.id === agent.entry);
      if (client?.connected || client?.checking) return info();
      if (client?.canInitializeDesktop) {
        const { response } = await dialog.showMessageBox({
          type: 'warning',
          buttons: ['取消', '确认初始化'],
          defaultId: 0,
          cancelId: 0,
          message: '初始化 Codex 桌面连接？',
          detail: client.confirmTaskState
            ? '部分任务状态无法自动核验。请先在 Codex 确认任务已结束。继续会正常重启 Codex，可能中断运行中的任务或待确认操作。'
            : '请先确认所有 Codex 桌面任务已结束。初始化会正常重启 Codex，保留账号和聊天记录。'
        });
        if (response !== 1 || controller !== current) return info();
        await current.call('initialize-desktop', agent.entry, {
          requestId: randomUUID(),
          confirmed: true, tasksConfirmed: true,
          ...(client.confirmTaskState ? { acknowledgeUnavailable: true } : {})
        });
        return info();
      }
    }
    await current.call('enable', agent.entry, { enabled: true });
    ensureWorkspaces(settings);
    await syncAgents();
    return info();
  });
  ipcMain.handle('workbench:select-directory', async (_event, current: string) => {
    const result = await dialog.showOpenDialog({ defaultPath: current, properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('workbench:settings:save', async (_event, value: Partial<WorkbenchSettings> & { clearModel?: boolean }) => {
    settings = saveSettings(settingsFile, value, settings);
    try { app.setLoginItemSettings({ openAtLogin: settings.ui.launchAtLogin }); } catch { /* 平台不支持时忽略 */ }
    ensureWorkspaces(settings);
    await stopAll();
    await startAll();
    return info();
  });
  ipcMain.handle('workbench:agent:update', async (_event, id: string, patch: Record<string, unknown>) => {
    const current = settings.agents[id] || {};
    settings = saveSettings(settingsFile, {
      agents: { ...settings.agents, [id]: { ...current, ...patch } }
    }, settings);
    ensureWorkspaces(settings);
    await syncAgents();
    return info();
  });
  ipcMain.handle('workbench:characters', () => listCharacters(repoRoot));
  ipcMain.handle('workbench:character:read', (_event, id: string) => {
    const view = readCharacter(repoRoot, id);
    if (!view) return null;
    return {
      ...view,
      voiceUrl: view.voicePath ? pathToFileURL(view.voicePath).href : '',
      actions: characterActions(repoRoot, id)
    };
  });
  ipcMain.handle('workbench:character:actions', (_event, id: string) => characterActions(repoRoot, id));
  ipcMain.handle('workbench:character:save', (_event, id: string, patch: unknown) => saveCharacter(repoRoot, id, patch as any));
  ipcMain.handle('workbench:phone-status', async () => {
    if (!link?.state.endpoint) return { phoneOnline: false, phoneTransport: 'offline' };
    try {
      const response = await fetch(`${link.localEndpoint}/api/host/status`, { headers: { Authorization: `Bearer ${link.token}` }, signal: AbortSignal.timeout(4000) });
      if (!response.ok) throw new Error('配对状态不可用');
      const body = await response.json() as { phoneOnline?: boolean; phoneTransport?: 'lan' | 'public' | 'offline' };
      const status = { phoneOnline: Boolean(body.phoneOnline), phoneTransport: body.phoneOnline ? body.phoneTransport || 'offline' : 'offline' as const };
      Object.assign(link.state, status);
      return status;
    } catch {
      const status = { phoneOnline: false, phoneTransport: 'offline' as const };
      Object.assign(link.state, status);
      return status;
    }
  });
  ipcMain.handle('workbench:pair:refresh', () => refreshPair());
  ipcMain.handle('workbench:pair:unpair', () => unpair());
  ipcMain.handle('workbench:diagnose', () => diagnose());
  ipcMain.handle('workbench:service:restart', (_event, name: 'link' | 'hub' | 'voice') => restart(name));
  ipcMain.handle('workbench:connector:prompt', (_event, agentId: string) => {
    const agent = listAgents(settings).find((item) => item.id === agentId);
    return connectorPrompt(agent?.name || agentId);
  });
  ipcMain.handle('workbench:open-path', (_event, target: string) => {
    if (typeof target !== 'string' || !target) return false;
    if (!fs.existsSync(target)) throw new Error('路径不存在');
    return shell.openPath(target);
  });
  ipcMain.handle('workbench:open-external', (_event, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return shell.openExternal(url);
    return false;
  });
});

app.on('activate', () => {
  if (ownsProfile && BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('window-all-closed', () => {
  // Keep the tray app alive; explicit quit is in the tray menu.
});

let quitting = false;
app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void stopAll().finally(() => app.quit());
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { void stopAll().finally(() => app.quit()); });
}
