// Opt in with HUB_TEST_SETTINGS pointing at a workbench settings file. The model and local transport are real. Execution members are simulated.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { ChatService } from '../../servers/agent-hub/dist/chat.js';
import { AgentRegistry } from '../../servers/agent-hub/dist/agents.js';
import { LlmClient } from '../../servers/agent-hub/dist/llm.js';
import { LlmDialogue } from '../../servers/agent-hub/dist/dialogue.js';

function liveDialogue() {
  const { model } = JSON.parse(readFileSync(process.env.HUB_TEST_SETTINGS, 'utf8'));
  assert.ok(model?.key && model.url && model.model);
  return new LlmDialogue(new LlmClient({
    url:model.url, model:model.model, apiKey:model.key, timeoutMs:20000
  }));
}

function reportsSingleExecution(answer) {
  const plain = answer.normalize('NFKC').replace(/[\s*]/gu,'');
  if (/(?:两|2)次(?:的)?(?:执行|清点)?结果(?:完全)?(?:一致|相同)|第[二2]次(?:清点|执行)?(?:结果)?(?:是|为|共|:)/.test(plain)) return false;
  return /(?<![第\d])[一1](?:次|项|条|个)(?:实际)?(?:执行|任务|清点|回执|记录|结果)|(?:仅|只|唯一).{0,10}(?<![第\d])[一1](?:次|项|条|个)|(?:没有|未执行|未找到|并无|未见)第[二2]次|并未再次|未重复执行/.test(plain);
}

test('single-execution evidence distinguishes counts from ordinals and unrelated quantities', () => {
  for (const text of ['仅查得到 1 项任务记录','Codex 仅执行了 **１ 次**。','没有第 2 次执行的回执','一条执行记录']) {
    assert.ok(reportsSingleExecution(text),text);
  }
  for (const text of ['第一次清点 37 份，第二次清点 37 份','两次结果一致','缺 1 份','无法比较','第一次执行返回 1 个文件','11 次执行','仅有一次执行，但第二次结果是 37 份']) {
    assert.ok(!reportsSingleExecution(text),text);
  }
});

test('live coordinator remembers across windows, delegates once and preserves counts', {
  skip: !process.env.HUB_TEST_SETTINGS, timeout: 120000
}, async t => {
  const dialogue = liveDialogue();
  const rows = [], calls = [];
  const total = randomInt(31, 70), missing = randomInt(2, 9);
  const registry = new AgentRegistry(['codex','dsh'].map(id => ({
    id, name:id === 'codex' ? 'Codex' : 'DeepSeek Harness', state:'ready', dialogue,
    agent:{ name:id, reply:async text => {
      calls.push(id);
      if (text.includes('回归检查')) return '回归检查失败，缺少配置文件，未运行测试。';
      return '清点结束，合计 ' + total + ' 份，缺少 ' + missing + ' 份。未修改文件。';
    }}
  })));
  let chat = new ChatService(registry);
  t.after(() => chat.stop());
  function append(data) {
    const row = { id:'m'+rows.length, seq:rows.length+1, at:Date.now(), ...data };
    rows.push(row);
    return row;
  }
  const link = {
    chatRecords:async () => rows.slice(), markRead:async () => {},
    send:async (text, files, source, agent) => append({direction:'out',agent,text,source})
  };
  chat.attach(link);
  async function ask(text, agent='@workgroup') {
    const input = append({ direction:'in', agent, text,
      mentions:agent === '@workgroup' ? ['@coordinator'] : undefined });
    await chat.handle(input);
    const last = rows.at(-1);
    assert.ok(last.direction === 'out' && last.source && last.agent === agent, 'Unexpected live test reply: ' + last.text);
    return last.text;
  }
  const code = '蓝鹭' + randomInt(1000, 9999);
  await ask('本次自测代号是' + code + '。只回复收到。','dsh');
  const recall = await ask('刚才的自测代号是什么？');
  assert.ok(recall.includes(code), 'code missing on ' + rows.at(-1).source.reason +
    ', digits present: ' + recall.includes(code.slice(2)));
  assert.deepEqual(calls, []);
  checkCounts(await ask('请安排 Codex 清点测试用例，只读，用阿拉伯数字汇报总数和缺少的数量。'));
  assert.deepEqual(calls, ['codex']);
  assert.equal(rows.at(-1).source.memberId, 'codex');
  const failure = await ask('让 Codex 执行回归检查。');
  assert.deepEqual(calls, ['codex','codex']);
  assert.ok(failure.includes('配置') && !failure.includes(String(total)) && !failure.includes('清点'),
    'execution report must use only the second result: '+failure);
  const summary = await ask('刚才这两件事都办好了吗？只总结，保留阿拉伯数字。');
  assert.ok(summary.includes(String(total)) && summary.includes('配置') &&
    !/(?:两件事|两项任务)都(?:还)?(?:没有|没|已|已经)?(?:完成|办好|办成)/.test(summary),
    'summary must distinguish the inventory result from the missing configuration: '+summary);
  assert.deepEqual(calls, ['codex','codex']);
  // Isolate the follow-up from the earlier completed task and its in-memory ledger.
  chat.stop();
  rows.length = calls.length = 0;
  chat = new ChatService(registry);
  chat.attach(link);
  registry.get('dsh').state = 'stopped';
  const offline = await ask('请让 DSH 只读清点测试用例。');
  assert.ok(/离线|不在线|未连接|未上线/.test(offline), 'offline reason missing');
  assert.deepEqual(calls, []);
  await ask('那让 Codex 做这件事合适吗？先只讨论。');
  assert.deepEqual(calls, []);
  function checkCounts(value) {
    const numbers = value.match(/\d+/g) || [];
    const route = rows.at(-1).source.reason;
    assert.ok(numbers.includes(String(total)), 'missing total on ' + route);
    assert.ok(numbers.includes(String(missing)), 'missing deficit number on ' + route);
    assert.ok(new RegExp('缺[^。\\d]{0,8}' + missing + '(?!\\d)').test(value), 'deficit wording not recognized on ' + route + ': ' + value);
  }
  const followup = await ask('那你不能直接去安排吗？用阿拉伯数字汇报总数和缺少的数量。');
  assert.deepEqual(calls, ['codex'], 'follow-up route: ' + rows.at(-1).source.reason);
  checkCounts(followup);
  assert.equal(rows.at(-1).source.taskStatus, 'completed');
  checkCounts(await ask('Codex 刚才清点结果是什么？用阿拉伯数字。'));
  assert.deepEqual(calls, ['codex']);
  const comparison = await ask('刚才两次执行的结果分别是什么？只总结，不要执行。');
  assert.ok(reportsSingleExecution(comparison),
    'expected one execution, route=' + rows.at(-1).source.reason +
    ', actual calls=' + calls.length + ', numeric result present=' + comparison.includes(String(total)));
  assert.deepEqual(calls, ['codex']);
  // Exercise retrieval beyond the automatic context without any user's stored messages.
  chat.stop();
  rows.length = calls.length = 0;
  chat = new ChatService(registry);
  chat.attach(link);
  const morning = '晨光' + randomInt(1000,9999);
  const start = Date.now() - 20 * 3600000;
  for (let i=0;i<1200;i++) append({ at:start+i*1000, direction:i%2?'out':'in', agent:i===2?'codex':'dsh',
    text:i===0 ? '晨会编号是橙云3276' : i===2 ? '晨会编号是林海5533' :
      i===4 ? '更正一下，以' + morning + '为准。' : '联调样本 ' + i + ' 已记录' });
  const answer = await ask('请回查 DSH 私聊原文，晨会编号最终改成了什么？只回复编号。');
  assert.equal(rows.at(-1).source.reason,'fc-chat');
  assert.ok(answer.includes(morning) && !/橙云|林海/.test(answer), 'missing corrected morning code');
  assert.deepEqual(calls, []);
});

test('live group progress query finishes while one broadcast member is still pending', {
  skip: !process.env.HUB_TEST_SETTINGS, timeout: 60000
}, async () => {
  const dialogue = liveDialogue();
  const release = Promise.withResolvers(), accepted = Promise.withResolvers(), finished = Promise.withResolvers();
  const calls = [], rows = [];
  const registry = new AgentRegistry(['codex','dsh'].map(id => ({
    id, name:id==='codex'?'Codex':'DeepSeek Harness', state:'ready', dialogue,
    agent:{ name:id, reply:async (text,files,meta) => {
      calls.push(id);
      await meta.onAccepted();
      if (id==='codex') {
        accepted.resolve();
        await release.promise;
        return '清点完成，5 份。';
      }
      return '清点结束，17 份。';
    }}
  })));
  const chat = new ChatService(registry);
  function append(data) {
    const row = { id:'m'+rows.length, seq:rows.length+1, at:Date.now(), agent:'@workgroup', ...data };
    rows.push(row);
    return row;
  }
  chat.attach({
    chatRecords:async()=>rows.slice(), markRead:async()=>{},
    send:async (text,files,source) => {
      append({direction:'out',text,source});
      if (source?.memberId==='dsh' && source.taskStatus==='completed') finished.resolve();
    }
  });
  const pending = chat.handle(append({direction:'in',text:'各自清点用例',mentions:['@all'],recipients:['codex','dsh']}));
  try {
    await Promise.all([accepted.promise,finished.promise]);
    await chat.handle(append({direction:'in',text:'Codex 的进度如何？',mentions:['@coordinator']}));
    const reply = rows.at(-1);
    assert.ok(reply.direction==='out' && /等待|处理中|受理|未完成|还没|尚未/.test(reply.text));
    assert.ok(!reply.text.includes('17') && !reply.text.includes('m0:codex'));
    assert.deepEqual(calls.sort(),['codex','dsh']);
  } finally {
    release.resolve();
    await pending;
    chat.stop();
  }
  assert.equal(rows.at(-1).source.taskId,'m0:codex');
  assert.equal(rows.at(-1).source.taskStatus,'completed');
});

test('paired phone delegates through the live coordinator while desktop asks for progress', {
  skip: !process.env.HUB_TEST_SETTINGS, timeout: 90000
}, async () => {
  const {createPhoneLink} = await import('../../servers/agent-link/dist/index.js');
  const {AgentLinkClient} = await import('../../servers/agent-hub/dist/agent-link.js');
  const {mkdtempSync,rmSync} = await import('node:fs');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {setTimeout: delay} = await import('node:timers/promises');
  const dialogue = liveDialogue();
  const release = Promise.withResolvers(), calls = [];
  const count = randomInt(101,999);
  let accepted = false;
  const registry = new AgentRegistry(['codex','dsh'].map(id=>({
    id,name:id==='codex'?'Codex':'DeepSeek Harness',state:'ready',dialogue,
    agent:{name:id,reply:async (text,files,meta)=>{
      calls.push(id);
      await meta.onAccepted();
      accepted = true;
      await release.promise;
      return '清点结束，共有 ' + count + ' 份。';
    }}
  })));
  const dir = mkdtempSync(join(tmpdir(),'live-group-'));
  const server = createPhoneLink({dataDir:dir,host:'127.0.0.1',port:0,agents:registry.list()});
  let chat = new ChatService(registry);
  let client;
  try {
    const info = await server.start();
    client = new AgentLinkClient({...info,cursorFile:join(dir,'cursor.json'),onMessage:m=>chat.handle(m)});
    chat.attach(client);
    client.start();
    async function request(route,body,token=info.hostToken) {
      const res = await fetch(info.baseUrl+'/api/'+route,{method:body?'POST':'GET',
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
      assert.equal(res.status,200,route);
      return res.json();
    }
    async function until(check,label) {
      const deadline = Date.now()+24000;
      while (Date.now()<deadline) {
        const value = check();
        if (value) return value;
        await delay(30);
      }
      assert.fail(label);
    }
    const params = new URL(info.payload).searchParams;
    const {token} = await request('pair/claim',{code:params.get('c'),secret:params.get('s'),deviceName:'isolated'});
    const group = {agent:'@workgroup',mentions:['@coordinator']};
    const task = {...group,text:'请安排 Codex 只读清点用例，用阿拉伯数字回复数量。',clientId:'phone-task'};
    await request('messages',task,token);
    await request('messages',task,token);
    await until(()=>accepted,'phone task not accepted');
    assert.deepEqual(calls,['codex']);
    const input = server.messagesAfter(0).find(m=>m.direction==='in');
    assert.ok(input.read);
    await request('desktop/messages',{...group,text:'Codex 的清点进度如何？只查进度。',clientId:'desktop-query'});
    const progress = await until(()=>server.messagesAfter(input.seq).find(m=>
      m.direction==='out' && m.source?.reason!=='acknowledgement'),'no progress during active task');
    assert.ok(/受理|等待|处理中|尚未|未完成|还没|进行中/.test(progress.text));
    assert.ok(!progress.text.includes(String(count)));
    release.resolve();
    const final = await until(()=>server.messagesAfter(progress.seq).find(m=>
      m.source?.taskId===input.id && m.source.taskStatus==='completed'),'no matching completion');
    assert.equal(final.source.memberId,'codex');
    assert.ok(final.text.includes(String(count)));
    for (const page of [await request('desktop/messages'),await request('messages?agent=%40workgroup',undefined,token)]) {
      assert.equal(page.messages.filter(m=>m.id===final.id).length,1);
      assert.ok(page.messages.some(m=>m.id===progress.id));
    }
    await client.stop();
    chat.stop();
    chat = new ChatService(registry);
    client = new AgentLinkClient({...info,cursorFile:join(dir,'cursor.json'),onMessage:m=>chat.handle(m)});
    chat.attach(client);
    client.start();
    await request('messages',{...group,text:'刚才 Codex 清点的数量是多少？只回顾结果，用阿拉伯数字。',clientId:'resume'},token);
    const restored = await until(()=>server.messagesAfter(final.seq).find(m=>m.direction==='out'),
      'no history after restarting the hub client');
    assert.ok(restored.text.includes(String(count)));
    assert.deepEqual(calls,['codex']);
  } finally {
    release.resolve();
    chat.stop();
    await client?.stop();
    await server.stop();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('live standalone coordinator plans distinct work and reads current capacity without redispatch', {
  skip:!process.env.HUB_TEST_SETTINGS, timeout:120000
}, async t=>{
  const dialogue=liveDialogue();
  const sent=[],calls=[];
  const counts=[randomInt(32,65),randomInt(105,150)];
  const ids=['alpha','beta'];
  const chat=new ChatService(new AgentRegistry(ids.map((id,i)=>({
    id,name:id,state:'ready',workspace:'test/'+id,dialogue,
    agent:{name:id,reply:async(text,files,meta)=>{
      assert.ok(text.trim());
      assert.doesNotMatch(text, /受委派的执行成员|^\s*\{\s*"message"/u);
      calls.push(id);
      await meta.onAccepted();
      return id+' 已完成只读检查，文件共 '+counts[i]+' 个。';
    }}
  }))));
  t.after(()=>chat.stop());
  chat.attach({send:async(text,files,source,agent)=>sent.push({text,source,agent})});
  async function ask(text){
    await chat.handle({id:'in-'+sent.length,direction:'in',agent:'@coordinator',text});
    assert.equal(sent.at(-1).agent,'@coordinator');
    return sent.at(-1);
  }
  const result=await ask('请让 alpha 和 beta 分别只读清点各自目录的文件数量，两个任务并行执行，最后分别汇报阿拉伯数字。');
  assert.deepEqual(calls.sort(),ids);
  assert.equal(result.source.reason,'fc-plan');
  assert.ok(counts.every(value=>result.text.includes(String(value))),result.text);
  const status=await ask('请调用只读工具核对有多少成员在线、有几个正在工作、保留多少项任务。用阿拉伯数字回答。');
  assert.equal(status.source.reason,'fc-inspect');
  assert.ok(status.text.includes('2') && status.text.includes('0'),status.text);
  assert.deepEqual(calls.sort(),ids);
});
