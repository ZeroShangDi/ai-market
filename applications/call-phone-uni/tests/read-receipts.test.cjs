const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const exportsObject = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/modules/read-receipts.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports: exportsObject });
test('only matching incoming acceptance receipts advance read state, never replies or unrelated IDs', () => {
 const rows = [{ id: 'one', side: 'me', read: false }, { id: 'two', side: 'me', read: false }, { id: 'local-pending', side: 'me', read: false }];
 exportsObject.applyReadReceipts(rows, [{ id: 'one', direction: 'in', read: true }, { id: 'two', direction: 'out', read: true }, { id: 'other', direction: 'in', read: true }]);
 assert.deepEqual(rows.map(row => row.read), [true, false, false]);
 exportsObject.applyReadReceipts(rows, [{ id: 'one', direction: 'in', read: false }]);
 assert.equal(rows[0].read, true);
});
