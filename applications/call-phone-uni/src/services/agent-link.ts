/**
 * 局域网 Agent Link 客户端：扫码配对、消息拉取/发送、解绑。
 * 仅使用 uni.request；token 只存在本机 storage，不进日志。
 */
const STORAGE_KEY = 'agent-link.bindings.v1';

export interface PairPayload {
  version: string;
  baseUrl: string;
  /** 外网地址；局域网不通时使用 */
  altBaseUrl?: string;
  code: string;
  secret: string;
  name: string;
  icon: string;
}

export interface PairAgent {
  id: string;
  name: string;
  icon?: string;
  state?: 'ready' | 'stopped' | 'error';
}

export interface AgentLinkBinding {
  agentId: string;
  name: string;
  icon: string;
  baseUrl: string;
  altBaseUrl?: string;
  desktopName?: string;
  /** Keep the original pairing address as the key for existing chats and call history. */
  lanBaseUrl?: string;
  linkInstance?: string;
  token: string;
  pairedAt: number;
  /** 宿主停用时隐藏好友，保留配对以便重新启用后自动恢复。 */
  hostEnabled?: boolean;
  wsChat?: boolean;
  pending?: PendingChat[];
  lastMessage?: string;
  lastAt?: number;
  unread?: number;
}

export interface PromptQuestionOption {
  label: string;
  description?: string;
}

export interface PromptQuestion {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: PromptQuestionOption[];
  multiSelect?: boolean;
  intent?: { kind: string; approve?: string };
}

export interface PromptAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export interface AgentAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
}

export interface RemoteMessage {
  mentions?: string[];
  clientId?: string;
  id: string;
  seq: number;
  direction: 'in' | 'out';
  text: string;
  at: number;
  read: boolean;
  duration?: number;
  type?: 'text' | 'image' | 'audio' | 'file' | 'approval' | 'approval-result' | 'question' | 'question-result';
  approvalId?: string;
  requestId?: string;
  title?: string;
  reason?: string;
  status?: string;
  questions?: PromptQuestion[];
  answers?: PromptAnswer[];
  attachments?: AgentAttachment[];
  /** 宿主回复的路由来源，旧服务端没有该字段 */
  source?: { memberId?: string; target?: 'direct' | 'agent'; backend?: string; reason?: string; taskId?: string; taskStatus?: 'processing' | 'waiting' | 'completed' | 'failed' | 'interrupted' };
}

interface MessagePage {
  messages: RemoteMessage[];
  cursor: number;
}

export class AgentLinkError extends Error {
  code: string;
  status: number;

  constructor(code: string, status = 0, readonly instance?: string) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function normalizeBase(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

/** 解析 `agentlink://pair?...` 或桌面配对页给出的链接。 */
export function parsePairPayload(raw: string): PairPayload | null {
  const text = String(raw || '').trim();
  const index = text.indexOf('?');
  if (index < 0) return null;

  // App 端 WebView 可能没有 URL / URLSearchParams，不能依赖浏览器 API。
  const params: Record<string, string> = {};
  for (const pair of text.slice(index + 1).split('#')[0].split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = eq >= 0 ? pair.slice(0, eq) : pair;
    const value = eq >= 0 ? pair.slice(eq + 1) : '';
    try {
      params[decodeURIComponent(key)] = decodeURIComponent(value);
    } catch {
      params[key] = value;
    }
  }

  let baseUrl = normalizeBase(params.base || '');
  if (!baseUrl) {
    const origin = /^(https?:\/\/[^/?#]+)/i.exec(text);
    baseUrl = origin ? normalizeBase(origin[1]) : '';
  }
  const code = params.code || params.c || '';
  const secret = params.secret || params.s || '';
  if (!/^https?:\/\//i.test(baseUrl) || !code || !secret) return null;
  return {
    version: params.v || '1',
    baseUrl,
    ...(params.alt && /^https?:\/\//i.test(params.alt) ? { altBaseUrl: normalizeBase(params.alt) } : {}),
    code,
    secret,
    name: params.name || params.n || 'Agent',
    icon: params.icon || params.i || ''
  };
}

function request<T>(
  url: string,
  options: { method?: 'GET' | 'POST'; data?: unknown; token?: string; timeout?: number; transport?: 'lan' | 'public' } = {}
): Promise<T> {
  return new Promise((resolve, reject) => {
    uni.request({
      url,
      method: options.method || 'GET',
      data: options.data as any,
      timeout: options.timeout || 15000,
      header: {
        'Content-Type': 'application/json',
        ...(options.transport ? { 'X-Agent-Link-Transport': options.transport } : {}),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {})
      },
      success(response) {
        const body: any = response.data;
        if (response.statusCode >= 200 && response.statusCode < 300 && body?.ok !== false) {
          resolve(body as T);
          return;
        }
        reject(new AgentLinkError(body?.error || `HTTP_${response.statusCode}`, response.statusCode, body?.instance));
      },
      fail(error) {
        reject(new AgentLinkError(error.errMsg || 'NETWORK_ERROR'));
      }
    });
  });
}

export function loadBindings(): AgentLinkBinding[] {
  try {
    const raw = uni.getStorageSync(STORAGE_KEY);
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const rows: AgentLinkBinding[] = [];
    for (const item of raw) {
      if (!item || !item.agentId || !item.baseUrl || !item.token) continue;
      const key = `${item.baseUrl}#${item.agentId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(item);
    }
    return rows;
  } catch {
    return [];
  }
}

function saveBindings(list: AgentLinkBinding[]) {
  uni.setStorageSync(STORAGE_KEY, list);
}

export function bindingKey(binding: Pick<AgentLinkBinding, 'baseUrl' | 'agentId'>): string {
  return `${normalizeBase(binding.baseUrl)}#${binding.agentId}`;
}

export function findBinding(agentId: string, baseUrl?: string): AgentLinkBinding | undefined {
  const matches = loadBindings().filter(item => item.agentId === agentId && (!baseUrl || normalizeBase(item.baseUrl) === normalizeBase(baseUrl)));
  return matches.length === 1 ? matches[0] : undefined;
}

// App navigation encodes the already escaped query again. Decode only at the page boundary.
export function findRouteBinding(agentId: string, baseUrl?: string): AgentLinkBinding | undefined {
  if (!agentId || baseUrl === '') return undefined;
  try {
    return findBinding(decodeURIComponent(agentId), baseUrl ? decodeURIComponent(baseUrl) : undefined);
  } catch {
    return undefined;
  }
}

export function upsertBinding(binding: AgentLinkBinding) {
  // 同一台桌面可承载多个 Agent：只替换同 Agent 同地址的旧记录，不覆盖其他好友。
  const list = loadBindings().filter(
    (item) => !(item.baseUrl === binding.baseUrl && item.agentId === binding.agentId)
  );
  const previous = currentChat(binding);
  binding = { ...binding, pending: previous?.pending, wsChat: previous?.wsChat };
  const saved = loadBindings().find(item => item.token === binding.token);
  list.unshift(saved ? { ...binding, lanBaseUrl: saved.lanBaseUrl, altBaseUrl: saved.altBaseUrl, linkInstance: saved.linkInstance } : binding);
  saveBindings(list);
}

export function updateBinding(agentId: string, patch: Partial<AgentLinkBinding>, baseUrl?: string) {
  const binding = findBinding(agentId, baseUrl);
  if (!binding) return;
  saveBindings(loadBindings().map(item => bindingKey(item) === bindingKey(binding) ? { ...item, ...patch } : item));
}

export function removeBinding(agentId: string, baseUrl?: string) {
  const binding = findBinding(agentId, baseUrl);
  if (binding) saveBindings(loadBindings().filter(item => bindingKey(item) !== bindingKey(binding)));
}

/** Unbinding a desktop removes its directory, while preserving another desktop's same Agent IDs. */
export function removeDesktopBindings(binding: AgentLinkBinding) {
  pipes.get(binding.token)?.close();
  saveBindings(loadBindings().filter(item => !(item.baseUrl === binding.baseUrl && item.token === binding.token)));
}

export async function claimPair(
  payload: PairPayload,
  deviceName: string
): Promise<{ token: string; agent: PairAgent; agents?: PairAgent[]; altBaseUrl?: string; baseUrl?: string; instance?: string; desktop?: { name?: string } }> {
  const bases = [payload.baseUrl, ...(payload.altBaseUrl && payload.altBaseUrl !== payload.baseUrl ? [payload.altBaseUrl] : [])];
  let last: unknown;
  for (const base of bases) {
    try {
      const result = await request<{ token: string; agent: PairAgent; agents?: PairAgent[]; altBaseUrl?: string; baseUrl?: string; instance?: string; desktop?: { name?: string } }>(`${base}/api/pair/claim`, {
        method: 'POST', transport: transportOf(base), data: { code: payload.code, secret: payload.secret, deviceName }
      });
      preferredBases.set(result.token, base);
      return result;
    } catch (error) {
      last = error;
      if (error instanceof AgentLinkError && error.status) throw error;
    }
  }
  throw last;
}

export type BindingProbe = 'online' | 'offline' | 'invalid';

/** 轻量探测配对是否仍然有效；invalid 表示桌面端已解绑，需要重新扫码。 */
/** 优先局域网，失败再试外网；401 直接返回，不切通道。 */
const preferredBases = new Map<string, string>();

function transportOf(base: string): 'lan' | 'public' {
  const host = /^https?:\/\/([^/:]+)/i.exec(base)?.[1] || '';
  return /^(localhost$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(host) || /\.local$/i.test(host) ? 'lan' : 'public';
}

export function bindingConnection(binding: AgentLinkBinding): 'lan' | 'public' | 'offline' {
  const base = preferredBases.get(binding.token);
  return base ? transportOf(base) : 'offline';
}

export function currentLinkBinding(binding: AgentLinkBinding): AgentLinkBinding | undefined {
  return loadBindings().find(item => item.token === binding.token && item.baseUrl === binding.baseUrl);
}

export function bindingBases(binding: AgentLinkBinding): string[] {
  const saved = currentLinkBinding(binding) || binding;
  const list = [normalizeBase(saved.lanBaseUrl || saved.baseUrl)];
  const alt = normalizeBase(saved.altBaseUrl || '');
  if (alt && !list.includes(alt)) list.push(alt);
  const preferred = preferredBases.get(binding.token);
  return preferred && list.includes(preferred) ? [preferred, ...list.filter(base => base !== preferred)] : list;
}

interface AdvertisedAddresses {
  baseUrl?: unknown;
  altBaseUrl?: unknown;
  instance?: unknown;
}

function advertisedUrl(value: unknown, allowPath = false): string | undefined {
  if (typeof value !== 'string') return;
  const url = normalizeBase(value);
  const match = /^https?:\/\/(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::[0-9]+)?(\/[^?#\s\\]*)?$/i.exec(url);
  if (match && (allowPath || !match[1])) return url;
}

/** Only call with addresses from an authenticated response for this pairing. */
export function saveLinkAddresses(binding: AgentLinkBinding, addresses: AdvertisedAddresses) {
  const rows = loadBindings();
  const saved = rows.find(item => item.baseUrl === binding.baseUrl && item.token === binding.token);
  if (!saved) return;
  const instance = typeof addresses.instance === 'string' ? addresses.instance : undefined;
  if (instance && saved.linkInstance && instance !== saved.linkInstance) return;
  const lan = advertisedUrl(addresses.baseUrl);
  const alt = addresses.altBaseUrl === '' ? '' : advertisedUrl(addresses.altBaseUrl, true);
  const updates = {
    lanBaseUrl: lan || saved.lanBaseUrl,
    altBaseUrl: alt ?? saved.altBaseUrl,
    linkInstance: instance || saved.linkInstance
  };
  if (Object.entries(updates).every(([key, value]) => saved[key as keyof typeof updates] === value)) return;
  try {
    saveBindings(rows.map(item => item.token === binding.token ? { ...item, ...updates } : item));
  } catch {
    // An authenticated connection remains usable if local configuration could not be saved.
  }
}

export function rememberLinkAddress(binding: AgentLinkBinding, base: string) {
  preferredBases.set(binding.token, base);
}

export function forgetLinkAddress(binding: AgentLinkBinding, base?: string) {
  if (!base || preferredBases.get(binding.token) === base) preferredBases.delete(binding.token);
}

// One socket per paired desktop and route. Independent RPCs share it across all chats.
interface PendingChat {
  at: number;
  packet: { type: string; agent: string; requestId: string; text: string; kind: string; attachments: AgentAttachment[]; duration?: number };
}
const acknowledgements = new Map<string, { id: string; seq: number }>();
const draining = new Map<string, Promise<void>>();
function currentChat(binding: AgentLinkBinding) {
  return loadBindings().find(row => row.token === binding.token && bindingKey(row) === bindingKey(binding));
}
function persistPending(binding: AgentLinkBinding, pending: PendingChat[]) {
  const current = currentChat(binding);
  if (!current) throw new AgentLinkError('UNPAIRED');
  updateBinding(binding.agentId, { pending }, binding.baseUrl);
}
function drain(binding: AgentLinkBinding, pipe: ChatPipe): Promise<void> {
  const key = binding.token + ':' + binding.agentId;
  const active = draining.get(key);
  if (active) return active;
  const run = async () => {
    for (;;) {
      const job = currentChat(binding)?.pending?.[0];
      if (!job) return;
      const expired = Date.now() - job.at > 86400000;
      if (!expired) {
        try {
          const result = await pipe.call(job.packet, 15000);
          acknowledgements.set(key + ':' + job.packet.requestId, result);
          if (acknowledgements.size > 100) acknowledgements.delete(acknowledgements.keys().next().value!);
        }
        catch (error) {
          if (!(error instanceof AgentLinkError) || !['ID_CONFLICT','INVALID_MESSAGE','ATTACHMENT_NOT_FOUND'].includes(error.code)) return;
          uni.showToast({ title: '有待发消息被拒绝，请检查会话', icon: 'none' });
        }
      } else uni.showToast({ title: '待发消息已过期', icon: 'none' });
      const saved = currentChat(binding);
      if (!saved) return;
      persistPending(binding, (saved.pending || []).filter(item => item.packet.requestId !== job.packet.requestId));
    }
  };
  const promise = run().finally(() => draining.delete(key));
  draining.set(key, promise);
  return promise;
}

interface ChatPipe {
  call: (packet: Record<string, unknown>, timeout: number) => Promise<any>;
  close: () => void;
}
const pipes = new Map<string, ChatPipe>();
const retryAt = new Map<string, number>();
let rpcCounter = 0;
function socketFor(binding: AgentLinkBinding, base: string) {
  const key = binding.token;
  const existing = pipes.get(key) as (ChatPipe & { base: string }) | undefined;
  if (existing?.base === base) return existing;
  existing?.close();
  if ((retryAt.get(base) || 0) > Date.now()) return;
  const socket = uni.connectSocket({
    url: base.replace(/^http/, 'ws') + '/api/chat/socket',
    header: { 'X-Agent-Link-Transport': transportOf(base) }, complete() {}
  });
  const calls = new Map<string, { write: boolean; resolve(value: any): void; reject(error: Error): void }>();
  let open = false, disposed = false, last = Date.now();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const deadline = setTimeout(() => close(), 3500);
  const heartbeat = setInterval(() => {
    if (Date.now() - last > 65000) return close();
    socket.send({ data: JSON.stringify({ type: 'ping', rpc: 'ping' }), fail: close });
  }, 20000);
  function close() {
    if (disposed) return;
    disposed = true;
    if (!open) retryAt.set(base, Date.now() + 30000);
    clearInterval(heartbeat);
    clearTimeout(deadline);
    if (pipes.get(key) === pipe) pipes.delete(key);
    release();
    for (const item of calls.values()) item.reject(new AgentLinkError(item.write ? 'OUTCOME_UNKNOWN' : 'SOCKET_CLOSED'));
    calls.clear();
    try { socket.close({}); } catch { /* Already closed. */ }
  }
  const pipe = {
    base, close,
    async call(packet: Record<string, unknown>, timeout: number) {
      await ready;
      if (disposed) throw new AgentLinkError('SOCKET_CLOSED');
      const rpc = String(++rpcCounter);
      return new Promise<any>((resolve, reject) => {
        const timer = setTimeout(close, timeout);
        calls.set(rpc, {
          write: ['message','approval','answer','cancel'].includes(String(packet.type)),
          resolve(value) { clearTimeout(timer); resolve(value); },
          reject(error) { clearTimeout(timer); reject(error); }
        });
        socket.send({ data: JSON.stringify({ ...packet, rpc }), fail: close });
      });
    }
  };
  pipes.set(key, pipe);
  socket.onOpen(() => {
    if (!disposed) socket.send({ data: JSON.stringify({ type: 'auth', token: key }), fail: close });
  });
  socket.onMessage(event => {
    let msg;
    try { msg = JSON.parse(String(event.data)); } catch { return close(); }
    last = Date.now();
    if (msg.type === 'ready') {
      open = true;
      clearTimeout(deadline);
      release();
      return;
    }
    const item = calls.get(msg.rpc);
    if (!item) return;
    calls.delete(msg.rpc);
    if (msg.error) item.reject(new AgentLinkError(msg.error, 409));
    else item.resolve(msg.data);
  });
  socket.onError(close);
  socket.onClose(close);
  return pipe;
}

function chatPacket(path: string, data: any): Record<string, unknown> | undefined {
  if (path === '/api/link/status') return { type: 'status' };
  if (path === '/api/messages') return { ...data, type: 'message', kind: data.type, requestId: data.clientId };
  if (path.startsWith('/api/messages?') || path.startsWith('/api/messages/wait?')) {
    return { type: path.includes('/wait?') ? 'wait' : 'history',
      after: Number(path.match(/after=(\d+)/)?.[1] || 0), timeout: Number(path.match(/timeout=(\d+)/)?.[1] || 0) };
  }
  if (path === '/api/approvals/decision') return { type: 'approval', ...data };
  if (path === '/api/questions/answer') return { type: 'answer', ...data };
  if (path === '/api/chat/cancel') return { type: 'cancel', ...data };
}

async function chatRequest<T>(binding: AgentLinkBinding, base: string, path: string,
  options: { method?: 'GET' | 'POST'; data?: unknown; timeout?: number }): Promise<T> {
  // Group addressing is carried by the paired HTTP API, not the per-agent WS queue.
  const packet = ['@workgroup','@coordinator'].includes(binding.agentId) ? undefined : chatPacket(path, options.data);
  if (packet && typeof uni.connectSocket === 'function') {
    try {
      const pipe = socketFor(binding, base);
      if (pipe) {
        const result = await pipe.call({ ...packet, agent: binding.agentId }, options.timeout || 15000);
        const saved = currentChat(binding);
        if (saved && !saved.wsChat) {
          try { updateBinding(binding.agentId, { wsChat: true }, binding.baseUrl); }
          catch { /* Do not repeat an accepted write on storage failure. */ }
        }
        if (saved?.pending?.length) void drain(binding, pipe).catch(() => {});
        return result;
      }
    } catch (error) {
      if (error instanceof AgentLinkError && (error.status || error.code === 'OUTCOME_UNKNOWN')) throw error;
    }
  }
  if (packet?.type === 'cancel') throw new AgentLinkError('SOCKET_REQUIRED');
  return request<T>(base + path, { ...options, token: binding.token, transport: transportOf(base), timeout: options.timeout || 30000 });
}

export function cancelTurn(binding: AgentLinkBinding, requestId: string) {
  return bindingRequest(binding, '/api/chat/cancel', { method: 'POST', data: { requestId } });
}

async function bindingRequest<T>(
  binding: AgentLinkBinding,
  path: string,
  options: { method?: 'GET' | 'POST'; data?: unknown; timeout?: number } = {}
): Promise<T> {
  const saved = currentLinkBinding(binding) || binding;
  const bases = bindingBases(saved);
  let last: unknown;
  for (const base of bases) {
    try {
      const result = await chatRequest<T>(binding, base, path, options);
      rememberLinkAddress(binding, base);
      if (path === '/api/link/status') {
        const current = currentLinkBinding(binding);
        if (current && current.lanBaseUrl === saved.lanBaseUrl && current.altBaseUrl === saved.altBaseUrl) {
          saveLinkAddresses(binding, result as AdvertisedAddresses);
        }
      }
      return result;
    } catch (error) {
      if (error instanceof AgentLinkError && (error.status === 409 || error.code === 'OUTCOME_UNKNOWN')) throw error;
      forgetLinkAddress(binding, base);
      if (error instanceof AgentLinkError && error.status === 401) {
        const sameHost = saved.linkInstance && error.instance === saved.linkInstance;
        const legacyHost = !saved.linkInstance && (bases.length === 1 || base === saved.altBaseUrl);
        if (!sameHost && !legacyHost && saved.linkInstance && !error.instance && path !== '/api/link/status') {
          try {
            await request(`${base}/api/link/status`, { token: binding.token, timeout: 6000, transport: transportOf(base) });
          } catch (probe) {
            if (probe instanceof AgentLinkError && probe.status === 401 && probe.instance === saved.linkInstance) {
              saveBindings(loadBindings().filter(item => item.token !== binding.token));
              throw probe;
            }
          }
        }
        if (sameHost || legacyHost) {
          saveBindings(loadBindings().filter(item => item.token !== binding.token));
          throw error;
        }
        // The previous LAN address may have been reassigned. Try the remaining known route.
        last = new AgentLinkError('NETWORK_ERROR');
      } else last = error;
    }
  }
  throw last instanceof Error ? last : new AgentLinkError('NETWORK_ERROR');
}

export interface LinkStatus {
  workgroup?: boolean;
  coordinator?: boolean;
  channel?: { queuedId?: string; online: boolean; pending: number; running: string | null };
  agents?: PairAgent[];
  altBaseUrl?: string;
  desktop?: { name?: string };
  device?: { name?: string; pairedAt?: number } | null;
  activityByAgent?: Record<string, { state: 'thinking' | 'idle'; updatedAt: number }>;
}

/** 读取这台桌面的 Agent 列表；用于自动长出新增好友、同步改名换头像。 */
export async function fetchLinkStatus(binding: AgentLinkBinding): Promise<LinkStatus> {
  return bindingRequest<LinkStatus>(binding, '/api/link/status', { timeout: 6000 });
}

export async function probeBinding(binding: AgentLinkBinding): Promise<BindingProbe> {
  try {
    await bindingRequest(binding, '/api/link/status', { timeout: 6000 });
    return 'online';
  } catch (error) {
    if (error instanceof AgentLinkError && error.status === 401) return 'invalid';
    return 'offline';
  }
}

export async function fetchMessages(binding: AgentLinkBinding, after = 0): Promise<MessagePage> {
  const page = await bindingRequest<MessagePage>(binding, `/api/messages?after=${after}&agent=${encodeURIComponent(binding.agentId)}`);
  if (!after) {
    for (const { packet, at } of currentChat(binding)?.pending || []) {
      if (!page.messages.some(m => m.clientId === packet.requestId)) page.messages.push({
        id: 'pending:' + packet.requestId, clientId: packet.requestId, at, seq: 0, direction: 'in',
        type: packet.kind as RemoteMessage['type'], text: packet.text, read: false, attachments: packet.attachments, duration: packet.duration
      });
    }
  }
  return page;
}

/** 优先通过 WS 等待 Agent 回复，旧工作台回退长轮询；timeout 是服务端等待窗口（毫秒），客户端超时略大一些。 */
export async function waitMessages(
  binding: AgentLinkBinding,
  after: number,
  timeout = 20000
): Promise<MessagePage> {
  return bindingRequest(binding, `/api/messages/wait?after=${after}&agent=${encodeURIComponent(binding.agentId)}&timeout=${timeout}`, {
    timeout: timeout + 20000
  });
}

export async function stopGroupTask(binding: AgentLinkBinding, receiptId: string) {
  const base = bindingBases(currentLinkBinding(binding) || binding)[0];
  if (!base || binding.agentId !== '@workgroup') throw new AgentLinkError('INVALID_AGENT');
  // Do not retry this write against an alternate address on uncertain delivery.
  const result = await chatRequest<{ok:boolean}>(binding,base,'/api/group/stop',{
    method:'POST',data:{receiptId},timeout:15000
  });
  if (result?.ok !== true) throw new AgentLinkError('STOP_UNCONFIRMED');
}

export async function sendMessage(
  binding: AgentLinkBinding,
  text: string,
  clientId: string,
  options: { query?: 'status'|'history'; receiptId?: string; mentions?: string[]; attachments?: AgentAttachment[]; type?: 'text' | 'image' | 'audio' | 'file'; duration?: number } = {}
): Promise<{ id: string; seq: number }> {
  const data = {
    agent: binding.agentId, text, clientId, ...(options.query ? {query:options.query,receiptId:options.receiptId} : {}),
    ...(binding.agentId === '@workgroup' ? { mentions: options.mentions?.length ? options.mentions : ['@coordinator'] } : {}),
    type: options.type || (options.attachments?.length ? 'file' : 'text'),
    attachments: options.attachments || [],
    ...(options.duration ? { duration: options.duration } : {})
  };
  if (options.query) return bindingRequest(binding, '/api/query', {method:'POST',data});
  const current = currentChat(binding);
  if (['@workgroup','@coordinator'].includes(binding.agentId) || !current?.wsChat) return bindingRequest(binding, '/api/messages', { method: 'POST', data });
  // Never switch a potentially delivered write to a legacy transport. Repeat only with the original ID.
  const pending = current.pending || [];
  if (pending.length >= 100) throw new AgentLinkError('QUEUE_FULL');
  if (!text.trim() && !data.attachments.length || text.trim().length > 4000) throw new AgentLinkError('INVALID_MESSAGE');
  const packet = { ...data, kind: data.type, type: 'message', requestId: clientId };
  if (!pending.some(item => item.packet.requestId === clientId)) {
    persistPending(binding, [...pending, { at: Date.now(), packet }]);
  }
  let pipe = pipes.get(binding.token);
  if (!pipe) {
    try { pipe = socketFor(binding, bindingBases(binding)[0]); } catch { /* Reconnect on the next read. */ }
  }
  if (pipe) await drain(binding, pipe);
  const ack = acknowledgements.get(binding.token + ':' + binding.agentId + ':' + clientId);
  if (ack) { acknowledgements.delete(binding.token + ':' + binding.agentId + ':' + clientId); return ack; }
  const queued = currentChat(binding)?.pending?.some(item => item.packet.requestId === clientId);
  if (!queued) throw new AgentLinkError('DELIVERY_FAILED');
  uni.showToast({ title: '已暂存，连接恢复后发送', icon: 'none' });
  return { id: 'pending:' + clientId, seq: 0 };
}

function readBase64(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // #ifdef H5
    fetch(path)
      .then((response) => response.blob())
      .then((blob) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || '').replace(/^data:[^;]+;base64,/, ''));
        reader.onerror = () => reject(new AgentLinkError('FILE_READ_FAILED'));
        reader.readAsDataURL(blob);
      })
      .catch(() => reject(new AgentLinkError('FILE_READ_FAILED')));
    // #endif
    // #ifdef APP-PLUS
    const plus = (window as any).plus;
    if (plus?.io) {
      plus.io.resolveLocalFileSystemURL(path, (entry: any) => {
        entry.file((file: any) => {
          const reader = new plus.io.FileReader();
          reader.onloadend = (event: any) => {
            const value = String(event?.target?.result || reader.result || '');
            resolve(value.replace(/^data:[^;]+;base64,/, ''));
          };
          reader.onerror = () => reject(new AgentLinkError('FILE_READ_FAILED'));
          reader.readAsDataURL(file);
        }, () => reject(new AgentLinkError('FILE_READ_FAILED')));
      }, () => reject(new AgentLinkError('FILE_READ_FAILED')));
      return;
    }
    // #endif

    // #ifndef H5
    try {
      const fs = uni.getFileSystemManager();
      fs.readFile({
        filePath: path,
        encoding: 'base64',
        success: (result: any) => resolve(String(result.data || '').replace(/^data:[^;]+;base64,/, '')),
        fail: () => reject(new AgentLinkError('FILE_READ_FAILED'))
      });
    } catch {
      reject(new AgentLinkError('FILE_READ_FAILED'));
    }
    // #endif
  });
}

export function fileUrl(binding: AgentLinkBinding, id: string): string {
  return `${bindingBases(binding)[0]}/api/files/${id}?token=${encodeURIComponent(binding.token)}`;
}

export async function uploadAttachment(
  binding: AgentLinkBinding,
  path: string,
  name: string,
  mime: string
): Promise<AgentAttachment> {
  // #ifdef APP-PLUS
  return new Promise<AgentAttachment>((resolve, reject) => {
    uni.uploadFile({
      url: `${bindingBases(binding)[0]}/api/files`,
      filePath: path,
      name: 'file',
      timeout: 60000,
      header: { Authorization: `Bearer ${binding.token}`, 'X-Agent-Link-Transport': transportOf(bindingBases(binding)[0]) },
      success(response) {
        try {
          const body = JSON.parse(String(response.data || '{}'));
          if (response.statusCode >= 200 && response.statusCode < 300 && body.file) resolve(body.file as AgentAttachment);
          else reject(new AgentLinkError(body.error || `HTTP_${response.statusCode}`, response.statusCode));
        } catch {
          reject(new AgentLinkError('UPLOAD_INVALID_RESPONSE', response.statusCode));
        }
      },
      fail(error) {
        reject(new AgentLinkError(error.errMsg || 'UPLOAD_FAILED'));
      }
    });
  });
  // #endif

  const data = await readBase64(path);
  const result = await bindingRequest<{ file: AgentAttachment }>(binding, '/api/files/base64', {
    method: 'POST',
    timeout: 60000,
    data: { name, mime, data }
  });
  return result.file;
}

export async function requestVoiceSession(
  binding: AgentLinkBinding,
  preferLan = false
): Promise<{ ticket: string; url: string; lanPort?: number; lanBaseUrl?: string }> {
  return bindingRequest(binding, '/api/voice/session', {
    method: 'POST', data: { agent: binding.agentId, ...(preferLan ? { transport: 'lan' } : {}) }, timeout: 15000
  });
}

export async function decideApproval(
  binding: AgentLinkBinding,
  approvalId: string,
  decision: 'allow' | 'deny'
): Promise<void> {
  await bindingRequest(binding, '/api/approvals/decision', {
    method: 'POST',
    data: { id: approvalId, decision }
  });
}

export async function answerQuestion(
  binding: AgentLinkBinding,
  requestId: string,
  answers: PromptAnswer[]
): Promise<void> {
  await bindingRequest(binding, '/api/questions/answer', {
    method: 'POST',
    data: { id: requestId, answers }
  });
}

export async function unbindAgent(binding: AgentLinkBinding): Promise<void> {
  await bindingRequest(binding, '/api/unbind', { method: 'POST' });
}

export function pairErrorText(error: AgentLinkError): string {
  if (error.code === 'PAIRING_EXPIRED') return '二维码已过期，请在桌面端刷新二维码后重扫。';
  if (error.code === 'PAIRING_INVALID') return '配对码不正确，请重新扫码。';
  if (error.code === 'RATE_LIMITED') return '尝试次数过多，请稍后再试。';
  if (error.code === 'NETWORK_ERROR' || error.status === 0) return '连不上桌面端，请确认手机和电脑在同一 Wi-Fi，且配对页地址可访问。';
  if (error.status === 401) return '配对已失效，请重新扫码。';
  return `连接失败（${error.code || error.status}）`;
}
