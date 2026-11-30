import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentTestManager } from '../dist/agent-tests.js';

function fakeControl({ initialMessageSent = false, failSend = false, waiting = false, loadingReads = 0 } = {}) {
  const messages = []; let marker = ''; let turn = 0; let sends = 0; let creates = 0; let prepared = false;
  function accept(text) {
    marker ||= text.match(/[A-F0-9]{16}/)?.[0] || '';
    messages.push({ id: `u${turn}`, role: 'user', text }, { id: `a${++turn}`, role: 'assistant', text: marker });
  }
  return {
    get creates() { return creates; }, get sends() { return sends; },
    async getStatus() { return { installed: true, connected: true, available: true, running: false, workspace: { exists: true, writable: true }, capabilities: { create: true, read: true, send: true, createRequiresMessage: initialMessageSent } }; },
    async createSession(_title, text) { creates++; if (initialMessageSent) accept(text); return { id: 'isolated-test', initialMessageSent }; },
    async prepareSession(sid) { assert.equal(sid, 'isolated-test'); prepared = true; },
    async sendMessage(_sid, text) { assert.ok(prepared, 'explicit session preparation must precede sending'); prepared = false; assert.ok(loadingReads <= 0, 'must wait for session readiness before writing'); sends++; if (failSend) throw Object.assign(Error('结果待核对'), { code: 'OUTCOME_UNKNOWN' }); accept(text); },
    async readSession() { return { id: 'isolated-test', ready: loadingReads-- <= 0, messages, waitingForInput: waiting, answer: { text: marker, fingerprint: String(turn), complete: turn > 0, failed: false } }; }
  };
}
async function finish(manager, report) {
  const deadline = Date.now() + 2000;
  while (report.status === 'running' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  return manager.get(report.id);
}

for (const agentId of ['dsh', 'codex', 'claude', 'codex-cli', 'claude-cli']) {
  test(`${agentId} uses the same six-step flow with an isolated session`, async () => {
    const control = fakeControl();
    const manager = new AgentTestManager({ endpoint: '', token: '', createControl: (id, directory) => { assert.equal(id, agentId); assert.equal(directory, '/test-workspace'); return control; } });
    const report = manager.start(agentId, '/test-workspace');
    assert.equal(manager.start(agentId, '/test-workspace').id, report.id);
    await finish(manager, report);
    assert.equal(report.status, 'passed');
    assert.equal(report.steps.length, 6);
    assert.ok(report.steps.every(step => step.status === 'passed'));
    assert.equal(report.sessionId, 'isolated-test');
    assert.equal(control.creates, 1); assert.equal(control.sends, 2);
  });
}
test('create-with-message performs only one additional send for continuation', async () => {
  const control = fakeControl({ initialMessageSent: true });
  const manager = new AgentTestManager({ endpoint: '', token: '', createControl: () => control });
  const report = await finish(manager, manager.start('any-agent', '/test'));
  assert.equal(report.status, 'passed'); assert.equal(control.sends, 1);
});
test('unknown writes stop the flow without replay, leaving later steps unexecuted', async () => {
  const control = fakeControl({ failSend: true });
  const manager = new AgentTestManager({ endpoint: '', token: '', createControl: () => control });
  const report = await finish(manager, manager.start('any-agent', '/test'));
  assert.equal(report.status, 'attention'); assert.equal(control.sends, 1);
  assert.equal(report.steps[4].status, 'skipped');
});
test('human questions are reported as pending interaction and never answered automatically', async () => {
  const control = fakeControl({ waiting: true });
  const manager = new AgentTestManager({ endpoint: '', token: '', createControl: () => control });
  const report = await finish(manager, manager.start('any-agent', '/test'));
  assert.equal(report.status, 'attention'); assert.match(report.error, /人工/); assert.equal(control.sends, 0);
});

test('new sessions are read until ready before the first message is sent', async () => {
  const control = fakeControl({ loadingReads: 1 });
  const manager = new AgentTestManager({ endpoint: '', token: '', createControl: () => control });
  const report = await finish(manager, manager.start('any-agent', '/test'));
  assert.equal(report.status, 'passed'); assert.equal(control.sends, 2);
});
