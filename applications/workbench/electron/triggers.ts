import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

interface Binding { id: string; name: string; agentId: string; workspace: string; secret: string }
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

export async function startTriggers(root: string, installed: (id: string) => boolean, run: Run, port = 34210, online = installed) {
  const { Channel, heartbeat, problem, validAnswers, validId } = await import('../../../servers/agent-link/dist/channel.js');
  const { FileStore } = await import('../../../servers/agent-link/dist/files.js');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, 'bindings.json');
  let rows: Binding[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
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
    const channel = new Channel(path.join(dir, 'turns.json'), () => online(row.agentId), async job => {
      if (directory(row.workspace) !== row.workspace) throw problem('UNAVAILABLE');
      const { secret, ...binding } = row;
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
  server.on('close', () => { clearInterval(clock); channels.forEach(c => c.close()); });
  server.on('error', () => { url = ''; });
  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address !== 'string') url = 'ws://127.0.0.1:' + address.port + '/v1/triggers';
  });
  function save(next: Binding[]) {
    const tmp = file + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
    rows = next;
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
        if (!found || msg.type !== 'auth' || key.length !== Buffer.byteLength(found.secret)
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
    list: () => ({ url, items: rows.map(({ secret, ...item }) => ({ ...item, ...channels.get(item.id)!.status() })) }),
    create(input: Pick<Binding, 'name' | 'workspace' | 'agentId'>) {
      const name = input.name.trim();
      if (!name || name.length > 60 || !installed(input.agentId)) throw new Error('请填写名称并选择已安装的 Agent');
      const row = { id: randomUUID(), name, agentId: input.agentId, workspace: directory(input.workspace),
        secret: randomBytes(32).toString('base64url') };
      const channel = createChannel(row);
      save([...rows, row]);
      channels.set(row.id, channel);
    },
    secret(id: string) { return rows.find(item => item.id === id)?.secret; },
    remove(id: string) {
      save(rows.filter(item => item.id !== id));
      channels.get(id)?.close();
      channels.delete(id);
      for (const [socket, item] of peers) if (item.id === id) socket.close(4403, 'Revoked');
    }
  };
}
