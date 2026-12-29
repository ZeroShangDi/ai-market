import { createHash } from 'node:crypto';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { Channel, heartbeat, problem, validId, type Turn } from './channel.js';
import type { IncomingMessage } from 'node:http';
import type { StoredMessage } from './types.js';

interface Access {
  dir: string;
  authenticate(req: IncomingMessage): string | undefined;
  owner(): string | undefined;
  known(agent: string): boolean;
  online(agent: string): boolean;
  status(): Promise<unknown>;
  page(owner: string, agent: string, after: number): { messages: StoredMessage[]; cursor: number };
  files(ids?: string[]): StoredMessage['attachments'];
  prepare(input: any): Turn;
  dispatch(agent: string, job: Turn & { id: string }): void;
  respond(owner: string, agent: string, input: any): boolean;
}

export function phoneChat(access: Access, token: string) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  const channels = new Map<string, Channel>();
  const peers = new Map<WebSocket, { owner: string; agents: Set<string>; flush(): void }>();
  const running = new Map<string, { id: string; finish(): void }>();
  let owner = access.owner();
  function send(ws: WebSocket, value: unknown) {
    if (ws.readyState === 1) ws.send(JSON.stringify(value));
  }
  function bind(agent: string) {
    const existing = channels.get(agent);
    if (existing) return existing;
    const identity = owner;
    const key = createHash('sha256').update(identity + ':' + agent).digest('hex');
    const channel = new Channel(path.join(access.dir, 'channels', key + '.json'),
      () => identity === access.owner() && access.online(agent),
      job => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          running.delete(agent);
          reject(problem('OUTCOME_UNKNOWN'));
        }, 24 * 3600000);
        timer.unref();
        running.set(agent, { id: job.id, finish() {
          clearTimeout(timer);
          running.delete(agent);
          resolve({ type: 'completed' });
        } });
        try { access.dispatch(agent, job); }
        catch (e) { clearTimeout(timer); running.delete(agent); reject(e); }
      }),
      event => {
        for (const [ws, peer] of peers)
          if (peer.owner === identity && peer.agents.has(agent) && identity === access.owner()) send(ws, { ...event, agent });
      });
    channels.set(agent, channel);
    return channel;
  }
  function reset() {
    if (owner === access.owner()) return;
    owner = access.owner();
    for (const ws of wss.clients) ws.close(4401);
    for (const channel of channels.values()) channel.close();
    channels.clear();
    for (const job of running.values()) job.finish();
  }
  function tick(agents: string[]) {
    reset();
    if (!owner) return;
    for (const agent of agents) {
      try { bind(agent); } catch { /* A corrupt journal must not restart or replay another conversation. */ }
    }
    for (const channel of channels.values()) void channel.tick().catch(() => {});
  }
  wss.on('connection', (ws, req) => {
    heartbeat(ws);
    let identity: string | undefined;
    const authTimeout = setTimeout(() => ws.terminate(), 5000);
    ws.once('close', () => clearTimeout(authTimeout));
    const waits = new Map<string, { agent: string; after: number; timer: NodeJS.Timeout }>();
    ws.once('close', () => {
      peers.delete(ws);
      for (const waiter of waits.values()) clearTimeout(waiter.timer);
    });
    ws.on('message', async (raw, binary) => {
      if (ws.readyState !== 1) return;
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return ws.close(1007); }
      if (!identity) {
        if (binary || msg?.type !== 'auth' || typeof msg.token !== 'string') return ws.close(4401);
        req.headers.authorization = 'Bearer ' + msg.token;
        identity = access.authenticate(req);
        if (!identity) return ws.close(4401);
        clearTimeout(authTimeout);
        return send(ws, { type: 'ready' });
      }
      if (identity !== access.authenticate(req)) return ws.close(4401);
      if (binary || !validId(msg?.rpc)) return ws.close(1008);
      const { rpc, agent, type } = msg;
      const reply = (data: unknown) => send(ws, { rpc, data });
      try {
        if (type === 'ping') return reply({ type: 'pong' });
        if (type === 'status') {
          const status = await access.status();
          if (identity !== access.owner()) return ws.close(4401);
          return reply({ ...status as object, channel: channels.get(agent)?.status() });
        }
        if (!validId(agent) || agent.length > 40) throw problem('INVALID_AGENT');
        if (!peers.has(ws)) peers.set(ws, { owner: identity, agents: new Set(), flush() {
          if (identity !== access.owner()) return;
          for (const [id, waiter] of waits) {
            const page = access.page(identity, waiter.agent, waiter.after);
            if (!page.messages.some(m => m.direction === 'out')) continue;
            clearTimeout(waiter.timer);
            waits.delete(id);
            send(ws, { rpc: id, data: page });
          }
        } });
        if (access.known(agent)) peers.get(ws)!.agents.add(agent);
        if (type === 'history' || type === 'wait') {
          const after = Number(msg.after) || 0;
          const page = access.page(identity, agent, after);
          if (type === 'history' && after === 0) {
            for (const job of channels.get(agent)?.history() || []) {
              if (job.state === 'queued') page.messages.push({
                id: job.id, seq: 0, direction: 'in', text: job.text, at: job.at,
                clientId: job.requestId, read: false, agent, type: job.kind as StoredMessage['type'],
                attachments: access.files(job.attachments), duration: job.duration
              });
            }
          }
          if (type === 'history' || page.messages.some(m => m.direction === 'out')) return reply(page);
          if (waits.size >= 8 || waits.has(rpc)) throw problem('BUSY');
          waits.set(rpc, { agent, after, timer: setTimeout(() => {
            waits.delete(rpc);
            if (identity === access.owner()) reply(access.page(identity, agent, after));
          }, Math.min(25000, Number(msg.timeout) || 20000)) });
          return;
        }
        if (type === 'approval' || type === 'answer') {
          if (!access.respond(identity, agent, msg)) throw problem('STALE_PROMPT');
          return reply({ ok: true });
        }
        if (!access.known(agent)) throw problem('INVALID_AGENT');
        const channel = bind(agent);
        if (type === 'message') {
          const row = channel.enqueue(access.prepare(msg));
          channel.announce(row.requestId);
          reply({ id: row.id, seq: 0, state: row.state });
          void channel.tick().catch(() => {});
          return;
        }
        if (type === 'cancel') {
          if (channel.cancel(msg.requestId)) return reply({ ok: true });
          const current = running.get(agent);
          if (!token || !current || channel.status().running !== msg.requestId) throw problem('NOT_RUNNING');
          const response = await fetch('http://127.0.0.1:34200/api/host/stop-turn', {
            method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ agent, id: current.id }), signal: AbortSignal.timeout(10000)
          });
          if (!response.ok) throw problem('STOP_UNCONFIRMED');
          return reply({ ok: true });
        }
        throw problem('INVALID_MESSAGE');
      } catch (e: any) { send(ws, { rpc, error: e.code || 'REQUEST_FAILED' }); }
    });
  });
  return {
    wss, tick, reset,
    flush() { for (const peer of peers.values()) peer.flush(); },
    accepted(ids: string[]) {
      for (const [agent, item] of running) {
        const channel = channels.get(agent);
        const id = channel?.status().running;
        if (id && ids.includes(item.id)) channel!.progress(id, 'accepted');
      }
    },
    notify(agent: string, text: string, taskId: string) {
      if (running.get(agent)?.id !== taskId) return;
      const channel = channels.get(agent);
      const id = channel?.status().running;
      if (id) channel!.progress(id, 'notification', text);
    },
    done(agent: string, id: string) {
      const item = running.get(agent);
      if (item?.id === id) item.finish();
    },
    close() {
      for (const ws of wss.clients) ws.terminate();
      for (const channel of channels.values()) channel.close();
      for (const job of running.values()) job.finish();
      wss.close();
    }
  };
}
