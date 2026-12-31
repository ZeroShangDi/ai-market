const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
function callPage(permission, lanHost = '', advertisedLanHost = '') {
  let load, hide, events;
  const records = [], routes = [], listeners = [];
  const refs = [], controls = [], counters = { sessions: 0, opens: 0, closes: 0 };
  let source = fs.readFileSync(path.join(__dirname, '../src/pages/call/voice.vue'), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  source = source.replace(/\/\/ #ifdef H5[\s\S]*?\/\/ #endif/g, '');
  source += '\nexports.callControls = { toggleMute, toggleSpeaker };';
  const exports = {};
  const modules = {
    vue: { ref: value => { const ref = { value }; refs.push(ref); return ref; }, computed: fn => ({ get value() { return fn(); } }), onUnmounted() {} },
    '@dcloudio/uni-app': { onLoad: fn => { load = fn; }, onHide: fn => { hide = fn; } },
    '@/components/chat/ChatIcon.vue': {}, '@/components/chat/format': { clock: String },
    '@/modules/call-history': { saveCallRecord: record => { records.push(record); return true; } },
    '@/modules/device-readiness': { requestRuntimePermissions: permission },
    '@/modules/voice/native-agent': { closeVoice: () => { counters.closes++; }, controlVoice: value => controls.push(value), supportsInlineVoiceLan: () => Boolean(lanHost), openInlineVoiceLan: (_url, host, port, fn) => { counters.opens++; routes.push({host, port}); listeners.push(fn); events = fn; }, openInlineVoice: (_url, fn) => { counters.opens++; listeners.push(fn); events = fn; } },
    '@/services/logger': { logger: { info() {}, warn() {} } },
    '@/services/agent-link': {
      AgentLinkError: class extends Error {},
      findBinding: id => ({ token: 'test-only', agentId: id, baseUrl: lanHost ? 'http://' + lanHost : 'http://desktop.test' }),
      requestVoiceSession: async (_binding, preferLan) => {
        counters.sessions++;
        return {
          url: 'https://voice.example/?ticket=' + counters.sessions,
          ...(preferLan ? { lanPort: 48093, lanBaseUrl: advertisedLanHost ? 'http://' + advertisedLanHost : undefined } : {})
        };
      }
    }
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, require: id => modules[id], uni: { navigateBack() {}, showToast() {} }, setTimeout, clearTimeout, setInterval, clearInterval });
  return { load: () => load({ agentId: 'codex' }), hide: () => hide(), emit: value => events(value), refs, controls, counters, records, routes, listeners, actions: exports.callControls };
}

test('hanging up during microphone permission never requests a ticket or opens audio later', async () => {
  let grant;
  const page = callPage(() => new Promise(resolve => { grant = resolve; }));
  const pending = page.load();
  page.hide(); grant(); await pending;
  assert.equal(page.counters.sessions, 0);
  assert.equal(page.counters.opens, 0);
});

test('native call controls reach the media engine and only connected starts call state', async () => {
  const page = callPage(async () => {});
  await page.load();
  assert.equal(page.counters.opens, 1);
  const connected = page.refs[2];
  page.emit('opened'); assert.equal(connected.value, false);
  page.emit('connected'); assert.equal(connected.value, true);
  page.actions.toggleMute(); page.actions.toggleSpeaker();
  assert.equal(page.controls[1].muted, true);
  assert.equal(page.controls[2].speaker, false);
  page.hide(); assert.equal(connected.value, false);
});


test('completed call saves one local record even when hide follows hangup', async () => {
  const page = callPage(async () => {});
  await page.load();
  page.emit('connected');
  page.hide(); page.hide();
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].outcome, 'completed');
  assert.equal(page.records[0].agentId, 'codex');
  assert.equal(page.records[0].baseUrl, 'http://desktop.test');
});

test('failed call saves a failed record without claiming it connected', async () => {
  const page = callPage(async () => {});
  await page.load(); page.emit('error'); page.hide();
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].outcome, 'failed');
  assert.equal(page.records[0].duration, 0);
  assert.equal(page.records[0].connectedAt, undefined);
});


test('uses the advertised LAN address and obtains a fresh fallback ticket on failure', async () => {
  const page = callPage(async () => {}, '192.168.27.152', '192.168.31.99');
  await page.load();
  assert.deepEqual(page.routes, [{host: '192.168.31.99', port: 48093}]);
  page.emit('error');
  page.listeners[0]('closed');
  page.listeners[0]('connected');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.counters.sessions, 2);
  assert.equal(page.counters.closes, 1);
  assert.equal(page.counters.opens, 2);
  assert.equal(page.refs[2].value, false);
  page.emit('connected');
  page.hide();
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].outcome, 'completed');
});

test('an established LAN call failure does not redial', async () => {
  const page = callPage(async () => {}, '192.168.27.152');
  await page.load();
  page.emit('connected');
  page.emit('error');
  assert.equal(page.counters.sessions, 1);
  assert.equal(page.records.length, 1);
});

test('call preserves ordered local turns and groups assistant speech chunks', async () => {
  const page = callPage(async () => {});
  await page.load();
  page.emit('connected');
  for (const [role, text] of [['user','问'],['assistant','答'],['assistant','。'],['user','追问']]) {
    page.emit(JSON.stringify({type:'transcript',role,text}));
  }
  page.hide();
  assert.equal('token' in page.records[0], false);
  assert.deepEqual(Array.from(page.records[0].turns, row => row.text), ['问','答。','追问']);
});

test('same event is ignored but identical words in a different turn remain', async () => {
  const page = callPage(async () => {});
  await page.load();
  page.emit('connected');
  for (const eventId of ['a','a','b']) page.emit(JSON.stringify({type:'transcript',role:'user',text:'好',eventId}));
  page.hide();
  assert.equal(page.records[0].turns.length,2);
});
