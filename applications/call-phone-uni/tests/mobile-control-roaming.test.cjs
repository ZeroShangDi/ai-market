const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const desktop = {
  agentId: 'codex', name: 'Desktop', icon: '', pairedAt: 1, token: 'paired-token',
  baseUrl: 'http://192.168.27.152:34120', altBaseUrl: 'https://desktop.example.test'
};

function loadTs(file, globals) {
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
  const exports = {};
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  vm.runInNewContext(outputText, { ...globals, exports });
  return exports;
}

test('控制连接切网后回退到备用地址，保存新地址并用原配对重连', async () => {
  const { ControlSession } = await import('../src/modules/mobile-control/transport/session.mjs');
  const storage = new Map();
  const sockets = [];
  const listeners = new Set();
  const timers = new Map();
  let nextTimer = 0;
  const uni = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    onNetworkStatusChange: callback => listeners.add(callback),
    offNetworkStatusChange: callback => listeners.delete(callback),
    connectSocket: ({ url, header }) => {
      const handlers = {};
      const socket = {
        url, header, handlers, sent: [],
        onOpen: fn => { handlers.open = fn; },
        onClose: fn => { handlers.close = fn; },
        onError: fn => { handlers.error = fn; },
        onMessage: fn => { handlers.message = fn; },
        send: ({ data }) => socket.sent.push(JSON.parse(data)),
        close: () => handlers.close?.()
      };
      sockets.push(socket);
      return socket;
    }
  };
  const bindings = loadTs('services/agent-link.ts', { uni });
  bindings.upsertBinding(desktop);
  const modules = {
    vue: { reactive: value => value },
    '@/services/agent-link': bindings,
    '../runtime/app': {
      createAppRuntime: () => ({
        available: () => true, operations: () => ['observe'], runtime: { stop() {}, async close() {} }
      })
    },
    '../runtime/calls.mjs': { dispatchRuntimeCall: async () => ({ status: 'completed' }) },
    './session.mjs': { ControlSession }
  };
  const control = loadTs('modules/mobile-control/transport/index.ts', {
    uni, require: name => modules[name], setTimeout: (fn, ms) => { timers.set(++nextTimer, { fn, ms }); return nextTimer; },
    clearTimeout: id => timers.delete(id)
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const fireTimer = async ms => {
    const [id, timer] = [...timers].find(([, timer]) => timer.ms === ms);
    timers.delete(id);
    timer.fn();
    await flush();
  };
  const frame = (socket, value) => socket.handlers.message({ data: JSON.stringify(value) });
  function ready(socket, addresses) {
    socket.handlers.open();
    const hello = socket.sent.at(-1);
    frame(socket, { type: 'ready', deviceId: hello.deviceId, deviceEpoch: hello.epoch, addresses });
    return hello.epoch;
  }

  const newLan = 'http://192.168.31.99:34120';
  await control.startMobileControl(desktop);
  const old = sockets.at(-1);
  assert.equal(old.url, 'ws://192.168.27.152:34120/api/control/socket');
  await fireTimer(6000);
  await fireTimer(0);
  const backup = sockets.at(-1);
  assert.equal(backup.url, 'wss://desktop.example.test/api/control/socket');
  assert.equal(backup.header.Authorization, 'Bearer paired-token');
  const backupEpoch = ready(backup, { baseUrl: newLan, altBaseUrl: desktop.altBaseUrl });
  assert.equal(control.controlState.status, '已连接');
  assert.equal(bindings.findBinding('codex', desktop.baseUrl).lanBaseUrl, newLan);

  for (const listener of listeners) listener({ isConnected: false });
  assert.equal(control.controlState.status, '网络未连接');
  for (const listener of listeners) listener({ isConnected: true });
  await flush();
  const current = sockets.at(-1);
  assert.equal(current.url, 'ws://192.168.31.99:34120/api/control/socket');
  assert.notEqual(ready(current, { baseUrl: newLan, altBaseUrl: desktop.altBaseUrl }), backupEpoch);
  frame(backup, { type: 'addresses', addresses: { baseUrl: desktop.baseUrl } });
  assert.equal(bindings.findBinding('codex', desktop.baseUrl).lanBaseUrl, newLan);

  const pushedLan = 'http://192.168.31.100:34120';
  frame(current, { type: 'addresses', addresses: { baseUrl: pushedLan, altBaseUrl: desktop.altBaseUrl } });
  assert.equal(bindings.findBinding('codex', desktop.baseUrl).lanBaseUrl, pushedLan);
  control.mobileControlBackground();
  control.mobileControlForeground();
  assert.equal(current.sent.at(-1).type, 'ping');
  frame(current, { type: 'pong' });
  assert.equal(timers.size, 0);

  await control.stopMobileControl();
  assert.equal(listeners.size, 0);
  assert.equal(timers.size, 0);
});
