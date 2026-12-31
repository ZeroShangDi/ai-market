const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const childProcess = require('node:child_process');
const path = require('node:path');
const { startHub } = require('../dist/services.js');

test('单轮告警不影响 Hub 地址，实际退出或启动失败仍上报', t => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  t.mock.method(childProcess, 'spawn', () => child);
  const hub = startHub(path.resolve(__dirname, '../../..'));
  child.stderr.write('warning during startup\n');
  assert.equal(hub.state.status, 'starting');
  child.stdout.write('agent-hub listening on http://127.0.0.1:12345\n');
  child.stderr.write('chat_turn_failed\n');
  assert.deepEqual(hub.state, {status:'running', endpoint:'http://127.0.0.1:12345'});
  child.emit('exit', 1);
  assert.equal(hub.state.status, 'error');
  assert.equal(hub.state.endpoint, undefined);
  const failed = startHub(path.resolve(__dirname, '../../..'));
  child.emit('error', new Error('spawn failed'));
  assert.equal(failed.state.status, 'error');
});
