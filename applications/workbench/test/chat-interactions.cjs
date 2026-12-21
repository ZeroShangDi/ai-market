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
    const append = row => rows.push({ agent: id, direction: 'out', id: String(rows.length + 1), seq: rows.length + 1, ...row });
    const refresh = async () => { poll(); await flush(); };
    const uploads = [];
    w.workbench = {
      chatHistory: async () => ({ messages: rows }),
      chatStatus: async () => ({ agents: [{ id, state: 'ready' }] }),
      chatSend: async input => append({ ...input, direction: 'in' }),
      chatPrompt: async input => { answers.push(input); rows.at(-1).status = 'resolved'; },
      chatUpload: async file => { uploads.push(file); return { file: { id: file.name, name: file.name, size: 2 } }; },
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
    append({ type: 'question', status: 'pending', requestId: 'q', questions: [{ id: 'n', question: 'fixture' }] });
    await refresh();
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
    for (const type of ['image', 'file']) {
      const name = type === 'image' ? 'fixture.png' : 'fixture.txt';
      w.HTMLInputElement.prototype.click = function () {
        Object.defineProperty(this, 'files', { value: [{ name, size: 2, type: type === 'image' ? 'image/png' : 'text/plain', arrayBuffer: async () => new Uint8Array([1, 2]).buffer }] });
        this.onchange();
      };
      get('[data-chat-' + type + ']').click();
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
    get('[data-chat-emoji]').click();
    get('[data-chat-agent=offline-fixture]').click();
    assert.equal(get('[data-chat-name]').textContent, 'offline-fixture');
    assert.match(get('[data-chat-status]').textContent, /未连接/);
    assert.equal(get('[data-chat-send]').disabled, true);
    assert.equal(get('.chat-emojis').hidden, true);
    get('[data-chat-agent=' + id + ']').click();
    assert.equal(get('[data-chat-name]').textContent, id);
    assert.equal(get('[data-chat-send]').disabled, false);
  });
}
