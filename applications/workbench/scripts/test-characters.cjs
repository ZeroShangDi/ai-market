const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
run(process.execPath, ['--test', 'test/characters.test.cjs']);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
run(require('electron'), ['test/characters-ui.cjs'], env);
