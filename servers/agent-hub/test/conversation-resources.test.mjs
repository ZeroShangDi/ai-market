import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '../../..');
const router = path.join(root, 'plugins/conversation-router');
const hub = path.join(root, 'servers/agent-hub/src');
const desktop = path.join(root, 'applications/workbench/electron');

test('conversation instructions and response copy stay in resources', () => {
  const violations = [];
  const files = [router, hub].flatMap(dir => fs.readdirSync(dir, { recursive: true })
    .filter(name => /\.(?:c?js|ts)$/.test(name)).map(name => path.join(dir, name)));
  files.push(path.join(desktop, 'chat.ts'), path.join(desktop, 'plugins.ts'));
  for (const file of files) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const resources = path.join(path.dirname(file), 'resources', path.parse(file).name + '.json');
    const catalog = fs.existsSync(resources) ? JSON.parse(fs.readFileSync(resources, 'utf8')) : {};
    function check(node) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
        const prop = node.parent;
        const inline = ts.isPropertyAssignment(prop) && prop.initializer === node &&
          ['description', 'content', 'prompt', 'answer', 'text'].includes(prop.name.getText(source));
        if (/\p{Script=Han}/u.test(node.text) || (inline && /[a-z]{2,}\s+[a-z]/i.test(node.text))) {
          violations.push(path.relative(root, file) + ':' + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1));
        }
      }
      if (ts.isPropertyAccessExpression(node) && node.expression.getText(source) === 'copyText') {
        assert.ok(Object.hasOwn(catalog, node.name.text) && catalog[node.name.text].trim(), file + ': ' + node.name.text);
      }
      ts.forEachChild(node, check);
    }
    check(source);
  }
  assert.deepEqual(violations, []);
});

test('template values are literal even if they contain replacement syntax', async () => {
  for (const file of [path.join(router, 'format-text.cjs'), path.resolve(hub, '../dist/format-text.js')]) {
    const { formatText } = await import(file);
    assert.equal(formatText('{0} {1}', '$&{1}', 0), '$&{1} 0');
  }
});
