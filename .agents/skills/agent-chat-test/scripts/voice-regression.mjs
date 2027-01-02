import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHubServer } from '../../../../servers/agent-hub/dist/server.js';
import { LlmClient } from '../../../../servers/agent-hub/dist/llm.js';
import { LlmDialogue } from '../../../../servers/agent-hub/dist/dialogue.js';
import { AgentRegistry } from '../../../../servers/agent-hub/dist/agents.js';
import { ChatService } from '../../../../servers/agent-hub/dist/chat.js';
import { sessionTitle } from '../../../../servers/agent-hub/dist/session-title.js';

import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const audioOnly = process.argv.includes('--audio');
if (!process.argv.includes('--live-model')) throw Error('LIVE_MODEL_OPT_IN_REQUIRED');
const settings = process.env.WORKBENCH_TEST_SETTINGS || path.join(os.homedir(),'Library/Application Support/@ai-market/workbench/settings.json');
const {model} = JSON.parse(fs.readFileSync(settings,'utf8'));
assert.ok(model?.url && model.key && model.model);
const client = new LlmClient({url:model.url,apiKey:model.key,model:model.model});
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'voice-regression-'));
const token = randomUUID(), marker = String(randomInt(10000,100000));
const history=[], writes=[], delivered=[], notices=[], pending=new Set();
const release=Promise.withResolvers();
let searches=0;
const agent = {name:'fixture',taskSessions:true,async reply(text,files,meta) {
  assert.equal(files.length,0);
  assert.equal(meta.task.sessionMode,'new');
  const title=sessionTitle(meta.sessionSubject,meta.taskGroup,dir);
  writes.push({id:meta.task.id,title,text});
  await meta.onAccepted();
  await release.promise;
  return client.complete([{role:'user',content:text}]);
}};
const chat=new ChatService(new AgentRegistry([{id:'lab',name:'Lab',agent,dialogue:new LlmDialogue(client)}]),{
  speak:async(call,text,id)=>notices.push({call,text,id})
});
chat.attach({
  chatRecords:async(_,options)=>{ if(options?.keyword) searches++; return history.slice(); },
  recordSpeech:async(id,agent,text,callId,direction)=>history.push({id,agent,text,callId,direction,at:Date.now()}),
  beginVoiceTask:id=>pending.add(id),finishVoiceTask:id=>pending.delete(id),
  send:async(text,files,source)=>delivered.push({text,source})
});
const hub=createHubServer({hostToken:token,port:0,dataDir:dir,voiceTurn:chat.voiceTurn.bind(chat)});
let callId=randomUUID();
const {baseUrl}=await hub.start();
const failures=[];
async function ask(label,text,check) {
  const start=Date.now();
  try {
    const res=await fetch(baseUrl+'/api/voice/turn',{method:'POST',signal:AbortSignal.timeout(35000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({stream:true,text,agent:'lab',callId})});
    assert.equal(res.status,200);
    const rows=(await res.text()).trim().split('\n').map(s=>JSON.parse(s));
    assert.equal(rows.at(-1).type,'done',rows.at(-1).error);
    assert.equal(rows.filter(r=>r.type==='done').length,1);
    assert.ok(!rows.some(r=>r.type==='error'));
    const answer=rows.at(-1).text;
    assert.ok(answer.trim());
    const streamed=rows.filter(r=>r.type==='delta').map(r=>r.text).join('');
    if(streamed) assert.equal(streamed,answer);
    check(answer);
    console.log('PASS',label,Date.now()-start,'ms',writes.length,'writes');
  } catch(err) {
    failures.push(label);
    console.error('FAIL',label,err.code || err.name,err.stack?.split('\n').find(s=>s.includes('voice-regression.mjs:'))?.split(':').slice(-2).join(':'));
  }
}
const noDispatch = s=>{assert.equal(writes.length,0);assert.doesNotMatch(s,/未派发|没有派发|没派出去/);};
const recall = s=>{noDispatch(s);assert.ok(s.replace(/\s/g,'').includes(marker));};
try {
  if (audioOnly) {
    const proc=spawn(process.env.VOICE_PYTHON || 'python3',[fileURLToPath(new URL('./voice-audio.py',import.meta.url))],
      {stdio:['pipe','inherit','inherit']});
    proc.stdin.end(JSON.stringify({baseUrl,token})+'\n');
    const code=await new Promise((resolve,reject)=>{proc.once('error',reject);proc.once('exit',resolve);});
    assert.equal(code,0);
    assert.equal(writes.length,0);
    console.log('PASS real WebRTC, ASR, model, speech playback');
  } else {
    await ask('temporary','请在本次通话记住测试编号'+marker+'，不用写文件。',noDispatch);
    await ask('capabilities','你能查询以前的聊天记录吗？只介绍能力。',noDispatch);
    await ask('recall','本次测试编号是多少？用阿拉伯数字回答。',recall);
    callId=randomUUID();
    await ask('search','请搜索聊天记录，关键词是测试编号。上一通测试编号是多少？用阿拉伯数字回答。',recall);
    assert.ok(searches>0,'missing cross-call history lookup');
    await ask('batch','请给当前执行方分别新建三个独立会话，第一项计算13加29，第二项计算17乘3，第三项计算100减26。每个会话只回答自己的计算结果。',()=>{
      assert.equal(writes.length,3);
      assert.equal(new Set(writes.map(r=>r.id)).size,3);
      assert.deepEqual(writes.map(r=>r.title.split(' · ').slice(0,2).join('/')),['T1/S1','T1/S2','T1/S3']);
    });
    await ask('status','刚才这组计算实际已经受理了几个独立会话？仅说数量。',s=>{
      assert.match(s,/3|三/);assert.equal(writes.length,3);assert.equal(delivered.filter(r=>r.source?.taskStatus==='completed').length,0);
    });
    await ask('async','另开一个全新的独立会话，让执行方计算九乘九。不要等前面的任务完成。',()=>{
      assert.equal(writes.length,4);assert.match(writes[3].title,/^S4 · /);assert.equal(pending.size,2);
    });
    release.resolve();
    const until=Date.now()+60000;
    while(pending.size && Date.now()<until) await new Promise(resolve=>setTimeout(resolve,150));
    assert.equal(pending.size,0);
    assert.equal(writes.length,4);
    const results=delivered.filter(row=>row.source?.taskStatus==='completed');
    const children = writes.map(({id})=>results.filter(row=>row.source.taskId===id));
    assert.ok(children.every(rows=>rows.length===1),'missing or duplicated per-task result');
    const material=children.flat().map(row=>row.text).join(' ');
    for(const n of [42,51,74,81]) assert.ok(material.includes(String(n)),'missing calculation '+n);
    assert.ok(notices.length>=2 && notices.every(row=>row.call===callId && row.text));
    assert.equal(new Set(notices.map(row=>row.id)).size,notices.length);
    assert.deepEqual(failures,[]);
    console.log('PASS results',results.length,'notices',notices.length);
  }
} finally {
  release.resolve();
  chat.stop();
  await hub.stop();
  fs.rmSync(dir,{recursive:true,force:true});
}
