// Build both services before running. No provider or business request is made.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPhoneLink} from '../../../agent-link/dist/index.js';
import {AgentLinkClient} from '../../dist/agent-link.js';
import {AgentRegistry} from '../../dist/agents.js';
import {ChatService} from '../../dist/chat.js';

test('live call history survives a link restart without becoming phone messages',async()=>{
  const dataDir=mkdtempSync(join(tmpdir(),'voice-link-'));
  const start=async()=>{
    const server=createPhoneLink({dataDir,host:'127.0.0.1',port:0,agents:[{id:'a',name:'A',icon:''}]});
    const info=await server.start();
    const client=new AgentLinkClient({...info,cursorFile:join(dataDir,'cursor.json'),onMessage:assert.fail});
    return {server,client};
  };
  let {server,client}=await start();
  try {
    const requests=[];
    const dialogue={name:'llm',request:async rows=>{
      requests.push(rows);
      return {content:JSON.stringify({state:'reported',text:'答复甲'})};
    }};
    const chat=new ChatService(new AgentRegistry([{id:'a',dialogue,agent:null}]));
    chat.attach(client);
    await chat.voiceTurn('开场甲','a',undefined,undefined,'one');
    await client.recordSpeech('one:result','a','回执甲','one','out');
    await client.recordSpeech('one:result','a','回执甲','one','out');
    await client.recordSpeech('two','a','另一通','two','in');
    await server.stop();
    ({server,client}=await start());
    chat.attach(client);
    await chat.voiceTurn('复述','a',undefined,undefined,'one');
    assert.deepEqual(requests.at(-1).slice(1).map(r=>r.content),['开场甲','答复甲','回执甲','复述']);
    assert.equal(server.messagesAfter(0).length,0);
    assert.equal((await client.chatRecords()).length,6);
  } finally {
    await server.stop();
    rmSync(dataDir,{recursive:true,force:true});
  }
});
