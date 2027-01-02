import { phoneChat } from './phone-chat.js';
import { problem, validAnswers } from './channel.js';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { PhoneStore } from './store.js';
import { PairingSessions } from './pairing.js';
import { qrSvg } from './qr.js';
import { renderPairPage } from './page.js';
import { PhoneControl } from './control.js';
import { FileStore } from './files.js';
import type { AgentDescriptor, ApprovalRequest, Attachment, PairingDecision, PhoneLink, PhoneLinkOptions, PromptAnswer, QuestionRequest, ReplySource, StoredMessage } from './types.js';

const GROUP = '@workgroup';
const COORDINATOR = '@coordinator';

function normalizeAgents(input: AgentDescriptor[] | undefined, fallbackName = 'dsh', fallbackIcon = 'dsh'): AgentDescriptor[] {
  const rows: AgentDescriptor[] = [];
  for (const item of input || []) {
    const id = String(item?.id || '').trim().slice(0, 40);
    if (!id || id === GROUP || id === '@all' || id === '@coordinator' || rows.some((row) => row.id === id)) continue;
    rows.push({
      id,
      name: String(item.name || id).trim().slice(0, 40) || id,
      icon: String(item.icon || id).slice(0, String(item.icon || '').startsWith('data:image/') ? 2 * 1024 * 1024 : 2048),
      ...(item.kind ? { kind: String(item.kind).slice(0, 20) } : {}),
      state: item.state === 'stopped' || item.state === 'error' ? item.state : 'ready',
      ...(item.detail ? { detail: String(item.detail).slice(0, 200) } : {})
    });
  }
  if (input !== undefined) return rows;
  return [{ id: 'dsh', name: fallbackName, icon: fallbackIcon, state: 'ready' }];
}

function loadInstance(dataDir: string): string {
  const file = path.join(dataDir, 'instance.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { instance?: unknown };
    if (raw?.instance) return String(raw.instance);
  } catch {
    // 首次启动或文件缺失，下面生成
  }
  const instance = randomUUID();
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ instance }), { mode: 0o600 });
  } catch {
    // 实例 ID 只用于外网自检，写不进去不阻塞启动
  }
  return instance;
}

const MAX_BODY = 64 * 1024;
const WAIT_MAX_MS = 25000;
const MAX_TEXT = 4000;
const MAX_FILE = 25 * 1024 * 1024;

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Agent-Link-Transport',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(data);
}

function html(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req: http.IncomingMessage, limit = MAX_BODY): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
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

function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('FILE_TOO_LARGE'), { code: 'FILE_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readJsonLarge(req: http.IncomingMessage, limit: number): Promise<any> {
  return readRaw(req, limit).then((buffer) => JSON.parse(buffer.toString('utf8'))).catch((error) => {
    if (error.code) throw error;
    throw Object.assign(new Error('INVALID_JSON'), { code: 'INVALID_JSON' });
  });
}

function parseMultipart(buffer: Buffer, contentType: string): { buffer: Buffer; name: string; mime: string } | null {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = match?.[1] || match?.[2]?.trim();
  if (!boundary) return null;
  const delimiter = Buffer.from(`--${boundary}`);
  let cursor = buffer.indexOf(delimiter);
  while (cursor >= 0) {
    const headerStart = cursor + delimiter.length + 2;
    const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), headerStart);
    if (headerEnd < 0) return null;
    const headers = buffer.subarray(headerStart, headerEnd).toString('utf8');
    const next = buffer.indexOf(delimiter, headerEnd + 4);
    if (next < 0) return null;
    let end = next;
    if (buffer[end - 2] === 13 && buffer[end - 1] === 10) end -= 2;
    if (/filename=/i.test(headers)) {
      const nameMatch = /filename="([^"]*)"/i.exec(headers) || /filename=([^;\r\n]+)/i.exec(headers);
      const mimeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
      return {
        buffer: buffer.subarray(headerEnd + 4, end),
        name: decodeURIComponent(nameMatch?.[1] || 'file'),
        mime: mimeMatch?.[1]?.trim() || 'application/octet-stream'
      };
    }
    cursor = next;
  }
  return null;
}

/** 选一个局域网 IPv4；没有则退回 127.0.0.1（仅本机可见）。 */
export function lanAddress() {
  const candidates = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      candidates.push({ name, address: item.address });
    }
  }
  const preferred = candidates.find((c) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(c.address));
  return (preferred || candidates[0] || { address: '127.0.0.1' }).address;
}

function safeEqual(a: unknown, b: unknown): boolean {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

async function requestVoiceTicket(url: URL, token: string, agent: string, localPort: number) {
  const payload = JSON.stringify({ tenant: '0', user: '0', device: '0', agent });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const signal = AbortSignal.timeout(12000);
  if (!localPort) {
    const response = await fetch(url, { method: 'POST', headers, body: payload, signal });
    const body = await response.json() as { ticket?: string };
    if (!response.ok || !body.ticket) throw new Error(`voice ${response.status}`);
    return body.ticket;
  }

  const transport = url.protocol === 'https:' ? https : http;
  return new Promise<string>((resolve, reject) => {
    const request = transport.request(url, {
      method: 'POST',
      hostname: '127.0.0.1',
      port: localPort,
      servername: url.hostname,
      headers: { ...headers, 'Content-Length': Buffer.byteLength(payload) },
      signal
    }, async response => {
      try {
        let raw = '';
        response.setEncoding('utf8');
        for await (const chunk of response) {
          raw += chunk;
          if (raw.length > 8192) throw new Error('voice response too large');
        }
        const body = JSON.parse(raw) as { ticket?: string };
        if (response.statusCode !== 200 || !body.ticket) throw new Error(`voice ${response.statusCode}`);
        resolve(body.ticket);
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
    request.end(payload);
  });
}

/**
 * 局域网配对与消息服务（宿主无关，DSH 插件只负责注入/回传）。
 */
export function createPhoneServer(options: PhoneLinkOptions): PhoneLink {
  const {
    dataDir,
    desktopName = 'AI Market Workbench',
    agents: providedAgents,
    agentName = 'dsh',
    agentIcon = 'dsh',
    publicUrl = '',
    port = 34120,
    host = '0.0.0.0',
    onMessage = async () => {},
    log = () => {},
    hostToken: providedHostToken,
    voiceUrl = '',
    voiceLocalPort = 0,
    voiceHostToken = ''
  } = options;
  const hostToken = providedHostToken || randomBytes(24).toString('base64url');
  const instance = loadInstance(dataDir);
  const store = new PhoneStore(path.join(dataDir, 'phone-link.json')).load();
  store.ensureAgents(normalizeAgents(undefined, agentName, agentIcon));
  let agents = providedAgents !== undefined
    ? store.setAgents(normalizeAgents(providedAgents, agentName, agentIcon))
    : store.agents();

  // Keep the complete host directory internally; advertise only usable entries to phones.
  let directoryExpired = false;
  let directoryTimer: NodeJS.Timeout | undefined;
  const availableAgents = () => directoryExpired ? [] : agents.filter(item => !item.state || item.state === 'ready');
  const directory = () => directoryExpired ? agents.map(item => ({ ...item, state: 'stopped' as const })) : agents;
  const notifyDirectory = () => log('info', `workbench-agents:${JSON.stringify(directory().map(({ id, state }) => ({ id, state })))}`);
  const altBase = publicUrl && /^https?:\/\//i.test(publicUrl) ? publicUrl.replace(/\/+$/, '') : '';

  function defaultAgent(): string {
    return agents[0]?.id || 'dsh';
  }

  function resolveAgent(raw: unknown): string {
    const id = String(raw || '').trim().slice(0, 40);
    return id === COORDINATOR || id === GROUP || agents.some((item) => item.id === id) ? id : defaultAgent();
  }

  function agentQuery(url: URL): string | undefined {
    return url.searchParams.get('agent')?.trim().slice(0, 40) || undefined;
  }
  const files = new FileStore(path.join(dataDir, 'files')).load();
  const sessions = new PairingSessions();
  const pageKey = randomBytes(16).toString('hex');
  const waiters = new Set<{ after: number; res: http.ServerResponse; timer: NodeJS.Timeout; pairing: string; agent?: string }>();
  const hostWaiters = new Set<{ after: number; res: http.ServerResponse; timer: NodeJS.Timeout }>();
  let desktopLastSeen = 0;
  const desktopOnline = () => desktopLastSeen > 0 && Date.now() - desktopLastSeen < 45000;
  const approvals = new Map<string, { finish: (decision: PairingDecision) => void; timer?: NodeJS.Timeout; agent: string; pairing: string }>();
  const questions = new Map<string, { finish: (answers: PromptAnswer[] | null) => void; timer?: NodeJS.Timeout; agent: string; pairing: string; list: QuestionRequest['questions']; managed: boolean; confirmDelivery: boolean }>();
  const deliveryTimers = new Map<string, NodeJS.Timeout>();
  const promptConnections = new Map<http.ServerResponse, string>();
  const claimHits = new Map<string, { count: number; reset: number }>();
  let server: http.Server | null = null;
  let actualPort = port;
  let baseUrl = '';
  let addressTimer: NodeJS.Timeout | undefined;
  let session = sessions.create();

  function fileType(mime: string): 'image' | 'audio' | 'file' {
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('audio/') || mime.startsWith('video/')) return 'audio';
    return 'file';
  }

  /** 宿主回传的路由来源只保留约定的短字段，避免任意对象写入消息存储。 */
  function replySource(input: unknown): ReplySource | undefined {
    if (!input || typeof input !== 'object') return undefined;
    const value = input as Record<string, unknown>;
    const target = value.target === 'agent' ? 'agent' : value.target === 'direct' ? 'direct' : undefined;
    if (!target) return undefined;
    const backend = typeof value.backend === 'string' ? value.backend.slice(0, 40) : '';
    const reason = typeof value.reason === 'string' ? value.reason.slice(0, 80) : '';
    const taskId = typeof value.taskId === 'string' ? value.taskId.slice(0, 128) : '';
    const taskStatus = value.taskStatus;
    const task = taskId && (taskStatus === 'processing' || taskStatus === 'waiting' || taskStatus === 'completed' || taskStatus === 'failed' || taskStatus === 'interrupted')
      ? { taskId, taskStatus } as Pick<ReplySource, 'taskId' | 'taskStatus'>
      : taskId && taskStatus === undefined ? { taskId } : {};
    const memberId = typeof value.memberId === 'string' ? value.memberId.slice(0, 40) : '';
    const taskTitle = typeof value.taskTitle === 'string' ? value.taskTitle.trim().slice(0, 32) : '';
    return { target, ...task, ...(taskTitle ? {taskTitle} : {}), ...(memberId ? { memberId } : {}), ...(backend ? { backend } : {}), ...(reason ? { reason } : {}) };
  }

  function resolveAttachments(input: unknown): Attachment[] {
    if (!Array.isArray(input)) return [];
    const result: Attachment[] = [];
    for (const item of input) {
      const id = typeof item === 'string' ? item : (item && typeof item === 'object' && 'id' in item ? String((item as { id: unknown }).id) : '');
      if (!Object.hasOwn(files.data.files, id)) throw problem('ATTACHMENT_NOT_FOUND');
      const file = files.get(id);
      if (!file) throw Object.assign(new Error('ATTACHMENT_NOT_FOUND'), { code: 'ATTACHMENT_NOT_FOUND' });
      result.push(file);
    }
    return result;
  }

  let phoneLastSeen = 0;
  let phoneTransport: 'lan' | 'public' | 'offline' = 'offline';
  const activityByAgent: Record<string, { state: 'thinking' | 'idle'; updatedAt: number }> = {};
  function touchPhone(req: http.IncomingMessage) {
    phoneLastSeen = Date.now();
    const transport = req.headers['x-agent-link-transport'];
    if (transport === 'lan' || transport === 'public') phoneTransport = transport;
    else if (altBase && req.headers.host === new URL(altBase).host) phoneTransport = 'public';
    else if (baseUrl && req.headers.host === new URL(baseUrl).host) phoneTransport = 'lan';
    else phoneTransport = 'offline';
  }
  function notifyBinding() {
    chatSocket.reset();
    const pairing = store.pairing();
    for (const [response, owner] of promptConnections) {
      if (owner !== pairing?.tokenHash) response.destroy();
    }
    log('info', `workbench-binding:${JSON.stringify({ paired: Boolean(pairing), device: pairing ? { name: pairing.name, pairedAt: pairing.pairedAt } : null })}`);
  }

  function promptSignal(response: http.ServerResponse, managed: boolean): AbortSignal | undefined {
    if (!managed) return undefined;
    const cancellation = new AbortController();
    const pairing = store.pairing();
    if (pairing) promptConnections.set(response, pairing.tokenHash);
    response.once('close', () => {
      promptConnections.delete(response);
      cancellation.abort();
    });
    return cancellation.signal;
  }
  function auth(req: http.IncomingMessage) {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const pairing = store.pairing();
    if (!token || !pairing) return null;
    if (!safeEqual(sessions.verify(token), pairing.tokenHash)) return null;
    touchPhone(req);
    return pairing;
  }

  const control = new PhoneControl(req => Boolean(auth(req)), path.join(dataDir, 'control-receipts.json'), linkAddresses);

  const stopToken = process.env.LINK_STOP_TOKEN;
  const hubPort = Number(process.env.LINK_HUB_PORT);
  async function stopExecution(agent: string, id: string, memberId?: string) {
    if (!stopToken || !Number.isInteger(hubPort) || hubPort < 1 || hubPort > 65535) return false;
    try {
      const response = await fetch(`http://127.0.0.1:${hubPort}/api/host/stop-turn`, {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(10000),
        headers:{Authorization:'Bearer ' + stopToken,'Content-Type':'application/json'},
        body:JSON.stringify({agent,id,memberId})
      });
      return response.ok && (await response.json() as {ok?:boolean})?.ok === true;
    } catch { return false; }
  }
  const chatSocket = phoneChat({
    dir: dataDir,
    authenticate: req => auth(req)?.tokenHash,
    owner: () => store.pairing()?.tokenHash,
    known: agent => agents.some(item => item.id === agent),
    online: agent => availableAgents().some(item => item.id === agent),
    status: async () => ({ workgroup: true, coordinator: true, ...(await pairStatus()), ...linkAddresses(), agents: availableAgents(), cursor: cursor() }),
    page: (owner, agent, after) => ({ messages: phoneMessages(after, agent, owner), cursor: cursor() }),
    files: resolveAttachments,
    prepare(input) {
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      const attachments = resolveAttachments(input.attachments).map(file => file.id);
      if ((!text && !attachments.length) || text.length > MAX_TEXT) throw problem('INVALID_MESSAGE');
      return { text, requestId: input.requestId, attachments,
        kind: ['audio','image','file'].includes(input.kind) ? input.kind : 'text',
        ...(Number.isFinite(input.duration) && input.duration > 0 && input.duration <= 86400 ? { duration: Math.ceil(input.duration) } : {}) };
    },
    dispatch(agent, job) {
      const message = store.append({ agent, direction: 'in', text: job.text, type: job.kind,
        attachments: resolveAttachments(job.attachments), duration: job.duration, clientId: job.requestId,
        id: job.id, channelTurn: true });
      flushHostWaiters();
      Promise.resolve(onMessage({ ...message, device: store.pairing()?.name || '' })).catch(() => {});
    },
    respond(owner, agent, input) {
      if (input.type === 'approval') {
        if (approvals.get(input.id)?.agent !== agent || !['allow','deny'].includes(input.decision)) return false;
        return decideApproval(input.id, input.decision, owner);
      }
      return questions.get(input.id)?.agent === agent && answerQuestion(input.id, input.answers, owner);
    }
  }, stopExecution);
  let chatTimer: NodeJS.Timeout;

  function linkAddresses() {
    const localOnly = (host === '0.0.0.0' || host === '::') && baseUrl.startsWith('http://127.0.0.1:');
    return { baseUrl: localOnly ? undefined : baseUrl, altBaseUrl: altBase, instance };
  }

  function refreshLinkAddress() {
    const address = host === '0.0.0.0' || host === '::' ? lanAddress() : host;
    const nextUrl = `http://${address.includes(':') ? `[${address}]` : address}:${actualPort}`;
    if (nextUrl === baseUrl) return;
    const previous = baseUrl;
    baseUrl = nextUrl;
    if (previous) {
      control.publishAddresses();
      log('info', `workbench-network:${baseUrl}`);
    }
  }

  function fileAuth(req: http.IncomingMessage, url: URL) {
    const pairing = auth(req);
    if (pairing) return pairing;
    const token = url.searchParams.get('token') || '';
    const current = store.pairing();
    if (!token || !current) return null;
    return safeEqual(sessions.verify(token), current.tokenHash) ? current : null;
  }

  function cursor(): number {
    return store.cursor();
  }

  function flushHostWaiters(): void {
    for (const waiter of [...hostWaiters]) {
      const rows = store.after(waiter.after).filter((m) => m.direction === 'in');
      if (!rows.length) continue;
      hostWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      json(waiter.res, 200, { messages: rows, cursor: cursor() });
    }
  }

  function hostAuth(req: http.IncomingMessage): boolean {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    return Boolean(token) && safeEqual(token, hostToken);
  }

  function flushWaiters(): void {
    chatSocket.flush();
    const pairing = store.pairing()?.tokenHash;
    for (const waiter of [...waiters]) {
      const isCurrent = waiter.pairing === pairing;
      const rows = isCurrent ? phoneMessages(waiter.after, waiter.agent, waiter.pairing).filter(m => m.direction === 'out') : [];
      if (isCurrent && !rows.length) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      if (isCurrent) json(waiter.res, 200, { messages: rows, cursor: cursor() });
      else json(waiter.res, 401, { ok: false, error: 'UNAUTHORIZED', instance });
    }
  }

  function phoneMessages(after: number, agent: string | undefined, pairing: string) {
    const owner = store.pairing();
    if (!owner || owner.tokenHash !== pairing) return [];
    return store.after(after, agent).filter(message => {
      if (message.type === 'approval') return approvals.get(message.approvalId || '')?.pairing === pairing;
      if (message.type === 'question' || message.type === 'question-result') return message.pairingId === owner.id;
      return true;
    }).map(({ pairingId, ...message }) => message);
  }

  async function pairStatus() {
    refreshLinkAddress();
    const pairing = store.pairing();
    const active = sessions.get();
    return {
      phoneOnline: Boolean(pairing) && Date.now() - phoneLastSeen < 45000,
      phoneTransport: Boolean(pairing) && Date.now() - phoneLastSeen < 45000 ? phoneTransport : 'offline',
      activityByAgent: Object.fromEntries(Object.entries(activityByAgent).map(([id, activity]) => [id,
        activity.state === 'thinking' && Date.now() - activity.updatedAt > 120000
          ? { state: 'idle', updatedAt: activity.updatedAt } : activity])),
      paired: Boolean(pairing),
      device: pairing ? { name: pairing.name, pairedAt: pairing.pairedAt } : null,
      code: active?.code || null,
      expiresAt: active?.expiresAt || null,
      baseUrl,
      ...(altBase ? { altBaseUrl: altBase } : {}),
      instance,
      desktop: { name: desktopName },
      agents: directory(),
      agent: { name: agents[0]?.name || agentName, icon: agents[0]?.icon || agentIcon }
    };
  }

  function pairPayload(): string {
    refreshLinkAddress();
    // 用短的 http 链接，二维码密度低、普通扫码器也能识别；App 解析后取 origin 作为 base。
    const params = new URLSearchParams({
      v: '1',
      c: session.code,
      s: session.secret,
      n: desktopName,
      // Custom images travel in the authenticated directory, never inside a QR payload.
      i: /^(dsh|codex|claude)$/.test(agents[0]?.icon || '') ? agents[0].icon : agentIcon,
      ...(altBase ? { alt: altBase } : {})
    });
    return `${baseUrl}/p?${params.toString()}`;
  }

  function page(): string {
    return renderPairPage({
      agentName,
      code: session.code,
      expiresAt: session.expiresAt,
      qr: qrSvg(pairPayload(), { scale: 8, ecl: 'L' }),
      payload: pairPayload(),
      pageKey,
      baseUrl
    });
  }

  function limited(ip: string): boolean {
    const now = Date.now();
    const entry = claimHits.get(ip) || { count: 0, reset: now + 60000 };
    if (entry.reset <= now) {
      entry.count = 0;
      entry.reset = now + 60000;
    }
    entry.count += 1;
    claimHits.set(ip, entry);
    return entry.count > 30;
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    // Desktop uses the host identity over a fixed set of generic client operations.
    const desktop = url.pathname.startsWith('/api/desktop/');
    if (desktop) {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const operation = url.pathname.slice('/api/desktop'.length);
      const allowed = req.method === 'GET' ? ['/messages', '/link/status'] : req.method === 'POST' ? ['/messages', '/query', '/group/stop', '/voice/session', '/approvals/decision', '/questions/answer'] : [];
      if (!allowed.includes(operation)) return json(res, 404, { ok: false, error: 'NOT_FOUND' });
      desktopLastSeen = Date.now();
      url.pathname = '/api' + operation;
    }
    const clientAuth = () => desktop ? { name: 'desktop', pairedAt: 0, tokenHash: '' } : auth(req);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Agent-Link-Transport',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Max-Age': '600'
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/pair') {
      if (url.searchParams.get('key') !== pageKey) return html(res, 403, 'forbidden');
      return html(res, 200, page());
    }

    if (req.method === 'GET' && url.pathname === '/p') {
      return html(res, 200, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Link</title><body style="font:15px -apple-system,sans-serif;padding:32px;line-height:1.7"><h2>请用 Agent App 扫码</h2><p>这个链接需要在手机 App「Agent 消息」里扫，配对码 ${session.code}。</p></body>`);
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(res, 200, {
        ok: true,
        service: 'agent-link',
        instance,
        desktop: desktopName,
        agents: agents.map((item) => item.id),
        agent: agents[0]?.name || agentName,
        paired: Boolean(store.pairing())
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/pair/status') {
      if (url.searchParams.get('key') !== pageKey) return json(res, 403, { ok: false, error: 'FORBIDDEN' });
      return json(res, 200, { ...(await pairStatus()), cursor: cursor() });
    }

    if (req.method === 'POST' && url.pathname === '/api/pair/new') {
      const body = await readBody(req);
      if (body.key !== pageKey) return json(res, 403, { ok: false, error: 'FORBIDDEN' });
      session = sessions.create();
      return json(res, 200, { ok: true, code: session.code, expiresAt: session.expiresAt });
    }

    if (req.method === 'POST' && url.pathname === '/api/pair/revoke') {
      const body = await readBody(req);
      if (body.key !== pageKey) return json(res, 403, { ok: false, error: 'FORBIDDEN' });
      control.disconnect();
      store.clearPairing();
      notifyBinding();
      session = sessions.create();
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/pair/claim') {
      if (limited(req.socket.remoteAddress || 'unknown')) return json(res, 429, { ok: false, error: 'RATE_LIMITED' });
      const body = await readBody(req);
      const result = sessions.claim({ code: body.code, secret: body.secret, deviceName: body.deviceName });
      if (!result.ok) {
        log('warn', `配对失败：${(result as any).error}`);
        return json(res, 400, result);
      }
      refreshLinkAddress();
      control.disconnect();
      store.setPairing((result as any).pairing);
      touchPhone(req);
      notifyBinding();
      log('info', `手机已绑定：${(result as any).pairing.name}`);
      return json(res, 200, {
        ok: true,
        token: result.token,
        desktop: { name: desktopName },
        agents: availableAgents(),
        instance,
        ...(altBase ? { altBaseUrl: altBase } : {}),
        agent: availableAgents()[0] || null,
        baseUrl: linkAddresses().baseUrl
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/files') {
      const pairing = auth(req);
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      try {
        const contentType = String(req.headers['content-type'] || '');
        let buffer: Buffer;
        let name = String(req.headers['x-file-name'] || 'file');
        let mime = String(req.headers['x-file-type'] || 'application/octet-stream');
        if (contentType.startsWith('multipart/form-data')) {
          const raw = await readRaw(req, MAX_FILE + 1024 * 1024);
          const parsed = parseMultipart(raw, contentType);
          if (!parsed) return json(res, 400, { ok: false, error: 'INVALID_MULTIPART' });
          buffer = parsed.buffer;
          name = parsed.name;
          mime = parsed.mime;
        } else {
          buffer = await readRaw(req, MAX_FILE);
        }
        if (!buffer.length) return json(res, 400, { ok: false, error: 'EMPTY_FILE' });
        const file = files.save(buffer, decodeURIComponent(name), mime);
        log('info', `收到文件 ${file.name} (${file.size}B)`);
        return json(res, 201, { ok: true, file });
      } catch (error: any) {
        return json(res, error.code === 'FILE_TOO_LARGE' ? 413 : 400, { ok: false, error: error.code || 'INVALID_FILE' });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/files/base64') {
      const pairing = auth(req);
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      try {
        const body = await readJsonLarge(req, 40 * 1024 * 1024);
        const data = typeof body.data === 'string' ? body.data.replace(/^data:[^;]+;base64,/, '') : '';
        const buffer = Buffer.from(data, 'base64');
        if (!buffer.length) return json(res, 400, { ok: false, error: 'EMPTY_FILE' });
        if (buffer.length > MAX_FILE) return json(res, 413, { ok: false, error: 'FILE_TOO_LARGE' });
        const file = files.save(buffer, body.name || 'file', body.mime || 'application/octet-stream');
        return json(res, 201, { ok: true, file });
      } catch (error: any) {
        return json(res, 400, { ok: false, error: error.code || 'INVALID_FILE' });
      }
    }

    const fileMatch = url.pathname.match(/^\/api\/files\/([0-9a-f-]{36})$/);
    if (req.method === 'GET' && fileMatch) {
      const pairing = fileAuth(req, url);
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const file = files.get(fileMatch[1]);
      const filePath = files.pathOf(fileMatch[1]);
      if (!file || !filePath) return json(res, 404, { ok: false, error: 'NOT_FOUND' });
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Content-Length': file.size,
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      fs.createReadStream(filePath).pipe(res);
      return undefined;
    }

    if (req.method === 'POST' && url.pathname === '/api/host/files') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      try {
        const buffer = await readRaw(req, MAX_FILE);
        if (!buffer.length) return json(res, 400, { ok: false, error: 'EMPTY_FILE' });
        const name = decodeURIComponent(String(req.headers['x-file-name'] || 'file'));
        const mime = String(req.headers['x-file-type'] || 'application/octet-stream');
        const file = files.save(buffer, name, mime);
        return json(res, 201, { ok: true, file });
      } catch (error: any) {
        return json(res, error.code === 'FILE_TOO_LARGE' ? 413 : 400, { ok: false, error: error.code || 'INVALID_FILE' });
      }
    }

    const hostFileMatch = url.pathname.match(/^\/api\/host\/files\/([0-9a-f-]{36})$/);
    if (req.method === 'GET' && hostFileMatch) {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const file = files.get(hostFileMatch[1]);
      const filePath = files.pathOf(hostFileMatch[1]);
      if (!file || !filePath) return json(res, 404, { ok: false, error: 'NOT_FOUND' });
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Content-Length': file.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(filePath).pipe(res);
      return undefined;
    }

    if (req.method === 'GET' && url.pathname === '/api/link/status') {
      const pairing = clientAuth();
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED', instance });
      return json(res, 200, {
        ok: true,
        ...(await pairStatus()),
        ...linkAddresses(),
        workgroup: true, coordinator: true,
        agents: availableAgents(),
        device: { name: pairing.name, pairedAt: pairing.pairedAt },
        cursor: cursor()
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/messages') {
      const pairing = clientAuth();
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const after = Number(url.searchParams.get('after') || 0);
      const messages = desktop ? store.after(after, agentQuery(url)).map(message => {
        const orphaned = message.status === 'pending' && ((message.type === 'approval' && !approvals.has(message.approvalId || '')) || (message.type === 'question' && !questions.has(message.requestId || '')));
        return orphaned ? { ...message, status: 'expired' } : message;
      }) : phoneMessages(after, agentQuery(url), pairing.tokenHash);
      return json(res, 200, { messages, cursor: cursor() });
    }

    if (req.method === 'GET' && url.pathname === '/api/messages/wait') {
      const pairing = auth(req);
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const after = Number(url.searchParams.get('after') || 0);
      const timeout = Math.min(WAIT_MAX_MS, Math.max(1000, Number(url.searchParams.get('timeout') || 20000)));
      const agent = agentQuery(url);
      const rows = phoneMessages(after, agent, pairing.tokenHash).filter((m) => m.direction === 'out');
      if (rows.length) return json(res, 200, { messages: rows, cursor: cursor() });
      const waiter = { after, res, timer: null, pairing: pairing.tokenHash, agent };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        json(res, 200, { messages: [], cursor: cursor() });
      }, timeout);
      waiters.add(waiter);
      req.on('close', () => {
        if (waiters.delete(waiter)) clearTimeout(waiter.timer);
      });
      return undefined;
    }

    if (req.method === 'POST' && url.pathname === '/api/group/stop') {
      if (!clientAuth()) return json(res,401,{ok:false,error:'UNAUTHORIZED'});
      const body = await readBody(req);
      if (typeof body.receiptId !== 'string' || body.receiptId.length > 128 ||
          Object.keys(body).length !== 1) return json(res,400,{ok:false,error:'INVALID_RECEIPT'});
      const task = store.groupExecution(body.receiptId);
      if (!task || !await stopExecution(GROUP,task.id,task.memberId))
        return json(res,409,{ok:false,error:'STOP_UNCONFIRMED'});
      return json(res,200,{ok:true});
    }
    if (req.method === 'POST' && ['/api/messages','/api/query'].includes(url.pathname)) {
      const pairing = clientAuth();
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req);
      const query = url.pathname === '/api/query' ? body.query : undefined;
      if (url.pathname === '/api/query' && (!['status','history'].includes(query) || (body.type && body.type !== 'text') || body.attachments?.length)) {
        return json(res,400,{ok:false,error:'INVALID_QUERY'});
      }
      const text = query ? (query === 'status' ? '查询进度' : '查询执行历史') :
        typeof body.text === 'string' ? body.text.trim() : '';
      let attachments: Attachment[] = [];
      try { attachments = resolveAttachments(body.attachments); }
      catch { return json(res, 400, { ok: false, error: 'ATTACHMENT_NOT_FOUND' }); }
      if (!text && !attachments.length) return json(res, 400, { ok: false, error: 'EMPTY_TEXT' });
      if (text.length > MAX_TEXT) return json(res, 413, { ok: false, error: 'TEXT_TOO_LONG' });
      const type = body.type === 'image' || body.type === 'audio' || body.type === 'file' ? body.type : (attachments[0] ? fileType(attachments[0].mime) : 'text');
      const agent = body.agent ? String(body.agent).trim().slice(0, 40) : defaultAgent();
      const group = agent === GROUP;
      const mentions = group && Array.isArray(body.mentions) && !body.mentions.length ? ['@coordinator'] : body.mentions;
      // Snapshot online IDs at acceptance. Never trust client-supplied recipient lists.
      const broadcast = group && Array.isArray(mentions) && mentions.length === 1 && mentions[0] === '@all';
      const online = new Set(availableAgents().map(item => item.id));
      const validGroup = Array.isArray(mentions) && new Set(mentions).size === mentions.length &&
        (broadcast ? online.size > 0 : mentions.every(id => online.has(id) || (mentions.length === 1 && id === COORDINATOR)));
      if (group ? !validGroup : mentions !== undefined || (agent !== COORDINATOR && !online.has(agent)))
        return json(res, 409, { ok: false, error: 'AGENT_UNAVAILABLE' });
      const recipients = broadcast ? [...online] : group && mentions.length > 1 ? [...mentions] : undefined;
      if (query && group && mentions[0] === '@coordinator') return json(res,400,{ok:false,error:'MEMBER_REQUIRED'});
      let queryTask;
      if (body.receiptId !== undefined) {
        if (query !== 'status' || broadcast || (group && mentions.length !== 1) || typeof body.receiptId !== 'string' || !body.receiptId)
          return json(res,400,{ok:false,error:'INVALID_RECEIPT'});
        queryTask = store.taskReceipt(body.receiptId, agent, group ? mentions[0] : undefined);
        if (!queryTask) return json(res,409,{ok:false,error:'RECEIPT_UNAVAILABLE'});
      }
      const duplicate = store.byClient({ direction: 'in', agent, text, clientId: body.clientId });
      if (duplicate && (duplicate.query !== query || duplicate.queryTask?.id !== queryTask?.id))
        return json(res,409,{ok:false,error:'MESSAGE_CONFLICT'});
      const message = store.append({ direction: 'in', text: text.slice(0, MAX_TEXT), clientId: body.clientId || null, type, attachments, agent, ...(query ? {query,queryTask} : {}), ...(group ? { mentions, ...(recipients ? { recipients } : {}) } : {}), ...(type === 'audio' && typeof body.duration === 'number' && Number.isFinite(body.duration) && body.duration > 0 && body.duration <= 86400 ? { duration: Math.ceil(body.duration) } : {}) });
      log('info', `收到手机消息 #${message.seq}`);
      flushHostWaiters();
      json(res, 200, { ok: true, id: message.id, seq: message.seq });
      if (!duplicate) Promise.resolve(onMessage({ ...message, device: pairing.name })).catch((error) => log('error', `消息处理失败：${error.message}`));
      return undefined;
    }

    if (req.method === 'POST' && url.pathname === '/api/voice/session') {
      const pairing = clientAuth();
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      if (!voiceUrl || !voiceHostToken) return json(res, 503, { ok: false, error: 'VOICE_NOT_CONFIGURED' });
      const input = await readBody(req);
      const selected = typeof input.agent === 'string' ? input.agent : defaultAgent();
      if (selected !== COORDINATOR && !availableAgents().some(item => item.id === selected)) return json(res, 409, { ok: false, error: 'AGENT_UNAVAILABLE' });
      try {
        const base = voiceUrl.replace(/\/$/, '');
        const ticket = await requestVoiceTicket(new URL(`${base}/session`), voiceHostToken, selected, voiceLocalPort);
        const localVoice = input.transport === 'lan' && voiceLocalPort && base.startsWith('https://');
        return json(res, 200, {
          ok: true, ticket, url: `${base}/?ticket=${encodeURIComponent(ticket)}`,
          ...(localVoice ? { lanPort: voiceLocalPort, lanBaseUrl: linkAddresses().baseUrl } : {})
        });
      } catch (error: any) {
        log('warn', `语音会话失败：${error.message}`);
        return json(res, 502, { ok: false, error: 'VOICE_UNAVAILABLE' });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/approvals/decision') {
      const pairing = clientAuth();
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req);
      if (desktop && approvals.get(String(body.id))?.agent !== body.agent) return json(res, 404, { ok: false, error: 'APPROVAL_NOT_FOUND' });
      if (body.decision !== 'allow' && body.decision !== 'deny') return json(res, 400, { ok: false, error: 'INVALID_DECISION' });
      const ok = decideApproval(body.id, body.decision, desktop ? undefined : pairing.tokenHash);
      return json(res, ok ? 200 : 404, { ok, error: ok ? undefined : 'APPROVAL_NOT_FOUND' });
    }

    if (req.method === 'POST' && url.pathname === '/api/questions/answer') {
      const pairing = clientAuth();
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req);
      if (desktop && questions.get(String(body.id))?.agent !== body.agent) return json(res, 404, { ok: false, error: 'QUESTION_NOT_FOUND' });
      let ok: boolean;
      try { ok = answerQuestion(body.id, body.answers, desktop ? undefined : pairing.tokenHash); }
      catch (error) {
        if ((error as Error).message !== 'INVALID_ANSWERS') throw error;
        return json(res, 400, { ok: false, error: 'INVALID_ANSWERS' });
      }
      return json(res, ok ? 200 : 404, { ok, error: ok ? undefined : 'QUESTION_NOT_FOUND' });
    }

    if (req.method === 'GET' && url.pathname === '/api/host/status') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      return json(res, 200, { ...(await pairStatus()), cursor: cursor() });
    }

    if (req.method === 'POST' && url.pathname === '/api/host/speech-record') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const {id, agent, text, callId, direction} = await readBody(req);
      if (![id,agent,text].every(value => typeof value === 'string' && value.trim()) ||
          (callId !== undefined && (typeof callId !== 'string' || !callId || !['in','out'].includes(direction)))) {
        return json(res,400,{ok:false,error:'INVALID_SPEECH'});
      }
      const ok = store.recordSpeech(id, agent, text, callId, direction);
      return json(res,ok ? 200 : 404,{ok});
    }
    if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/host/chat-records') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const since = Number(url.searchParams.get('since') || 0);
      if (!Number.isSafeInteger(since) || since < 0) return json(res,400,{ok:false,error:'INVALID_TIME'});
      let rows: Array<StoredMessage & {callId?:string}>;
      if (req.method === 'POST') {
        const input = await readBody(req);
        const {keyword,window,before,excludeCall,hits,following,spanMs} = input;
        if (typeof keyword !== 'string' || keyword.length > 200 ||
            (window !== undefined && (typeof window !== 'string' || window.length > 40)) ||
            (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) ||
            (excludeCall !== undefined && (typeof excludeCall !== 'string' || excludeCall.length > 128)) ||
            !Number.isInteger(hits) || hits < 1 || hits > 20 ||
            !Number.isInteger(following) || following < 0 || following > 8 ||
            !Number.isInteger(spanMs) || spanMs < 0 || spanMs > 86400000)
          return json(res,400,{ok:false,error:'INVALID_HISTORY_QUERY'});
        rows = store.searchContext({since,keyword,window,before,excludeCall,hits,following,spanMs});
      } else rows = store.context(since);
      const messages = rows.map(({ id, seq, at, direction, agent, text, mentions, source, callId, attachments }) =>
          // The UI mirrors task state onto earlier notices. History must preserve their original meaning.
          ({ id, seq, at, direction, agent, text, mentions, callId,
            media: attachments?.map(({name,mime}) => ({name,mime})),
            source: source?.reason === 'acknowledgement' && source.taskId
              ? { ...source, taskStatus: 'processing' } : source }));
      return json(res, 200, { messages });
    }
    if (req.method === 'GET' && url.pathname === '/api/host/inbox') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const after = Number(url.searchParams.get('after') || 0);
      const timeout = Math.min(WAIT_MAX_MS, Math.max(1000, Number(url.searchParams.get('timeout') || 20000)));
      const rows = store.after(after).filter((m) => m.direction === 'in');
      if (rows.length) return json(res, 200, { messages: rows, cursor: cursor() });
      const waiter = { after, res, timer: null as unknown as NodeJS.Timeout };
      waiter.timer = setTimeout(() => {
        hostWaiters.delete(waiter);
        json(res, 200, { messages: [], cursor: cursor() });
      }, timeout);
      hostWaiters.add(waiter);
      req.on('close', () => {
        if (hostWaiters.delete(waiter)) clearTimeout(waiter.timer);
      });
      return undefined;
    }

    if (req.method === 'POST' && url.pathname === '/api/host/pair') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      session = sessions.create();
      return json(res, 200, {
        ok: true,
        code: session.code,
        expiresAt: session.expiresAt,
        payload: pairPayload(),
        qr: qrSvg(pairPayload(), { scale: 8, ecl: 'L' }),
        ...(altBase ? { altBaseUrl: altBase } : {})
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/host/unpair') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      control.disconnect();
      store.clearPairing();
      notifyBinding();
      session = sessions.create();
      return json(res, 200, { ok: true });
    }

    if (url.pathname.startsWith('/api/host/control/')) {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      if (req.method === 'GET' && url.pathname === '/api/host/control/status') return json(res, 200, { ok: true, ...control.status() });
      if (req.method === 'POST' && url.pathname === '/api/host/control/execute') return json(res, 200, { ok: true, result: await control.execute(await readBody(req)) });
      if (req.method === 'POST' && url.pathname === '/api/host/control/cancel') {
        const body = await readBody(req);
        return json(res, 200, control.cancel(body?.requestId));
      }
      return json(res, 404, { ok: false, error: 'NOT_FOUND' });
    }

    if (req.method === 'POST' && url.pathname === '/api/host/turn-done') {
      if (!hostAuth(req)) return json(res, 401, { ok: false });
      const body = await readBody(req);
      chatSocket.done(body.agent, body.id);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/host/read') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req);
      if (!Array.isArray(body.ids) || body.ids.length > 100 || body.ids.some((id: unknown) => typeof id !== 'string')) return json(res, 400, { ok: false, error: 'INVALID_IDS' });
      store.markRead(body.ids);
      chatSocket.accepted(body.ids);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/host/activity') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req);
      const agent = String(body.agent || '');
      if (agent !== COORDINATOR && agent !== GROUP && !agents.some(item => item.id === agent)) return json(res, 404, { ok: false, error: 'AGENT_NOT_FOUND' });
      if (body.state !== 'thinking' && body.state !== 'idle') return json(res, 400, { ok: false, error: 'INVALID_STATE' });
      activityByAgent[agent] = { state: body.state, updatedAt: Date.now() };
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/host/agents') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req, 12 * 1024 * 1024);
      const updated = Array.isArray(body.agents) && body.agents.length === 0 ? [] : normalizeAgents(Array.isArray(body.agents) ? body.agents : [], agentName, agentIcon);
      const changed = JSON.stringify(agents) !== JSON.stringify(updated);
      if (changed) {
        agents = store.setAgents(updated);
      }
      const recovered = directoryExpired;
      directoryExpired = false;
      clearTimeout(directoryTimer);
      if (body.managed === true) directoryTimer = setTimeout(() => {
        directoryExpired = true;
        notifyDirectory();
      }, 35000).unref();
      if (changed || recovered) notifyDirectory();
      return json(res, 200, { ok: true, agents });
    }

    if (req.method === 'POST' && url.pathname === '/api/host/send') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      let attachments: Attachment[] = [];
      try { attachments = resolveAttachments(body.attachments); }
      catch { return json(res, 400, { ok: false, error: 'ATTACHMENT_NOT_FOUND' }); }
      if (!text && !attachments.length) return json(res, 400, { ok: false, error: 'EMPTY_TEXT' });
      const type = body.type === 'image' || body.type === 'audio' || body.type === 'file' ? body.type : (attachments[0] ? fileType(attachments[0].mime) : 'text');
      const source = replySource(body.source);
      const agent = String(body.agent || '').trim().slice(0, 40) || defaultAgent();
      // A notification already in transit can arrive after the final reply. Check before broadcasting.
      const recovery = source?.reason === 'restart-recovery' && source.taskStatus === 'interrupted';
      if ((recovery || (source?.reason === 'acknowledgement' && source.taskStatus === 'processing')) &&
          source?.taskId && !attachments.length) {
        for (const prev of store.taskRows(agent, source.taskId, source.memberId)) {
          if (prev.direction === 'out' && prev.agent === agent && prev.source?.taskId === source.taskId &&
              prev.source.memberId === source.memberId && prev.source.taskStatus && prev.source.reason !== 'queued' &&
              (!recovery || prev.source.taskStatus !== 'processing')) {
            return json(res, 200, { ok: true, id: prev.id, seq: prev.seq, suppressed: true });
          }
        }
      }

      const message = store.append({ direction: 'out', text: text.slice(0, MAX_TEXT), type, attachments, agent, ...(source ? { source } : {}), ...(type === 'audio' && typeof body.duration === 'number' && Number.isFinite(body.duration) && body.duration > 0 && body.duration <= 86400 ? { duration: Math.ceil(body.duration) } : {}) });
      if (source?.reason === 'acknowledgement' && source.taskId) {
        // The socket queue owns transport delivery only. The Hub continues tracking
        // the native task and routes later status, cancellation and result messages.
        chatSocket.notify(agent, text, source.taskId);
        chatSocket.done(agent, source.taskId);
      }
      flushWaiters();
      return json(res, 200, { ok: true, id: message.id, seq: message.seq });
    }

    if (req.method === 'POST' && url.pathname === '/api/host/approval') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req);
      const signal = promptSignal(res, body.managed === true);
      const decision = await requestApproval({
        title: body.title,
        reason: body.reason,
        timeoutMs: body.timeoutMs,
        agent: resolveAgent(body.agent), signal
      });
      if (signal?.aborted) return undefined;
      return json(res, 200, { ok: true, decision });
    }

    if (req.method === 'POST' && url.pathname === '/api/host/question-delivery') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req);
      if (typeof body.delivered !== 'boolean' || typeof body.requestId !== 'string') return json(res, 400, { ok: false });
      const ok = updateQuestion(body.requestId, body.delivered ? 'answered' : 'unconfirmed');
      return json(res, ok ? 200 : 409, { ok });
    }

    if (req.method === 'POST' && url.pathname === '/api/host/question') {
      if (!hostAuth(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      const body = await readBody(req);
      const signal = promptSignal(res, body.managed === true);
      // Keep a managed prompt open while its native request exists, even when the
      // phone is asleep. Whitespace before the JSON keeps the host fetch alive.
      const heartbeat = signal && setInterval(() => {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.write(' ');
      }, 30000);
      try {
        const result = await requestQuestion({
          title: body.title, questions: body.questions, confirmDelivery: !!signal && body.confirmDelivery === true,
          timeoutMs: body.timeoutMs, agent: resolveAgent(body.agent), signal
        });
        if (signal?.aborted) return;
        if (res.headersSent) { res.end(JSON.stringify({ ok: true, result })); return; }
        return json(res, 200, { ok: true, result });
      } finally { clearInterval(heartbeat); }
    }

    if (req.method === 'POST' && url.pathname === '/api/unbind') {
      const pairing = auth(req);
      if (!pairing) return json(res, 401, { ok: false, error: 'UNAUTHORIZED' });
      control.disconnect();
      store.clearPairing();
      notifyBinding();
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  /** 向手机发一个审批弹窗，等待 allow / deny；超时按 deny 处理。 */
  function requestApproval({ title = '需要批准的操作', reason = '', timeoutMs = 120000, agent, signal }: ApprovalRequest = {}): Promise<PairingDecision> {
    const target = resolveAgent(agent);
    const pairing = store.pairing();
    if (!pairing && !desktopOnline()) {
      return Promise.reject(Object.assign(new Error('NO_PAIRED_PHONE'), { code: 'NO_PAIRED_PHONE' }));
    }
    const id = randomUUID();
    const summary = String(reason || title).slice(0, 300);
    return new Promise<PairingDecision>((resolve) => {
      const finish = (decision: PairingDecision) => {
        const entry = approvals.get(id);
        if (!entry) return;
        approvals.delete(id);
        clearTimeout(entry.timer);
        signal?.removeEventListener('abort', cancel);
        resolve(decision);
      };
      const cancel = () => finish('deny');
      const timer = signal ? undefined : setTimeout(() => {
        if (!approvals.has(id)) return;
        store.append({
          direction: 'out',
          type: 'approval-result',
          approvalId: id,
          status: 'expired',
          text: '审批超时，已交回桌面端',
          agent: target
        });
        flushWaiters();
        finish('deny');
      }, Math.max(10000, Number(timeoutMs) || 120000));
      approvals.set(id, { finish, timer, agent: target, pairing: pairing?.tokenHash || '' });
      if (signal?.aborted) { cancel(); return; }
      signal?.addEventListener('abort', cancel, { once: true });
      store.append({
        direction: 'out',
        type: 'approval',
        approvalId: id,
        status: 'pending',
        title: String(title).slice(0, 80),
        reason: summary,
        text: String(title).slice(0, 80),
        agent: target
      });
      flushWaiters();
    });
  }

  function updateQuestion(id: string, status: 'submitted' | 'answered' | 'closed' | 'expired' | 'unconfirmed', answers?: PromptAnswer[]) {
    const original = store.questions(id)[0];
    const receipt = !answers && (status === 'answered' || status === 'unconfirmed');
    const expected = receipt ? 'submitted' : 'pending';
    // Desktop-owned questions have no phone pairing; phone reads remain scoped by phoneMessages.
    if (!original || original.status !== expected) return false;
    clearTimeout(deliveryTimers.get(id));
    deliveryTimers.delete(id);
    if (status === 'submitted') {
      deliveryTimers.set(id, setTimeout(() => {
        deliveryTimers.delete(id);
        updateQuestion(id, 'unconfirmed');
      }, 160000));
    }
    original.status = status;
    if (answers) original.answers = answers;
    const labels = { submitted: '等待桌面确认', answered: '已回答', closed: '问题已关闭', expired: '问题已超时', unconfirmed: '答复未确认' };
    store.append({ direction: 'out', type: 'question-result', requestId: id, status, answers: original.answers,
      text: labels[status], agent: original.agent, pairingId: original.pairingId }, original);
    flushWaiters();
    return true;
  }

  // Replay only the closure event, never an answer, after an unclean exit.
  for (const row of store.questions()) {
    if (row.type !== 'question' || !row.requestId || !row.pairingId) continue;
    if (row.status === 'pending') updateQuestion(row.requestId, 'closed');
    if (row.status === 'submitted') updateQuestion(row.requestId, 'unconfirmed');
  }

  function requestQuestion({ questions: list = [], confirmDelivery = false, timeoutMs = 120000, title = '需要你确认', agent, signal }: QuestionRequest = { questions: [] }) {
    const target = resolveAgent(agent);
    const pairing = store.pairing();
    if (!pairing && !desktopOnline()) {
      return Promise.reject(Object.assign(new Error('NO_PAIRED_PHONE'), { code: 'NO_PAIRED_PHONE' }));
    }
    if (!Array.isArray(list) || list.length === 0) {
      return Promise.reject(Object.assign(new Error('EMPTY_QUESTIONS'), { code: 'EMPTY_QUESTIONS' }));
    }
    const id = randomUUID();
    return new Promise<{ answers: PromptAnswer[] } | null>((resolve) => {
      const finish = (answers: PromptAnswer[] | null) => {
        const entry = questions.get(id);
        if (!entry) return;
        questions.delete(id);
        clearTimeout(entry.timer);
        signal?.removeEventListener('abort', cancel);
        resolve(answers ? { answers, ...(confirmDelivery ? { requestId: id } : {}) } : null);
      };
      const cancel = () => { updateQuestion(id, 'closed'); finish(null); };
      const timer = signal ? undefined : setTimeout(() => {
        if (!questions.has(id)) return;
        updateQuestion(id, 'expired');
        finish(null);
      }, Math.max(10000, Number(timeoutMs) || 120000));
      questions.set(id, { finish, timer, agent: target, pairing: pairing?.tokenHash || '', list, managed: Boolean(signal), confirmDelivery });
      if (signal?.aborted) { cancel(); return; }
      signal?.addEventListener('abort', cancel, { once: true });
      store.append({
        direction: 'out',
        type: 'question',
        ...(pairing ? { pairingId: pairing.id } : {}),
        requestId: id,
        status: 'pending',
        title: String(title).slice(0, 80),
        questions: list,
        text: String(title).slice(0, 80),
        agent: target
      });
      flushWaiters();
    });
  }

  function answerQuestion(id: string, answers: PromptAnswer[], pairing?: string): boolean {
    const entry = questions.get(String(id));
    if (!entry || (pairing && pairing !== entry.pairing)) return false;
    if (entry.managed && !validAnswers(entry.list, answers)) throw new Error('INVALID_ANSWERS');
    if (!updateQuestion(String(id), entry.confirmDelivery ? 'submitted' : 'answered', answers)) return false;
    entry.finish(answers);
    return true;
  }

  function decideApproval(id: string, decision: PairingDecision, pairing?: string): boolean {
    const entry = approvals.get(String(id));
    if (!entry || (pairing && pairing !== entry.pairing)) return false;
    const allowed = decision === 'allow';
    store.append({
      direction: 'out',
      type: 'approval-result',
      approvalId: String(id),
      status: allowed ? 'allowed' : 'denied',
      text: allowed ? '已允许' : '已拒绝', agent: entry.agent
    });
    flushWaiters();
    entry.finish(allowed ? 'allow' : 'deny');
    return true;
  }

  return {
    async start() {
      server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://localhost');
        route(req, res, url).catch((error) => {
          const status = error.code === 'INVALID_JSON' ? 400 : error.code === 'BODY_TOO_LARGE' ? 413 : 500;
          if (!res.headersSent) json(res, status, { ok: false, error: error.code || 'INTERNAL' });
        });
      });
      server.on('upgrade', (req, socket, head) => {
        const pathname = new URL(req.url || '/', 'http://localhost').pathname;
        if (pathname === '/api/chat/socket') {
          if (!store.pairing()) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          chatSocket.wss.handleUpgrade(req, socket, head, ws => chatSocket.wss.emit('connection', ws, req));
          return;
        }
        if (pathname !== '/api/control/socket') { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return; }
        refreshLinkAddress();
        control.upgrade(req, socket, head);
      });
      // 保留空闲连接供状态探测和消息请求复用，减少高延迟网络重复握手。
      server.keepAliveTimeout = 65000;
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          actualPort = (server!.address() as import('node:net').AddressInfo).port;
          resolve();
        });
      });
      refreshLinkAddress();
      chatTimer = setInterval(() => chatSocket.tick(agents.map(a => a.id)), 1500);
      chatTimer.unref();
      addressTimer = setInterval(refreshLinkAddress, 3000);
      addressTimer.unref();
      return {
        port: actualPort,
        baseUrl,
        ...(altBase ? { altBaseUrl: altBase } : {}),
        instance,
        desktop: { name: desktopName },
        agents,
        localUrl: `http://127.0.0.1:${actualPort}/pair?key=${pageKey}`,
        code: session.code,
        expiresAt: session.expiresAt,
        qr: qrSvg(pairPayload(), { scale: 8, ecl: 'L' }),
        payload: pairPayload(),
        hostToken
      };
    },

    async stop() {
      clearInterval(addressTimer);
      clearTimeout(directoryTimer);
      addressTimer = undefined;
      clearInterval(chatTimer);
      chatSocket.close();
      control.close();
      for (const waiter of waiters) clearTimeout(waiter.timer);
      waiters.clear();
      for (const waiter of hostWaiters) clearTimeout(waiter.timer);
      hostWaiters.clear();
      // Settle local waiters without recording a user decision. Orphaned
      // prompts are shown as expired when history is read after restart.
      for (const entry of approvals.values()) entry.finish('deny');
      for (const id of deliveryTimers.keys()) updateQuestion(id, 'unconfirmed');
      for (const [id, entry] of questions) {
        updateQuestion(id, 'closed');
        entry.finish(null);
      }
      questions.clear();
      if (server) await new Promise<void>((resolve) => {
        server!.close(() => resolve());
        server!.closeAllConnections();
      });
      server = null;
      store.close();
    },

    status: pairStatus,

    refresh() {
      session = sessions.create();
      return { code: session.code, expiresAt: session.expiresAt, payload: pairPayload(), qr: qrSvg(pairPayload(), { scale: 8, ecl: 'L' }) };
    },

    /** Agent → 手机：入队并唤醒长轮询。 */
    send(text, attachments = [], agent) {
      const resolved = resolveAttachments(attachments);
      const type = resolved[0] ? fileType(resolved[0].mime) : 'text';
      const agentId = resolveAgent(agent);
      const message = store.append({ direction: 'out', text: String(text).slice(0, MAX_TEXT), type, attachments: resolved, agent: agentId });
      flushWaiters();
      return message;
    },

    markRead(ids) {
      return store.markRead(ids);
    },

    decideApproval,
    requestApproval,
    requestQuestion,
    answerQuestion,

    messagesAfter(seq, agent) {
      return store.after(Number(seq) || 0, agent);
    },

    setAgents(list) {
      agents = store.setAgents(normalizeAgents(list, agentName, agentIcon));
      return agents;
    },

    agents() { return agents; },

    get instance() { return instance; },
    get baseUrl() { return baseUrl; },
    get pageUrl() { return `http://127.0.0.1:${actualPort}/pair?key=${pageKey}`; }
  };
}
