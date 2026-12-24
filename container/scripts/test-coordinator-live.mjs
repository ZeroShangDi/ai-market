// Opt in with HUB_TEST_SETTINGS pointing at a workbench settings file. Only the model is live.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { ChatService } from '../../servers/agent-hub/dist/chat.js';
import { AgentRegistry } from '../../servers/agent-hub/dist/agents.js';
import { LlmClient } from '../../servers/agent-hub/dist/llm.js';
import { LlmDialogue } from '../../servers/agent-hub/dist/dialogue.js';

test('live coordinator remembers across windows, delegates once and preserves counts', {
  skip: !process.env.HUB_TEST_SETTINGS, timeout: 120000
}, async t => {
  const { model } = JSON.parse(readFileSync(process.env.HUB_TEST_SETTINGS, 'utf8'));
  assert.ok(model?.key && model.url && model.model);
  const dialogue = new LlmDialogue(new LlmClient({
    url:model.url, model:model.model, apiKey:model.key, timeoutMs:20000
  }));
  const rows = [], calls = [];
  const total = randomInt(31, 70), missing = randomInt(2, 9);
  const registry = new AgentRegistry(['codex','dsh'].map(id => ({
    id, name:id === 'codex' ? 'Codex' : 'DeepSeek Harness', state:'ready', dialogue,
    agent:{ name:id, reply:async () => {
      calls.push(id);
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
    assert.ok(last.direction === 'out' && last.source && last.agent === agent);
    return last.text;
  }
  const code = '蓝鹭' + randomInt(1000, 9999);
  await ask('本次自测代号是' + code + '。只回复收到。','dsh');
  assert.ok((await ask('刚才的自测代号是什么？')).includes(code));
  assert.deepEqual(calls, []);
  checkCounts(await ask('请安排 Codex 清点测试用例，只读，用阿拉伯数字汇报总数和缺少的数量。'));
  assert.deepEqual(calls, ['codex']);
  assert.equal(rows.at(-1).source.memberId, 'codex');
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
    assert.ok(value.includes(String(total)), 'missing total');
    assert.ok(new RegExp('缺[^。\\d]{0,8}' + missing + '(?!\\d)').test(value), 'missing deficit');
  }
  const followup = await ask('那你不能直接去安排吗？用阿拉伯数字汇报总数和缺少的数量。');
  assert.deepEqual(calls, ['codex'], 'follow-up route: ' + rows.at(-1).source.reason);
  checkCounts(followup);
  assert.equal(rows.at(-1).source.taskStatus, 'completed');
  checkCounts(await ask('Codex 刚才清点结果是什么？用阿拉伯数字。'));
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
