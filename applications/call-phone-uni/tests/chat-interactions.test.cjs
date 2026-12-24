const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function load(file) {
  const exports = {};
  const source = fs.readFileSync(path.resolve(__dirname, '../src', file), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022
  } }).outputText, { exports });
  return exports;
}
const { originText } = load('types/chat.ts');
const { reconcileInteractions, questionSummary, questionTitle } = load('modules/chat-interactions.ts');

test('新旧回执和并发任务不串状态', () => {
  const messages = ['a', 'b', 'c'].map(taskId => ({ origin: { taskId, reason: 'acknowledgement', taskStatus: 'processing' } }));
  reconcileInteractions(messages, [{ source: { taskId: 'b', taskStatus: 'failed' } }, { source: { taskId: 'a', taskStatus: 'completed' } }]);
  assert.deepEqual(messages.map(m => originText(m.origin)), ['已返回结果', '处理失败', '处理中']);
  assert.equal(originText({ reason: 'acknowledgement' }), '已交接');
});

test('答复按问题 ID 排序，晚到的旧状态不会覆盖已确认的结果', () => {
  const question = { seq: 1, requestId: 'r', status: 'pending', questions: [{ id: 'q', question: '格式？' }, { id: 'n', question: '名称？' }] };
  const result = { type: 'question-result', seq: 3, requestId: 'r', status: 'answered', answers: [
    { id: 'n', selected: [], custom: '年报' }, { id: 'q', selected: ['Excel', 'PDF'] }
  ] };
  assert.equal(questionSummary(question), '未回答');
  assert.match(questionTitle(question), /格式/);
  reconcileInteractions([{ question }], [result]);
  reconcileInteractions([{ question }], [{ ...result, seq: 2, status: 'submitted' }]);
  assert.equal(questionSummary(question), '已回答 · Excel、PDF；年报');
});
