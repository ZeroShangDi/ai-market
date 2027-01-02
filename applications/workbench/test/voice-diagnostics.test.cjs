const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/renderer.js'), 'utf8');

function render(status, hubStatus = 'error') {
  const strip = {};
  const bar = { setAttribute() {} };
  const detail = { classList: { toggle() {} } };
  const nodes = { '#service-strip': strip, '#diagbar': bar, '#diag-detail': detail };
  const state = {
    info: { voice: { status }, hub: { status: hubStatus } },
    diagnostics: [
      { id: 'public', ok: false, label: '外网', detail: '未配置' },
      { id: 'voice', ok: status === 'running', label: '语音', detail: '<voice>' }
    ],
    diagOpen: true
  };
  const functions = ['esc', 'renderServiceStrip', 'renderDiag'].map(name => {
    const start = source.indexOf('function ' + name + '(');
    return source.slice(start, source.indexOf('\n}', start) + 2);
  });
  vm.runInNewContext(functions.join('\n') + '\nrenderServiceStrip(); renderDiag();', { state, $: key => nodes[key] });
  return { hidden: strip.hidden, strip: strip.innerHTML, detail: detail.innerHTML, bar: bar.innerHTML };
}

test('voice failures offer restart only in diagnostic details and retain hub warnings', () => {
  for (const status of ['missing', 'error']) {
    const { strip, detail, bar } = render(status);
    assert.doesNotMatch(strip, /voice/);
    assert.match(strip, /agent-hub/);
    assert.match(bar, /2 项需要处理/);
    assert.match(detail, /语音[\s\S]*&lt;voice&gt;[\s\S]*data-act="restart" data-name="voice"/);
    assert.equal(detail.match(/<button/g).length, 1);
  }
});

test('healthy, starting and inactive voice have no restart action', () => {
  for (const status of ['running', 'starting', 'not-started']) {
    assert.doesNotMatch(render(status).detail, /data-act="restart"/);
  }
});

test('voice failure alone hides the top strip and makes restart scope explicit', () => {
  const { hidden, strip, detail } = render('error', 'running');
  assert.equal(hidden, true);
  assert.equal(strip, '');
  assert.match(detail, />重启全部服务<\/button>/);
});
