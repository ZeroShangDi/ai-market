/* AI Market Workbench renderer */
const api = window.workbench;
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const state = {
  info: null,
  launchAtLogin: false,
  page: 'agents',
  diagnostics: [],
  diagOpen: false,
  qr: null,
  qrTimer: null,
  voiceEnabled: true
};

const PAGES = {
  agents: {
    title: 'Agent',
    subtitle: '一台电脑，多个好友。手机扫码后，这里启用的 Agent 会分别出现在手机上。'
  },
  characters: {
    title: '人设',
    subtitle: '角色的名字、形象、声音和说话方式。改这里不会影响手机上的动作素材。'
  },
  settings: {
    title: '设置',
    subtitle: '连接、模型、语音和工作目录。'
  }
};

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function fmtBytes(bytes) {
  if (!bytes) return '未安装';
  const gb = bytes / 1024 / 1024 / 1024;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 / 1024))} MB`;
}

function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.hidden = true; }, 2400);
}

function avatarHtml(agent, extra = '') {
  const icon = state.info?.agentIcons?.[agent.icon] || agent.icon || '';
  const initial = esc((agent.name || '?').slice(0, 1).toUpperCase());
  if (/^(data:image\/|https?:\/\/|file:\/\/)/.test(icon)) {
    return `<span class="avatar image ${esc(agent.id)} ${extra}"><img src="${esc(icon)}" alt=""></span>`;
  }
  return `<span class="avatar ${esc(agent.id)} ${extra}">${initial}</span>`;
}

function agentState(agent) {
  const link = state.info.link || {};
  if (!agent.installed) return { tone: 'off', text: '未检测到安装', pill: '未安装' };
  if (!agent.enabled) return { tone: 'off', text: '已停用，不会出现在手机上', pill: '已停用' };
  if (!agent.connectable) return { tone: 'warn', text: agent.connectHint || '已安装，等待接入', pill: '待接入' };
  if (link.status === 'running') {
    return { tone: 'ok', text: '已连接 · 局域网优先', pill: '运行中' };
  }
  return { tone: 'warn', text: '等待本地服务启动', pill: '未运行' };
}

function renderAll() {
  if (!state.info) return;
  renderRail();
  renderTopbar();
  renderServiceStrip();
  renderPage();
  renderDiag();
}

function renderRail() {
  $$('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.page === state.page));
  const services = [state.info.link, state.info.hub, state.info.voice].filter(Boolean);
  const running = services.filter((service) => service.status === 'running').length;
  const broken = services.some((service) => service.status === 'error' || service.status === 'missing');
  const dot = $('#rail-dot');
  dot.className = 'dot ' + (broken ? 'bad' : running === services.length ? 'ok' : '');
  $('#rail-state').textContent = broken ? '服务需要处理' : running === services.length ? '本地服务运行中' : `${running}/${services.length} 运行中`;
  $('#rail-version').textContent = `Workbench ${state.info.app.version}`;
}

function renderTopbar() {
  const meta = PAGES[state.page] || PAGES.agents;
  const actions = [];
  if (state.page === 'agents') {
    actions.push('<button class="btn ghost" data-act="refresh">刷新</button>');

  } else if (state.page === 'characters') {
    actions.push('<button class="btn ghost" data-act="refresh">刷新</button>');
  } else {
    actions.push('<button class="btn ghost" data-act="diagnose">检测网络</button>');
    actions.push('<button class="btn primary" data-act="save-settings">保存设置</button>');
  }
  $('#topbar').innerHTML = `
    <div class="title"><h1>${meta.title}</h1><p>${meta.subtitle}</p></div>
    <div class="actions">${actions.join('')}</div>`;
}

function renderServiceStrip() {
  const strip = $('#service-strip');
  const broken = [state.info.link, state.info.hub, state.info.voice]
    .map((service, index) => ({ service, name: ['agent-link', 'agent-hub', 'voice'][index] }))
    .filter((item) => item.service && (item.service.status === 'error' || item.service.status === 'missing'));
  if (!broken.length) {
    strip.hidden = true;
    strip.innerHTML = '';
    return;
  }
  strip.hidden = false;
  strip.innerHTML = broken.map((item) => `
    <div class="strip-row">
      <span><b>${esc(item.name)}</b> ${esc(item.service.detail || '未启动')}</span>
      <button class="btn small" data-act="restart" data-name="${esc(item.name)}">重启</button>
    </div>`).join('');
}

function renderPage() {
  const pages = $('#pages');
  if (state.page === 'agents') pages.innerHTML = agentsPage();
  else if (state.page === 'characters') pages.innerHTML = charactersPage();
  else pages.innerHTML = settingsPage();
  pages.classList.toggle('settings-mode', state.page === 'settings');
}

/* ---------------- agents ---------------- */

function agentsPage() {
  const info = state.info;
  const agents = info.agents || [];
  const cards = agents.map(agentCard).join('');
  const link = info.link || {};
  const device = link.paired
    ? `<div class="device">
        <span class="phone">▤</span>
        <div style="flex:1">
          <b>${esc(link.device?.name || '已连接的手机')}</b><span>${link.phoneOnline ? '在线' : '离线'}</span>
          <span>${link.pair?.altBaseUrl ? '局域网优先，外出时走外网地址' : '局域网连接'} · 配对一直保留，重启不用重扫</span>
        </div>
        <button class="btn small ghost" data-act="unpair">断开</button>
      </div>`
    : `<div class="empty" style="margin-top:14px">还没有连接手机，点击「连接手机」扫码连接。</div>`;

  return `
    <div class="agent-grid">${cards || '<div class="empty">没有可接入的 Agent</div>'}</div>
    <div class="section-head"><h2>我的手机</h2><div class="actions"><button class="btn primary" data-act="scan">连接手机</button></div></div>
    ${device}
  `;
}

function agentBadges(agent) {
  if (!agent.installationKnown) return '<span class="state-pill warn">检查中</span>';
  if (!agent.installed) return '<span class="state-pill bad">未安装</span>';
  return [
    `<span class="state-pill ${agent.connected ? 'ok' : 'warn'}">${agent.connected ? '已连接' : '未连接'}</span>`,
    `<span class="state-pill ${agent.running ? 'ok' : 'off'}">${agent.running ? '已启动' : '未启动'}</span>`,
    `<span class="state-pill ${agent.enabled ? 'ok' : 'off'}">${agent.enabled ? '已启用' : '已停用'}</span>`
  ].join('');
}

function agentCard(agent) {
  const actions = [`<button class="btn small" data-act="agent-detail" data-id="${esc(agent.id)}">详情</button>`, `<button class="btn small ghost" data-act="agent-test" data-id="${esc(agent.id)}">测试</button>`];
  if (agent.installed) actions.push(agent.enabled
    ? `<button class="btn small ghost" data-act="agent-toggle" data-id="${esc(agent.id)}" data-on="0">停用</button>`
    : `<button class="btn small primary" data-act="agent-toggle" data-id="${esc(agent.id)}" data-on="1">启用</button>`);
  return `<article class="agent-card ${agent.enabled && agent.installed ? '' : 'off'}">
    <div class="agent-head">
      ${avatarHtml(agent)}
      <div class="agent-identity"><div class="agent-name">${esc(agent.name)}</div><div class="agent-badges">${agentBadges(agent)}</div></div>
      <span class="agent-surface">${agent.surface === 'cli' ? 'CLI' : 'Desktop'}</span>
    </div>
    <div class="agent-ws" title="${esc(agent.workspace)}">${esc(agent.workspace)}</div>
    <div class="agent-actions">${actions.join('')}</div>
  </article>`;
}

function kindLabel(kind) {
  return kind === 'cmb-controller' ? 'CMB 控制器' : kind === 'cmb' ? 'CMB 接入' : kind === 'dsh-connector' ? '原生连接器' : kind === 'dsh-cli' ? '命令行' : kind || '';
}

/* Diagnostics only know agentId and the unified report protocol. */
const agentTestReports = new Map();
let testPanelAgent = null;
let testPollTimer;
const testStatusLabels = { pending: '待测试', running: '测试中', passed: '通过', failed: '未通过', attention: '待核对', unsupported: '未支持', skipped: '未执行' };
function renderAgentTest(report, agent) {
  if (testPanelAgent !== agent.id) return;
  openDrawer(`<div class="drawer-head"><div><h2>${esc(agent.name)} · 测试</h2><p>${esc(testStatusLabels[report.status] || report.status)}</p></div><button class="icon-btn" data-act="test-close">✕</button></div>
    <p class="hint">使用独立测试会话发送两轮文字，验证基础对话；会话保留以便核对。关闭面板后测试继续。</p>
    <ol class="agent-test-steps">${report.steps.map(step => `<li class="test-${esc(step.status)}"><div class="test-step-heading"><b>${esc(step.name)}</b><span>${esc(testStatusLabels[step.status])}${step.durationMs !== undefined ? ` · ${(step.durationMs / 1000).toFixed(1)}s` : ''}</span></div>${step.detail ? `<p>${esc(step.detail)}</p>` : ''}</li>`).join('')}</ol>
    <div class="test-session"><span>测试标记</span><code>${esc(report.marker || '')}</code></div>
    ${report.sessionId ? `<div class="test-session"><span>测试会话</span><code>${esc(report.sessionId)}</code></div>` : ''}
    ${report.error ? `<p class="test-error">${esc(report.error)}</p>` : ''}
    <div class="form-foot"><button class="btn ghost" data-act="test-close">关闭</button>${report.status !== 'running' ? `<button class="btn primary" data-act="agent-test-new" data-id="${esc(agent.id)}">重新测试</button>` : ''}</div>`);
}
async function openAgentTest(id, restart = false) {
  const agent = (state.info.agents || []).find(item => item.id === id);
  if (!agent) return;
  testPanelAgent = id;
  let report = agentTestReports.get(id);
  if (!report || restart) {
    openDrawer(`<div class="drawer-head"><h2>${esc(agent.name)} · 测试</h2><button class="icon-btn" data-act="test-close">✕</button></div><p class="hint">正在开始测试…</p>`);
    try { report = await api.startAgentTest(id); }
    catch (error) { toast(String(error.message || error)); testPanelAgent = null; closeDrawer(); return; }
    agentTestReports.set(id, report);
  }
  if (testPanelAgent !== id) return;
  renderAgentTest(report, agent);
  clearTimeout(testPollTimer);
  async function poll() {
    if (testPanelAgent !== id || report.status !== 'running') return;
    try {
      report = await api.readAgentTest(report.id);
      agentTestReports.set(id, report);
      renderAgentTest(report, agent);
      if (report.status === 'running') testPollTimer = setTimeout(poll, 700);
    } catch (error) {
      if (testPanelAgent === id) { toast(String(error.message || error)); testPanelAgent = null; closeDrawer(); }
    }
  }
  if (report.status === 'running') testPollTimer = setTimeout(poll, 700);
}

/* ---------------- characters ---------------- */

function charactersPage() {
  const list = state.info.characters || [];
  if (!list.length) return '<div class="empty">还没有角色。安装角色包后会出现在这里。</div>';
  const users = assignedCharacters();
  return `<div class="char-grid">${list.map((item) => characterCard(item, users)).join('')}</div>`;
}

function assignedCharacters() {
  const map = {};
  for (const agent of state.info.agents || []) {
    if (agent.installed) map[agent.character] = (map[agent.character] || 0) + 1;
  }
  return map;
}

function characterCard(item, users) {
  const art = item.avatar
    ? `<img src="${esc(item.avatar)}" alt="">`
    : item.id === 'whale'
      ? `<img class="pet" src="../assets/whale.png" alt="">`
      : item.id === 'elf'
        ? `<img class="pet" src="../assets/elf.png" alt="">`
      : `<span class="glyph">${esc((item.name || '?').slice(0, 1))}</span>`;
  const used = users[item.id] ? `<span class="tag on">使用中 ×${users[item.id]}</span>` : '';
  return `
    <article class="char-card" data-act="character-open" data-id="${esc(item.id)}">
      <div class="char-art">${art}</div>
      <div class="char-body">
        <b>${esc(item.name)}</b>
        <div class="char-tags">
          ${used}
          <span class="tag">${item.pack ? item.pack.actions + ' 个动作' : '无渲染包'}</span>
          <span class="tag">${item.hasVoice ? '有音色' : '无音色'}</span>
          ${item.builtin ? '<span class="tag">内置</span>' : ''}
        </div>
      </div>
    </article>`;
}

/* ---------------- settings ---------------- */

function settingsPage() {
  const s = state.info.settings;
  state.voiceEnabled = s.voice.enabled;
  state.launchAtLogin = s.ui.launchAtLogin;
  const models = state.info.voiceModels || [];
  const modelRows = models.map((model) => `
    <div class="kv"><span>${esc(model.name)}</span><b>${model.installed ? fmtBytes(model.bytes) : '未安装'}</b></div>`).join('');
  return `
  <div class="settings-grid">
    <section class="card-block">
      <h3>通用</h3>
      <p class="desc">桌面名称会显示在手机的连接信息里。</p>
      <div class="field"><label>桌面名称</label><input id="s-desktopName" value="${esc(s.desktopName)}"></div>
      <div class="field"><label>通用工作目录</label>
        <div class="row"><input id="s-workspaceRoot" value="${esc(s.workspaceRoot)}">
        <button class="btn small" data-act="open-workspace">打开</button></div>
        <p class="hint">每个 Agent 默认使用 <code>工作目录/&lt;agent&gt;-workspace</code></p>
      </div>
      <div class="field"><label>默认权限</label>
        <select id="s-permission">
          <option value="ask" ${s.permission === 'ask' ? 'selected' : ''}>每次询问</option>
          <option value="standard" ${s.permission === 'standard' ? 'selected' : ''}>工作目录内自动</option>
          <option value="full" ${s.permission === 'full' ? 'selected' : ''}>不限制</option>
        </select>
        <p class="hint">权限由接入层执行，界面只负责传递。</p>
      </div>
    </section>

    <section class="card-block">
      <h3>网络</h3>
      <p class="desc">默认走局域网。填了外网地址后，手机会在局域网不通时自动切换。</p>
      <div class="field"><label>局域网端口</label><input id="s-net-port" type="number" min="1024" max="65535" value="${esc(s.network.port)}"></div>
      <div class="field"><label>外网地址（可选）</label><input id="s-net-public" placeholder="https://home.example.com" value="${esc(s.network.publicUrl)}"></div>
      <div class="field"><label>语音外网地址（可选）</label><input id="s-net-voice" placeholder="https://voice.example.com:48093" value="${esc(s.network.voicePublicUrl)}"></div>
      <p class="hint">外网地址需要指向本机 agent-link 端口，或由反代转发；语音需要单独一条 HTTPS 入口。</p>
    </section>

    <section class="card-block">
      <h3>模型</h3>
      <p class="desc">不填时是 echo 模式，只用于联调。</p>
      <div class="field"><label>API 地址</label><input id="s-model-url" placeholder="https://api.deepseek.com/v1" value="${esc(s.model.url)}"></div>
      <div class="field"><label>模型名</label><input id="s-model-name" placeholder="deepseek-flash" value="${esc(s.model.model)}"></div>
      <div class="field"><label>API Key</label><input id="s-model-key" type="password" placeholder="${s.model.hasKey ? '已保存，留空表示不修改' : '未设置'}"></div>
    </section>

    <section class="card-block">
      <h3>语音</h3>
      <p class="desc">本地识别与合成，不配置就不启用语音。</p>
      <div class="switch"><div><b>启用语音服务</b><span>启动时托管 voice 进程</span></div>
        <button class="toggle ${s.voice.enabled ? 'on' : ''}" id="s-voice-toggle" data-act="voice-toggle"></button></div>
      <div class="field" style="margin-top:12px"><label>语音识别</label>
        <select id="s-voice-stt">
          <option value="local-qwen" ${s.voice.stt === 'local-qwen' ? 'selected' : ''}>本地 Qwen3-ASR</option>
          <option value="local-whisper" ${s.voice.stt === 'local-whisper' ? 'selected' : ''}>本地 Whisper</option>
          <option value="cloud" ${s.voice.stt === 'cloud' ? 'selected' : ''}>云端接口</option>
        </select>
      </div>
      <div class="field"><label>语音合成</label>
        <select id="s-voice-tts">
          <option value="local-qwen" ${s.voice.tts === 'local-qwen' ? 'selected' : ''}>本地 Qwen3-TTS</option>
          <option value="cloud" ${s.voice.tts === 'cloud' ? 'selected' : ''}>云端接口</option>
        </select>
      </div>
      <div class="field"><label>模型状态</label>${modelRows || '<p class="hint">未检测</p>'}
        <div class="form-foot"><button class="btn small" data-act="open-models">打开模型目录</button></div>
      </div>
    </section>


    <section class="card-block">
      <h3>启动</h3>
      <p class="desc">Workbench 常驻托盘，关闭窗口不退出。</p>
      <div class="switch"><div><b>开机启动</b><span>下次启动系统时自动运行</span></div>
        <button class="toggle ${s.ui.launchAtLogin ? 'on' : ''}" data-act="launch-toggle"></button></div>
      <div class="kv"><span>版本</span><b>${esc(state.info.app.version)}</b></div>
      <div class="kv"><span>Electron</span><b>${esc(state.info.app.electron)}</b></div>
    </section>
  </div>`;
}

/* ---------------- diagnostics ---------------- */

let diagnosticsBusy = false;
async function loadDiagnostics() {
  if (diagnosticsBusy) return;
  diagnosticsBusy = true;
  try {
    state.diagnostics = await api.diagnose();
  } catch (error) {
    state.diagnostics = [{ id: 'error', label: '检测', ok: false, detail: String(error.message || error) }];
  }
  diagnosticsBusy = false;
  renderDiag();
}

function renderDiag() {
  const bar = $('#diagbar');
  const items = state.diagnostics;
  if (!items.length) {
    bar.innerHTML = '<span class="diag-item">正在检测…</span><span class="diag-spacer"></span><span>详情</span>';
  } else {
    const bad = items.filter((item) => !item.ok);
    bar.innerHTML = items.map((item) => `
      <span class="diag-item"><span class="dot ${item.ok ? 'ok' : 'bad'}"></span>${esc(item.label)}</span>`).join('') +
      `<span class="diag-spacer"></span><span>${bad.length ? bad.length + ' 项需要处理' : '全部正常'} · ${state.diagOpen ? '收起' : '详情'}</span>`;
  }
  let detail = $('#diag-detail');
  if (!detail) {
    detail = document.createElement('div');
    detail.id = 'diag-detail';
    detail.className = 'diag-detail';
    bar.after(detail);
  }
  detail.classList.toggle('open', state.diagOpen);
  detail.innerHTML = items.map((item) => `
    <div><span>${esc(item.label)}</span><span>${item.ok ? '✓ ' : '✕ '}${esc(item.detail)}</span></div>`).join('');
}

/* ---------------- QR ---------------- */

async function openQr() {
  let pair;
  {
    try {
      pair = await api.refreshPair();
    } catch (error) {
      toast('本地服务还没启动');
      return;
    }
  }
  state.qr = pair;
  $('#qr-svg').innerHTML = pair.qr || '';
  $('#qr-code').textContent = pair.code || '------';
  $('#qr-hint').textContent = pair.altBaseUrl
    ? `局域网：${state.info.link.endpoint || ''} · 外网：${pair.altBaseUrl}`
    : '只配置了局域网；出门使用需要在设置里填写外网地址。';
  $('#qr-modal').hidden = false;
  startQrTimer();
}

function startQrTimer() {
  clearInterval(state.qrTimer);
  const tick = () => {
    const left = Math.max(0, Math.round(((state.qr?.expiresAt || 0) - Date.now()) / 1000));
    $('#qr-timer').textContent = left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : '已过期';
  };
  tick();
  state.qrTimer = setInterval(tick, 1000);
}

function closeQr() {
  $('#qr-modal').hidden = true;
  clearInterval(state.qrTimer);
}

/* ---------------- drawer ---------------- */

function openDrawer(html) {
  $('#drawer-body').classList.remove('agent-details');
  $('#drawer-body').innerHTML = html;
  $('#agent-drawer').hidden = false;
}

function closeDrawer() {
  testPanelAgent = null;
  clearTimeout(testPollTimer);
  $('#agent-drawer').hidden = true;
}

async function openAgentDrawer(id) {
  const agent = (state.info.agents || []).find((item) => item.id === id);
  if (!agent) return;
  const jobs = [api.info()];
  const info = await jobs[0];
  state.info = info;
  const fresh = (state.info.agents || []).find((item) => item.id === id) || agent;
  const connector = fresh.connector || {};
  openDrawer(`
    <div class="drawer-head">
      <div style="display:flex;gap:12px;align-items:center;min-width:0">
        ${avatarHtml(fresh)}
        <div><h2>${esc(fresh.name)}</h2><p>${esc(fresh.vendor)} · ${esc(kindLabel(fresh.kind))}</p></div>
      </div>
      <button class="icon-btn" data-act="drawer-close">✕</button>
    </div>

    <div class="field"><label>名称</label><input id="d-agent-name" value="${esc(fresh.name)}"></div>
    <div class="field"><label>头像</label>
      <div class="row"><button class="btn small" data-act="agent-avatar" data-id="${esc(fresh.id)}">更换头像</button>
      </div>
    </div>
    <div class="field"><label>默认工作目录</label>
      <div class="row"><input id="d-agent-ws" value="${esc(fresh.workspace)}">
      <button class="btn small" data-act="agent-directory">选择</button></div>
    </div>
    <div class="field"><label>人设</label>
      <select id="d-agent-character">
        ${(state.info.characters || []).map((item) => `<option value="${esc(item.id)}" ${item.id === fresh.character ? 'selected' : ''}>${esc(item.name)}</option>`).join('')}
      </select>
    </div>

    <div class="drawer-section agent-status-rows">
      <h3>状态</h3>
      <div class="kv"><span>安装</span><b>${fresh.installationKnown ? fresh.installed ? '已安装' : '未安装' : '检查中'}</b></div>
      <div class="kv"><span>连接</span><div><b>${fresh.connected ? '已连接' : '未连接'}</b>${fresh.connected ? '' : `<span class="status-reason">${esc(connector.detail || fresh.connectHint)}</span>`}</div></div>
      <div class="kv"><span>启动</span><div><b>${fresh.running ? '已启动' : '未启动'}</b>${fresh.surface === 'cli' && !fresh.running ? '<span class="status-reason">发送消息时按需启动</span>' : ''}</div></div>
      <div class="kv"><span>手机好友</span><b>${fresh.enabled ? '已启用' : '已停用'}</b></div>
      <div class="kv"><span>可用性</span><div><b>${fresh.checking ? '检查中' : fresh.available ? '可使用' : '暂不可用'}</b>${fresh.available || !fresh.connected ? '' : `<span class="status-reason">${esc(connector.detail || fresh.connectHint)}</span>`}</div></div>
    </div>

    <div class="form-foot" style="margin-top:24px">
      <button class="btn ghost" data-act="drawer-close">取消</button>
      <button class="btn primary" data-act="agent-save" data-id="${esc(fresh.id)}">保存</button>
    </div>
  `);
  $('#drawer-body').classList.add('agent-details');
}

async function openCharacterDrawer(id) {
  const detail = await api.readCharacter(id);
  if (!detail) return;
  const actions = detail.actions || [];
  const groups = {};
  for (const action of actions) {
    (groups[action.group || '其他'] = groups[action.group || '其他'] || []).push(action);
  }
  const options = (current) => {
    const rows = [`<option value="">（未映射）</option>`];
    for (const [group, list] of Object.entries(groups)) {
      rows.push(`<optgroup label="${esc(group)}">`);
      for (const action of list) {
        rows.push(`<option value="${esc(action.id)}" ${action.id === current ? 'selected' : ''}>${esc(action.label)}</option>`);
      }
      rows.push('</optgroup>');
    }
    return rows.join('');
  };
  const states = ['idle', 'listening', 'thinking', 'working', 'speaking', 'done', 'error', 'rest'];
  const labels = { idle: '待机', listening: '聆听', thinking: '思考', working: '工作', speaking: '说话', done: '完成', error: '出错', rest: '休息' };
  openDrawer(`
    <div class="drawer-head">
      <div style="display:flex;gap:12px;align-items:center;min-width:0">
        <span class="avatar">${detail.avatar ? `<img src="${esc(detail.avatar)}" alt="">` : detail.id === 'whale' ? '<img src="../assets/whale.png" alt="">' : detail.id === 'elf' ? '<img src="../assets/elf.png" alt="">' : esc(detail.name.slice(0, 1))}</span>
        <div><h2>${esc(detail.name)}</h2><p>角色档案 · 手机只读渲染包</p></div>
      </div>
      <button class="icon-btn" data-act="drawer-close">✕</button>
    </div>

    <div class="field"><label>名字</label><input id="d-char-name" value="${esc(detail.name)}"></div>
    <div class="field"><label>主形象 / 头像</label>
      <div class="row"><button class="btn small" data-act="char-avatar" data-id="${esc(detail.id)}">更换形象</button>
      <span class="hint" style="align-self:center">只写入角色档案，不改手机素材</span></div>
    </div>
    <div class="field"><label>音色参考</label>
      ${detail.voiceUrl ? `<audio controls src="${esc(detail.voiceUrl)}" style="width:100%;height:34px"></audio>` : '<p class="hint">没有参考音频</p>'}
      <input id="d-char-voice-text" placeholder="参考音频对应的文字" value="${esc(detail.voice?.text || '')}" style="margin-top:8px">
    </div>

    <div class="drawer-section">
      <h3>八个基础状态</h3>
      ${states.map((key) => `
        <div class="state-row">
          <div class="label">${labels[key]}<small>${key}</small></div>
          <select data-state="${key}">${options(detail.states?.[key])}</select>
        </div>`).join('')}
    </div>

    <div class="drawer-section">
      <h3>人物设定</h3>
      <textarea id="d-char-persona" class="field" style="width:100%;height:140px;border:1px solid var(--line-strong);border-radius:10px;padding:10px;font-size:12px;line-height:1.6">${esc(detail.personaText)}</textarea>
    </div>
    <div class="drawer-section">
      <h3>交流技能</h3>
      <textarea id="d-char-skills" class="field" style="width:100%;height:110px;border:1px solid var(--line-strong);border-radius:10px;padding:10px;font-size:12px;line-height:1.6">${esc(detail.skillsText)}</textarea>
    </div>

    <div class="form-foot" style="margin-top:24px">
      <button class="btn ghost" data-act="drawer-close">取消</button>
      <button class="btn primary" data-act="char-save" data-id="${esc(detail.id)}">保存</button>
    </div>
  `);
}

/* ---------------- files ---------------- */

function readImage(file, max = 256) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const image = new Image();
      image.onerror = () => reject(new Error('图片格式不支持'));
      image.onload = () => {
        const ratio = Math.min(1, max / Math.max(image.width, image.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(image.width * ratio);
        canvas.height = Math.round(image.height * ratio);
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/png'));
      };
      image.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function pickImage(callback) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.onchange = async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      callback(await readImage(file));
    } catch (error) {
      toast(String(error.message || error));
    }
  };
  input.click();
}

/* ---------------- actions ---------------- */

const actions = {
  'agent-test': el => openAgentTest(el.dataset.id),
  'agent-test-new': el => openAgentTest(el.dataset.id, true),
  'test-close': closeDrawer,
  'agent-directory': async () => {
    const selected = await api.selectDirectory($('#d-agent-ws').value);
    if (selected) $('#d-agent-ws').value = selected;
  },
  refresh: async () => {
    state.info = state.page === 'agents' ? await api.refreshAgents() : await api.info();
    renderAll();
    await loadDiagnostics();
    if (location.hash.includes('qr')) setTimeout(openQr, 1200);
    const target = location.hash.split(':')[1];
    if (target) setTimeout(() => {
      if (state.page === 'characters') openCharacterDrawer(target).catch(() => {});
      else if (state.page === 'agents') openAgentDrawer(target).catch(() => {});
    }, 900);
  },
  scan: openQr,
  unpair: async () => {
    if (!confirm('断开这台手机？下次连接需要重新扫码。')) return;
    await api.unpair();
    state.info = await api.info();
    renderAll();
    toast('已断开');
  },
  'agent-detail': (el) => openAgentDrawer(el.dataset.id),
  'agent-toggle': async (el) => {
    const on = el.dataset.on === '1';
    await api.updateAgent(el.dataset.id, { enabled: on });
    state.info = await api.info();
    renderAll();
    toast(on ? '已启用' : '已停用');
  },
  'agent-save': async (el) => {
    const id = el.dataset.id;
    const name = $('#d-agent-name')?.value.trim();
    const workspace = $('#d-agent-ws')?.value.trim();
    const character = $('#d-agent-character')?.value;
    await api.updateAgent(id, { name, workspace, character });
    state.info = await api.info();
    closeDrawer();
    renderAll();
    toast('已保存');
  },
  'agent-avatar': (el) => pickImage(async (dataUrl) => {
    await api.updateAgent(el.dataset.id, { icon: dataUrl });
    state.info = await api.info();
    renderAll();
    closeDrawer();
    toast('头像已更新');
  }),
  'character-open': (el) => openCharacterDrawer(el.dataset.id),
  'char-avatar': (el) => pickImage(async (dataUrl) => {
    await api.saveCharacter(el.dataset.id, { avatar: dataUrl });
    state.info = await api.info();
    renderAll();
    closeDrawer();
    await openCharacterDrawer(el.dataset.id);
    toast('形象已更新');
  }, 512),
  'char-save': async (el) => {
    const states = {};
    $$('[data-state]').forEach((select) => { states[select.dataset.state] = select.value; });
    await api.saveCharacter(el.dataset.id, {
      name: $('#d-char-name')?.value.trim(),
      personaText: $('#d-char-persona')?.value,
      skillsText: $('#d-char-skills')?.value,
      voice: { text: $('#d-char-voice-text')?.value },
      states
    });
    state.info = await api.info();
    closeDrawer();
    renderAll();
    toast('角色已保存');
  },
  'drawer-close': closeDrawer,
  'save-settings': async () => {
    const value = {
      desktopName: $('#s-desktopName').value.trim(),
      workspaceRoot: $('#s-workspaceRoot').value.trim(),
      permission: $('#s-permission').value,
      network: {
        port: Number($('#s-net-port').value),
        publicUrl: $('#s-net-public').value.trim(),
        voicePublicUrl: $('#s-net-voice').value.trim()
      },
      model: {
        url: $('#s-model-url').value.trim(),
        model: $('#s-model-name').value.trim(),
        key: $('#s-model-key').value
      },
      voice: {
        enabled: state.voiceEnabled,
        stt: $('#s-voice-stt').value,
        tts: $('#s-voice-tts').value,
        port: state.info.settings.voice.port
      },
      ui: { launchAtLogin: state.launchAtLogin }
    };
    try {
      state.info = await api.saveSettings(value);
      renderAll();
      await loadDiagnostics();
      toast('设置已保存，服务已重启');
    } catch (error) {
      toast(String(error.message || error).replace(/^Error invoking remote method '[^']+': /, ''));
    }
  },
  'voice-toggle': () => {
    state.voiceEnabled = !state.voiceEnabled;
    $('#s-voice-toggle').classList.toggle('on', state.voiceEnabled);
  },
  'launch-toggle': (el) => {
    state.launchAtLogin = !state.launchAtLogin;
    el.classList.toggle('on', state.launchAtLogin);
  },
  'open-models': () => api.openPath(`${state.info.link?.endpoint ? '' : ''}`).catch(() => {}),
  'open-workspace': () => api.openPath($('#s-workspaceRoot').value.trim()).catch((error) => toast(String(error.message || error))),
  'open-path': (el) => api.openPath(el.dataset.path).catch((error) => toast(String(error.message || error))),
  'restart': async (el) => {
    toast('正在重启…');
    state.info = await api.restart(el.dataset.name);
    renderAll();
    await loadDiagnostics();
    toast('已重启');
  },
  diagnose: async () => {
    await loadDiagnostics();
    state.diagOpen = true;
    renderDiag();
    toast('检测完成');
  }
};

/* fix open-models */
actions['open-models'] = async () => {
  const models = state.info.voiceModels || [];
  const target = models[0]?.path;
  if (!target) return toast('没有模型目录');
  try { await api.openPath(target.replace(/\/qwen-asr$/, '')); } catch (error) { toast(String(error.message || error)); }
};

document.addEventListener('click', async (event) => {
  const nav = event.target.closest('.nav-item');
  if (nav) {
    state.page = nav.dataset.page;
    renderAll();
    return;
  }
  const el = event.target.closest('[data-act]');
  if (!el) {
    if (event.target.closest('#diagbar')) {
      state.diagOpen = !state.diagOpen;
      renderDiag();
    }
    if (event.target.dataset.close === 'drawer') closeDrawer();
    return;
  }
  const handler = actions[el.dataset.act];
  if (handler) {
    try { await handler(el); } catch (error) { toast(String(error.message || error).replace(/^Error invoking remote method '[^']+': /, '')); }
  }
});

$('#qr-close').addEventListener('click', closeQr);
$('#qr-refresh').addEventListener('click', async () => {
  try {
    const pair = await api.refreshPair();
    state.qr = pair;
    $('#qr-svg').innerHTML = pair.qr || '';
    $('#qr-code').textContent = pair.code;
    startQrTimer();
    toast('已换新码');
  } catch (error) { toast(String(error.message || error)); }
});
$('#qr-copy').addEventListener('click', async () => {
  if (!state.qr) return;
  try { await navigator.clipboard.writeText(state.qr.payload); toast('链接已复制'); }
  catch { toast('复制失败'); }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!$('#qr-modal').hidden) closeQr();
  else if (!$('#agent-drawer').hidden) closeDrawer();
});

(async function boot() {
  try {
    if (location.hash) state.page = location.hash.slice(1).split(':')[0].replace(/\?.*$/, '');
    state.info = await api.info();
    renderAll();
    await loadDiagnostics();
    if (location.hash.includes('qr')) setTimeout(openQr, 1200);
    const target = location.hash.split(':')[1];
    if (target) setTimeout(() => {
      if (state.page === 'characters') openCharacterDrawer(target).catch(() => {});
      else if (state.page === 'agents') openAgentDrawer(target).catch(() => {});
    }, 900);
  } catch (error) {
    document.body.innerHTML = `<pre style="padding:40px;font:13px/1.6 monospace">Workbench 启动失败\n${esc(error.stack || error.message || error)}</pre>`;
  }
})();

api.onInfoChanged((info) => {
  state.info = info;
  renderAll();
});


api.onLinkChanged((link) => {
  if (!state.info) return;
  state.info.link = link;
  renderAll();
  if (link.paired) closeQr();
});

// 服务和网络可在启动后改变，独立复检，不依赖当前页面或手机绑定状态。
setInterval(() => { if (state.info) void loadDiagnostics(); }, 10000);

let statusRefreshing = false;
setInterval(async () => {
  if (statusRefreshing || !state.info || state.page !== 'agents' || !$('#agent-drawer').hidden) return;
  statusRefreshing = true;
  try { state.info.link.phoneOnline = await api.phoneStatus(); renderPage(); } catch { /* Keep the last visible state. */ }
  finally { statusRefreshing = false; }
}, 10000);

