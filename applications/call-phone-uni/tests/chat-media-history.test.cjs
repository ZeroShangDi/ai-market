const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const ts = require('typescript');
function load(name, uni = {}) {
  const exports = {};
  const source = fs.readFileSync(path.join(__dirname, '../src/modules', name + '.ts'), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports, uni });
  return exports;
}
test('audio timing rejects invented seconds and uses elapsed capture time', () => {
  const { audioSeconds, recordingSeconds, isThinking } = load('chat-media');
  assert.equal(audioSeconds(undefined), undefined);
  assert.equal(audioSeconds(Infinity), undefined);
  assert.equal(audioSeconds(-1), undefined);
  assert.equal(audioSeconds(2.2), 3);
  assert.equal(recordingSeconds(1000, 3400), 3);
  assert.equal(recordingSeconds(1000, 999999), 60);
  assert.equal(isThinking({ state: 'thinking', updatedAt: 1000 }, 89999), true);
  assert.equal(isThinking({ state: 'thinking', updatedAt: 1000 }, 91000), false);
  assert.equal(isThinking({ state: 'thinking', updatedAt: 2000 }, 1000), true);
  assert.equal(isThinking({ state: 'idle', updatedAt: 1000 }, 2000), false);
});
test('call history isolates desktops and replaces repeated lifecycle writes', () => {
  const data = {};
  const history = load('call-history', { getStorageSync: key => data[key], setStorageSync: (key, value) => { data[key] = value; } });
  const first = { id: 'one', agentId: 'codex', baseUrl: 'http://one', startedAt: 1000, endedAt: 65000, duration: 64, connectedAt: 1000, outcome: 'completed' };
  assert.equal(history.saveCallRecord(first), true);
  history.saveCallRecord({ ...first, endedAt: 66000 });
  history.saveCallRecord({ ...first, id: 'two', baseUrl: 'http://two' });
  assert.equal(history.loadCallRecords(first).length, 1);
  assert.equal(history.loadCallRecords(first)[0].endedAt, 66000);
  assert.equal(history.callRecordText(first), '语音通话 · 01:04');
  assert.equal(history.callRecordText({ ...first, outcome: 'cancelled' }), '语音通话 · 已取消');
});
test('call storage failure is explicit and does not throw into call cleanup', () => {
  const history = load('call-history', { getStorageSync() { throw new Error('unavailable'); } });
  assert.equal(history.saveCallRecord({ id: 'one' }), false);
  assert.equal(history.loadCallRecords({ agentId: 'a', baseUrl: 'b' }).length, 0);
});

test('connected calls expose one transcript card and the actual end time', () => {
  const { callMessages } = load('call-history');
  const call = { id: 'one', outcome: 'completed', startedAt: 1, connectedAt: 5, duration: 10,
    endedAt: 10005, turns: [{ role: 'user', text: '你好' }] };
  const rows = callMessages(call, String);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].turns[0].text, '你好');
  assert.equal(rows[1].text, '通话结束 · 10005');
  assert.equal(callMessages({ ...call, connectedAt: undefined, outcome: 'cancelled' }, String).length, 1);
});

test('saving a new call preserves older local transcripts beyond the former limit', () => {
  let data=Array.from({length:205},(_,i)=>({id:String(i),baseUrl:'local',agentId:'a',endedAt:i}));
  const history=load('call-history',{getStorageSync:()=>data,setStorageSync:(_,value)=>{data=value;}});
  assert.equal(history.saveCallRecord({id:'next',baseUrl:'local',agentId:'a',endedAt:206}),true);
  assert.equal(history.loadCallRecords({baseUrl:'local',agentId:'a'}).length,206);
  assert.equal(data[0].id,'0');
});
