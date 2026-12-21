import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { accessSync, constants, existsSync } from 'node:fs';
import { setControllerClients } from './agents';

export interface ControllerClient {
  id: string; installed: boolean; configured: boolean; connected: boolean; running: boolean; checking?: boolean; available: boolean; enabled: boolean; reason: string;
  canInitializeDesktop?: boolean; confirmTaskState?: boolean;
}

export function controllerPython(source: string, configured = process.env.CMB_PYTHON): string {
  if (configured) return configured;
  const environment = path.join(source, '.venv');
  if (!existsSync(environment)) return 'python3';
  const python = process.platform === 'win32'
    ? path.join(environment, 'Scripts', 'python.exe')
    : path.join(environment, 'bin', 'python');
  try {
    accessSync(python, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
  } catch {
    throw new Error('CMB 本地 Python 环境不完整，请重新准备 .venv 或设置 CMB_PYTHON');
  }
  return python;
}

export async function startController(repoRoot: string, onChanged: () => void = () => {}) {
  const token = randomBytes(32).toString('base64url');
  const source = process.env.CMB_SOURCE_ROOT || path.join(repoRoot, 'servers', 'codex-mobile-bridge');
  const child = spawn(controllerPython(source), [path.join(repoRoot, 'plugins', 'cmb-controller', 'controller.py')], {
    env: { ...process.env, CMB_SOURCE_ROOT: source }, stdio: ['pipe', 'pipe', 'pipe']
  });
  let endpoint = '';
  let failure = '';
  let clients: ControllerClient[] = [];
  const errors = new Map<string, string>();
  child.stderr.on('data', () => { /* Never publish runtime diagnostics containing local data. */ });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CMB 控制器启动超时')), 15000);
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk.toString();
      for (const line of buffer.split('\n').slice(0, -1)) {
        try { const value = JSON.parse(line); if (value.endpoint) { endpoint = value.endpoint; clearTimeout(timer); resolve(); } } catch { /* CMB diagnostics are not protocol messages. */ }
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', () => { clearTimeout(timer); failure = 'CMB 控制器已停止'; reject(new Error(failure)); });
  });
  child.stdin.end(JSON.stringify({ token, dataDir: process.env.CMB_DATA_DIR || path.join(source, '.local') }) + '\n');
  try { await ready; } catch (error) { child.kill(); throw error; }
  async function call(action: string, provider?: string, body: Record<string, unknown> = {}) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, provider, body }), signal: AbortSignal.timeout(150000)
    });
    const value = await response.json() as any;
    if (!response.ok || value?.error) throw new Error(value?.error || 'CMB 控制失败');
    if (Array.isArray(value.clients)) {
      clients = value.clients;
      setControllerClients(clients);
      onChanged();
      for (const client of clients) if (client.available) errors.delete(client.id);
    }
    if (provider) errors.delete(provider);
    failure = '';
    return value;
  }
  let refreshing = false;
  const timer = setInterval(() => {
    if (refreshing) return;
    refreshing = true;
    call('clients').catch(error => { failure = error.message; }).finally(() => { refreshing = false; });
  }, 10000);
  return {
    endpoint, token, call,
    snapshot: () => ({ clients, error: failure, errors }),
    setError: (error: unknown, provider?: string) => {
      const detail = error instanceof Error ? error.message : String(error);
      if (provider) errors.set(provider, detail); else failure = detail;
    },
    stop() {
      clearInterval(timer);
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      return new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 7000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.kill('SIGTERM');
      });
    }
  };
}
