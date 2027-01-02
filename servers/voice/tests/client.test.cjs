const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require('node:path').join(__dirname, '../src/voice_service/web/client.js'), 'utf8');

for (const route of ['web', 'LAN bridge']) test(route + ' connects only after media connection, forwards transcripts and mutes capture', async () => {
  const states = [], transcripts = [], activities = [];
  const track = { enabled: true, stop() { this.stopped = true; } };
  let output, peer, pagehide, offer;
  let webOffers = 0;
  const timers = new Map();
  class Peer {
    constructor() { peer = this; this.iceGatheringState = 'complete'; }
    addTrack() {}
    createDataChannel() { return this.channel = {}; }
    async createOffer() { return { type: 'offer', sdp: 'test' }; }
    async setLocalDescription(value) { this.localDescription = value; }
    async setRemoteDescription() { this.answerReceived = true; }
    close() { this.connectionState = 'closed'; this.onconnectionstatechange?.(); }
  }
  const window = {
    PortableVoice: { state: value => states.push(value), transcript: (role, text) => transcripts.push({ role, text }), activity: value => activities.push(value) },
    addEventListener: (_event, handler) => { pagehide = handler; }
  };
  if (route === 'LAN bridge') {
    window.PortableVoice.hasLanRoute = () => true;
    window.PortableVoice.lanOffer = payload => {
      offer = JSON.parse(payload);
      return JSON.stringify({ type: 'answer', sdp: 'answer' });
    };
  }
  vm.runInNewContext(source, {
    window, location: { search: '?ticket=one-use', pathname: '/' }, history: { replaceState() {} }, URLSearchParams,
    document: { getElementById: () => ({}), body: { appendChild() {} } },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
    Audio: class { constructor(){output=this;} setAttribute() {} pause() {} remove() {} }, RTCPeerConnection: Peer,
    fetch: async () => { webOffers++; return { ok: true, json: async () => ({ type: 'answer', sdp: 'answer' }) }; },
    AbortSignal,
    setTimeout(handler, delay) {
      const timer = Symbol();
      timers.set(timer, { handler, delay });
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peer.answerReceived, true);
  assert.equal(webOffers, route === 'web' ? 1 : 0);
  if (route === 'LAN bridge') assert.deepEqual(offer, { type: 'offer', sdp: 'test' });
  assert.deepEqual(states, []);
  peer.connectionState = 'connected'; peer.onconnectionstatechange();
  assert.deepEqual(states, ['connected']);
  peer.connectionState = 'disconnected'; peer.onconnectionstatechange();
  assert.equal([...timers.values()][0].delay, 12000);
  assert.deepEqual(states, ['connected']);
  assert.equal(track.stopped, undefined);
  peer.connectionState = 'connected'; peer.onconnectionstatechange();
  assert.equal(timers.size, 0);
  assert.deepEqual(states, ['connected']);
  peer.channel.onmessage({ data: JSON.stringify({ type: 'voice', state: 'warning' }) });
  assert.deepEqual(states, ['connected']);
  peer.channel.onmessage({ data: JSON.stringify({ type: 'transcript', role: 'assistant', text: '实际回复' }) });
  assert.deepEqual(transcripts, [{ role: 'assistant', text: '实际回复' }]);
  for (const eventId of ['a','a','b']) {
    peer.channel.onmessage({ data: JSON.stringify({ type: 'transcript', role: 'user', text: '重复', eventId }) });
  }
  assert.equal(transcripts.length, 3);
  window.portableHost(JSON.stringify({ type: 'call-control', muted: true }));
  assert.equal(track.enabled, false);
  window.portableHost(JSON.stringify({ type: 'call-control', playbackMuted: true }));
  assert.equal(output.muted, true);
  assert.equal(track.enabled, false);
  window.portableHost(JSON.stringify({ type: 'call-control', muted: false }));
  assert.equal(track.enabled, true);
  assert.equal(output.muted, true);
  window.portableHost(JSON.stringify({ type: 'call-control', playbackMuted: false }));
  assert.equal(output.muted, false);
  assert.equal(track.enabled, true);
  if (route === 'web') pagehide();
  else {
    peer.connectionState = 'disconnected'; peer.onconnectionstatechange();
    [...timers.values()][0].handler();
  }
  assert.equal(track.stopped, true);
  assert.deepEqual(states, route === 'web' ? ['connected', 'closed'] : ['connected', 'error', 'closed']);
});

test('local call capture separates real track samples and assigns the first assistant transcript ID',()=>{
  const window={}, clips=[], nodes=[], timers=[];
  class AudioContext {
    sampleRate=16000;
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
    createScriptProcessor(){const node={connect(){},disconnect(){}};nodes.push(node);return node;}
    async resume(){}
    async close(){}
  }
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname,'../src/voice_service/web/recorder.js'),'utf8'),
    {window,AudioContext,clearTimeout(){},setTimeout:fn=>timers.push(fn)});
  const r=window.createCallRecorder((id,wav)=>clips.push([id,Buffer.from(wav)]),assert.fail);
  r.attach('user',{});r.attach('assistant',{});
  const frame=(i,n)=>nodes[i].onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(2048).fill(n)}});
  r.message({type:'voice',event:'user_started'});
  frame(0,.5);
  r.message({type:'transcript',role:'user',eventId:'7'});
  r.message({type:'voice',event:'bot_started'});
  frame(1,-.5);
  for(const eventId of ['8','9']) r.message({type:'transcript',role:'assistant',eventId});
  r.message({type:'voice',event:'bot_stopped'});
  timers.at(-1)();
  r.flush();r.close();
  assert.deepEqual(clips.map(x=>x[0]),['7','8']);
  assert.equal(clips[0][1].toString('ascii',0,4),'RIFF');
  assert.equal(clips[0][1].readInt16LE(44),16384);
  assert.equal(clips[1][1].readInt16LE(44),-16383);
  assert.equal(nodes[0].onaudioprocess,null);
});
