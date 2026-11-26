import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHubServer } from '../dist/server.js';

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-'));
  const hub = createHubServer({ dataDir, hostToken: 'test-token-1234567890', port: 0, host: '127.0.0.1' });
  const info = await hub.start();
  return { hub, info, dataDir };
}

test('health is public and task API requires host token', async () => {
  const { hub, info, dataDir } = await setup();
  try {
    const health = await (await fetch(`${info.baseUrl}/health`)).json();
    assert.equal(health.service, 'agent-hub');
    assert.equal((await fetch(`${info.baseUrl}/api/tasks`)).status, 401);
    const headers = { Authorization: 'Bearer test-token-1234567890', 'Content-Type': 'application/json' };
    const created = await (await fetch(`${info.baseUrl}/api/tasks`, {
      method: 'POST', headers, body: JSON.stringify({ prompt: '整理今天的邮件' })
    })).json();
    assert.equal(created.task.status, 'queued');
    const list = await (await fetch(`${info.baseUrl}/api/tasks`, { headers })).json();
    assert.equal(list.tasks.length, 1);
    const patched = await (await fetch(`${info.baseUrl}/api/tasks/${created.task.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ status: 'done', result: '完成' })
    })).json();
    assert.equal(patched.task.status, 'done');
  } finally {
    await hub.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
