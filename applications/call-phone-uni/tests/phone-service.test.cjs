const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
test('phone listener starts after all permissions, remains unique and excludes recording paths',()=>{
 let granted=false,observer,registered=0,removed=0;const logs=[];
 const source=ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/services/phone.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,exports={};
 const mocks={vue:{reactive:x=>x},'@/native/phone':{phoneCapability:{available:()=>true,observe:fn=>{observer=fn;registered++;return ()=>removed++;}}},'@/modules/device-readiness':{permissionGranted:()=>granted},'@/services/logger':{logger:{info:(...x)=>logs.push(x),warn(){}}}};
 vm.runInNewContext(source,{exports,require:id=>mocks[id]});assert.equal(exports.refreshPhoneObservation(),false);assert.equal(registered,0);
 granted=true;exports.refreshPhoneObservation();exports.refreshPhoneObservation();assert.equal(registered,1);
 observer({kind:'ended',durationSeconds:5,localRecordingAvailable:true,recordingPath:'/private/customer.wav'});assert.equal(exports.phoneState.durationSeconds,5);assert(!JSON.stringify(exports.phoneState).includes('/private'));assert(!JSON.stringify(logs).includes('/private'));
 granted=false;exports.refreshPhoneObservation();assert.equal(removed,1);
});

const nativePhoneSource = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '../shared/mobile/phone.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } }
).outputText;

function mockNativePhone(plugin, timers = { setTimeout, clearTimeout }) {
  const exports = {};
  vm.runInNewContext(nativePhoneSource, {
    exports,
    ...timers,
    uni: {
      getSystemInfoSync: () => ({ platform: 'android' }),
      requireNativePlugin: name => {
        assert.equal(name, 'leven-call-CallModule');
        return plugin;
      }
    }
  });
  return exports.phoneCapability;
}

test('dialing availability alone does not make native call monitoring available', () => {
  const phone = mockNativePhone({ callPhone() {} });
  const source = ts.transpileModule(
    fs.readFileSync(path.join(__dirname, '../src/services/phone.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } }
  ).outputText;
  const exports = {};
  const mocks = {
    vue: { reactive: value => value },
    '@/native/phone': { phoneCapability: phone },
    '@/modules/device-readiness': { permissionGranted: () => true },
    '@/services/logger': { logger: { warn() {} } }
  };
  vm.runInNewContext(source, { exports, require: id => mocks[id] });
  assert.equal(phone.available(), true);
  assert.equal(exports.refreshPhoneObservation(), false);
});

test('native listener registration failure can be retried without retaining a stale callback', async () => {
  const listeners = [];
  const failedObserverEvents = [];
  const observed = [];
  const phone = mockNativePhone({
    callPhone(_args, callback) { callback({ code: 0 }); },
    registerListener(callback) {
      listeners.push(callback);
      if (listeners.length === 1) throw new Error('mock native failure');
    }
  });

  assert.throws(() => phone.observe(event => failedObserverEvents.push(event)), { code: 'PHONE_LISTENER_FAILED' });
  const stop = phone.observe(event => observed.push(event.kind));
  await phone.dial('000000000');
  const dialing = { code: 0, data: { status: 2, phoneNumber: '000000000' } };
  listeners[0](dialing);
  listeners[1](dialing);
  assert.deepEqual(observed, ['dialing']);
  assert.deepEqual(failedObserverEvents, []);
  stop();
});

test('repeated native terminal events produce one terminal event per dial', async () => {
  let listener;
  const events = [];
  const phone = mockNativePhone({
    registerListener(callback) { listener = callback; },
    callPhone(_args, callback) { callback({ code: 0 }); }
  });
  const stop = phone.observe(event => events.push(event.kind));

  for (const status of [3, 5]) {
    await phone.dial('000000000');
    const terminal = { code: 0, data: { status, phoneNumber: '000000000', duration: 2600 } };
    listener(terminal);
    listener(terminal);
  }

  assert.deepEqual(events, ['ended', 'unanswered']);
  stop();
});

test('failed and expired dial attempts clear their number without invalidating a newer attempt', async () => {
  let listener;
  const callbacks = [];
  const timers = new Set();
  const phone = mockNativePhone({
    registerListener(callback) { listener = callback; },
    callPhone(_args, callback) { callbacks.push(callback); }
  }, {
    setTimeout: callback => { timers.add(callback); return callback; },
    clearTimeout: callback => { timers.delete(callback); }
  });
  const events = [];
  const stop = phone.observe(event => events.push(event.kind));
  const terminal = phoneNumber => listener({ code: 0, data: { status: 3, phoneNumber } });

  const failed = phone.dial('000000001');
  callbacks[0]({ code: 1 });
  await assert.rejects(failed, { code: 'DIAL_FAILED' });
  terminal('000000001');

  const timedOut = phone.dial('000000002');
  const timeout = [...timers][0];
  timeout();
  await assert.rejects(timedOut, { code: 'DIAL_TIMEOUT' });
  terminal('000000002');

  const newer = phone.dial('000000003');
  callbacks[1]({ code: 1 });
  callbacks[2]({ code: 0 });
  await newer;
  terminal('000000003');

  assert.deepEqual(events, ['ended']);
  assert.equal(timers.size, 0);
  stop();
});
