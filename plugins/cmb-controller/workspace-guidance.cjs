const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const guidance = fs.readFileSync(path.join(__dirname, 'workspace-guidance.md'), 'utf8');
const { agents } = require('./plugin.json');

function createOnce(file, text) {
  try {
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

// A local catalog snapshot, never a grant or an instruction to change the model.
function sessionModels(entry, home) {
  if (entry.provider !== 'codex') return [];
  const file = entry.surface === 'desktop' ? 'models_cache.codex_work_desktop.json' : 'models_cache.json';
  try {
    const { models } = JSON.parse(fs.readFileSync(path.join(home, file), 'utf8'));
    return [...new Set(models.filter(m => m?.visibility === 'list' && typeof m.slug === 'string' &&
      /^[a-zA-Z0-9_.:/-]+$/.test(m.slug)).map(m => m.slug))];
  } catch { return []; }
}

exports.installGuidance = (root, id, workspace, { name, permission, codexHome } = {}) => {
  const entry = agents.find(item => item.id === id);
  if (!entry || path.resolve(workspace) !== path.resolve(root, id + '-workspace') ||
      !fs.lstatSync(workspace).isDirectory()) return;
  const file = path.join(workspace, 'AGENTS.md');
  const fields = {
    agent_id: id, agent_name: name || entry.name, provider: entry.provider, surface: entry.surface,
    workspace: path.resolve(workspace),
    workbench_permission: ['ask','standard','full'].includes(permission) ? permission : 'ask',
    session_models: sessionModels(entry, codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'))
  };
  const prefix = '---\nworkbench_metadata: 1\n';
  const header = prefix + Object.entries(fields).map(([key, value]) =>
    key + ': ' + JSON.stringify(value)).join('\n') + '\n---\n';
  createOnce(file, header + guidance);
  if (!fs.lstatSync(file).isFile()) return;
  const current = fs.readFileSync(file, 'utf8');
  // Only migrate the exact original template or refresh our own front matter.
  const end = current.indexOf('\n---\n', prefix.length);
  const body = current === guidance ? guidance :
    current.startsWith(prefix) && end >= 0 ? current.slice(end + 5) : null;
  if (body === null) return;
  if (current !== header + body) {
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, header + body, { flag:'wx', mode:0o600 });
      if (fs.readFileSync(file,'utf8') === current) fs.renameSync(tmp, file);
    } finally { fs.rmSync(tmp, {force:true}); }
  }
  if (entry.provider === 'claude') createOnce(path.join(workspace, 'CLAUDE.md'), '@AGENTS.md\n');
};
