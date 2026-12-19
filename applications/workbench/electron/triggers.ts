import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

interface Binding { id: string; name: string; agentId: string; workspace: string; secret: string }
type Run = (binding: Omit<Binding, 'secret'>, text: string, accepted: () => void) => Promise<string>;

function directory(value: string) {
  if (!path.isAbsolute(value) || !fs.statSync(value).isDirectory()) throw new Error('请选择有效目录');
  fs.accessSync(value, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  return fs.realpathSync(value);
}

export function startTriggers(root: string, installed: (id: string) => boolean, run: Run, port = 34210) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, 'bindings.json');
  let rows: Binding[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const busy = new Set<string>();
  const peers = new Map<WebSocket, Binding>();
  let url = '';
  const server = new WebSocketServer({
    host: '127.0.0.1', port, path: '/v1/triggers', maxPayload: 65536,
    verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) => !req.headers.origin
  });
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
    socket.on('error', () => socket.terminate());
    socket.on('close', () => { clearTimeout(timer); peers.delete(socket); });
    function send(event: object) {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
    }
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
        return send({ type: 'ready', id: found.id });
      }
      const requestId = typeof msg?.requestId === 'string' && /^[\w.-]{1,64}$/.test(msg.requestId) ? msg.requestId : null;
      const fail = (code: string) => send({ type: 'error', requestId, code });
      if (!requestId || msg.type !== 'message' || typeof msg.text !== 'string' || !msg.text.trim()) return fail('INVALID_MESSAGE');
      if (busy.has(row.id)) return fail('BUSY');
      if (!installed(row.agentId)) return fail('UNAVAILABLE');
      busy.add(row.id);
      try {
        if (directory(row.workspace) !== row.workspace) return fail('UNAVAILABLE');
        const { secret, ...binding } = row;
        const text = await run(binding, msg.text, () => send({ type: 'accepted', requestId }));
        send({ type: 'reply', requestId, text });
      } catch (error: any) {
        fail(['NEEDS_USER_INPUT', 'OUTCOME_UNKNOWN', 'UNAVAILABLE'].includes(error?.code) ? error.code : 'AGENT_FAILED');
      } finally {
        busy.delete(row.id);
      }
    });
  });
  return {
    server,
    list: () => ({ url, items: rows.map(({ secret, ...item }) => item) }),
    create(input: Pick<Binding, 'name' | 'workspace' | 'agentId'>) {
      const name = input.name.trim();
      if (!name || name.length > 60 || !installed(input.agentId)) throw new Error('请填写名称并选择已安装的 Agent');
      const row = { id: randomUUID(), name, agentId: input.agentId, workspace: directory(input.workspace),
        secret: randomBytes(32).toString('base64url') };
      save([...rows, row]);
    },
    secret(id: string) { return rows.find(item => item.id === id)?.secret; },
    remove(id: string) {
      save(rows.filter(item => item.id !== id));
      for (const [socket, item] of peers) if (item.id === id) socket.close(4403, 'Revoked');
    }
  };
}
