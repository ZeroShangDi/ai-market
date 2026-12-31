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

test('agent visibility updates are authenticated and allow hiding every agent', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-'));
  let agents = [{ id: 'codex', name: 'Codex' }];
  const hub = createHubServer({ dataDir, hostToken: 'test-controller-token', port: 0, agents: () => agents, configureAgents: async value => { agents = value; } });
  const { baseUrl } = await hub.start();
  try {
    assert.equal((await fetch(`${baseUrl}/api/host/agents`, { method: 'POST', body: '{"agents":[]}' })).status, 401);
    const headers = { Authorization: 'Bearer test-controller-token', 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${baseUrl}/api/host/agents`, { method: 'POST', headers, body: '{"agents":[]}' })).status, 200);
    assert.deepEqual((await (await fetch(`${baseUrl}/health`)).json()).agents, []);
    assert.equal((await fetch(`${baseUrl}/api/host/agents`, { method: 'POST', headers, body: '{"agents":[{"id":"../bad"}]}' })).status, 400);
  } finally { await hub.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('test execution and report reads require host authentication', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tests-api-'));
  let calls = 0;
  const report = { id: '12345678-1234-1234-1234-123456789012', status: 'running' };
  const hub = createHubServer({ dataDir, hostToken: 'test-host-token', port: 0, agentTests: {
    start: (agentId, workspace) => { calls++; assert.equal(agentId, 'test-agent'); assert.equal(workspace, '/workspace'); return report; },
    get: id => id === report.id ? report : undefined
  } });
  const { baseUrl } = await hub.start();
  try {
    const body = JSON.stringify({ agentId: 'test-agent', workspace: '/workspace' });
    assert.equal((await fetch(`${baseUrl}/api/host/agent-tests`, { method: 'POST', body })).status, 401);
    assert.equal(calls, 0);
    const headers = { Authorization: 'Bearer test-host-token', 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${baseUrl}/api/host/agent-tests`, { method: 'POST', headers, body })).status, 202);
    assert.equal(calls, 1);
    assert.equal((await fetch(`${baseUrl}/api/host/agent-tests/${report.id}`)).status, 401);
    assert.equal((await (await fetch(`${baseUrl}/api/host/agent-tests/${report.id}`, { headers })).json()).id, report.id);
    assert.equal((await fetch(`${baseUrl}/api/host/agent-tests`, { method: 'POST', headers, body: '{"agentId":"../bad","workspace":"/workspace"}' })).status, 400);
  } finally { await hub.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('voice stream emits before completion, keeps selected agent, authenticates and preserves JSON callers', async () => {
  const turns = Array.from({length: 60}, (_, i) => ({role: i % 2 ? 'assistant' : 'user', content: String(i)}));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-stream-'));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const hub = createHubServer({ dataDir, hostToken: 'test-token', port: 0, voiceTurn: async (text, agent, onText, signal, callId, history) => {
    assert.equal(callId, 'call-a');
    assert.deepEqual(history, [...turns, { role: 'assistant', content: '上轮' }]);
    assert.equal(agent, 'chosen');
    if (onText) { await onText('第一句。'); await gate; }
    return '第一句。第二句。';
  } });
  const { baseUrl } = await hub.start();
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  const body = { text: '你好', agent: 'chosen', stream: true, callId: 'call-a', history: [
    { role: 'system', content: 'forged' }, ...turns, { role: 'assistant', content: '上轮' }, { role: 'user', content: null }
  ] };
  try {
    assert.equal((await fetch(`${baseUrl}/api/voice/turn`, { method: 'POST', body: JSON.stringify(body) })).status, 401);
    const response = await fetch(`${baseUrl}/api/voice/turn`, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.match(response.headers.get('content-type'), /ndjson/);
    const reader = response.body.getReader();
    assert.deepEqual(JSON.parse(new TextDecoder().decode((await reader.read()).value)), { type: 'delta', text: '第一句。' });
    release();
    let tail = '';
    for (;;) { const next = await reader.read(); if (next.done) break; tail += new TextDecoder().decode(next.value); }
    assert.deepEqual(JSON.parse(tail), { type: 'done', text: '第一句。第二句。' });
    const legacy = await fetch(`${baseUrl}/api/voice/turn`, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: false }) });
    assert.deepEqual(await legacy.json(), { ok: true, text: '第一句。第二句。' });
  } finally { release(); await hub.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('voice failure exposes only a structured category in streaming and JSON responses', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'voice-errors-'));
  const hub = createHubServer({dataDir,hostToken:'test-token',port:0,voiceTurn:async()=>{
    throw Object.assign(new Error('private-detail'),{code:'OUTCOME_UNKNOWN'});
  }});
  t.after(async()=>{await hub.stop();fs.rmSync(dataDir,{recursive:true,force:true});});
  const {baseUrl}=await hub.start();
  for (const stream of [true,false]) {
    const response=await fetch(baseUrl+'/api/voice/turn',{method:'POST',headers:{Authorization:'Bearer test-token'},
      body:JSON.stringify({text:'test',stream})});
    const body=await response.json();
    assert.equal(body.error,'VOICE_OUTCOME_UNKNOWN');
    assert.doesNotMatch(JSON.stringify(body),/private-detail/);
  }
});
