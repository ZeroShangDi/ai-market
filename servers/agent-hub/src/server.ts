import copyText from './resources/server.json';
import { ModelRequestError } from './llm.js';
import type { CallHistory } from './dialogue.js';
import http from 'node:http';
import { URL } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { TaskStore } from './store.js';
import type { CreateTaskInput, TaskPatch } from './types.js';

function voiceFailure(error: unknown) {
  if (error instanceof ModelRequestError) return 'VOICE_MODEL_FAILED';
  const code = (error as {code?: unknown} | null)?.code;
  if (code === 'INVALID_TOOL_ARGUMENTS' || code === 'ROUTE_UNAVAILABLE') return 'VOICE_ROUTE_FAILED';
  if (code === 'OUTCOME_UNKNOWN') return 'VOICE_OUTCOME_UNKNOWN';
  return 'VOICE_TURN_FAILED';
}

const MAX_BODY = 256 * 1024;

interface HubOptions {
  dataDir: string;
  hostToken: string;
  host?: string;
  port?: number;
  version?: string;
  stopTurn?: (agent: string, id: string, memberId?: string) => Promise<boolean>;
  voiceGreeting?: (agent?: string) => Promise<string>;
  voiceTurn?: (text: string, agentId?: string, onText?: (text: string) => Promise<void>, signal?: AbortSignal, callId?: string, history?: CallHistory) => Promise<string>;
  routeTurn?: (text: string) => Promise<unknown>;
  /** 当前可接入的 Agent 列表，供 Workbench 读取 */
  agents?: () => unknown[];
  agentTests?: { start(agentId: string, workspace: string): unknown; get(id: string): unknown };
  configureAgents?: (agents: any[]) => Promise<void>;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function readBody(req: http.IncomingMessage, maxBody = MAX_BODY): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBody) {
        reject(Object.assign(new Error('BODY_TOO_LARGE'), { code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('INVALID_JSON'), { code: 'INVALID_JSON' })); }
    });
    req.on('error', reject);
  });
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createHubServer(options: HubOptions) {
  const host = options.host || '127.0.0.1';
  const port = options.port ?? 34200;
  const version = options.version || '0.1.0';
  const store = new TaskStore(`${options.dataDir}/hub.json`).load();
  let server: http.Server | null = null;
  let actualPort = port;
  let baseUrl = '';

  function auth(req: http.IncomingMessage): boolean {
    if (!options.hostToken) return false;
    const header = String(req.headers.authorization || '');
    return header.startsWith('Bearer ') && safeEqual(header.slice(7), options.hostToken);
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, {
        ok: true,
        service: 'agent-hub',
        version,
        tasks: store.list().length,
        agents: options.agents ? options.agents() : []
      });
    }

    if (url.pathname === '/api/host/stop-turn' && req.method === 'POST') {
      const token = process.env.LINK_STOP_TOKEN;
      if (!token || !safeEqual(req.headers.authorization || '', 'Bearer ' + token)) return json(res, 401, { ok: false });
      const body = await readBody(req);
      const ok = await options.stopTurn?.(body.agent, body.id, body.memberId);
      return json(res, ok ? 200 : 409, { ok: Boolean(ok) });
    }
    if (url.pathname === '/api/host/agent-tests' && req.method === 'POST') {
      if (!auth(req)) return json(res, 401, { error: 'UNAUTHORIZED' });
      if (!options.agentTests) return json(res, 503, { error: copyText.notReady });
      const body = await readBody(req);
      if (typeof body.agentId !== 'string' || !/^[a-z0-9_-]{1,40}$/i.test(body.agentId) || typeof body.workspace !== 'string' || !body.workspace || body.workspace.length > 4096) return json(res, 400, { error: 'INVALID_TEST_INPUT' });
      return json(res, 202, options.agentTests.start(body.agentId, body.workspace));
    }
    const testMatch = url.pathname.match(/^\/api\/host\/agent-tests\/([a-f0-9-]{36})$/);
    if (testMatch && req.method === 'GET') {
      if (!auth(req)) return json(res, 401, { error: 'UNAUTHORIZED' });
      const report = options.agentTests?.get(testMatch[1]);
      return report ? json(res, 200, report) : json(res, 404, { error: copyText.missingTest });
    }

    if (url.pathname === '/api/host/agents' && req.method === 'POST') {
      if (!auth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      if (!options.configureAgents) return json(res, 404, { ok: false, error: 'NOT_SUPPORTED' });
      const body = await readBody(req, 12 * 1024 * 1024);
      if (!Array.isArray(body.agents) || body.agents.length > 100 || body.agents.some((item: any) => !item || !/^[a-z0-9_-]{1,40}$/i.test(item.id))) return json(res, 400, { ok: false, error: 'INVALID_AGENTS' });
      await options.configureAgents(body.agents);
      return json(res, 200, { ok: true, agents: options.agents?.() || [] });
    }

    if (url.pathname === '/api/host/agents' && req.method === 'GET') {
      if (!auth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      return json(res, 200, { ok: true, agents: options.agents ? options.agents() : [] });
    }

    if (url.pathname === '/api/host/status' && req.method === 'GET') {
      if (!auth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      return json(res, 200, {
        ok: true,
        service: 'agent-hub',
        version,
        tasks: store.list().length,
        hostAuth: true
      });
    }

    if (url.pathname === '/api/route' && req.method === 'POST') {
      if (!auth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req) as { text?: string };
      const text = String(body.text || '').trim();
      if (!text) return json(res, 400, { ok: false, error: 'EMPTY_TEXT' });
      return json(res, 200, { ok: true, route: options.routeTurn ? await options.routeTurn(text) : null });
    }

    if (url.pathname === '/api/voice/greeting' && req.method === 'POST') {
      if (!auth(req)) return json(res, 401, {ok:false});
      if (!options.voiceGreeting) return json(res, 503, {ok:false});
      try {
        const body = await readBody(req) as {agent?:string};
        return json(res, 200, {ok:true,text:await options.voiceGreeting(body.agent)});
      } catch { return json(res, 503, {ok:false}); }
    }
    if (url.pathname === '/api/voice/turn' && req.method === 'POST') {
      if (!auth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      if (!options.voiceTurn) return json(res, 503, { ok: false, error: 'VOICE_TURN_UNAVAILABLE' });
      try {
        const body = await readBody(req) as { text?: string; agent?: string; callId?: string; history?: unknown; stream?: boolean };
        const text = String(body.text || '').trim();
        if (!text) return json(res, 400, { ok: false, error: 'EMPTY_TEXT' });
        const history: CallHistory = [];
        if (typeof body.callId === 'string' && body.callId && Array.isArray(body.history)) {
          let remaining = 24000;
          for (const row of body.history.slice(0, 256)) {
            if ((row?.role === 'user' || row?.role === 'assistant') && typeof row.content === 'string') {
              const content = Array.from(row.content as string).slice(0, 1500);
              remaining -= content.length;
              if (remaining < 0) break;
              history.push({ role: row.role, content: content.join('') });
            }
          }
        }
        if (body.stream) {
          const controller = new AbortController();
          res.on('close', () => controller.abort());
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
          res.flushHeaders();
          const write = async (event: unknown) => {
            controller.signal.throwIfAborted();
            res.write(JSON.stringify(event) + '\n');
          };
          try {
            const answer = await options.voiceTurn(text, body.agent, chunk => write({ type: 'delta', text: chunk }), controller.signal, body.callId, history);
            await write({ type: 'done', text: answer });
          } catch (error) {
            if (!res.destroyed) res.write(JSON.stringify({ type: 'error', error: voiceFailure(error) }) + '\n');
          } finally { res.end(); }
          return;
        }
        return json(res, 200, { ok: true, text: await options.voiceTurn(text, body.agent, undefined, undefined, body.callId, history) });
      } catch (error: any) {
        return json(res, 502, { ok: false, error: voiceFailure(error) });
      }
    }

    if (url.pathname === '/api/tasks' && req.method === 'GET') {
      if (!auth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      return json(res, 200, { ok: true, tasks: store.list() });
    }

    if (url.pathname === '/api/tasks' && req.method === 'POST') {
      if (!auth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      try {
        const body = await readBody(req) as CreateTaskInput;
        const task = store.create(body);
        return json(res, 201, { ok: true, task });
      } catch (error: any) {
        return json(res, error.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: error.message || 'INVALID_REQUEST' });
      }
    }

    const match = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (match) {
      if (!auth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const id = decodeURIComponent(match[1]);
      if (req.method === 'GET') {
        const task = store.get(id);
        return task ? json(res, 200, { ok: true, task }) : json(res, 404, { ok: false, error: 'NOT_FOUND' });
      }
      if (req.method === 'PATCH') {
        try {
          const patch = await readBody(req) as TaskPatch;
          const task = store.update(id, patch);
          return task ? json(res, 200, { ok: true, task }) : json(res, 404, { ok: false, error: 'NOT_FOUND' });
        } catch (error: any) {
          return json(res, error.message === 'INVALID_STATUS' ? 400 : 400, { ok: false, error: error.message || 'INVALID_REQUEST' });
        }
      }
    }

    return json(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  return {
    get baseUrl() { return baseUrl; },
    get port() { return actualPort; },
    store,
    async start() {
      server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://agent-hub.local');
        void route(req, res, url).catch((error) => {
          if (!res.headersSent) json(res, 500, { ok: false, error: 'INTERNAL' });
          else res.end();
          void error;
        });
      });
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(port, host, () => {
          server!.off('error', reject);
          const address = server!.address();
          actualPort = typeof address === 'object' && address ? address.port : port;
          baseUrl = `http://${host}:${actualPort}`;
          resolve();
        });
      });
      return { port: actualPort, baseUrl };
    },
    async stop() {
      if (!server) return;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  };
}
