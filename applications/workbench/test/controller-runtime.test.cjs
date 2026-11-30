const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { controllerPython } = require('../dist/controller.js');

function environment(t) {
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'cmb-runtime-'));
  t.after(() => fs.rmSync(source, { recursive: true, force: true }));
  return source;
}

test('explicit interpreter remains executable and takes priority over an incomplete environment', t => {
  const source = environment(t);
  fs.mkdirSync(path.join(source, '.venv'));
  const chosen = controllerPython(source, process.execPath);
  assert.equal(chosen, process.execPath);
  assert.match(execFileSync(chosen, ['--version'], { encoding: 'utf8' }), /^v\d/);
});

test('standard environment interpreter is selected and can launch a child process', t => {
  const source = environment(t);
  const python = process.platform === 'win32'
    ? path.join(source, '.venv', 'Scripts', 'python.exe')
    : path.join(source, '.venv', 'bin', 'python');
  fs.mkdirSync(path.dirname(python), { recursive: true });
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, python);
  else fs.symlinkSync(process.execPath, python);
  assert.equal(controllerPython(source, ''), python);
  assert.match(execFileSync(python, ['--version'], { encoding: 'utf8' }), /^v\d/);
});

test('source without a managed environment preserves the system Python fallback', t => {
  const source = environment(t);
  const chosen = controllerPython(source, '');
  assert.equal(chosen, 'python3');
  assert.match(execFileSync(chosen, ['--version'], { encoding: 'utf8' }), /^Python 3\./);
});

test('incomplete or non-executable managed environments fail instead of silently falling back', t => {
  const source = environment(t);
  fs.mkdirSync(path.join(source, '.venv'));
  assert.throws(() => controllerPython(source, ''), /Python 环境不完整/);
  if (process.platform !== 'win32') {
    const python = path.join(source, '.venv', 'bin', 'python');
    fs.mkdirSync(path.dirname(python));
    fs.writeFileSync(python, 'not executable', { mode: 0o600 });
    assert.throws(() => controllerPython(source, ''), /Python 环境不完整/);
  }
});
