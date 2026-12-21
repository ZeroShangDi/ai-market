// Run from the repository root. No network, credentials or conversation data.
const fs = require('node:fs');
const git = (...args) => require('node:child_process').execFileSync('git', args);
const native = 'connect send receive continue imageOut imageIn fileOut fileIn question approval voice'.split(' ');
const ui = 'switch search draft keyboard layout history attachmentCancel formatError preview save'.split(' ');
const isolated = 'single multi custom skip allow deny duplicate expired crossAgent crossPhone desktopOnly recovery'.split(' ');
const cases = [...native, ...ui, ...isolated];
const [command, ...args] = process.argv.slice(2);
const file = command === 'check' && args.shift();
if (!['init', 'check'].includes(command) || !args.length || new Set(args).size !== args.length)
  throw Error('init <agent...> 或 check <file> <agent...>，每个 ID 只列一次');
const head = git('rev-parse', 'HEAD').toString().trim();
const diff = require('node:crypto').createHash('sha256').update(git('diff', 'HEAD', '--binary')).digest('hex');
const table = keys => Object.fromEntries(keys.map(key => [key, {}]));
if (command === 'init') {
  const agents = table(args);
  for (const agent of Object.values(agents)) {
    for (const key of cases) agent[key] = { status: '待测', kind: '', evidence: '' };
  }
  console.log(JSON.stringify({ head, diff, environment: '', agents }, null, 2));
} else {
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  const filled = text => typeof text === 'string' && !!text.trim();
  const problems = [];
  if (head !== report.head || diff !== report.diff) problems.push('候选已变化');
  if (!filled(report.environment)) problems.push('缺少环境说明');
  const agents = report.agents || {};
  if (Object.keys(agents).some(id => !args.includes(id))) problems.push('存在范围外 Agent');
  for (const id of args) {
    for (const key of cases) {
      const { status, kind, evidence } = agents[id]?.[key] || {};
      const label = id + '/' + key;
      if (!filled(evidence)) problems.push(label + ' 缺少证据或理由');
      else if (status === '豁免') console.log(label, status, evidence);
      else if (status !== '通过') problems.push(label + ' ' + (status || '缺项'));
      else if (kind !== 'native' && !(kind === 'fixture' && isolated.includes(key)))
        problems.push(label + ' 证据类型不符');
    }
  }
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
  else console.log('记录检查完成，仍需人工核对证据与豁免');
}
