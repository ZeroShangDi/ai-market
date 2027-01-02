const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
function callPage(permission, lanHost = '', advertisedLanHost = '', h5, consent=false) {
  let load, hide, show, events, navigation;
  const records = [], routes = [], listeners = [];
  const refs = [], controls = [], counters = { sessions: 0, opens: 0, closes: 0 };
  let source = fs.readFileSync(path.join(__dirname, '../src/pages/call/voice.vue'), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  source = h5 ? source.replace(/\/\/ #ifndef H5[\s\S]*?\/\/ #endif/g, '') : source.replace(/\/\/ #ifdef H5[\s\S]*?\/\/ #endif/g, '');
  source += '\nexports.callControls = { activity, visible, toggleMute, toggleSpeaker, collapseCall };';
  const exports = {};
  const modules = {
    vue: { ref: value => { const ref = { value }; refs.push(ref); return ref; }, computed: fn => ({ get value() { return fn(); } }), onUnmounted() {} },
    '@dcloudio/uni-app': { onShow: fn => { show = fn; }, onLoad: fn => { load = fn; }, onHide: fn => { hide = fn; } },
    '@/components/chat/ChatIcon.vue': {}, '@/components/chat/format': { clock: String },
    '@/modules/call-history': { saveCallRecord: record => { records.push(record); return true; } },
    '@/modules/device-readiness': { requestRuntimePermissions: permission },
    '@/modules/voice/native-agent': { closeVoice: () => { counters.closes++; }, controlVoice: value => controls.push(value), supportsInlineVoiceLan: () => Boolean(lanHost), openInlineVoiceLan: (_url, host, port, fn) => { counters.opens++; routes.push({host, port}); listeners.push(fn); events = fn; }, openInlineVoice: (_url, fn) => { counters.opens++; listeners.push(fn); events = fn; } },
    '@/services/logger': { logger: { info() {}, warn() {} } },
    '@/services/agent-link': {
      AgentLinkError: class extends Error {},
      findRouteBinding: id => ({ token: 'test-only', agentId: id, baseUrl: lanHost ? 'http://' + lanHost : 'http://desktop.test' }),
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
    { exports, require: id => modules[id], uni: { navigateTo: options=>{navigation=options;hide();}, $emit(){}, showModal: opts=>opts.success({confirm:consent}), navigateBack() {}, showToast() {} }, setTimeout, clearTimeout, setInterval, clearInterval, ...h5 });
  return { show:()=>show(), navigation:()=>navigation, load: () => load({ agentId: 'codex' }), hide: () => hide(), emit: value => events(value), refs, controls, counters, records, routes, listeners, actions: exports.callControls };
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
  assert.equal(page.controls[0].muted, false);
  assert.equal(page.controls[0].speaker, true);
  for (const state of ['thinking', 'speaking', 'listening']) {
    page.emit(JSON.stringify({ type: 'activity', state }));
    assert.equal(page.actions.activity.value, state);
  }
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

test('Vue renders one folded call and end time after replay and re-entry', async t => {
  const page = callPage(async () => {});
  await page.load();
  page.emit('connected');
  for (const [eventId,role,text] of [['1','user','问'],['2','assistant','答'],['2','assistant','答']])
    page.emit(JSON.stringify({type:'transcript',eventId,role,text}));
  page.hide();

  const dom = new (require('jsdom').JSDOM)('<div id="app"></div>');
  for (const key of ['window','document','Element','SVGElement']) global[key] = dom.window[key];
  t.after(() => {
    dom.window.close();
    for (const key of ['window','document','Element','SVGElement']) delete global[key];
  });
  const vue = require('vue');
  const {parse,compileScript} = require('@vue/compiler-sfc');
  let saved;
  const storage = {getStorageSync:()=>structuredClone(saved),setStorageSync:(_,rows)=>{saved=structuredClone(rows);}};
  function load(file) {
    const filename = path.join(__dirname,'../src',file);
    let code = fs.readFileSync(filename,'utf8');
    if (file.endsWith('.vue')) {
      const {descriptor} = parse(code,{filename});
      code = compileScript(descriptor,{id:'call',inlineTemplate:true,templateOptions:{
        compilerOptions:{isCustomElement:name=>['view','text','image'].includes(name)}
      }}).content;
    }
    const exports = {};
    const compiled = ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}});
    new Function('exports','require','uni',compiled.outputText)(exports,id=>{
      if (id==='vue') return vue;
      if (id.endsWith('.vue')) return () => null;
      if (id==='@/modules/chat-interactions' || id==='@/modules/chat-mentions') return {};
      return load((id.startsWith('@/') ? id.slice(2) : path.join(path.dirname(file),id))+'.ts');
    },storage);
    return exports;
  }
  const Chat = load('components/chat/ChatMessage.vue').default;
  const {chatTime} = load('components/chat/format.ts');
  const history = load('modules/call-history.ts');
  const record = page.records[0];
  for (let i=0;i<2;i++) {
    assert.ok(history.saveCallRecord(record));
    const rows = history.loadCallRecords(record).flatMap(r=>history.callMessages(r,chatTime));
    const app = vue.createApp({render:()=>rows.map(message=>vue.h(Chat,{key:message.id,message,peer:{name:'成员',color:'#000'}}))});
    app.mount('#app');
    assert.equal(document.querySelector('#app').children.length,2);
    assert.equal(document.querySelector('.system-tip').textContent,'通话结束 · '+chatTime(record.endedAt));
    const tap = async () => {
      document.querySelector('.call-heading').dispatchEvent(new window.Event('tap',{bubbles:true}));
      await vue.nextTick();
    };
    assert.equal(document.querySelector('.call-turns'),null);
    await tap();
    assert.deepEqual([...document.querySelectorAll('.call-turns .text')].map(x=>x.textContent),['问','答']);
    assert.deepEqual([...document.querySelectorAll('.call-speaker')].map(x=>x.textContent),['我','成员']);
    assert.equal(document.querySelector('.call-heading').getAttribute('aria-expanded'),'true');
    await tap();
    assert.equal(document.querySelector('.call-turns'),null);
    await tap();
    app.unmount();
  }
});

test('H5 tolerates brief disconnect and ends once on sustained loss without redial',async()=>{
  const timers=new Map();
  const channel={}, output={pause(){}};
  const pc={iceGatheringState:'complete',createDataChannel:()=>channel,createOffer(){},setLocalDescription(){},setRemoteDescription(){},close(){}};
  const page=callPage(async()=>{},'','',{
    URL, Audio:class {constructor(){return output;}}, RTCPeerConnection:class {constructor(){return pc;}},
    navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[],getAudioTracks:()=>[]})}},
    fetch:async()=>({ok:true,json:async()=>({})}),
    setTimeout:(fn,ms)=>{timers.set(ms,fn);return ms;},clearTimeout:id=>timers.delete(id)
  });
  await page.load();
  const change=state=>{pc.connectionState=state;pc.onconnectionstatechange();};
  try {
    change('connected');
    assert.equal(output.muted,false);
    page.actions.toggleSpeaker();
    assert.equal(output.muted,true);
    page.actions.toggleSpeaker();
    assert.equal(output.muted,false);
    for(const state of ['thinking','speaking','listening']){
      channel.onmessage({data:JSON.stringify({type:'voice',state})});
      assert.equal(page.actions.activity.value,state);
    }
    change('disconnected');
    assert.ok(timers.has(12000));
    change('connected');
    assert.equal(timers.size,0);
    assert.equal(page.records.length,0);
    change('disconnected');
    timers.get(12000)();
    assert.equal(page.records[0].outcome,'failed');
    assert.equal(page.counters.sessions,1);
  } finally {page.hide();}
  assert.equal(page.records.length,1);
});

test('recording requires fresh consent, native clip references bind by event, never by matching text',async()=>{
  for (const consent of [true,false]) {
    const page=callPage(async()=>{},'','',undefined,consent);
    await page.load();
    page.emit('connected');
    assert.equal(page.controls.some(c=>c.record),consent);
    if (consent) page.emit('recording');
    for (const eventId of ['51','52']) page.emit(JSON.stringify({type:'transcript',role:'user',eventId,text:'好'}));
    const uri='file:///data/user/0/demo/no_backup/voice-clips/a1-b2.wav';
    page.emit('voice-clip:52:'+uri);
    page.hide();
    const turns=page.records[0].turns;
    assert.equal(turns[0].localClip,undefined);
    assert.equal(turns[1].localClip,consent?uri:undefined);
  }
});

test('sequential playback skips unavailable clips, single playback stops, stale callbacks cannot advance',()=>{
  const exports={};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/modules/voice/replay.ts'),'utf8'),
    {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,require});
  const clips=['a',undefined,'b','c'], played=[];
  let errors=0;
  const p=exports.createReplay(()=>({onEnded(fn){this.end=fn;},onError(fn){this.error=fn;},play(){played.push(this);},destroy(){this.dead=true;}}),()=>errors++);
  p.toggle('x',clips);
  played[0].end();
  assert.equal(p.current.value.index,2);
  p.toggle('x',clips,3);
  assert.ok(played[1].dead);
  played[1].end();
  played[2].end();
  assert.equal(p.current.value,undefined);
  p.toggle('x',clips,0);
  played[3].end();
  assert.equal(p.current.value,undefined);
  p.toggle('x',clips);
  p.toggle('x',clips);
  played[4].end();
  assert.equal(p.current.value,undefined);
  assert.deepEqual(played.map(c=>c.src),['a','b','c','a','a']);
  p.toggle('x',clips);
  played[5].error();
  assert.equal(errors,1);
  assert.equal(p.current.value,undefined);
});

test('collapse keeps the connected media session and returning needs no new ticket',async()=>{
  const page=callPage(async()=>{});
  await page.load();
  page.emit('connected');
  try {
    page.actions.collapseCall();
    assert.match(page.navigation().url,/activeVoice=1&agentId=codex/);
    assert.equal(page.counters.closes,0);
    assert.equal(page.records.length,0);
    page.show();
    assert.equal(page.refs[2].value,true);
    assert.equal(page.counters.sessions,1);
    assert.equal(page.counters.opens,1);
  } finally { page.hide(); }
  assert.equal(page.records.length,1);
});

test('native bridge mutes call playback without changing the device audio route', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/modules/voice/native-agent.ts'), 'utf8');
  const sent = [], exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, require: () => ({ deliverTask: message => sent.push(JSON.parse(message)) }) });
  exports.controlVoice({ speaker: false });
  exports.controlVoice({ muted: true });
  exports.controlVoice({ speaker: true });
  assert.deepEqual(sent, [
    { type: 'call-control', playbackMuted: true },
    { type: 'call-control', muted: true },
    { type: 'call-control', playbackMuted: false }
  ]);
});

test('orb draws distinct phases without motion and stops on unmount', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/call/voice-orb.ts'), 'utf8');
  let frame, paths = 0, bars = 0;
  const ctx = new Proxy({
    ellipse() { paths++; },
    fillRect(x, y, w) { if (w === 2 && ctx.globalAlpha > 0) bars++; },
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} })
  }, { get: (target, key) => target[key] ?? (() => {}) });
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports, document: { createElement: () => ({ isConnected: true, style: {}, getContext: () => ctx }) },
    requestAnimationFrame: cb => { frame = cb; return 1; },
    cancelAnimationFrame: id => { assert.equal(id, 1); frame = null; },
    matchMedia: () => ({ matches: true })
  });
  const orb = exports.orbRenderer, view = { $el: { appendChild() {} } };
  orb.methods.change.call(view, 'thinking');
  orb.mounted.call(view);
  frame(100);
  assert.ok(paths > 0);
  paths = 0;
  orb.methods.change.call(view, 'listening');
  frame(200);
  assert.equal(paths, 0);
  assert.equal(bars, 0);
  orb.methods.change.call(view, 'speaking');
  frame(300);
  assert.ok(bars > 0);
  orb.beforeUnmount.call(view);
  assert.equal(frame, null);
});
