// Run explicitly with the repository's phone test dependencies installed.
const { JSDOM } = require(require.resolve('jsdom', { paths: [__dirname, __dirname + '/../../call-phone-uni'] }));
const test = require('node:test');
const { agents } = require('../../../plugins/cmb-controller/plugin.json');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const flush = () => new Promise(resolve => setImmediate(resolve));

for (const id of ['dsh', 'codex', 'codex-cli']) {
  test(id + ' renderer only: conversation, synthetic prompts and attachments', async t => {
    const { window: w } = new JSDOM('<main></main>', { runScripts: 'outside-only' });
    t.after(() => w.close());
    const get = selector => w.document.querySelector(selector);
    const rows = [], answers = [], saved = [], notices = [];
    let poll;
    w.setInterval = fn => { poll = fn; };
    Object.defineProperty(w, 'crypto', { value: require('node:crypto').webcrypto });
    w.chatToast = value => notices.push(value);
    w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    w.HTMLDialogElement.prototype.close = function () { this.open = false; };
    w.URL.createObjectURL = () => 'blob:fixture';
    w.URL.revokeObjectURL = () => {};
    const append = row => rows.push({ agent: id, direction: 'out', id: String(rows.length + 1), seq: rows.length + 1, ...row });
    const refresh = async () => { poll(); await flush(); };
    const uploads = [];
    w.workbench = {
      chatHistory: async () => ({ messages: rows }),
      chatStatus: async () => ({ agents: [{ id, state: 'ready' }] }),
      chatSend: async input => append({ ...input, direction: 'in' }),
      chatPrompt: async input => { answers.push(input); rows.at(-1).status = 'resolved'; },
      chatUpload: async file => { uploads.push(file); return { file: { id: file.name, name: file.name, mime: file.mime, size: 2 } }; },
      chatFile: async () => ({ mime: 'image/png', bytes: [1, 2] }),
      chatSaveFile: async file => { saved.push(file); return true; }
    };
    for (const name of ['agent-state', 'chat']) w.eval(fs.readFileSync(require.resolve('../src/' + name + '.js'), 'utf8'));
    const service = { status: 'running' };
    w.DesktopChatView.mount(get('main'), { link: service, hub: service, agents: [
      { id, name: id, installed: true, installationKnown: true, available: true, surface: agents.find(a => a.id === id).surface },
      { id: 'offline-fixture', name: 'offline-fixture', installed: true, installationKnown: true, available: false, surface: 'desktop' }
    ] });
    await flush();
    get('.chat-input').value = '拼音';
    get('.chat-input').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    await flush();
    assert.equal(rows.length, 0);
    for (const text of ['one', 'two']) {
      get('.chat-input').value = text;
      get('[data-chat-send]').click();
      await flush();
      assert.equal(rows.at(-1).agent, id);
      assert.equal(rows.at(-1).text, text);
      append({ type: 'text', text: 'reply-' + text });
      await refresh();
    }
    assert.match(get('.chat-messages').textContent, /reply-one.*reply-two/);
    const actions = get('.chat-message:last-child .chat-message-actions');
    assert.equal(actions.querySelectorAll('button').length, 1);
    assert.ok(actions.querySelector('[data-chat-copy] + .chat-meta small'));
    assert.ok(get('.mine .chat-message-actions .chat-meta'));
    assert.ok(actions.querySelector('[data-chat-copy][aria-label="复制"] svg'));
    let copied;
    Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async value => { copied = value; } } });
    actions.querySelector('svg').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await flush();
    assert.equal(copied, 'reply-two');
    assert.equal(notices.pop(), '已复制');
    append({ type: 'question', status: 'pending', requestId: 'q', questions: [{ id: 'n', question: 'fixture' }] });
    await refresh();
    get('[data-answer=submit]').click();
    assert.match(get('[data-prompt-error]').textContent, /逐题/);
    get('[data-answer=skip]').click();
    assert.equal(answers.length, 0);
    assert.equal(get('.chat-prompt').open, false);
    assert.equal(get('[data-chat-pending]').textContent,'待你处理 · 1');
    assert.match(get('.chat-messages').textContent,/fixture/);
    get('[data-chat-pending]').click();
    assert.equal(get('.chat-prompt').open, true);
    get('fieldset textarea').value = 'example';
    get('[data-answer=submit]').click();
    await flush();
    assert.equal(answers[0].answers[0].custom, 'example');
    append({ type: 'approval', status: 'pending', approvalId: 'a' });
    await refresh();
    get('[data-decision=deny]').click();
    await flush();
    assert.equal(answers[1].decision, 'deny');
    assert.deepEqual(answers.map(a => [a.agent, a.id]), [[id, 'q'], [id, 'a']]);
    append({ type: 'approval', status: 'pending', approvalId: 'noop' });
    await refresh();
    get('[data-decision=allow]').click();
    await flush();
    assert.equal(answers[2].decision, 'allow');
    assert.equal(answers[2].id, 'noop');
    for (const [size, expected] of [[24, /请选择/], [26 * 1024 * 1024, /25 MB/]]) {
      w.HTMLInputElement.prototype.click = function () {
        Object.defineProperty(this, 'files', { value: [{ type: 'text/plain', size }] });
        this.onchange();
      };
      get('[data-chat-image]').click();
      await flush();
      assert.match(notices.at(-1), expected);
      assert.equal(uploads.length, 0);
    }
    notices.length = 0;
    append({ type: 'image', attachments: [{ id: 'legacy', mime: 'text/plain', name: 'sample.txt', size: 24 }] });
    await refresh();
    assert.ok(get('[data-chat-save="legacy"]'));
    assert.ok(!get('[data-chat-preview="legacy"]'));
    for (const type of ['image', 'file']) {
      const name = type === 'image' ? 'fixture.png' : 'fixture.txt';
      w.HTMLInputElement.prototype.click = function () {
        Object.defineProperty(this, 'files', { value: [{ name, size: 2, type: type === 'image' ? 'image/png' : 'text/plain', arrayBuffer: async () => new Uint8Array([1, 2]).buffer }] });
        this.onchange();
      };
      const before = uploads.length;
      get('[data-chat-' + type + ']').click();
      assert.equal(uploads.length, before);
      assert.equal(get('.chat-chip b').textContent, name);
      get('[data-chat-send]').click();
      await flush();
      assert.deepEqual([...uploads.at(-1).bytes], [1, 2]);
      assert.equal(rows.at(-1).attachments[0].name, name);
      append({ type, attachments: [{ id: 'incoming-' + name, name, size: 2 }] });
      await refresh();
    }
    get('[data-chat-preview="incoming-fixture.png"]').click();
    assert.equal(get('.chat-preview img').src, 'blob:fixture');
    get('.chat-preview').close();
    get('[data-chat-save="incoming-fixture.txt"]').click();
    await flush();
    assert.equal(saved[0].id, 'incoming-fixture.txt');
    assert.deepEqual(notices, ['附件已保存']);
    const ready = w.workbench.chatStatus;
    get('.chat-input').value = 'retained';
    get('.chat-input').dispatchEvent(new w.Event('input', { bubbles: true }));
    w.workbench.chatStatus = async () => { throw Error('timeout'); };
    await refresh();
    assert.equal(get('[data-chat-send]').disabled, true);
    assert.match(get('[data-chat-error]').textContent, /重试/);
    w.workbench.chatStatus = ready;
    await refresh();
    assert.equal(get('[data-chat-error]').textContent, '');
    assert.equal(get('[data-chat-send]').disabled, false);
    assert.equal(get('.chat-input').value, 'retained');
    assert.equal(get('[data-chat-emoji]'), null);
    const drop = new w.Event('drop', { bubbles: true, cancelable: true });
    const files = ['a.png', 'b.txt', 'c.png'].map(name => ({
      name, size: 2, type: name.endsWith('.png') ? 'image/png' : 'text/plain',
      arrayBuffer: async () => new Uint8Array([1, 2]).buffer
    }));
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files } });
    get('.chat-input').dispatchEvent(drop);
    assert.ok(drop.defaultPrevented);
    assert.equal(w.document.querySelectorAll('.chat-chip').length, 3);
    w.document.querySelectorAll('[data-remove-file]')[2].click();
    assert.equal(w.document.querySelectorAll('.chat-chip').length, 2);
    get('[data-chat-agent=offline-fixture]').click();
    assert.equal(get('[data-chat-name]').textContent, 'offline-fixture');
    assert.doesNotMatch(get('.chat-messages').textContent, /开始对话/);
    assert.equal(get('.chat-messages .chat-empty').textContent, get('[data-chat-status]').dataset.hint);
    assert.match(get('[data-chat-status]').textContent, /未连接/);
    assert.equal(get('[data-chat-send]').disabled, true);
    assert.equal(get('.chat-tray').hidden, true);
    get('[data-chat-agent=' + id + ']').click();
    assert.equal(get('[data-chat-name]').textContent, id);
    assert.equal(w.document.querySelectorAll('.chat-chip').length, 2);
    const original = w.workbench.chatSend, failed = [];
    w.workbench.chatSend = async input => { failed.push(input); throw Error('offline'); };
    get('[data-chat-send]').click();
    await flush();
    assert.equal(get('.chat-input').value, 'retained');
    assert.equal(w.document.querySelectorAll('.chat-chip').length, 2);
    const count = uploads.length;
    w.workbench.chatSend = original;
    get('[data-chat-send]').click();
    await flush();
    assert.equal(uploads.length, count);
    assert.equal(rows.at(-1).clientId, failed[0].clientId);
    assert.equal(rows.at(-1).text, 'retained');
    assert.deepEqual(Array.from(rows.at(-1).attachments, f => f.name), ['a.png', 'b.txt']);
    assert.equal(get('.chat-tray').hidden, true);
    const last = w.document.querySelector('.chat-message:last-child');
    assert.ok(last.querySelector('[data-chat-preview="a.png"]'));
    assert.ok(last.querySelector('[data-chat-save="b.txt"]'));
    assert.equal(last.querySelector('.chat-text').textContent, 'retained');
    assert.equal(get('[data-chat-send]').disabled, false);
  });
}

test('inline mentions bind distinct IDs, preserve private isolation and reset on send', async t => {
  const { window: w } = new JSDOM('<main></main>', { runScripts: 'outside-only' });
  t.after(() => w.close());
  const get = selector => w.document.querySelector(selector);
  Object.defineProperty(w, 'crypto', { value: require('node:crypto').webcrypto });
  const agents = ['a','b'].map(id => ({ id, name:'同名', state:'ready', installationKnown:true, installed:true, available:true }));
  const sent = [];
  w.workbench = { chatHistory:async () => ({messages:[]}), chatStatus:async () => ({workgroup:true, agents}),
    chatSend:async input => sent.push(input) };
  w.chatToast = text => assert.fail(text);
  for (const name of ['agent-state','chat']) w.eval(fs.readFileSync(require.resolve('../src/' + name + '.js'),'utf8'));
  w.DesktopChatView.mount(get('main'), { agents, link:{status:'running'}, hub:{status:'running'} });
  await flush();
  get('[data-chat-agent="@workgroup"]').click();
  const input=get('.chat-input');
  const type=text=>{input.value=text; input.dispatchEvent(new w.Event('input',{bubbles:true}));};
  const pick=id=>{type(input.value+'@'); get('[data-mention="'+id+'"]').click();};
  type('请');
  pick('b');
  pick('a');
  type(input.value+'一起检查');
  assert.equal(w.document.querySelectorAll('.chat-draft-mirror .chat-at').length,2);
  get('[data-chat-send]').click();
  await flush();
  assert.deepEqual([...sent[0].mentions],['b','a']);
  assert.equal(sent[0].text,'请@同名(b) @同名(a) 一起检查');
  get('[data-chat-agent="a"]').click();
  type('私聊');
  get('[data-chat-send]').click();
  await flush();
  assert.equal(sent[1].mentions,undefined);
  get('[data-chat-agent="@workgroup"]').click();
  pick('b');
  type('删除提及');
  get('[data-chat-send]').click();
  await flush();
  assert.deepEqual([...sent[2].mentions],['@coordinator']);
  pick('a');
  type('@同名(a)Plus');
  assert.equal(get('.chat-draft-mirror').hidden,true);
  type('');
  pick('@all');
  get('[data-chat-send]').click();
  await flush();
  assert.deepEqual([...sent[3].mentions],['@all']);
});

test('only real result receipts get @me, jump cycles and trace preserves original text',async t=>{
  const {window:w}=new JSDOM('<main></main>',{runScripts:'outside-only'});
  t.after(()=>w.close());
  const get=selector=>w.document.querySelector(selector);
  const jumps=[];
  w.HTMLElement.prototype.scrollIntoView=function(){jumps.push(this.dataset.message)};
  const rows=['acknowledgement','fc-call','delegation','group-all','fc-query'].map((reason,i)=>({
    id:String(i),seq:i+1,at:i+1,direction:'out',type:'text',agent:'a',text:'<原文>'+i,
    source:{target:'agent',reason,taskStatus:'completed',taskId:String(i)}
  }));
  rows[2].source.taskTitle='核对订单';
  rows.push({...rows[2],id:'part',seq:6,at:6,text:'续段'});
  for (const reason of ['acknowledgement','member-question','coordinator-answer','follow-up','plan-step']) rows.push({
    ...rows[2],id:reason,seq:rows.length+1,at:rows.length+1,text:reason,source:{...rows[2].source,reason}
  });
  const agents=[{id:'a',name:'A',state:'ready'}];
  w.workbench={chatHistory:async()=>({messages:rows}),chatStatus:async()=>({agents})};
  for(const name of ['agent-state','chat']) w.eval(fs.readFileSync(require.resolve('../src/'+name+'.js'),'utf8'));
  w.DesktopChatView.mount(get('main'),{agents,link:{status:'running'},hub:{status:'running'}});
  await flush();
  assert.equal(get('details .chat-text').textContent,'<原文>2续段');
  assert.equal(get('[data-message="part"]'),null);
  assert.equal(get('[data-task="2"]').querySelectorAll('.chat-text').length,6);
  assert.equal(get('.chat-messages .chat-assignment'),null);
  assert.equal(get('.chat-messages [data-message="0"]'),null);
  assert.equal(get('[data-task-panel]').hidden,true);
  const dock = get('[data-task-dock]');
  dock.dispatchEvent(new w.MouseEvent('mouseenter'));
  assert.equal(get('[data-task-panel]').hidden,false);
  dock.dispatchEvent(new w.MouseEvent('mouseleave'));
  assert.equal(get('[data-task-panel]').hidden,true);
  get('[data-task-toggle]').click();
  dock.dispatchEvent(new w.MouseEvent('mouseleave'));
  assert.equal(get('[data-task-panel]').hidden,false);
  dock.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  assert.equal(get('[data-task-panel]').hidden,true);
  assert.equal(get('.chat-assignment strong').textContent,'核对订单');
  assert.equal(get('.chat-stage').textContent,'已返回');
  assert.equal(get('.chat-assignment summary small'),null);
  assert.equal(get('.chat-assignment summary').textContent,'A核对订单已返回');
  assert.match(get('.chat-assignment').textContent,/成员提问.*总控答复.*追补要求/s);
  assert.equal(w.document.querySelectorAll('.chat-result-tag').length,2);
  assert.equal(get('[data-jump-result]').textContent,'@我 · 2');
  get('[data-jump-result]').click();
  get('[data-jump-result]').click();
  assert.deepEqual(jumps,['3','1']);
});

test('task popover keeps live updates separate from results, files, failures and human questions',async t=>{
  const {window:w}=new JSDOM('<main></main>',{runScripts:'outside-only'});
  t.after(()=>w.close());
  const get=selector=>w.document.querySelector(selector);
  const rows=[];
  const add=(reason,text,extra={})=>rows.push({id:String(rows.length),seq:rows.length+1,at:rows.length+1,
    direction:'out',agent:'a',type:'text',text,source:{taskId:'t',memberId:'a',reason,taskTitle:'拟稿'},...extra});
  add('delegation','<private>');
  add('queued','排队');
  add('member-question','内部提问');
  add('coordinator-answer','内部答复');
  add('plan-step','附件',{type:'file',attachments:[{id:'one',name:'附件.txt'}]});
  add('question','用户选择',{type:'question',status:'answered',questions:[{question:'用哪版？'}]});
  add('fc-plan','成稿');
  add('attachment-error','附件未送达');
  const agents=['a','b'].map(id=>({id,name:id,state:'ready'}));
  w.workbench={chatHistory:async()=>({messages:rows}),chatStatus:async()=>({agents})};
  let poll;
  w.setInterval=fn=>{poll=fn;};
  for(const name of ['agent-state','chat']) w.eval(fs.readFileSync(require.resolve('../src/'+name+'.js'),'utf8'));
  w.DesktopChatView.mount(get('main'),{agents,link:{status:'running'},hub:{status:'running'}});
  await flush();
  assert.match(get('.chat-messages').textContent,/附件.txt.*用哪版.*成稿.*附件未送达/);
  assert.doesNotMatch(get('.chat-messages').textContent,/内部|private|排队/);
  assert.equal(get('[data-task-label]').textContent,'1 项进行中');
  get('[data-task-toggle]').click();
  get('.chat-assignment').open=true;
  add('plan-step','原始反馈',{source:{taskId:'t',reason:'plan-step',taskStatus:'completed'}});
  poll(); await flush();
  assert.ok(get('.chat-assignment').open);
  assert.equal(get('.chat-stage').textContent,'已返回');
  assert.equal(get('.chat-assignment private'),null);
  assert.doesNotMatch(get('.chat-friend-preview').textContent,/原始反馈/);
  get('[data-chat-agent="b"]').click();
  assert.ok(get('[data-task-dock]').hidden);
  assert.equal(get('[data-task-list]').children.length,0);
  get('[data-chat-agent="a"]').click();
  assert.ok(get('[data-task-panel]').hidden);
});

test('group stop targets the selected live receipt, never a completed sibling', async t => {
  const {window:w}=new JSDOM('<main></main>',{runScripts:'outside-only'});
  t.after(()=>w.close());
  const agents=['a','b'].map(id=>({id,name:'同名',state:'ready'}));
  const messages=agents.map(({id},i)=>({
    id:'receipt-'+id,agent:'@workgroup',seq:i+1,at:Date.now(),direction:'out',text:'已受理',type:'text',
    source:{memberId:id,target:'agent',backend:'router',taskId:'batch:'+id,reason:'acknowledgement',
      taskStatus:i?'processing':'completed'}
  }));
  const stops=[],alerts=[];
  w.workbench={chatHistory:async()=>({messages}),chatStatus:async()=>({workgroup:true,agents}),
    chatSend:async ()=>assert.fail("unexpected message"),
    chatStopGroup:async id=>{stops.push(id);return true;}};
  w.chatToast=text=>alerts.push(text);
  for(const name of ['agent-state','chat']) w.eval(fs.readFileSync(require.resolve('../src/'+name+'.js'),'utf8'));
  w.DesktopChatView.mount(w.document.querySelector('main'),{agents});
  await flush();
  w.document.querySelector('[data-chat-agent="@workgroup"]').click();
  Object.defineProperty(w, 'crypto', { value: require('node:crypto').webcrypto });
  assert.equal(w.document.querySelector('[data-chat-progress],[data-chat-task-progress]'),null);
  const buttons=w.document.querySelectorAll('[data-chat-stop-group]');
  assert.equal(buttons.length,1);
  buttons[0].click();
  await flush();
  assert.deepEqual(stops,['receipt-b']);
  assert.deepEqual(alerts,['已请求停止']);
});
