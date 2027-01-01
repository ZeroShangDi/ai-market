import test from 'node:test';
import assert from 'node:assert/strict';
import acceptance from '../../../plugins/conversation-router/acceptance.cjs';
const {assess,acceptDelivery}=acceptance;

test('malformed acceptance cannot pass or trigger work',async()=>{
  for(const content of ['{}','bad','{"decision":"pass"}','{"decision":"repair","evidence":"缺陷"}'])
    assert.equal((await assess({request:async()=>({content})},{})).decision,'hold');
});

for (const mode of ['pass','limit','waiting','failed','missing','blocked']) {
  test('delivery review and native repair '+mode,async()=>{
    const item={agentId:'owner',taskId:'base',accepted:mode!=='blocked',text:'基线'};
    const sessions=[];
    let checks=0;
    await acceptDelivery({owner:'owner', outcomes:[item], trace:async()=>{},
      review:async rows=>{
        checks++;
        return {decision:mode==='pass' && rows[0].text==='复测'?'pass':'repair',request:'修正偏差并复测', evidence:'偏差'};
      },
      dispatch:async (id,prompt,inputs,session)=>{
        sessions.push(session);
        return {taskId:'next',text:mode==='missing'?'':'复测',waiting:mode==='waiting',failed:mode==='failed'};
      }});
    assert.equal(item.accepted,mode==='pass');
    assert.equal(checks,mode==='blocked'?0:mode==='limit'?3:mode==='pass'?2:1);
    assert.deepEqual(sessions, ['base','next'].slice(0,mode==='blocked'?0:mode==='limit'?2:1)
      .map(parentTask=>({sessionMode:'continue',parentTask})));
  });
}

import plan from '../../../plugins/conversation-router/work-plan.cjs';
test('dependent reviewer receives only rechecked delivery, independent work runs once',async()=>{
  const calls=[];
  const steps=[{agentId:'owner'},{agentId:'peer'},{agentId:'consumer',after:['owner']}];
  const dispatch=async(id,prompt,inputs)=>{
    calls.push(id);
    return {text:inputs[0]?.text || 'initial'};
  };
  const results=await plan.executeDelivery(steps,dispatch,async()=>true,async rows=>{
    rows[0].text='retested';
  });
  assert.deepEqual(calls,['owner','peer','consumer']);
  assert.equal(results[2].text,'retested');
});

test('only an ordinary technical clarification may reach delivery review, never native approval',async()=>{
  for (const clarification of [false,true]) {
    const item={agentId:'owner',taskId:'base',accepted:false,waiting:true,clarification,text:'实测偏差，是否按规格修正？'};
    let checks=0;
    await acceptDelivery({owner:'owner',outcomes:[item],trace:async()=>{},
      review:async()=>++checks===1?{decision:'repair',request:'按原规格修复并复验',evidence:'已实测'}:{decision:'pass',evidence:'通过'},
      dispatch:async()=>({taskId:'fixed',text:'复验结果'})});
    assert.equal(checks,clarification?2:0);
    assert.equal(item.accepted,clarification);
  }
});

test('concurrent plan isolates unrelated work and waits for new material',async()=>{
  const steps=[{agentId:'one',prompt:'拟稿',sessionMode:'continue',continueTask:'photo'},
    {agentId:'two',prompt:'复核',sessionMode:'new'}];
  await plan.reviewDependencies(steps,[{agentId:'one',id:'photo',title:'摄影'}],async()=>({
    dependencies:[{producer:'one',consumer:'two'}],independent:['one']
  }));
  assert.deepEqual(steps[0],{agentId:'one',prompt:'拟稿',sessionMode:'new'});
  assert.deepEqual(steps[1].after,['one']);
  await assert.rejects(plan.reviewDependencies([{agentId:'a',prompt:'a'},{agentId:'b',prompt:'b'}],[],
    async()=>({dependencies:[{producer:'other',consumer:'a'}],independent:[]})),{code:'ROUTE_UNAVAILABLE',planReason:'dependencyInvalid'});
});

test('plan reports only attachment receipts from the transport',async()=>{
  const rows=await plan.executeSteps([{agentId:'artist'},{agentId:'writer'}],
    async id=>({text:'[链接](old.png)',deliveredFiles:id==='artist'?['new.png']:[]}),async()=>true);
  assert.deepEqual(rows.map(row=>row.deliveredFiles),[['new.png'],[]]);
});
