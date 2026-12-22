const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path'), ts = require('typescript');
function load(file, context) {
 const exports = {};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, Error, ...context });
 return exports;
}
function pickerHarness() {
 const forwarded = [], closed = [], deleted = [], timers = new Map(); let index = 0;
 const original = (...args) => forwarded.push(args), activity = { onActivityResult: original };
 let actualSize = 3, copies = 0;
 const a = { runtimeMainActivity: () => activity, importClass() {}, newObject: (name, ...args) => ({ name, args }), invoke(object, method, ...args) {
  if (method === 'startActivityForResult') return;
  if (method === 'getData') return 'uri';
  if (method === 'getContentResolver') return 'resolver';
  if (method === 'query') return 'cursor';
  if (method === 'moveToFirst') return true;
  if (method === 'getColumnIndex') return args[0] === '_display_name' ? 0 : 1;
  if (method === 'getString') return '文档.txt';
  if (method === 'isNull') return false;
  if (method === 'getLong') return 3;
  if (method === 'toString') return 'content://test';
  if (method === 'close') { closed.push(object); return; }
  if (method === 'getType') return 'text/plain';
  if (method === 'createTempFile') return 'cache-directory';
  if (method === 'delete') { deleted.push(object); return true; }
  if (method === 'mkdir') return true;
  if (method === 'openInputStream') return 'input';
  if (method === 'newChannel') return 'source';
  if (method === 'getChannel') return 'target';
  if (method === 'transferFrom') return copies++ === 0 ? actualSize : 0;
  if (method === 'getAbsolutePath') return '/cache/文档.txt';
 }};
 const context = { plus: { android: a, os: { name: 'Android' } }, setTimeout: fn => { timers.set(++index, fn); return index; }, clearTimeout: id => timers.delete(id) };
 const shared = load('../../../container/shared/android-document-picker.ts', context);
 const mobile = load('../src/modules/chat-file-picker.ts', { ...context, require: name => name.includes('android-document-picker') ? shared : { MAX_ATTACHMENT_SIZE: 25 * 1024 * 1024 } });
 return { ...shared, ...mobile, activity, original, forwarded, closed, deleted, timers, setActualSize: value => actualSize = value };
}
test('Android selection forwards unrelated results, restores callback on cancel and permits reentry', async () => {
 const h = pickerHarness(); const task = h.pickAndroidChatFile();
 await assert.rejects(h.pickAndroidChatFile());
 h.activity.onActivityResult(999, -1, {}); assert.equal(h.forwarded.length, 1);
 h.activity.onActivityResult(41263, 0, null); assert.equal(await task, undefined); assert.equal(h.activity.onActivityResult, h.original); assert.equal(h.timers.size, 0);
 const again = h.pickAndroidChatFile(); const expired = [...h.timers.values()][0]; expired();
 await assert.rejects(again, /超时/); assert.equal(h.activity.onActivityResult, h.original);
});
test('Android copied draft closes native handles and deletes only its cache on dispose', async () => {
 const h = pickerHarness(); const task = h.pickAndroidChatFile();
 h.activity.onActivityResult(41263, -1, {}); const item = await task;
 assert.equal(item.path, '/cache/文档.txt'); assert.equal(item.name, '文档.txt'); assert.equal(item.size, 3);
 assert.equal(h.activity.onActivityResult, h.original); assert.equal(h.closed.includes('cursor'), true); assert.equal(h.closed.includes('input'), true); assert.equal(h.closed.includes('source'), true);
 assert.equal(h.deleted.length, 1); item.dispose(); assert.equal(h.deleted.length, 3);
 assert.equal(h.deleted.some(value => value === 'content://test'), false);
});
test('Android copy bounds actual bytes even if provider reports a smaller file, and cleans failures', async () => {
 const h = pickerHarness(); h.setActualSize(25 * 1024 * 1024 + 1); const task = h.pickAndroidChatFile();
 h.activity.onActivityResult(41263, -1, {}); await assert.rejects(task, /25 MB/);
 assert.equal(h.closed.includes('input'), true); assert.equal(h.deleted.length, 3); assert.equal(h.activity.onActivityResult, h.original);
});
test('image draft uses an owned copy, never removes source, and disposes only that copy', async () => {
 let sourceDeleted = 0, copyDeleted = 0;
 const copy = { toLocalURL: () => '_doc/chat-drafts/owned.jpg', remove: () => copyDeleted++ };
 const source = { name: 'photo.jpg', remove: () => sourceDeleted++, copyTo: (_directory, _name, done) => done(copy) };
 const picker = load('../src/modules/chat-file-picker.ts', { require: () => ({}), plus: { io: { PRIVATE_DOC: 1, resolveLocalFileSystemURL: (_path, done) => done(source), requestFileSystem: (_kind, done) => done({ root: { getDirectory: (_name, _options, done) => done({}) } }) } } });
 const item = await picker.copyChatImage('gallery.jpg', 3); assert.equal(item.path, '_doc/chat-drafts/owned.jpg'); item.dispose();
 assert.equal(copyDeleted, 1); assert.equal(sourceDeleted, 0);
});
