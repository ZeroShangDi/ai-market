const test = require('node:test');
const { agents } = require('../../../plugins/cmb-controller/plugin.json');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const AgentPresentation = require('../src/agent-state.js');
const flush = () => new Promise(resolve => setImmediate(resolve));

// Exercise the actual renderer with empty history and isolated IPC.
function page(id, extra = []) {
  const nodes = new Map(), handlers = {};
  function get(key) {
    if (!nodes.has(key)) nodes.set(key, { querySelector: get, addEventListener() {}, replaceChildren() {}, children: [], dataset: {}, setAttribute() {}, getAttribute: () => '', removeAttribute() {}, classList: { toggle() {} } });
    return nodes.get(key);
  }
  const root = {
    isConnected: true, querySelector: get, querySelectorAll: selector => selector.split(', ').map(get),
    addEventListener(type, fn) { handlers[type] = fn; }
  };
  const agent = { id, name: id, surface: agents.find(a => a.id === id).surface, installed: true,
    installationKnown: true, available: true, running: id !== 'codex-cli', runtime: { state: 'ready' } };
  const service = { status: 'running' };
  const api = { chatHistory: async () => ({ messages: [] }), chatStatus: async () => ({ agents: [{ id, state: 'ready' }] }) };
  const window = { AgentPresentation, workbench: api, addEventListener() {} };
  const document = { addEventListener() {}, removeEventListener() {}, body: { appendChild() {} }, createElement: tag => tag === 'section' ? root : { addEventListener() {} } };
  let poll;
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/chat.js'), 'utf8'),
    { window, document, clearTimeout, crypto: require('node:crypto'), setInterval(fn) { poll = fn; } });
  window.DesktopChatView.mount({ replaceChildren() {} }, { agents: [agent, ...extra.map(id => ({ ...agent, id, name: id }))], link: service, hub: service });
  return { api, get, handlers, refresh: async () => { poll(); await flush(); } };
}

for (const id of ['dsh', 'codex', 'codex-cli']) {
  test(id + ' synthetic status, recovery and stale snapshot', async () => {
    const { api, get, refresh } = page(id);
    function check(label) {
      assert.ok(get('[data-chat-status]').textContent.endsWith(label));
      assert.ok(get('.chat-friend-items').innerHTML.includes(' · ' + label));
      for (const action of ['send', 'file', 'image', 'record', 'call'])
        assert.equal(get('[data-chat-' + action + ']').disabled, label !== '已连接');
    }
    check('检查中');
    await flush();
    check('已连接');
    if (id === 'codex-cli') assert.match(get('[data-chat-status]').dataset.hint, /按需启动/);
    const ready = api.chatStatus;
    api.chatStatus = async () => { throw Error('offline'); };
    await refresh(); check('未连接');
    api.chatStatus = ready;
    await refresh(); check('已连接');
    api.chatStatus = async () => ({ agents: [{ id }] });
    await refresh(); check('已连接');
    api.chatStatus = async () => ({ agents: [] });
    await refresh(); check('未连接');
  });
}

test('typing during send preserves next draft', async () => {
  const { api, get, handlers } = page('codex-cli');
  await flush();
  const input = get('.chat-input');
  input.matches = selector => selector === '.chat-input';
  const type = value => { input.value = value; handlers.input({ target: input }); };
  let finish;
  api.chatSend = ({ text }) => { assert.equal(text, 'first'); return new Promise(resolve => { finish = resolve; }); };
  type('first');
  const sending = handlers.click({ target: { closest: () => ({ dataset: {}, hasAttribute: name => name === 'data-chat-send' }) } });
  type('next');
  finish();
  await sending;
  assert.equal(input.value, 'next');
});

test('search matches earlier messages, escapes previews and resets the count', async () => {
  const { api, get, refresh, handlers } = page('codex', ['dsh']);
  await flush();
  api.chatHistory = async () => ({ messages: ['<Blue>', 'later'].map((text, seq) =>
    ({ id: String(seq), seq, text, agent: 'dsh', type: 'text' })) });
  await refresh();
  const search = value => handlers.input({ target: { value, matches: s => s === '.chat-search' } });
  search(' blue ');
  assert.match(get('.chat-friend-items').innerHTML, /&lt;Blue&gt;/);
  assert.equal(get('[data-chat-count]').textContent, '1 / 2');
  search('missing');
  assert.match(get('.chat-friend-items').innerHTML, /没有匹配/);
  search('');
  assert.equal(get('[data-chat-count]').textContent, '2 位 Agent');
  assert.match(get('.chat-friend-items').innerHTML, /later/);
});

test('switch shows an escaped draft and restores it only for its owner', async () => {
  const { handlers, get } = page('dsh', ['codex']);
  await flush();
  const select = chatAgent => handlers.click({ target: { closest: () => ({ dataset: { chatAgent } }) } });
  handlers.input({ target: { value: '<draft>', matches: s => s === '.chat-input' } });
  await select('codex');
  assert.equal(get('.chat-input').value, '');
  assert.match(get('.chat-friend-items').innerHTML, /\[草稿\] &lt;draft&gt;/);
  await select('dsh');
  assert.equal(get('.chat-input').value, '<draft>');
  assert.equal(get('[data-chat-record] span').textContent, '录音');
  assert.equal(get('[data-chat-cancel-record]').hidden, true);
});
