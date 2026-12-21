const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function start({ args = process.argv.slice(2), env = process.env, spawnProcess = spawn } = {}) {
  const detached = env.WORKBENCH_DETACHED === '1';
  const executable = env.WORKBENCH_ELECTRON_PATH || require('electron');
  const childEnv = { ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  let fd;
  if (detached) {
    const log = env.WORKBENCH_LOG_FILE;
    if (!log || !path.isAbsolute(log)) throw new Error('独立预览必须指定绝对路径 WORKBENCH_LOG_FILE');
    fd = fs.openSync(log, 'a', 0o600);
    fs.fchmodSync(fd, 0o600);
  }
  let child;
  try {
    child = spawnProcess(executable, ['.', ...args], {
      cwd: path.resolve(__dirname, '..'), env: childEnv,
      detached, stdio: detached ? ['ignore', fd, fd] : 'inherit'
    });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  child.on('error', error => { console.error('工作台启动失败：', error.code || error.name); process.exitCode = 1; });
  if (detached) {
    child.unref();
    child.once('spawn', () => console.log(`工作台独立预览进程：${child.pid}`));
  } else child.on('exit', code => { process.exitCode = code ?? 1; });
  return child;
}
if (require.main === module) start();
module.exports = { start };
