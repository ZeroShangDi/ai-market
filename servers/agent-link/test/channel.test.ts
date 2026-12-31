import { it, expect } from 'vitest';
import { WebSocket } from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { createPhoneLink } from '../src/index.js';
import { Channel } from '../src/channel.js';

it('never replays an interrupted write after restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
  const file = path.join(dir, 'jobs.json');
  let calls = 0;
  const create = () => new Channel(file, () => true, async () => {
    calls++;
    return new Promise(() => {});
  }, () => {});
  try {
    const first = create();
    first.enqueue({ requestId: 'one', text: 'test' });
    void first.tick();
    const next = create();
    await next.tick();
    expect(calls).toBe(1);
    expect(next.history()[0].result.code).toBe('OUTCOME_UNKNOWN');
  } finally { fs.rmSync(dir, { recursive: true }); }
});

it('real mobile transport shares WS, pairs, waits, resumes, answers and queues offline', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-socket-'));
  const received: any[] = [];
  const link = createPhoneLink({ dataDir, port: 0, host: '127.0.0.1', onMessage: m => { received.push(m); } });
  const info = await link.start();
  const sockets: WebSocket[] = [];
  const pairUrl = new URL(info.payload);
  const host = { Authorization: 'Bearer ' + info.hostToken, 'Content-Type': 'application/json' };
  async function post(route: string, body: any) {
    const res = await fetch(info.baseUrl + '/api/' + route, { method: 'POST', headers: host, body: JSON.stringify(body) });
    expect(res.ok).toBe(true);
    return res.json();
  }
  const api: any = {};
  let bindings: any[] = [];
  // The host can receive the write before the socket acknowledgement reaches the phone.
  let acknowledgeDrain: () => void;
  const drained = new Promise<void>(resolve => { acknowledgeDrain = resolve; });
  let waitingForDrain = false;
  let offline = false;
  const uni = {
    showToast: () => {},
    getStorageSync: () => bindings, setStorageSync: (_, data) => {
      bindings = data;
      if (waitingForDrain && bindings[0]?.pending?.length === 0) acknowledgeDrain();
    },
    connectSocket({ url }) {
      if (offline) throw new Error('offline');
      const socket = new WebSocket(url);
      sockets.push(socket);
      return {
        onOpen: fn => socket.on('open', fn), onError: fn => socket.on('error', fn), onClose: fn => socket.on('close', fn),
        onMessage: fn => socket.on('message', data => fn({ data: data.toString() })),
        send: ({ data }) => socket.send(data), close: () => socket.close()
      };
    }
  };
  try {
    const source = fs.readFileSync('../../applications/call-phone-uni/src/services/agent-link.ts', 'utf8');
    vm.runInNewContext(ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText, { exports: api, uni, setInterval, clearInterval, setTimeout, clearTimeout });
    const pair = await post('pair/claim', { code: pairUrl.searchParams.get('c'), secret: pairUrl.searchParams.get('s'), deviceName: 'ws-test' });
    const binding = { baseUrl: info.baseUrl, agentId: 'dsh', token: pair.token, pairedAt: Date.now() };
    bindings = [binding];
    expect((await api.fetchLinkStatus(binding)).paired).toBe(true);
    const agents = (state: string) => post('host/agents', { agents: [{ id: 'dsh', name: 'DS', icon: 'ds', state }] });
    await agents('stopped');
    const first = await api.sendMessage(binding, 'hello', 'turn1');
    expect((await api.sendMessage(binding, 'hello', 'turn1')).id).toBe(first.id);
    expect(received.length).toBe(0);
    await agents('ready');
    await expect.poll(() => received.length, { timeout: 3500 }).toBe(1);
    expect(received[0].id).toBe(first.id);
    await post('host/turn-done', { agent: 'dsh', id: first.id });
    const wait = api.waitMessages(binding, 0);
    await post('host/send', { agent: 'dsh', text: 'result' });
    expect((await wait).messages.at(-1).text).toBe('result');
    expect(sockets.length).toBe(1);
    sockets[0].terminate();
    await new Promise(resolve => sockets[0].once('close', resolve));
    await post('host/send', { agent: 'dsh', text: 'missed' });
    expect((await api.fetchMessages(binding, 0)).messages.at(-1).text).toBe('missed');
    expect(sockets.length).toBe(2);
    const approval = post('host/approval', { title: 'test', agent: 'dsh', managed: true });
    const prompt = (await api.waitMessages(binding, (await api.fetchMessages(binding, 0)).messages.find(m => m.text === 'missed').seq)).messages.at(-1);
    await api.decideApproval(binding, prompt.approvalId, 'deny');
    expect((await approval).decision).toBe('deny');
    sockets[1].terminate();
    await new Promise(resolve => sockets[1].once('close', resolve));
    offline = true;
    expect((await api.sendMessage(binding, 'from-outbox', 'turn2')).id).toBe('pending:turn2');
    expect(bindings[0].pending).toHaveLength(1);
    waitingForDrain = true;
    offline = false;
    await api.fetchLinkStatus(binding);
    await expect.poll(() => received.length).toBe(2);
    expect(received[1].text).toBe('from-outbox');
    await drained;
    expect(bindings[0].pending).toHaveLength(0);
    const taskId = received[1].id;
    await post('host/send',{agent:'dsh',text:'accepted',source:{
      reason:'acknowledgement',taskId,taskStatus:'processing',target:'agent'
    }});
    await api.sendMessage(binding,'progress?','turn3');
    await expect.poll(()=>received.length,{ timeout:3500 }).toBe(3);
    expect(received[2].text).toBe('progress?');
    await post('host/turn-done',{agent:'dsh',id:taskId});
    expect((await api.fetchLinkStatus(binding)).channel.running).toBe('turn3');
    await post('host/unpair', {});
    await expect.poll(() => sockets[2].readyState).toBe(WebSocket.CLOSED);
  } finally {
    for (const ws of sockets) ws.terminate();
    await link.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}, 12000);
