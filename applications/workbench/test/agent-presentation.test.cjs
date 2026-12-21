const { test } = require('node:test');
const assert = require('node:assert/strict');
const { describe } = require('../src/agent-state.js');
const info = { link: { status: 'running' }, hub: { status: 'running' } };
const installed = { id: 'fixture', installed: true, installationKnown: true, enabled: true, configured: true, connected: true, running: true, available: true, surface: 'desktop' };
test('installation/account/process flags cannot claim a sendable connection', () => {
  for (const state of ['stopped', 'error', undefined]) {
    const view = describe(installed, info, { state });
    assert.equal(view.connected, false);
    assert.equal(view.canSend, false);
    assert.notEqual(view.label, '已连接');
  }
  assert.equal(describe({ ...installed, available: false }, info, { state: 'ready' }).canSend, false);
  assert.equal(describe(installed, { ...info, hub: { status: 'error' } }, { state: 'ready' }).canSend, false);
});
test('catalog/details runtime and fresh chat status use the same readiness contract', () => {
  const remote = { id: 'fixture', state: 'ready' };
  const catalog = describe(installed, { ...info, link: { ...info.link, agents: [remote] } });
  assert.deepEqual(catalog, describe(installed, info, remote));
  assert.equal(catalog.canSend, true);
  assert.equal(catalog.label, '已连接');
  const error = describe(installed, { ...info, link: { ...info.link, agents: [remote] } }, { state: 'error' });
  assert.equal(error.canSend, false, 'fresh failure overrides previous ready snapshot');
});
test('CLI on demand, disabled and absent clients remain distinct', () => {
  const cli = describe({ ...installed, surface: 'cli', running: false }, info, { state: 'ready' });
  assert.equal(cli.label, '可发起');
  assert.equal(cli.connected, false);
  assert.equal(cli.canSend, true);
  assert.equal(describe({ ...installed, enabled: false }, info, { state: 'ready' }).canSend, false);
  assert.equal(describe({ ...installed, installed: false }, info, { state: 'ready' }).label, '未安装');
  assert.equal(describe({ ...installed, installationKnown: false }, info, { state: 'ready' }).label, '检查中');
});

test('main auto-connected catalog without legacy enabled flag remains sendable', () => {
  const { enabled, ...current } = installed;
  assert.equal(describe(current, info, { state: 'ready' }).canSend, true);
});
