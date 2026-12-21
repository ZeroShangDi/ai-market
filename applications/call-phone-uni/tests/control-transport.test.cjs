const {test}=require('node:test');const assert=require('node:assert/strict');
async function setup({checkpoint,dispatch}={}){
 const {ControlSession}=await import('../src/modules/mobile-control/transport/session.mjs');
 const sent=[],accepted=new Set(),calls=[];let stopped=0,closed=0;
 const runtime={stop:()=>stopped++,close:async()=>closed++};
 const session=new ControlSession({deviceId:'phone-one',epoch:'epoch-one',runtime,capabilities:['observe','click'],scope:'desktop-one',now:()=>1000,
 send:message=>sent.push(message),checkpoint:checkpoint||((key)=>{if(accepted.has(key))return false;accepted.add(key);return true;}),
 dispatch:dispatch|| (async (_runtime,call)=>{calls.push(call);return {status:'completed',verified:false};})});
 await session.receive({type:'ready',deviceId:'phone-one',deviceEpoch:'epoch-one'});
 const command=(id='request-one')=>({type:'execute',requestId:id,deviceId:'phone-one',deviceEpoch:'epoch-one',expiresAt:new Date(60000).toISOString(),call:{operation:'action',action:{operation:'observe',arguments:{}}}});
 return {session,sent,calls,command,accepted,state:()=>({stopped,closed})};
}
test('authenticated control session preserves Runtime calls and rejects stale epochs/expired commands',async()=>{
 const x=await setup();
 await x.session.receive({...x.command(),deviceEpoch:'old'});assert.equal(x.sent.at(-1).result.error.code,'STALE_DEVICE_EPOCH');
 await x.session.receive({...x.command(),expiresAt:new Date(900).toISOString()});assert.equal(x.sent.at(-1).result.error.code,'EXPIRED');
 await x.session.receive(x.command());assert.equal(x.calls.length,1);assert.equal(x.calls[0].operation,'action');assert.equal(x.sent.at(-1).deviceEpoch,'epoch-one');
 await x.session.receive(x.command());assert.equal(x.calls.length,1);assert.equal(x.sent.at(-1).result.error.code,'REQUEST_ALREADY_ACCEPTED');await x.session.close();
});
test('checkpoint failure does not dispatch and a persisted request stays rejected after reconnect',async()=>{
 const x=await setup({checkpoint:()=>{throw Error('disk');}});await x.session.receive(x.command());assert.equal(x.calls.length,0);assert.equal(x.sent.at(-1).result.error.code,'CHECKPOINT_FAILED');
 const seen=new Set(['desktop-one#request-one']);const y=await setup({checkpoint:key=>!seen.has(key)});await y.session.receive(y.command());assert.equal(y.calls.length,0);assert.equal(y.sent.at(-1).result.status,'unknown');await x.session.close();await y.session.close();
});
test('cancel and disconnect abort pending work, stop Runtime, and never send late results to another epoch',async()=>{
 let signal,finish;const x=await setup({dispatch:async(_r,_c,options)=>{signal=options.signal;return new Promise(resolve=>{finish=resolve;});}});
 const pending=x.session.receive(x.command());await Promise.resolve();
 await x.session.receive({type:'cancel',requestId:'request-one',deviceEpoch:'old'});assert.equal(signal.aborted,false);
 await x.session.receive({type:'cancel',requestId:'request-one',deviceEpoch:'epoch-one'});assert.equal(signal.aborted,true);
 await x.session.close();finish({status:'unknown',verified:false});await pending;assert.equal(x.sent.length,0);assert.deepEqual(x.state(),{stopped:1,closed:1});
});
test('Runtime confirm/deny rules are enforced without allowing a remote approval shortcut',async()=>{
 const {Runtime}=await import('../src/modules/mobile-control/runtime/index.mjs');let calls=0;
 const runtime=new Runtime({execute:async()=>{calls++;return {status:'completed',verified:false,data:{foregroundPackage:'com.test',nodes:[]}};}},{minIntervalMs:0});
 try{
  runtime.setAppRule('com.test','confirm');assert.equal((await runtime.execute({operation:'click',arguments:{expectedPackage:'com.test',target:{point:{x:1,y:1}}}})).error.code,'NEEDS_CONFIRMATION');assert.equal(calls,0);
  runtime.setAppRule('com.test','deny');assert.equal((await runtime.execute({operation:'launchApp',arguments:{packageName:'com.test'}})).error.code,'APP_DENIED');assert.equal(calls,0);
 }finally{await runtime.close();}
});

test('mobile control runs and times out without a browser AbortController', async () => {
 const {Runtime}=await import('../src/modules/mobile-control/runtime/index.mjs');
 const {dispatchRuntimeCall}=await import('../src/modules/mobile-control/runtime/calls.mjs');
 const original=globalThis.AbortController;
 let runtime, transport;
 try {
  delete globalThis.AbortController;
  runtime=new Runtime({execute:async()=>({status:'completed',verified:false,data:{foregroundPackage:'com.test',nodes:[]}})},{minIntervalMs:0});
  transport=await setup({dispatch:(_runtime,call,options)=>dispatchRuntimeCall(runtime,call,options)});
  await transport.session.receive(transport.command());
  assert.equal(transport.sent.at(-1).result.status,'completed');
  const result=await runtime.waitFor({type:'package',packageName:'com.other'},{timeoutMs:30});
  assert.equal(result.error.code,'WAIT_TIMEOUT');
 } finally {
  globalThis.AbortController=original;
  await transport?.session.close();
  await runtime?.close();
 }
});
