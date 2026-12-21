const {test}=require('node:test');
const assert=require('node:assert/strict');
const base={visible:true,enabled:true,bounds:{left:10,top:10,right:100,bottom:100}};
function snapshot(parent={}){return {snapshotId:'current',display:{width:400,height:800},nodes:[{...base,nodeRef:'n:0',clickable:true,longClickable:true,...parent},{...base,nodeRef:'n:0.0',text:'child',clickable:false,longClickable:false}]};}
test('click and long-click can resolve the clickable root ancestor',async()=>{
 const {resolveTarget}=await import('../src/modules/mobile-control/operator/index.mjs');
 for(const flag of ['clickable','longClickable']){
  const result=resolveTarget(snapshot(),{match:{text:'child'}},{[flag]:true});
  assert.equal(result.nodeRef,'n:0');assert.equal(result.via,'ancestor');assert.deepEqual(result.point,{x:55,y:55});
 }
});
test('ancestor fallback rejects malformed or offscreen geometry before native dispatch',async()=>{
 const {Operator}=await import('../src/modules/mobile-control/operator/index.mjs');
 for(const [bounds,code] of [[null,'TARGET_NOT_ACTIONABLE'],[{left:10,top:10,right:10,bottom:100},'TARGET_NOT_ACTIONABLE'],[{left:NaN,top:10,right:100,bottom:100},'TARGET_NOT_ACTIONABLE'],[{left:500,top:10,right:600,bottom:100},'OUT_OF_BOUNDS']]){
  let calls=0;
  const driver={capabilities:['observe','click'],observe:async()=>({...snapshot({bounds}),foregroundPackage:'com.test'}),perform:async()=>{calls++;return {status:'completed'};}};
  const result=await new Operator(driver).execute({operation:'click',arguments:{expectedPackage:'com.test',target:{match:{text:'child'}}}});
  assert.equal(result.status,'failed');assert.equal(result.error.code,code);assert.equal(calls,0);
 }
});

test('an explicit long-press duration uses node geometry without requiring the semantic action', async () => {
 const {Operator}=await import('../src/modules/mobile-control/operator/index.mjs');
 const state={...snapshot({longClickable:false}),foregroundPackage:'com.test'};
 const calls=[];
 const operator=new Operator({
  capabilities:['longClick'],
  observe:async()=>state,
  perform:async(action,context)=>{
   calls.push({action,target:context.resolved.target});
   return {status:'completed'};
  },
 });
 const args={expectedPackage:'com.test',target:{snapshotId:'current',nodeRef:'n:0.0'}};
 const semantic=await operator.execute({operation:'longClick',arguments:args});
 assert.equal(semantic.error.code,'TARGET_NOT_ACTIONABLE');
 assert.equal(calls.length,0);

 const timed=await operator.execute({operation:'longClick',arguments:{...args,durationMs:700}});
 assert.equal(timed.status,'completed');
 assert.equal(calls.length,1);
 assert.equal(calls[0].action.arguments.durationMs,700);
 assert.equal(calls[0].target.nodeRef,'n:0.0');
 assert.deepEqual(calls[0].target.point,{x:55,y:55});

 const stale=await operator.execute({operation:'longClick',arguments:{...args,target:{...args.target,snapshotId:'old'},durationMs:700}});
 assert.equal(stale.error.code,'STALE_SNAPSHOT');
 assert.equal(calls.length,1);
});
