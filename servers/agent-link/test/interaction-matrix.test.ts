import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPhoneLink } from '../src/index.js';

const ids = ['codex', 'codex-cli', 'dsh', 'claude', 'claude-cli'];
it.each(ids)('isolated desktop and phone interaction binding for %s', async agent => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'interaction-'));
  const options = { dataDir, host: '127.0.0.1', port: 0, agents: ids.map(id => ({ id, name: id, icon: id })) };
  let link = createPhoneLink(options);
  try {
    let info = await link.start();
    const request = (route: string, body?: unknown, token = info.hostToken) =>
      fetch(info.baseUrl + '/api/' + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    const other = ids.find(id => id !== agent);
    expect((await request('desktop/messages')).status).toBe(200);
    for (const decision of ['allow', 'deny']) {
      const promise = link.requestApproval({ agent, title: '模拟无操作' });
      const id = link.messagesAfter(0).at(-1)!.approvalId;
      const decide = (agent?: string) => request('desktop/approvals/decision', { agent, id, decision });
      expect((await decide(other)).status).toBe(404);
      expect((await decide(agent)).status).toBe(200);
      expect(await promise).toBe(decision);
      expect((await decide(agent)).status).toBe(404);
    }
    const optionsList = [{ label: 'A' }, { label: 'B' }];
    const signal = new AbortController().signal;
    for (const answer of [{ selected: ['A'] }, { selected: ['A', 'B'] }, { selected: [], custom: '其他' }]) {
      const multiSelect = answer.selected.length > 1;
      const pending = link.requestQuestion({ agent, signal, questions: [
        { id: 'q', question: '模拟选项', options: optionsList, multiSelect }
      ] });
      const id = link.messagesAfter(0).at(-1)!.requestId;
      const answers = [{ id: 'q', ...answer }];
      const submit = (selected: string[]) => request('desktop/questions/answer', {
        agent, id, answers: [{ id: 'q', selected }]
      });
      expect((await submit(['unknown'])).status).toBe(400);
      expect((await submit(['A', 'A'])).status).toBe(400);
      if (!multiSelect) expect((await submit(['A', 'B'])).status).toBe(400);
      expect((await request('desktop/questions/answer', { agent, id, answers })).status).toBe(200);
      expect(await pending).toEqual({ answers });
      expect((await submit(['A'])).status).toBe(404);
    }
    const old = link.requestApproval({ agent });
    const id = link.messagesAfter(0).at(-1)!.approvalId;
    await link.stop();
    await expect(old).resolves.toBe('deny');
    link = createPhoneLink(options);
    info = await link.start();
    expect((await request('desktop/approvals/decision', { agent, id, decision: 'allow' })).status).toBe(404);
    const history = await (await request('desktop/messages')).json();
    expect(history.messages.find((row: { approvalId?: string }) => row.approvalId === id)?.status).toBe('expired');
    const params = new URL(info.payload).searchParams;
    const paired = await (await request('pair/claim', {
      code: params.get('c'), secret: params.get('s'), deviceName: 'isolated'
    })).json();
    const pending = link.requestApproval({ agent });
    const item = { id: link.messagesAfter(0).at(-1)!.approvalId, decision: 'deny' };
    expect((await request('approvals/decision', item, 'invalid')).status).toBe(401);
    expect((await request('approvals/decision', item, paired.token)).status).toBe(200);
    expect(await pending).toBe('deny');
    const original = link.requestApproval({ agent });
    const oldItem = { id: link.messagesAfter(0).at(-1)!.approvalId, decision: 'deny' };
    const replacement = new URL(link.refresh().payload).searchParams;
    const second = await (await request('pair/claim', {
      code: replacement.get('c'), secret: replacement.get('s'), deviceName: 'replacement'
    })).json();
    expect((await request('approvals/decision', oldItem, paired.token)).status).toBe(401);
    expect((await request('approvals/decision', oldItem, second.token)).status).toBe(404);
    expect((await request('desktop/approvals/decision', { ...oldItem, agent })).status).toBe(200);
    expect(await original).toBe('deny');
  } finally {
    await link.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
