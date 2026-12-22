import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

import type { Integrations, Link } from './integrations';
interface Binding { enabled?: boolean; integration?: Link; id: string; name: string; agentId: string; workspace: string; secret: string }
type Prompt = { kind: 'approval' | 'question'; title: string; reason?: string; questions?: { id: string; question: string }[] };
interface Context {
  files: { buffer: Buffer; name: string; mime: string }[];
  kind?: string;
  signal: AbortSignal;
  notify(text: string): void;
  addOutput(buffer: Buffer, name: string, mime: string): void;
  setStop(callback: () => Promise<boolean>): void;
  onPrompt(prompt: Prompt, signal: AbortSignal): Promise<unknown>;
}
type Run = (binding: Omit<Binding, 'secret'>, text: string, accepted: () => void, context: Context) => Promise<string>;

function directory(value: string) {
  if (!path.isAbsolute(value) || !fs.statSync(value).isDirectory()) throw new Error('请选择有效目录');
  fs.accessSync(value, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  return fs.realpathSync(value);
}

export async function startTriggers(root: string, installed: (id: string) => boolean, run: Run, port = 34210, online = installed, manager?: Integrations) {
  const { Channel, heartbeat, problem, validAnswers, validId } = await import('../../../servers/agent-link/dist/channel.js');
  const { FileStore } = await import('../../../servers/agent-link/dist/files.js');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, 'bindings.json');
  let rows: Binding[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  // Internal sockets are authenticated with a fresh, memory-only key per launch.
  const legacyKey = rows.some(row => row.integration && row.secret);
  for (const row of rows) if (row.integration) row.secret = randomBytes(32).toString('base64url');
  if (legacyKey) save(rows);
  const peers = new Map<WebSocket, Binding>();
  function send(ws: WebSocket, event: object) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
  }
  function createChannel(row: Binding) {
    const dir = path.join(root, row.id);
    const files = new FileStore(path.join(dir, 'files')).load();
    const publish = (event: object) => {
      for (const [ws, binding] of peers) if (binding === row) send(ws, event);
    };
    let pending: { event: { type: string; id: string; requestId: string; prompt: Prompt }; resolve(answer: unknown): void } | undefined;
    let stop: (() => Promise<boolean>) | undefined;
    const revoked = new AbortController();
    const channel = new Channel(path.join(dir, 'turns.json'), () => row.enabled!==false && online(row.agentId), async job => {
      if (directory(row.workspace) !== row.workspace) throw problem('UNAVAILABLE');
      const { secret, integration, ...binding } = row;
      const { requestId } = job;
      const signal = AbortSignal.any([revoked.signal, AbortSignal.timeout(24 * 3600000)]);
      const outputs: { id: string; name: string; mime: string; size: number }[] = [];
      const context: Context = {
        notify: text => channel.progress(requestId, 'notification', text),
        addOutput: (buffer, name, mime) => { outputs.push(files.save(buffer, name, mime)); },
        signal, kind: job.kind,
        files: (job.attachments || []).map(id => {
          const { name, mime } = files.get(id)!;
          return { name, mime, buffer: fs.readFileSync(files.pathOf(id)!) };
        }),
        setStop: fn => { stop = fn; },
        onPrompt: (prompt, cancelled) => new Promise((resolve, reject) => {
          const { id: nativeId, ...visible } = prompt as Prompt & { id?: string };
          const event = { type: 'prompt', id: randomUUID(), requestId, prompt: visible };
          const abort = () => {
            if (pending?.event === event) {
              pending = undefined;
              publish({ type: 'prompt_closed', requestId, id: event.id });
            }
            reject(problem('NEEDS_USER_INPUT'));
          };
          if (cancelled.aborted || signal.aborted) return abort();
          pending = { event, resolve };
          AbortSignal.any([signal, cancelled]).addEventListener('abort', abort, { once: true });
          channel.trace('prompt', requestId, prompt.kind);
          publish(event);
        })
      };
      try {
        const text = await run(binding, job.text, () => channel.progress(requestId, 'accepted'), context);
        return { type: 'reply', text, ...(outputs.length ? { attachments: outputs } : {}) };
      } finally { pending = undefined; stop = undefined; }
    }, publish);
    function status() {
      return { ...channel.status(), connected: [...peers.values()].filter(item => item === row).length, waiting: Boolean(pending) };
    }
    async function handle(ws: WebSocket, msg: any) {
      const requestId = msg?.requestId;
      const reply = (data: object) => send(ws, { ...data, requestId });
      if (msg?.type === 'ping') return reply({ type: 'pong' });
      if (msg?.type === 'status') return reply({ type: 'status', ...status() });
      if (msg?.type === 'history') {
        const offset = Number.isSafeInteger(msg.offset) && msg.offset >= 0 ? msg.offset : 0;
        const rows = channel.history();
        return reply({ type: 'history', items: rows.slice(offset, offset + 20), total: rows.length });
      }
      if (msg?.type === 'resume') {
        for (const job of channel.history()) if (job.result && !job.ack) send(ws, job.result);
        if (pending) send(ws, pending.event);
        return reply({ type: 'resumed' });
      }
      if (!validId(requestId)) throw problem('INVALID_MESSAGE');
      if (msg.type === 'ack') {
        channel.ack(requestId);
        return reply({ type: 'acknowledged' });
      }
      if (msg.type === 'cancel') {
        if (channel.cancel(requestId)) return;
        if (msg.onlyQueued === true) throw problem('NOT_QUEUED');
        if (!stop || channel.status().running !== requestId || !await stop()) throw problem('STOP_UNCONFIRMED');
        return reply({ type: 'stop_requested' });
      }
      if (msg.type === 'approval' || msg.type === 'answer') {
        const item = pending;
        if (!item || item.event.id !== msg.id || item.event.requestId !== requestId) throw problem('STALE_PROMPT');
        const prompt = item.event.prompt;
        if (prompt.kind === 'approval' && msg.type === 'approval' && ['allow','deny'].includes(msg.decision)) {
          item.resolve({ decision: msg.decision === 'allow' ? 'accept' : 'decline' });
        } else if (prompt.kind === 'question' && msg.type === 'answer' && validAnswers(prompt.questions!, msg.answers)) {
          item.resolve({ answers: Object.fromEntries(msg.answers.map((a: any) =>
            [a.id, [...a.selected, ...(a.custom?.trim() ? [a.custom.trim()] : [])]])) });
        } else throw problem('INVALID_ANSWER');
        pending = undefined;
        channel.trace('submitted', requestId);
        return reply({ type: 'submitted', id: msg.id });
      }
      if (msg.type === 'download') {
        const file = typeof msg.id === 'string' && Object.hasOwn(files.data.files, msg.id) && files.get(msg.id);
        if (!file || !channel.hasOutput(requestId, file.id)) throw problem('INVALID_FILE');
        const offset = msg.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset >= file.size) throw problem('INVALID_OFFSET');
        const buffer = Buffer.alloc(Math.min(512 * 1024, file.size - offset));
        const fd = fs.openSync(files.pathOf(file.id)!, 'r');
        try {
          if (fs.readSync(fd, buffer, 0, buffer.length, offset) !== buffer.length) throw problem('INVALID_FILE');
        } finally { fs.closeSync(fd); }
        return reply({ type: 'downloaded', id: file.id, offset, data: buffer.toString('base64') });
      }
      if (msg.type === 'upload') {
        if (typeof msg.data !== 'string' || !msg.data || !/^[A-Za-z0-9+/]+={0,2}$/.test(msg.data)) throw problem('INVALID_FILE');
        const buffer = Buffer.from(msg.data, 'base64');
        if (buffer.length > 20 * 1024 * 1024 || buffer.toString('base64') !== msg.data) throw problem('INVALID_FILE');
        return reply({ type: 'uploaded', file: files.save(buffer, msg.name, msg.mime) });
      }
      const attachments: string[] = msg.attachments ?? [];
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (msg.type !== 'message' || !Array.isArray(attachments) || attachments.length > 8 ||
          attachments.some(id => typeof id !== 'string' || !Object.hasOwn(files.data.files, id)) ||
          attachments.reduce((n, id) => n + files.get(id)!.size, 0) > 25 * 1024 * 1024 ||
          (!text && !attachments.length) || text.length > 65536 ||
          (msg.kind === 'audio' && attachments.length !== 1)) throw problem('INVALID_MESSAGE');
      const job = channel.enqueue({ requestId, text, attachments, kind: ['image','audio','file','voiceText'].includes(msg.kind) ? msg.kind : 'text' });
      if (job.result) return send(ws, job.result);
      if (job.state === 'running') reply({ type: job.state });
      else if (!channel.announce(job.requestId)) reply({ type: job.state });
      await channel.tick();
    }
    return {
      status, handle, tick: () => channel.tick().catch(() => {}),
      prompt: () => pending?.event,
      close() { channel.close(); revoked.abort(); }
    };
  }
  const channels = new Map(rows.map(row => [row.id, createChannel(row)]));
  let url = '';
  const server = new WebSocketServer({
    host: '127.0.0.1', port, path: '/v1/triggers', maxPayload: 28 * 1024 * 1024,
    verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) => !req.headers.origin
  });
  const clock = setInterval(() => {
    if (url) for (const item of channels.values()) void item.tick();
  }, 1000);
  clock.unref();
  server.on('close', () => { clearInterval(clock); manager?.close(); channels.forEach(c => c.close()); });
  server.on('error', () => { url = ''; });
  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address !== 'string') url = 'ws://127.0.0.1:' + address.port + '/v1/triggers';
    for (const row of rows) manager?.start(row,url);
  });
  function save(next: Binding[]) {
    const tmp = file + '.' + randomUUID();
    const persisted = next.map(row => row.integration ? { ...row, secret: undefined } : row);
    fs.writeFileSync(tmp, JSON.stringify(persisted), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
    rows = next;
  }
  function update(row: Binding, patch: Partial<Binding>) {
    // Channels retain the original binding reference. Mutate only after the atomic save.
    const current = rows;
    save(current.map(item => item === row ? { ...item, ...patch } : item));
    Object.assign(row, patch);
    rows = current;
  }
  server.on('connection', socket => {
    const timer = setTimeout(() => socket.terminate(), 5000);
    heartbeat(socket);
    socket.on('close', () => { clearTimeout(timer); peers.delete(socket); });
    socket.on('message', async (raw, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (binary) return socket.close(1003);
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return socket.close(1007); }
      const row = peers.get(socket);
      if (!row) {
        const found = rows.find(item => item.id === msg?.id);
        const key = Buffer.from(typeof msg?.secret === 'string' ? msg.secret : '');
        if (!found || found.enabled===false || msg.type !== 'auth' || key.length !== Buffer.byteLength(found.secret)
          || !timingSafeEqual(key, Buffer.from(found.secret))) return socket.close(4401, 'Unauthorized');
        clearTimeout(timer);
        peers.set(socket, found);
        const item = channels.get(found.id)!;
        send(socket, { type: 'ready', id: found.id, ...item.status() });
        const prompt = item.prompt();
        if (prompt) send(socket, prompt);
        return;
      }
      if (Buffer.byteLength(raw.toString()) > 65536 && msg?.type !== 'upload') return socket.close(1009);
      try { await channels.get(row.id)!.handle(socket, msg); }
      catch (error: any) {
        send(socket, { type: 'error', requestId: validId(msg?.requestId) ? msg.requestId : null,
          code: /^[A-Z_]+$/.test(error?.code) ? error.code : 'REQUEST_FAILED' });
      }
    });
  });
  return {
    server,
    list: () => ({ url, catalog: manager?.catalog() || [], items: rows.map(row => {
      const { secret, integration, ...item } = row;
      return { ...item, kind:integration?.kind || 'ws', channel:integration ? manager?.status(row) : undefined,
        ...channels.get(item.id)!.status(), online:online(row.agentId) };
    }) }),
    async manage(action:string, input:any) {
      const row=rows.find(r=>r.id===input.id);
      if(!manager)throw Error('集成管理不可用');
      if(action==='check'||action==='create'){
        if(!url)throw Error('本机触发通道未就绪');
        if(!input.kind||input.kind==='ws'){
          if(action==='check')throw Error('请选择内置集成');
          return this.create(input);
        }
        if(action==='create'){
          if(!input.name?.trim()||input.name.trim().length>60||!installed(input.agentId))throw Error('请填写名称并选择已安装的 Agent');
          directory(input.workspace);
        }
        const link=await manager.prepare(input.kind,input.values,rows);
        if(action==='check')return;
        if(rows.some(r=>r.integration?.identity===link.identity))throw Error('该账号已绑定');
        return this.create(input,link);
      }
      if(!row)throw Error('触发器不存在');
      if(action==='logs'){
        const file=path.join(root,row.id,'events.ndjson');
        const events=fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').slice(-40):[];
        return [...events,...manager.logs(row.id)].filter(Boolean).map(line=>JSON.parse(line)).sort((a,b)=>b.at-a.at).slice(0,40);
      }
      if(action==='edit'){
        if(!row.integration||row.enabled!==false)throw Error('请先停用渠道');
        const integration=await manager.prepare(row.integration.kind,input.values,rows,row);
        if(!rows.includes(row)||row.enabled!==false)throw Error('配置已变化');
        update(row,{integration});
        return;
      }
      if(!['enable','disable','restart'].includes(action))throw Error('不支持的操作');
      if(action==='disable'&&(channels.get(row.id)?.status().running||channels.get(row.id)?.status().pending))throw Error('请等待当前任务和队列结束');
      const enabled=action!=='disable';
      update(row,{enabled});
      for(const [socket,item] of peers)if(item.id===row.id){peers.delete(socket);socket.terminate();}
      manager.start(row,url);
    },
    create(input: Pick<Binding, 'name' | 'workspace' | 'agentId'>, integration?: Link) {
      const name = input.name.trim();
      if (!name || name.length > 60 || !installed(input.agentId)) throw new Error('请填写名称并选择已安装的 Agent');
      const row = { integration, id: randomUUID(), name, agentId: input.agentId, workspace: directory(input.workspace),
        secret: randomBytes(32).toString('base64url') };
      const channel = createChannel(row);
      save([...rows, row]);
      channels.set(row.id, channel);
      manager?.start(row,url);
      return row.id;
    },
    secret(id: string) { return rows.find(item => item.id === id && !item.integration)?.secret; },
    remove(id: string) {
      save(rows.filter(item => item.id !== id));
      manager?.stop(id);
      channels.get(id)?.close();
      channels.delete(id);
      for (const [socket, item] of peers) if (item.id === id) socket.close(4403, 'Revoked');
    }
  };
}
