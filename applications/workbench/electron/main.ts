import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell } from 'electron';
import { startAgentLink, startHub, startVoice, type HubHandle, type LinkHandle, type VoiceHandle } from './services';
import { loadSettings, publicSettings, saveSettings, type WorkbenchSettings } from './settings';
import { enabledAgents, ensureWorkspaces, hubAgentConfig, listAgents } from './agents';
import { characterActions, listCharacters, readCharacter, saveCharacter, seedCharacters } from './characters';
import { connectorPrompt, connectorState } from './plugins';

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let hub: HubHandle | null = null;
let link: LinkHandle | null = null;
let voice: VoiceHandle | null = null;
let settings: WorkbenchSettings;
let settingsFile = '';
let repoRoot = '';
let starting: Promise<void> | null = null;

const ROOT = path.resolve(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');

function resolveVoicePublicUrl(): string {
  if (settings?.network.voicePublicUrl) return settings.network.voicePublicUrl;
  if (process.env.VOICE_PUBLIC_URL) return process.env.VOICE_PUBLIC_URL;
  const port = process.env.VOICE_PORT || '48093';
  try {
    const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 5000 }));
    const dns = String(status?.Self?.DNSName || '').replace(/\.$/, '');
    if (dns) return `https://${dns}:${port}`;
  } catch {
    // Tailscale is optional for LAN-only chat.
  }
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
    title: 'AI Market Workbench',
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
    if (process.env.WORKBENCH_SKIP_SERVICES === '1') return;
    process.env.VOICE_PUBLIC_URL = resolveVoicePublicUrl();
    const hubToken = randomBytes(24).toString('base64url');
    const hubPort = 34200;
    if (settings.voice.enabled && process.env.WORKBENCH_SKIP_VOICE !== '1') {
      voice = startVoice(repoRoot, { hubUrl: `http://127.0.0.1:${hubPort}`, hubToken });
    }
    debug('voice started, starting link');
    const linkDataDir = process.env.WORKBENCH_LINK_DATA_DIR || path.join(app.getPath('userData'), 'agent-link');
    try { fs.mkdirSync(linkDataDir, { recursive: true, mode: 0o700 }); } catch { /* 由服务自己报错 */ }
    link = startAgentLink(
      repoRoot,
      { url: process.env.VOICE_PUBLIC_URL, token: voice?.token },
      {
        port: settings.network.port,
        dataDir: linkDataDir,
        publicUrl: settings.network.publicUrl,
        desktopName: settings.desktopName,
        agents: enabledAgents(settings).map((agent) => ({ id: agent.id, name: agent.name, icon: agent.icon, kind: agent.kind }))
      }
    );
    debug('link spawned');
    await link.ready;
    debug('link ready');
    hub = startHub(
      repoRoot,
      link,
      settings.model,
      { url: process.env.VOICE_PUBLIC_URL, token: voice?.token },
      {
        port: hubPort,
        token: hubToken,
        agents: hubAgentConfig(settings),
        desktopName: settings.desktopName,
        cmb: settings.cmb
      }
    );
    debug('hub spawned');
  })().catch((error) => { debug('startAll error ' + (error?.stack || error)); throw error; }).finally(() => { starting = null; });
  return starting;
}

function stopAll(): void {
  hub?.stop();
  link?.stop();
  voice?.stop();
  hub = null;
  link = null;
  voice = null;
}

function agentViews() {
  return listAgents(settings).map((agent) => {
    const runtime = link?.state.agents?.find((item) => item.id === agent.id);
    const connector = connectorState(repoRoot, agent.id, Boolean(runtime) && link?.state.status === 'running');
    return {
      ...agent,
      runtime: runtime ? { connected: link?.state.status === 'running', state: 'ready' as const } : null,
      connector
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
      name: 'AI Market Workbench',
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
  const response = await fetch(`${link.state.endpoint}/api/host/pair`, {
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
  const response = await fetch(`${link.state.endpoint}/api/host/unpair`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${link.token}` }
  });
  if (!response.ok) throw new Error(`断开失败 ${response.status}`);
  await refreshPair().catch(() => undefined);
  return true;
}

async function restart(name: 'link' | 'hub' | 'voice') {
  stopAll();
  await startAll();
  return { name, ...info() };
}

function createTray() {
  const image = nativeImage.createFromPath(path.join(ASSETS, 'tray.png')).resize({ width: 18, height: 18 });
  tray = new Tray(image);
  tray.setToolTip('AI Market Workbench');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开工作台', click: createWindow },
    { type: 'separator' },
    { label: '退出', click: () => { app.quit(); } }
  ]));
  tray.on('double-click', createWindow);
}

app.whenReady().then(async () => {
  app.setAppUserModelId('com.aimarket.workbench');
  repoRoot = path.resolve(ROOT, '..', '..');
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  settings = loadSettings(settingsFile);
  try { app.setLoginItemSettings({ openAtLogin: settings.ui.launchAtLogin }); } catch { /* 平台不支持时忽略 */ }
  seedCharacters(repoRoot);
  ensureWorkspaces(settings);
  await startAll();
  createWindow();
  createTray();

  ipcMain.handle('workbench:info', () => info());
  ipcMain.handle('workbench:settings:save', async (_event, value: Partial<WorkbenchSettings>) => {
    settings = saveSettings(settingsFile, value, settings);
    try { app.setLoginItemSettings({ openAtLogin: settings.ui.launchAtLogin }); } catch { /* 平台不支持时忽略 */ }
    ensureWorkspaces(settings);
    stopAll();
    await startAll();
    return info();
  });
  ipcMain.handle('workbench:agent:update', async (_event, id: string, patch: Record<string, unknown>) => {
    const current = settings.agents[id] || {};
    settings = saveSettings(settingsFile, {
      agents: { ...settings.agents, [id]: { ...current, ...patch } }
    }, settings);
    ensureWorkspaces(settings);
    stopAll();
    await startAll();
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
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('window-all-closed', () => {
  // Keep the tray app alive; explicit quit is in the tray menu.
});

app.on('before-quit', () => {
  stopAll();
});
