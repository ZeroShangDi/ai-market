import sqlite from 'node-sqlite3-wasm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createPhoneLink, type PhoneLink } from '../src/index.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-'));
}

describe('agent-link', () => {
  let link: PhoneLink;
  let started: Awaited<ReturnType<PhoneLink['start']>>;
  let dataDir: string;
  let token: string;

  beforeEach(async () => {
    dataDir = tempDir();
    link = createPhoneLink({ dataDir, agentName: 'dsh', port: 0, host: '127.0.0.1' });
    started = await link.start();
    const payload = new URL(started.payload);
    const response = await fetch(`${started.baseUrl}/api/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: payload.searchParams.get('c'),
        secret: payload.searchParams.get('s'),
        deviceName: 'test-phone'
      })
    });
    const session = await response.json();
    token = session.token;
  });

  afterEach(async () => {
    await link.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const headers = () => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

  it('新配对不能替原手机答题，过期审批拒绝迟到的允许操作', async () => {
    const cancel = new AbortController();
    const pending = link.requestQuestion({ agent: 'dsh', signal: cancel.signal, questions: [{ id: 'q', question: '测试' }] });
    try {
      const [row] = await history();
      const payload = new URL(link.refresh().payload);
      const response = await fetch(started.baseUrl + '/api/pair/claim', {
        method: 'POST', headers: headers(), body: JSON.stringify({ code: payload.searchParams.get('c'), secret: payload.searchParams.get('s'), deviceName: 'next' })
      });
      expect(response.status).toBe(200);
      token = (await response.json()).token;
      const answer = await fetch(started.baseUrl + '/api/questions/answer', {
        method: 'POST', headers: headers(), body: JSON.stringify({ id: row.requestId, answers: [{ id: 'q', selected: ['A'] }] })
      });
      expect(answer.status).toBe(404);
    } finally {
      cancel.abort();
      await pending.catch(() => null);
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const decision = link.requestApproval({ agent: 'dsh', timeoutMs: 10000 });
      vi.advanceTimersByTime(10001);
      await expect(decision).resolves.toBe('deny');
    } finally { vi.useRealTimers(); }
    const approval = link.messagesAfter(0).find(m => m.type === 'approval')!;
    const late = await fetch(started.baseUrl + '/api/approvals/decision', {
      method: 'POST', headers: headers(), body: JSON.stringify({ id: approval.approvalId, decision: 'allow' })
    });
    expect(late.status).toBe(404);
  });

  it('桌面独立待办保留Agent绑定和管理式答案校验，不要求手机配对', async () => {
    await fetch(`${started.baseUrl}/api/unbind`, { method: 'POST', headers: headers() });
    const hostHeaders = { Authorization: `Bearer ${started.hostToken}`, 'Content-Type': 'application/json' };
    const request = (route: string, body?: unknown) => fetch(`${started.baseUrl}/api/desktop/${route}`, {
      method: body === undefined ? 'GET' : 'POST', headers: hostHeaders,
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    await request('messages');
    const cancellation = new AbortController();
    const question = link.requestQuestion({ agent: 'dsh', signal: cancellation.signal, questions: [{ id: 'q', question: '测试问题', options: [{ label: 'A' }] }] });
    const approval = link.requestApproval({ agent: 'dsh', signal: cancellation.signal });
    try {
      const page = await (await request('messages')).json();
      const q = page.messages.find((m: any) => m.type === 'question');
      const a = page.messages.find((m: any) => m.type === 'approval');
      expect((await request('questions/answer', { id: q.requestId, agent: 'wrong', answers: [{ id: 'q', selected: ['A'] }] })).status).toBe(404);
      expect((await request('questions/answer', { id: q.requestId, agent: 'dsh', answers: [] })).status).toBe(400);
      expect((await request('approvals/decision', { id: a.approvalId, agent: 'wrong', decision: 'allow' })).status).toBe(404);
      expect((await request('approvals/decision', { id: a.approvalId, agent: 'dsh', decision: 'invalid' })).status).toBe(400);
      expect((await request('questions/answer', { id: q.requestId, agent: 'dsh', answers: [{ id: 'q', selected: ['A'] }] })).status).toBe(200);
      expect((await request('approvals/decision', { id: a.approvalId, agent: 'dsh', decision: 'deny' })).status).toBe(200);
      await expect(question).resolves.toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
      await expect(approval).resolves.toBe('deny');
      const delivery = link.requestQuestion({ agent: 'dsh', signal: cancellation.signal, confirmDelivery: true,
        questions: [{ id: 'receipt', question: '无配对送达确认' }] });
      const latest = (await (await request('messages')).json()).messages.filter((m: any) => m.type === 'question').at(-1);
      expect((await request('questions/answer', { id: latest.requestId, agent: 'dsh', answers: [{ id: 'receipt', selected: ['A'] }] })).status).toBe(200);
      expect(await delivery).toMatchObject({ requestId: latest.requestId });
      const receipt = await fetch(`${started.baseUrl}/api/host/question-delivery`, { method: 'POST', headers: hostHeaders,
        body: JSON.stringify({ requestId: latest.requestId, delivered: true }) });
      expect(receipt.status).toBe(200);
      const confirmed = (await (await request('messages')).json()).messages.find((m: any) => m.requestId === latest.requestId && m.type === 'question');
      expect(confirmed.status).toBe('answered');
      expect((await request('questions/answer', { id: q.requestId, agent: 'dsh', answers: [{ id: 'q', selected: ['A'] }] })).status).toBe(404);
    } finally {
      cancellation.abort();
      await Promise.allSettled([question, approval]);
    }
  });

  const postHost = (path: string, value: unknown) => fetch(started.baseUrl + '/api/host/' + path, {
    method: 'POST', headers: { ...headers(), Authorization: 'Bearer ' + started.hostToken }, body: JSON.stringify(value)
  });
  const history = async () => (await (await fetch(started.baseUrl + '/api/messages?after=0', { headers: headers() })).json()).messages;

  it('清除最新会话及全部记录后，重启仍保留消息序号', async () => {
    const file = path.join(dataDir, 'phone-link.json');
    for (const agent of ['dsh','@coordinator']) {
      await postHost('send',{agent,text:'synthetic'});
    }
    for (const remaining of [1,0]) {
      await link.stop();
      const db = new sqlite.Database(file + '.sqlite');
      try { db.run('DELETE FROM messages WHERE seq > ?', [remaining]); }
      finally { db.close(); }
      link = createPhoneLink({dataDir,agentName:'dsh',port:0,host:'127.0.0.1'});
      started = await link.start();
      const status = await fetch(started.baseUrl+'/api/host/status',{headers:{Authorization:'Bearer '+started.hostToken}});
      expect((await status.json()).cursor).toBe(2);
      expect(link.messagesAfter(2)).toHaveLength(0);
    }
    await postHost('send',{text:'next'});
    expect(link.messagesAfter(2)[0].seq).toBe(3);
  });

  it('过程记录保留关联但不参与任务结算', async () => {
    const source = { target:'agent', taskId:'linked' };
    await postHost('send', { text:'原文', source:{ ...source, reason:'delegation' } });
    await postHost('send', { text:'收到', source:{ ...source, taskStatus:'processing' } });
    const rows = await history();
    expect(rows[0].source.taskId).toBe('linked');
    expect(rows[0].source.taskStatus).toBeUndefined();
    expect(rows[1].source.taskStatus).toBe('processing');
  });

  it('同一 Agent 并发回执按任务关联，失败和乱序结果独立结算', async () => {
    for (const [taskId, taskStatus] of [['a', 'processing'], ['b', 'processing'], ['b', 'failed'], ['c', 'completed'], ['c', 'processing']]) {
      await postHost('send', { text: taskId, source: { target: 'agent', taskId, taskStatus } });
    }
    expect((await history()).map((m: any) => m.source.taskStatus)).toEqual(['processing', 'failed', 'failed', 'completed', 'completed']);
  });

  it('保留原题与答复，桌面确认才显示已回答，不能重复提交或跨配对读取', async () => {
    const pending = postHost('question', { managed: true, confirmDelivery: true, questions: [{ id: 'format', question: '格式？' }] });
    await vi.waitFor(() => expect(link.messagesAfter(0)).toHaveLength(1));
    const [row] = await history();
    expect(row.status).toBe('pending');
    expect(row.pairingId).toBeUndefined();
    const answers = [{ id: 'format', selected: ['CSV'], custom: 'UTF-8' }];
    const submit = () => fetch(started.baseUrl + '/api/questions/answer', {
      method: 'POST', headers: headers(), body: JSON.stringify({ id: row.requestId, answers })
    });
    expect((await submit()).status).toBe(200);
    expect((await pending).status).toBe(200);
    expect((await history())[0]).toMatchObject({ status: 'submitted', answers });
    expect((await submit()).status).toBe(404);
    const receipt = { requestId: row.requestId, delivered: true };
    expect((await postHost('question-delivery', receipt)).status).toBe(200);
    expect((await postHost('question-delivery', receipt)).status).toBe(409);
    await link.stop();
    link = createPhoneLink({ dataDir, port: 0, host: '127.0.0.1' });
    started = await link.start();
    expect((await history())[0]).toMatchObject({ status: 'answered', answers, questions: row.questions });
    const payload = new URL(started.payload);
    const newPair = await fetch(started.baseUrl + '/api/pair/claim', {
      method: 'POST', headers: headers(), body: JSON.stringify({ code: payload.searchParams.get('c'), secret: payload.searchParams.get('s'), deviceName: 'other' })
    });
    expect(newPair.status).toBe(200);
    token = (await newPair.json()).token;
    expect(await history()).toEqual([]);
  });

  it('已关闭问题可回看但不能再提交，送达失败时保留未确认状态', async () => {
    const questions = [{ id: 'q', question: '选择？' }];
    const controller = new AbortController();
    const waiting = link.requestQuestion({ questions, signal: controller.signal });
    const [row] = await history();
    controller.abort();
    expect(await waiting).toBeNull();
    expect((await history())[0].status).toBe('closed');
    expect(link.answerQuestion(row.requestId, [])).toBe(false);
    const request = link.requestQuestion({ questions, confirmDelivery: true });
    const id = link.messagesAfter(0).at(-1)!.requestId!;
    expect(link.answerQuestion(id, [{ id: 'q', selected: ['A'] }])).toBe(true);
    await request;
    await postHost('question-delivery', { requestId: id, delivered: false });
    expect((await history()).find((m: any) => m.requestId === id).status).toBe('unconfirmed');
  });

  it('管理式审批只等待明确的手机决定，取消等待不产生审批决定', async () => {
    const cancellation = new AbortController();
    const approval = fetch(`${started.baseUrl}/api/host/approval`, {
      method: 'POST', signal: cancellation.signal,
      headers: { Authorization: `Bearer ${started.hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '确认命令', reason: 'printf test', managed: true })
    });
    const settle = approval.catch(error => error);
    try {
      const received = await fetch(`${started.baseUrl}/api/messages/wait?after=0&timeout=2000`, { headers: headers() });
      const messages = (await received.json()).messages;
      const row = messages.find((message: any) => message.type === 'approval');
      expect(row?.approvalId).toBeTruthy();
      const invalid = await fetch(`${started.baseUrl}/api/approvals/decision`, {
        method: 'POST', headers: headers(), body: JSON.stringify({ id: row.approvalId })
      });
      expect(invalid.status).toBe(400);
      cancellation.abort();
      await settle;
      await expect.poll(async () => {
        const page = await fetch(`${started.baseUrl}/api/messages`, { headers: headers() });
        return (await page.json()).messages.map((message: any) => message.type);
      }).toEqual([]);
    } finally {
      cancellation.abort();
      await settle;
    }
  });

  it('手机消息入库，Agent 回复可通过长轮询取回', async () => {
    const waiting = fetch(`${started.baseUrl}/api/messages/wait?after=0&timeout=5000`, { headers: headers() });
    await new Promise((resolve) => setTimeout(resolve, 50));
    link.send('收到，我在。');
    const polled = await (await waiting).json();
    expect(polled.messages.map((m: { text: string }) => m.text)).toEqual(['收到，我在。']);

    const sent = await fetch(`${started.baseUrl}/api/messages`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ text: '你好', clientId: 'c1' })
    });
    expect(sent.status).toBe(200);
    expect(link.messagesAfter(0).filter((m) => m.direction === 'in')).toHaveLength(1);

    const hostSent = await fetch(`${started.baseUrl}/api/host/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${started.hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '来自桌面 Agent', source: { target: 'agent', backend: 'dsh', reason: 'search' } })
    });
    expect(hostSent.status).toBe(200);
    const afterReply = await (await fetch(`${started.baseUrl}/api/messages?after=0`, { headers: headers() })).json();
    const reply = afterReply.messages.find((m: { text: string }) => m.text === '来自桌面 Agent');
    expect(reply.source).toEqual({ target: 'agent', backend: 'dsh', reason: 'search' });
  });


  it('图片上传后可随消息发送，宿主可读取附件', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const upload = await fetch(`${started.baseUrl}/api/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent('测试图片.png'),
        'X-File-Type': 'image/png'
      },
      body: bytes
    });
    expect(upload.status).toBe(201);
    const { file } = await upload.json() as { file: { id: string; name: string; mime: string } };
    expect(file.mime).toBe('image/png');

    const sent = await fetch(`${started.baseUrl}/api/messages`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ attachments: [file.id], clientId: 'img-1' })
    });
    expect(sent.status).toBe(200);

    const hostInbox = await (await fetch(`${started.baseUrl}/api/host/inbox?after=0`, {
      headers: { Authorization: `Bearer ${started.hostToken}` }
    })).json();
    const message = hostInbox.messages.find((m: { clientId?: string }) => m.clientId === 'img-1');
    expect(message.type).toBe('image');
    expect(message.attachments[0].name).toBe('测试图片.png');

    const download = await fetch(`${started.baseUrl}/api/host/files/${file.id}`, {
      headers: { Authorization: `Bearer ${started.hostToken}` }
    });
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it('审批与问题都能通过接口完成', async () => {
    const approval = link.requestApproval({ title: '运行 bash', reason: '写工作区外文件', timeoutMs: 60000 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const list = await (await fetch(`${started.baseUrl}/api/messages?after=0`, { headers: headers() })).json();
    const pending = list.messages.find((m: { type?: string }) => m.type === 'approval');
    expect(pending.status).toBe('pending');
    const decided = await fetch(`${started.baseUrl}/api/approvals/decision`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ id: pending.approvalId, decision: 'allow' })
    });
    expect(decided.status).toBe(200);
    await expect(approval).resolves.toBe('allow');

    const question = link.requestQuestion({
      title: '选择',
      questions: [{ id: 'q1', question: '选哪个', options: [{ label: 'A' }] }],
      timeoutMs: 60000
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const list2 = await (await fetch(`${started.baseUrl}/api/messages?after=0`, { headers: headers() })).json();
    const pendingQuestion = list2.messages.find((m: { type?: string }) => m.type === 'question');
    const answered = await fetch(`${started.baseUrl}/api/questions/answer`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ id: pendingQuestion.requestId, answers: [{ id: 'q1', selected: ['A'] }] })
    });
    expect(answered.status).toBe(200);
    await expect(question).resolves.toEqual({ answers: [{ id: 'q1', selected: ['A'] }] });
  });

  it('配对页需要页面 key，解绑后 token 失效', async () => {
    expect((await fetch(`http://127.0.0.1:${started.port}/pair?key=wrong`)).status).toBe(403);
    const page = await fetch(started.localUrl);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<svg');
    const linked = await fetch(`${started.baseUrl}/api/link/status`, { headers: headers() });
    expect(linked.status).toBe(200);
    expect((await linked.json() as { agent: { name: string } }).agent.name).toBe('dsh');
    expect((await fetch(`${started.baseUrl}/api/unbind`, { method: 'POST', headers: headers() })).status).toBe(200);
    expect((await fetch(`${started.baseUrl}/api/link/status`, { headers: headers() })).status).toBe(401);
    expect((await fetch(`${started.baseUrl}/api/messages?after=0`, { headers: headers() })).status).toBe(401);
  });
});

describe('agent-link 多 Agent（一条链路）', () => {
  let dataDir: string;
  let link: PhoneLink;
  let started: Awaited<ReturnType<PhoneLink['start']>>;
  let token: string;

  const hostHeaders = () => ({ Authorization: `Bearer ${started.hostToken}`, 'Content-Type': 'application/json' });

  beforeEach(async () => {
    dataDir = tempDir();
    link = createPhoneLink({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://home.example.com',
      desktopName: '书房 Mac',
      agents: [
        { id: 'dsh', name: 'DSH', icon: 'dsh', kind: 'dsh' },
        { id: 'codex', name: 'Codex', icon: 'codex', kind: 'cmb' }
      ]
    });
    started = await link.start();
    const payload = new URL(started.payload);
    const response = await fetch(`${started.baseUrl}/api/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: payload.searchParams.get('c'), secret: payload.searchParams.get('s'), deviceName: 'phone' })
    });
    token = (await response.json()).token;
  });

  afterEach(async () => {
    await link.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const headers = () => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

  it('配对一次返回多个 Agent 与外网地址', async () => {
    const payload = new URL(started.payload);
    expect(payload.searchParams.get('alt')).toBe('https://home.example.com');
    const status = await (await fetch(`${started.baseUrl}/api/link/status`, { headers: headers() })).json();
    expect(status.desktop).toEqual({ name: '书房 Mac' });
    expect(status.agents.map((item: { id: string }) => item.id)).toEqual(['dsh', 'codex']);
    expect(status.altBaseUrl).toBe('https://home.example.com');
    expect(status.instance).toBeTruthy();
  });

  it('手机目录只发布实际就绪的 Agent，主机保留完整目录且头像不截断', async () => {
    const icon = 'data:image/png;base64,' + 'A'.repeat(70000);
    await fetch(`${started.baseUrl}/api/host/agents`, {
      method: 'POST', headers: hostHeaders(), body: JSON.stringify({ agents: [
        { id: 'dsh', name: 'DSH', icon, state: 'ready' },
        { id: 'codex', name: 'Codex', icon: 'codex', state: 'stopped' },
        { id: 'claude', name: 'Claude', icon: 'claude', state: 'error' }
      ] })
    });
    const status = await (await fetch(`${started.baseUrl}/api/link/status`, { headers: headers() })).json();
    expect(status.agents.map((item: { id: string }) => item.id)).toEqual(['dsh']);
    expect(status.agents[0].icon).toBe(icon);
    expect(link.agents()).toHaveLength(3);
    const unavailable = await fetch(`${started.baseUrl}/api/messages`, {
      method: 'POST', headers: headers(), body: JSON.stringify({ agent: 'codex', text: 'hello' })
    });
    expect(unavailable.status).toBe(409);
  });

  it('显式空目录重启后不恢复旧好友，扫码仍可绑定但不生成兜底 Agent', async () => {
    await link.stop();
    link = createPhoneLink({ dataDir, port: 0, host: '127.0.0.1', agents: [] });
    started = await link.start();
    expect(link.agents()).toEqual([]);
    const payload = new URL(started.payload);
    const paired = await (await fetch(`${started.baseUrl}/api/pair/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: payload.searchParams.get('c'), secret: payload.searchParams.get('s'), deviceName: 'phone' })
    })).json();
    expect(paired.agents).toEqual([]);
    expect(paired.agent).toBeNull();
  });

  it('网络状态依据手机实际请求通道切换，主机活动状态受认证保护', async () => {
    await fetch(`${started.baseUrl}/api/link/status`, { headers: { ...headers(), 'X-Agent-Link-Transport': 'public' } });
    const hostStatus = async () => (await fetch(`${started.baseUrl}/api/host/status`, { headers: hostHeaders() })).json();
    expect((await hostStatus()).phoneTransport).toBe('public');
    const activity = (authenticated: boolean, state: string) => fetch(`${started.baseUrl}/api/host/activity`, {
      method: 'POST', headers: authenticated ? hostHeaders() : headers(), body: JSON.stringify({ agent: 'dsh', state })
    });
    expect((await activity(false, 'thinking')).status).toBe(401);
    expect((await activity(true, 'thinking')).status).toBe(200);
    let status = await (await fetch(`${started.baseUrl}/api/link/status`, { headers: { ...headers(), 'X-Agent-Link-Transport': 'lan' } })).json();
    expect(status.phoneTransport).toBe('lan');
    expect(status.activityByAgent.dsh.state).toBe('thinking');
    await activity(true, 'idle');
    status = await (await fetch(`${started.baseUrl}/api/link/status`, { headers: headers() })).json();
    expect(status.activityByAgent.dsh.state).toBe('idle');
  });

  it('同一连接下消息按 Agent 隔离', async () => {
    await fetch(`${started.baseUrl}/api/messages`, {
      method: 'POST', headers: headers(), body: JSON.stringify({ text: '给 codex 的', agent: 'codex' })
    });
    const dsh = await (await fetch(`${started.baseUrl}/api/messages?after=0&agent=dsh`, { headers: headers() })).json();
    const codex = await (await fetch(`${started.baseUrl}/api/messages?after=0&agent=codex`, { headers: headers() })).json();
    expect(dsh.messages).toHaveLength(0);
    expect(codex.messages.map((item: { text: string }) => item.text)).toEqual(['给 codex 的']);
  });

  it('宿主按 agent 回复，手机只在该好友下收到', async () => {
    await fetch(`${started.baseUrl}/api/host/send`, {
      method: 'POST', headers: hostHeaders(), body: JSON.stringify({ text: 'codex 回复', agent: 'codex' })
    });
    const dsh = await (await fetch(`${started.baseUrl}/api/messages?after=0&agent=dsh`, { headers: headers() })).json();
    const codex = await (await fetch(`${started.baseUrl}/api/messages?after=0&agent=codex`, { headers: headers() })).json();
    expect(dsh.messages).toHaveLength(0);
    expect(codex.messages[0].agent).toBe('codex');
  });

  it('宿主可更新 Agent 注册表，状态同步到手机', async () => {
    const updated = await fetch(`${started.baseUrl}/api/host/agents`, {
      method: 'POST', headers: hostHeaders(),
      body: JSON.stringify({ agents: [{ id: 'dsh', name: 'DSH 主', icon: 'dsh', state: 'ready' }] })
    });
    expect(updated.status).toBe(200);
    const status = await (await fetch(`${started.baseUrl}/api/link/status`, { headers: headers() })).json();
    expect(status.agents).toHaveLength(1);
    expect(status.agents[0].name).toBe('DSH 主');
  });

  it('全部停用时保留配对且不补回默认好友', async () => {
    const updated = await fetch(`${started.baseUrl}/api/host/agents`, {
      method: 'POST', headers: hostHeaders(), body: JSON.stringify({ agents: [] })
    });
    expect(updated.status).toBe(200);
    const status = await (await fetch(`${started.baseUrl}/api/link/status`, { headers: headers() })).json();
    expect(status.agents).toEqual([]);
    expect(status.device).toBeTruthy();
  });

  it('实例 ID 持久化，外网自检可确认是同一台机器', async () => {
    const health = await (await fetch(`${started.baseUrl}/api/health`)).json();
    const instance = health.instance;
    expect(instance).toBe(started.instance);
    await link.stop();
    link = createPhoneLink({ dataDir, port: 0, host: '127.0.0.1', agents: [{ id: 'dsh', name: 'DSH', icon: 'dsh' }] });
    const again = await link.start();
    expect(again.instance).toBe(instance);
  });
  it('语音票据保留选定 Agent，拒绝未认证及已停用入口', async () => {
    let received: any;
    const voice = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      received = { body: JSON.parse(raw), authorization: req.headers.authorization };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ticket: 'signed-call-ticket' }));
    });
    await new Promise<void>(resolve => voice.listen(0, '127.0.0.1', resolve));
    const address = voice.address() as { port: number };
    await link.stop();
    link = createPhoneLink({ dataDir, port: 0, host: '127.0.0.1',
      voiceUrl: 'http://voice.example.invalid:48093', voiceLocalPort: address.port, voiceHostToken: 'host-secret-test-only',
      agents: [{ id: 'dsh', name: 'DSH', icon: 'dsh' }, { id: 'codex', name: 'Codex', icon: 'codex' }, { id: 'disabled', name: 'Disabled', icon: 'codex', state: 'stopped' }]
    });
    started = await link.start();
    try {
      const call = (agent: string, authenticated = true) => fetch(`${started.baseUrl}/api/voice/session`, {
        method: 'POST', headers: authenticated ? headers() : { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent })
      });
      expect((await call('codex', false)).status).toBe(401);
      expect((await call('removed')).status).toBe(409);
      expect((await call('disabled')).status).toBe(409);
      expect(received).toBeUndefined();
      const response = await call('codex');
      expect(response.status).toBe(200);
      expect(received.body.agent).toBe('codex');
      expect(received.authorization).toBe('Bearer host-secret-test-only');
      expect((await response.json()).url).toBe('http://voice.example.invalid:48093/?ticket=signed-call-ticket');
    } finally { await new Promise<void>(resolve => voice.close(() => resolve())); }
  });

});
