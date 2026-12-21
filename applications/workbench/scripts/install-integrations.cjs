const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const root = path.resolve(__dirname, '../../../plugins');
for (const folder of fs.readdirSync(root)) {
  const cwd = path.join(root,folder);
  if (!fs.existsSync(path.join(cwd,'trigger.json')) || !fs.existsSync(path.join(cwd,'package-lock.json'))) continue;
  execFileSync(process.execPath,[process.env.npm_execpath,'ci','--ignore-scripts','--no-audit','--no-fund'],{cwd,stdio:'inherit'});
}
