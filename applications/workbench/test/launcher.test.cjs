const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { start } = require('../scripts/start.cjs');
test('detached preview has its own process group and log descriptors, never inherits the host terminal', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, 'preview.log'); fs.writeFileSync(log, ''); fs.chmodSync(log, 0o644);
  let invocation, unref = false;
  const child = new EventEmitter(); child.unref = () => { unref = true; };
  start({ args: ['--user-data-dir=/fixture/profile'], env: { WORKBENCH_DETACHED: '1', WORKBENCH_LOG_FILE: log, WORKBENCH_ELECTRON_PATH: '/fixture/Electron.app/Contents/MacOS/Electron', ELECTRON_RUN_AS_NODE: '1', CMB_DATA_DIR: '/fixture/controller' }, spawnProcess: (...args) => { invocation = args; return child; } });
  assert.equal(invocation[0], '/fixture/Electron.app/Contents/MacOS/Electron');
  assert.deepEqual(invocation[1], ['.', '--user-data-dir=/fixture/profile']);
  assert.equal(invocation[2].detached, true);
  assert.equal(invocation[2].stdio[0], 'ignore');
  assert.equal(typeof invocation[2].stdio[1], 'number');
  assert.equal(invocation[2].env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(invocation[2].env.CMB_DATA_DIR, '/fixture/controller');
  assert.equal(unref, true);
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
});
test('foreground mode retains terminal and refuses detached mode without a dedicated log', () => {
  let options;
  start({ env: { WORKBENCH_ELECTRON_PATH: '/fixture/electron' }, spawnProcess: (_bin, _args, value) => { options = value; return new EventEmitter(); } });
  assert.equal(options.detached, false); assert.equal(options.stdio, 'inherit');
  assert.throws(() => start({ env: { WORKBENCH_DETACHED: '1', WORKBENCH_ELECTRON_PATH: '/fixture/electron' } }), /WORKBENCH_LOG_FILE/);
});
