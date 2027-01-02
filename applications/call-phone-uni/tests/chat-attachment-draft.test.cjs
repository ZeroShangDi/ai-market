const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');
function load(name) {
 const exports = {};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/modules', name + '.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, require: name => name === 'vue' ? require(name) : load(name.replace('./', '')) });
 return exports;
}
const { createDraftDelivery } = load('chat-draft'), { chatHistory } = load('chat-history');
const selected = { path: 'blob:test', type: 'file', name: '附件.txt', mime: 'text/plain', size: 3 };
const uploaded = { id: 'file-one', name: '附件.txt', mime: 'text/plain', size: 3 };
test('concurrent clicks send once; upload failure never sends; ambiguous send retries same id and file', async () => {
 const delivery = createDraftDelivery(); let uploads = 0, sends = 0, release; const ids = [];
 const gate = new Promise(resolve => { release = resolve; });
 const upload = async () => { uploads++; if (uploads === 1) throw Error('upload failed'); await gate; return uploaded; };
 const send = async (text, id, file) => { sends++; ids.push(id); assert.equal(text, '正文'); assert.equal(file.id, uploaded.id); if (sends === 1) throw Error('response lost'); return { id: 'message', seq: 1 }; };
 await assert.rejects(delivery.send('one', '正文', selected, upload, send)); assert.equal(sends, 0);
 const first = delivery.send('one', '正文', selected, upload, send);
 assert.equal(await delivery.send('one', '正文', selected, upload, send), undefined);
 release(); await assert.rejects(first);
 assert.equal((await delivery.send('one', '正文', selected, upload, send)).result.id, 'message');
 assert.equal(uploads, 2); assert.equal(sends, 2); assert.equal(ids[0], ids[1]);
});
test('text-only skips upload; changing text or desktop creates another attempt', async () => {
 const delivery = createDraftDelivery(), ids = [];
 const upload = async () => { throw Error('must not upload'); };
 const send = async (_text, id) => { ids.push(id); throw Error('offline'); };
 await assert.rejects(delivery.send('one', 'first', undefined, upload, send));
 await assert.rejects(delivery.send('one', 'changed', undefined, upload, send));
 await assert.rejects(delivery.send('two', 'changed', undefined, upload, send));
 assert.equal(new Set(ids).size, 3);
});
test('history preserves one receipt, true source, text and all files; audio stays independent', () => {
 const rows = chatHistory([{ id: 'one', direction: 'out', at: 1, read: true, type: 'file', text: '查看', source: { target: 'agent', backend: 'codex' }, attachments: [uploaded, { id: 'image', name: '图.png', mime: 'image/png', size: 4 }] }], id => '/files/' + id);
 assert.equal(rows.length, 1); assert.equal(rows[0].text, '查看'); assert.equal(rows[0].read, true); assert.equal(rows[0].origin.target, 'agent');
 assert.equal(rows[0].attachments.length, 2); assert.equal(rows[0].attachments[1].type, 'image'); assert.equal(rows[0].attachments[1].src, '/files/image');
 const audio = chatHistory([{ id: 'voice', type: 'audio', direction: 'in', at: 2, read: false, duration: 2.1, text: '', attachments: [uploaded] }], id => id)[0];
 assert.equal(audio.type, 'voice'); assert.equal(audio.duration, 3); assert.equal(audio.attachments, undefined);
});
function pageHarness({ upload, send, extras = {} } = {}) {
 const vue = require('vue'), unmounts = [], toasts = [];
 const modules = { ...load('chat-draft'), ...load('chat-history'), ...load('chat-media') };
 let script = fs.readFileSync(path.join(__dirname, '../src/pages/agent/chat.vue'), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
 script += '\nglobalThis.page = { results, jumpResult, pageVisible, draft, attachmentDraft, sending, remote, messages, setAttachment, removeAttachment, sendText, canSend, pickH5Attachment };';
 const context = { exports: {}, setTimeout: () => 1, clearTimeout() {}, clearInterval() {}, setInterval: () => 1, uni: { showToast: item => toasts.push(item) }, require(name) {
  if (name === '@/types/chat') return load('../types/chat');
  if (name.endsWith('chat-mentions')) return load('chat-mentions'); if (name === 'vue') return { ...vue, onUnmounted: fn => unmounts.push(fn) };
  if (name === '@dcloudio/uni-app') return { onHide() {}, onLoad() {}, onShow() {} };
  if (name.endsWith('agent-link')) return { AgentLinkError: class extends Error {}, uploadAttachment: upload, sendMessage: send, fileUrl: (_b, id) => '/files/' + id, updateBinding() {}, bindingConnection: () => 'lan' };
  if (name.endsWith('voice/replay')) return load('voice/replay');
  if (name.endsWith('chat-draft') || name.endsWith('chat-history') || name.endsWith('chat-media')) return modules;
  return {};
 }, ...extras };
 vm.runInNewContext(ts.transpileModule(script, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, context);
 context.page.remote.value = { baseUrl: 'http://one', agentId: 'agent' };
 return { ...context.page, unmount: () => unmounts.forEach(fn => fn()), toasts };
}
test('composer keeps failed text and file, sends one combined row on retry, then frees draft', async () => {
 let uploads = 0, sends = 0, disposals = 0; const ids = [];
 const page = pageHarness({ upload: async () => { uploads++; return uploaded; }, send: async (_b, text, id, options) => {
  ids.push(id); sends++; assert.equal(text, '正文'); assert.equal(options.attachments.length, 1);
  if (sends === 1) throw Error('offline'); return { id: 'accepted', seq: 1 };
 }});
 page.setAttachment({ ...selected, dispose: () => disposals++ }); page.draft.value = '正文';
 assert.equal(page.canSend.value, true); assert.equal(uploads, 0); assert.equal(page.messages.value.length, 0);
 await page.sendText(); assert.equal(page.draft.value, '正文'); assert.ok(page.attachmentDraft.value); assert.equal(page.messages.value.length, 0); assert.equal(disposals, 0);
 await page.sendText(); assert.equal(uploads, 1); assert.equal(ids[0], ids[1]); assert.equal(page.messages.value.length, 1);
 assert.equal(page.messages.value[0].text, '正文'); assert.equal(page.messages.value[0].read, false); assert.equal(page.messages.value[0].attachments[0].id, 'file-one');
 assert.equal(page.draft.value, ''); assert.equal(page.attachmentDraft.value, undefined); assert.equal(disposals, 1);
});
test('replace/remove/leave release resources; unmounted upload settles without adding a message', async () => {
 let disposals = 0, release; const gate = new Promise(resolve => { release = resolve; });
 const page = pageHarness({ upload: async () => { await gate; return uploaded; }, send: async () => ({ id: 'accepted', seq: 1 }) });
 const item = () => ({ ...selected, dispose: () => disposals++ });
 page.setAttachment(item()); page.setAttachment(item()); assert.equal(disposals, 1);
 page.removeAttachment(); assert.equal(disposals, 2); assert.equal(page.canSend.value, false);
 page.setAttachment(item()); const task = page.sendText(); page.removeAttachment(); assert.ok(page.attachmentDraft.value);
 page.unmount(); assert.equal(disposals, 2); release(); await task;
 assert.equal(disposals, 3); assert.equal(page.messages.value.length, 0);
 page.setAttachment(item()); assert.equal(disposals, 4); assert.equal(page.attachmentDraft.value, undefined);
});
test('empty/oversize selection does not lose previous draft', () => {
 const page = pageHarness(); let rejected = 0;
 page.setAttachment(selected);
 page.setAttachment({ ...selected, size: 26 * 1024 * 1024, dispose: () => rejected++ });
 page.setAttachment({ ...selected, size: 0, dispose: () => rejected++ });
 assert.equal(page.attachmentDraft.value, selected); assert.equal(rejected, 2); assert.equal(page.toasts.length, 2); page.unmount();
});

test('local text behavior stays available and unconnected attachment send is explicit', async () => {
 const page = pageHarness(); page.remote.value = null; page.draft.value = '本地文字';
 await page.sendText(); assert.equal(page.messages.value.length, 1); assert.equal(page.draft.value, '');
 page.setAttachment(selected); await page.sendText(); assert.equal(page.messages.value.length, 1); assert.ok(page.attachmentDraft.value); assert.equal(page.toasts.length, 1); page.unmount();
});
test('H5 cancellation fallback unlocks picker; selection stays in draft and releases Blob URL on remove', () => {
 const inputs = [], events = {}, timers = new Map(), revoked = []; let serial = 0;
 const extras = {
  document: { createElement() { const input = { style: {}, files: [], events: {}, addEventListener(name, fn) { this.events[name] = fn; }, remove() { this.removed = true; }, click() {} }; inputs.push(input); return input; }, body: { appendChild() {} } },
  window: { addEventListener: (name, fn) => events[name] = fn, removeEventListener: name => delete events[name] },
  URL: { createObjectURL: () => 'blob:chosen', revokeObjectURL: url => revoked.push(url) },
  setTimeout: fn => { timers.set(++serial, fn); return serial; }, clearTimeout: id => timers.delete(id)
 };
 const page = pageHarness({ extras });
 page.pickH5Attachment('file'); events.focus(); [...timers.values()].forEach(fn => fn()); assert.equal(inputs[0].removed, true); assert.equal(events.focus, undefined);
 page.pickH5Attachment('file'); inputs[1].files = [{ name: '附件.txt', size: 3, type: 'text/plain' }]; inputs[1].events.change();
 assert.equal(page.attachmentDraft.value.path, 'blob:chosen'); assert.equal(page.messages.value.length, 0);
 page.removeAttachment(); assert.deepEqual(revoked, ['blob:chosen']); page.pickH5Attachment('image'); page.unmount(); assert.equal(inputs[2].removed, true); assert.equal(events.focus, undefined);
});

test('history preserves interactive questions and task status alongside attachments', () => {
 const question = { id: 'q', type: 'question', direction: 'out', questions: [{ question: '选择格式' }], source: { target: 'agent', taskStatus: 'processing' } };
 const [card, file] = chatHistory([question, { id: 'f', type: 'file', attachments: [uploaded] }], id => id);
 assert.equal(card.question, question);
 assert.equal(card.type, 'question');
 assert.equal(card.text, '选择格式');
 assert.equal(card.origin.taskStatus, 'processing');
 assert.equal(file.attachments[0].id, uploaded.id);
});

test('mentions preserve prose and do not dispatch to a shorter name after edits', () => {
  const { mentionParts } = load('chat-mentions');
  const text = '请 @Dev Ops，@Dev。保留 @Developer @Dev-2 @未选择';
  const parts = mentionParts(text, ['@Dev', '@Dev Ops']);
  assert.equal(parts.map(part => part.text).join(''), text);
  assert.deepEqual(Array.from(parts.filter(part => part.mention), part => part.text), ['@Dev Ops', '@Dev']);
});

test('result reminders dismiss individually, ignore hidden pages and persist across reentry', async () => {
 const storage = new Map();
 let notify;
 const uni = {
  getStorageSync: key => storage.get(key), setStorageSync: (key,val) => storage.set(key,val),
  createIntersectionObserver: () => ({ relativeTo(){return this}, observe(_,fn){ notify=fn }, disconnect(){} })
 };
 const rows = ['a','b'].map(id=>({id,side:'other',text:id,origin:{reason:'fc-call',taskStatus:'completed'}}));
 const page=pageHarness({extras:{uni}});
 page.messages.value=rows;
 page.pageVisible.value=true;
 await require('vue').nextTick();
 assert.equal(page.results.value.length,2);
 page.jumpResult();
 assert.equal(page.results.value.length,1);
 assert.equal(page.results.value[0].id,'a');
 page.pageVisible.value=false;
 const entry={id:'msg-a',intersectionRatio:1};
 notify(entry);
 assert.equal(page.results.value.length,1);
 const again=pageHarness({extras:{uni}});
 again.messages.value=rows;
 again.pageVisible.value=true;
 await require('vue').nextTick();
 assert.equal(again.results.value.length,1);
 notify(entry);
 assert.equal(again.results.value.length,0);
 again.remote.value={baseUrl:'http://two',agentId:'agent'};
 assert.equal(again.results.value.length,2);
});
