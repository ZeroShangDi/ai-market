/* 统子哥 renderer */
const api = window.workbench;
const modeConfig = window.ConversationModeConfig;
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

const PAGES = { chat: '聊天', triggers: '触发器', agents: '连接管理', characters: '角色库', settings: '设置' };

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

window.chatToast = toast;

function avatarHtml(agent, extra = '') {
  const icon = state.info?.agentIcons?.[agent.icon] || agent.icon || '';
  const initial = esc((agent.name || '?').slice(0, 1).toUpperCase());
  if (/^(data:image\/|https?:\/\/|file:\/\/)/.test(icon)) {
    return `<span class="avatar image ${esc(agent.id)} ${extra}"><img src="${esc(icon)}" alt=""></span>`;
  }
  return `<span class="avatar ${esc(agent.id)} ${extra}">${initial}</span>`;
}

function agentState(agent) {
  return window.AgentPresentation.describe(agent, state.info);
}

function renderAll({ preserveSettings = false } = {}) {
  if (!state.info) return;
  window.DesktopChatView.configure(state.info);
  renderRail();
  renderTopbar();
  renderServiceStrip();
  if (!preserveSettings || state.page !== 'settings') renderPage();
  renderDiag();
  const statusRows = $('[data-agent-status-id]');
  if (statusRows) {
    const agent = state.info.agents.find(item => item.id === statusRows.dataset.agentStatusId);
    if (agent) statusRows.innerHTML = agentStatusRows(agent);
  }
}

function renderRail() {
  $$('.nav-item').forEach((item) => {
    const active = item.dataset.page === state.page;
    item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
}

function renderTopbar() {
  const meta = PAGES[state.page] || PAGES.agents;
  const actions = [];
  if (state.page === 'agents') {
    actions.push('<button class="btn refresh" data-act="refresh"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 10a8 8 0 1 0 0 5M20 4v6h-6"/></svg>刷新</button>');
  } else if (state.page === 'settings') {
    actions.push('<button class="btn ghost" data-act="diagnose">检测网络</button>');
    actions.push('<button class="btn primary" data-act="save-settings">保存设置</button>');
  }
  $('#topbar').innerHTML = `
    <div class="title"><h1>${meta}</h1></div>
    <div class="actions">${actions.join('')}</div>`;
}

function renderServiceStrip() {
  const strip = $('#service-strip');
  const broken = [state.info.link, state.info.hub]
    .map((service, index) => ({ service, name: ['agent-link', 'agent-hub'][index] }))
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
  pages.classList.toggle('chat-mode', state.page === 'chat');
  if (state.page === 'chat') { window.DesktopChatView.mount(pages, state.info); pages.classList.remove('settings-mode'); return; }
  window.DesktopChatView.unmount();
  if (state.page === 'agents') pages.innerHTML = agentsPage();
  else if (state.page === 'characters') pages.innerHTML = charactersPage();
  else if (state.page === 'triggers') renderTriggers(pages);
  else {
    pages.innerHTML = settingsPage();
    const sections = $$('.settings-grid section');
    const group = document.createElement('div');
    group.className = 'preferences';
    sections.forEach((section, i) => {
      const button = document.createElement('button');
      button.textContent = section.dataset.title;
      button.onclick = () => {
        state.preference = i;
        sections.forEach((panel, j) => {
          panel.hidden = i !== j;
          group.children[j].setAttribute('aria-pressed', String(i === j));
        });
        pages.scrollTop = 0;
      };
      group.append(button);
    });
    pages.prepend(group);
    group.children[state.preference || 0].onclick();
  }
  pages.classList.toggle('settings-mode', state.page === 'settings');
}

/* ---------------- agents ---------------- */

function agentsPage() {
  const info = state.info;
  const agents = info.agents || [];
  const link = info.link || {};
  return `
    <section class="connections">
      <div class="section-head"><h2>本机 Agent</h2><span>${agents.filter(a => a.connected).length} / ${agents.length} 已连接</span></div>
      <div class="agent-grid">${agents.map(agentCard).join('') || '<div class="empty">没有可接入的 Agent</div>'}</div>
      <div class="section-head"><h2>手机</h2></div>
      ${phoneRow(link)}
    </section>`;
}

function phoneRow(link) {
  const online = link.paired && link.phoneOnline;
  const transport = link.phoneTransport === 'public' ? '公网' : link.phoneTransport === 'lan' ? '局域网' : '在线';
  return `<div class="device">
        <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="5.5" y="2" width="13" height="20" rx="3"/><path d="M10.5 19h3"/></svg>
        <div class="agent-identity"><b>${link.paired ? esc(link.device?.name || '已配对手机') : '尚未配对'}</b>
        <div class="agent-ws">${online ? transport : link.paired ? '已配对 · 离线' : '使用手机 App 扫码连接'}</div></div>
        ${link.paired ? '<button class="btn ghost" data-act="unpair">断开</button>' : ''}
        <button class="connect-action" data-act="scan">连接手机</button>
      </div>`;
}

function updatePhone() {
  const row = $('.connections .device');
  if (!row) return;
  const template = document.createElement('template');
  template.innerHTML = phoneRow(state.info.link);
  const next = template.content.firstElementChild;
  if (!row.isEqualNode(next)) row.replaceWith(next);
}

function agentBadges(agent) {
  const view = agentState(agent);
  return `<span class="state-pill ${view.tone}">${esc(view.label)}</span><span class="agent-runtime">${agent.installationKnown ? agent.installed ? '已安装' : '未安装' : '检测安装中'} · ${agent.running ? '已运行' : agent.surface === 'cli' ? '按需启动' : '未运行'}</span>`;
}

function agentCard(agent) {
  const id = esc(agent.id);
  const path = esc(agent.workspace || '默认工作目录');
  const connect = agent.installed && !agent.connected;
  const name = esc(agent.name);
  return `<article class="agent-card">
    <button class="card-detail" title="查看详情 · ${path}" data-act="agent-detail" data-id="${id}" aria-label="查看 ${name} 详情">
      ${avatarHtml(agent)}
      <span class="agent-identity"><b>${name}</b><span class="surface">${agent.surface === 'cli' ? '命令行' : '桌面端'}</span></span>
    </button>
    <div class="agent-actions">
      <button class="test-action" data-act="agent-test" data-id="${id}" aria-label="测试 ${name} 连接" title="测试 ${name} 连接">
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M2 12h5l3-8 4 16 3-8h5"/></svg>
      </button>
      ${connect ? `<button class="connect-action" data-act="agent-connect" data-id="${id}" aria-label="连接 ${name}">连接</button>` : ''}
    </div>
    <div class="agent-card-status">${agentBadges(agent)}</div>
    <div class="agent-ws">
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18"/></svg>
      <span>${path}</span>
    </div>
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

function characterMedia(url, fallback = '') {
  if (!url) return '<span class="glyph">◍</span>';
  const attrs = `data-fallback="${esc(fallback)}"`;
  return /^(data:video\/)|\.mp4(?:$|[?#])/i.test(url)
    ? `<video src="${esc(url)}" ${attrs} autoplay loop muted playsinline></video>`
    : `<img src="${esc(url)}" ${attrs} alt="人物形象">`;
}

function characterCard(item, users) {
  const used = users[item.id] ? `<span class="tag on">使用中 ×${users[item.id]}</span>` : '';
  return `<article class="char-card" role="button" tabindex="0" aria-label="编辑 ${esc(item.name)}" data-act="character-open" data-id="${esc(item.id)}">
    <div class="char-art">${characterMedia(item.previewMedia?.idle || item.avatar, item.avatar || item.fallbackAvatar)}</div>
    <div class="char-body"><b>${esc(item.name)}</b><div class="char-tags">
      ${(item.tags || []).map(tag => `<span class="tag">${esc(tag)}</span>`).join('')}${used}
    </div></div></article>`;
}

/* ---------------- settings ---------------- */

function settingsPage() {
  const s = state.info.settings;
  const configured = modeConfig.hasLlmConfiguration(s.model);
  const mode = modeConfig.normalizeMode(s.conversationMode, configured);
  state.voiceEnabled = s.voice.enabled;
  state.launchAtLogin = s.ui.launchAtLogin;
  const models = state.info.voiceModels || [];
  const modelRows = models.map((model) => `
    <div class="kv"><span>${esc(model.name)}</span><b>${model.installed ? fmtBytes(model.bytes) : '未安装'}</b></div>`).join('');
  const permission = [
    ['ask', '每次询问', '执行前请求确认'],
    ['standard', '工作目录内自动', '允许在工作目录内自动执行'],
    ['full', '不限制', '允许访问工作目录以外的位置']
  ].map(([value, name, detail]) => `<label class="permission-choice">
    <input type="radio" name="permission" value="${value}" ${s.permission === value ? 'checked' : ''}>
    <span>${name}<small>${detail}</small></span>
  </label>`).join('');
  return `
  <div class="settings-grid">
    <section data-title="通用">
      <h3>这台电脑</h3>
      <div class="pref-group">
        <div class="pref-row"><label for="s-desktopName">桌面名称<small>显示在手机的连接信息中</small></label>
          <input id="s-desktopName" value="${esc(s.desktopName)}"></div>
        <div class="pref-row"><label for="s-workspaceRoot">工作目录</label>
          <div class="path-control"><input id="s-workspaceRoot" value="${esc(s.workspaceRoot)}" spellcheck="false">
            <button class="btn small" data-act="choose-workspace">选择…</button>
            <button class="btn small ghost" data-act="open-workspace">打开</button>
          </div>
        </div>
      </div>
      <h3 id="permissions-title">默认权限</h3>
      <div class="pref-group" role="radiogroup" aria-labelledby="permissions-title">${permission}</div>
    </section>
    <section data-title="网络">
      <h3>局域网</h3>
      <div class="pref-group">
        <div class="pref-row"><label for="s-net-port">连接端口</label><input id="s-net-port" type="number" min="1024" max="65535" value="${esc(s.network.port)}"></div>
      </div>
      <h3>外网访问 <small>可选</small></h3>
      <div class="pref-group">
        <div class="pref-row"><label for="s-net-public">消息地址</label><input id="s-net-public" placeholder="https://home.example.com" value="${esc(s.network.publicUrl)}"></div>
        <div class="pref-row"><label for="s-net-voice">语音地址</label><input id="s-net-voice" placeholder="https://voice.example.com:48093" value="${esc(s.network.voicePublicUrl)}"></div>
      </div>
      <p class="hint">手机优先通过局域网连接。语音需要单独的 HTTPS 入口。</p>
    </section>
    <section data-title="模型">
      <h3>对话</h3>
      <div class="pref-group">
        <div class="pref-row"><label for="s-conversation-mode">对话模式 <span tabindex="0" aria-label="对话模式说明" title="自动路由按内容选择 LLM 或 Agent。配置完整后可选择全部模式，保存后生效。">?</span></label>
          <select id="s-conversation-mode">
            ${[['auto', '自动路由'], ['llm', '仅 LLM'], ['agent', '仅 Agent']].map(([value, label]) => `<option value="${value}" ${mode === value ? 'selected' : ''} ${!configured && value !== 'agent' ? 'disabled' : ''}>${label}</option>`).join('')}
          </select>
        </div>
      </div>
      <h3>语言模型 <small id="s-model-configured">${configured ? '已配置' : '未配置'}</small></h3>
      <div class="pref-group">
        <div class="pref-row"><label for="s-model-url">API 地址</label><input id="s-model-url" placeholder="https://api.deepseek.com/v1" value="${esc(s.model.url)}"></div>
        <div class="pref-row"><label for="s-model-name">模型名称</label><input id="s-model-name" placeholder="deepseek-flash" value="${esc(s.model.model)}"></div>
        <div class="pref-row"><label for="s-model-key">API Key</label><input id="s-model-key" type="password" autocomplete="off" placeholder="${s.model.hasKey ? '已保存，留空表示不修改' : '未设置'}"></div>
        ${s.model.hasKey ? '<div class="pref-row"><button class="btn small ghost" data-act="clear-model">清除模型配置</button></div>' : ''}
      </div>
    </section>
    <section data-title="语音">
      <h3>通话</h3>
      <div class="pref-group">
        <div class="pref-row"><span>启用语音服务</span>
          <button class="toggle ${s.voice.enabled ? 'on' : ''}" id="s-voice-toggle" role="switch" aria-label="启用语音服务" aria-checked="${s.voice.enabled}" data-act="voice-toggle"></button></div>
        <div class="pref-row"><label for="s-voice-stt">语音识别</label>
          <select id="s-voice-stt">
            <option value="local-qwen" ${s.voice.stt === 'local-qwen' ? 'selected' : ''}>本地 Qwen3-ASR</option>
            <option value="local-whisper" ${s.voice.stt === 'local-whisper' ? 'selected' : ''}>本地 Whisper</option>
            <option value="cloud" ${s.voice.stt === 'cloud' ? 'selected' : ''}>云端接口</option>
          </select></div>
        <div class="pref-row"><label for="s-voice-tts">语音合成</label>
          <select id="s-voice-tts">
            <option value="local-qwen" ${s.voice.tts === 'local-qwen' ? 'selected' : ''}>本地 Qwen3-TTS</option>
            <option value="cloud" ${s.voice.tts === 'cloud' ? 'selected' : ''}>云端接口</option>
          </select></div>
      </div>
      <h3>本地模型 <button class="btn small" data-act="open-models">打开模型目录</button></h3>
      <div class="pref-group">${modelRows || '<div class="pref-row">未检测到模型</div>'}</div>
    </section>
    <section data-title="启动">
      <h3>登录与启动</h3>
      <div class="pref-group">
        <div class="pref-row"><span>开机启动<small>关闭窗口后，工作台仍会在后台运行</small></span>
          <button class="toggle ${s.ui.launchAtLogin ? 'on' : ''}" role="switch" aria-label="开机启动" aria-checked="${s.ui.launchAtLogin}" data-act="launch-toggle"></button></div>
      </div>
      <h3>关于统子哥</h3>
      <div class="pref-group">
        <div class="pref-row"><span>工作台版本</span><span>${esc(state.info.app.version)}</span></div>
        <div class="pref-row"><span>Electron</span><span>${esc(state.info.app.electron)}</span></div>
      </div>
    </section>
  </div>`;
}

// Draft availability is presentation only; saveSettings and the plugin enforce the same policy.
function syncConversationModeOptions() {
  const select = $('#s-conversation-mode');
  if (!select) return;
  const configured = modeConfig.hasLlmConfiguration({
    url: $('#s-model-url').value,
    model: $('#s-model-name').value,
    key: $('#s-model-key').value,
    hasKey: state.info.settings.model.hasKey
  });
  select.value = modeConfig.normalizeMode(select.value, configured);
  for (const option of select.options) option.disabled = option.value !== 'agent' && !configured;
  $('#s-model-configured').textContent = `${configured ? '已配置' : '未配置'}（未保存）`;
}

document.addEventListener('input', event => {
  if (event.target.matches('#s-model-url, #s-model-name, #s-model-key')) syncConversationModeOptions();
});
document.addEventListener('change', event => {
  if (event.target.matches('#s-conversation-mode')) syncConversationModeOptions();
});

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
  bar.setAttribute('aria-expanded', String(state.diagOpen));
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
  const voiceNeedsRestart = ['error', 'missing'].includes(state.info?.voice?.status);
  detail.innerHTML = items.map((item) => `
    <div><span>${esc(item.label)}</span><span>${item.ok ? '✓ ' : '✕ '}${esc(item.detail)}</span>
      ${item.id === 'voice' && !item.ok && voiceNeedsRestart
        ? '<button class="btn small" data-act="restart" data-name="voice" title="重启工作台全部服务">重启全部服务</button>'
        : ''}
    </div>`).join('');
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

function agentStatusRows(agent) {
  const view = agentState(agent);
  return `<h3>状态</h3>
    <div class="kv"><span>安装</span><b>${agent.installationKnown ? agent.installed ? '已安装' : '未安装' : '检查中'}</b></div>
    <div class="kv"><span>运行</span><b>${agent.running ? '已运行' : agent.surface === 'cli' ? '按需启动' : '未运行'}</b></div>
    <div class="kv"><span>连接</span><div><b>${esc(view.label)}</b><span class="status-reason">${esc(view.detail)}</span></div></div>
    <div class="kv"><span>发送</span><b>${view.canSend ? '可发送' : '不可发送'}</b></div>
`;
}

/* ---------------- drawer ---------------- */

function openDrawer(html) {
  characterDraft = null;
  $('#drawer-body').classList.remove('agent-details', 'character-details');
  $('#drawer-body').innerHTML = html;
  $('#agent-drawer').hidden = false;
}

function closeDrawer() {
  characterDraft = null;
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

    <div class="drawer-section agent-status-rows" data-agent-status-id="${esc(fresh.id)}">${agentStatusRows(fresh)}</div>

    <div class="form-foot" style="margin-top:24px">
      <button class="btn ghost" data-act="drawer-close">取消</button>
      <button class="btn primary" data-act="agent-save" data-id="${esc(fresh.id)}">保存</button>
    </div>
  `);
  $('#drawer-body').classList.add('agent-details');
}

let characterDraft = null;
async function openCharacterDrawer(id) {
  const detail = await api.readCharacter(id);
  if (!detail) return;
  const options = current => `<option value="">使用头像</option>` + (detail.actions || []).map(action => `<option value="${esc(action.id)}" ${action.id === current ? 'selected' : ''}>${esc(action.label)}</option>`).join('');
  const labels = { idle: '待机', listening: '聆听', thinking: '思考', working: '工作', speaking: '说话', done: '完成', error: '出错', rest: '休息' };
  openDrawer(`
    <div class="drawer-head"><h2>${esc(detail.name)}</h2><button class="icon-btn" aria-label="关闭详情" data-act="drawer-close">✕</button></div>
    <div class="character-identity">
      <div class="character-avatar state-preview" id="d-char-avatar">${characterMedia(detail.avatar, detail.fallbackAvatar)}<button class="icon-btn media-edit" aria-label="更换头像" title="上传 PNG、JPEG、WebP 或 GIF 头像，最大 20 MB" data-act="char-media" data-kind="avatar">✎</button></div>
      <div><div class="field"><label for="d-char-name">名字</label><input id="d-char-name" maxlength="40" value="${esc(detail.name)}"></div>
      <div class="field"><label for="d-char-tags">人物标签</label><input id="d-char-tags" value="${esc((detail.tags || []).join('，'))}" placeholder="用逗号分隔"></div></div>
    </div>
    <div class="drawer-section"><h3>音色</h3><div class="voice-editor"><audio id="d-char-audio" controls src="${esc(detail.voiceUrl || '')}" ${detail.voiceUrl ? '' : 'hidden'}></audio>
      <button class="btn small" data-act="char-media" data-kind="voice" title="WAV 或 MP3，最大 20 MB">${detail.voiceUrl ? '更换音色' : '上传音色'}</button></div>
      <div class="field"><label for="d-char-voice-text">参考音频对应文字</label><input id="d-char-voice-text" maxlength="500" value="${esc(detail.voice?.text || '')}"></div>
    </div>
    <div class="drawer-section"><h3>基础状态动画</h3><div class="character-states">
      ${Object.entries(labels).map(([key,label]) => `<div class="character-state" data-state-card="${key}">
        <div class="state-preview"><div class="state-media" id="d-char-preview-${key}">${characterMedia(detail.previewMedia?.[key] || detail.avatar, detail.avatar)}</div>
          <button class="icon-btn media-edit" aria-label="更换${label}动画" title="PNG、JPEG、WebP、GIF 或 MP4，最大 20 MB" data-act="char-media" data-kind="${key}">✎</button></div>
        <label for="d-char-state-${key}">${label}</label><select id="d-char-state-${key}" data-state="${key}">${options(detail.states?.[key])}</select>
        <button class="btn ghost small state-reset" data-act="char-reset-media" data-kind="${key}" ${detail.media?.[key] ? '' : 'hidden'}>使用基础动作</button>
      </div>`).join('')}
    </div></div>
    <div class="drawer-section"><h3><label for="d-char-persona">人物设定技能</label></h3><textarea id="d-char-persona" maxlength="40000">${esc(detail.personaText)}</textarea></div>
    <div class="drawer-section"><h3><label for="d-char-skills">人物交流技能</label></h3><textarea id="d-char-skills" maxlength="40000">${esc(detail.skillsText)}</textarea></div>
    ${detail.attribution ? `<div class="character-attribution">${esc(detail.attribution)}${detail.sourceUrl ? ` · <button class="btn ghost small" data-act="open-link" data-url="${esc(detail.sourceUrl)}">素材来源</button>` : ''}</div>` : ''}
    <div class="form-foot"><button class="btn ghost" data-act="drawer-close">取消</button><button class="btn primary" data-act="char-save" data-id="${esc(detail.id)}">保存</button></div>
  `);
  characterDraft = { id, detail, media: {}, avatar: undefined, voiceAudio: undefined };
  $('#drawer-body').classList.add('character-details');
}

function updateCharacterPreview(key) {
  if (!characterDraft) return;
  const draft = characterDraft, select = $(`[data-state="${key}"]`);
  const uploaded = Object.hasOwn(draft.media, key) ? draft.media[key] : draft.detail.media?.[key];
  const action = draft.detail.actions.find(action => action.id === select.value);
  const avatar = draft.avatar || draft.detail.avatar || draft.detail.fallbackAvatar;
  const url = uploaded ? draft.media[key] || draft.detail.previewMedia[key] : action?.url || avatar;
  $(`#d-char-preview-${key}`).innerHTML = characterMedia(url, avatar);
  $(`[data-state-card="${key}"] .state-reset`).hidden = !uploaded;
}

function pickCharacterMedia(kind) {
  const draft = characterDraft;
  if (!draft) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = kind === 'voice' ? '.wav,.mp3' : kind === 'avatar' ? '.png,.jpg,.jpeg,.webp,.gif' : '.png,.jpg,.jpeg,.webp,.gif,.mp4';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file || characterDraft !== draft) return;
    if (!file.size || file.size > 20 * 1024 * 1024) { toast('请选择 20 MB 以内的有效文件'); return; }
    const types = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif', mp4:'video/mp4', wav:'audio/wav', mp3:'audio/mpeg' };
    const extension = file.name.split('.').pop().toLowerCase();
    const mime = types[extension];
    if (!mime || (kind === 'voice' ? !mime.startsWith('audio/') : mime.startsWith('audio/') || (kind === 'avatar' && mime.startsWith('video/')))) { toast('文件格式不支持'); return; }
    let objectUrl;
    try {
      objectUrl = URL.createObjectURL(file);
      // Decode before accepting the draft, so invalid media never replaces the current preview.
      await new Promise((resolve, reject) => {
        const media = document.createElement(mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'img');
        const timer = setTimeout(() => finish(new Error('素材读取超时')), 10000);
        const finish = error => { clearTimeout(timer); media.onload = media.onloadeddata = media.onerror = null; media.removeAttribute('src'); if (media.load) media.load(); error ? reject(error) : resolve(); };
        media.onload = () => finish(); media.onloadeddata = () => finish(); media.onerror = () => finish(new Error('无法播放该素材，请检查文件编码'));
        media.preload = 'auto'; media.src = objectUrl;
      });
      const data = await new Promise((resolve,reject) => { const reader = new FileReader(); reader.onload = () => resolve(`data:${mime};base64,${String(reader.result).split(',')[1]}`); reader.onerror = () => reject(new Error('文件读取失败')); reader.readAsDataURL(file); });
      if (characterDraft !== draft) return;
      if (kind === 'voice') { draft.voiceAudio = data; const audio = $('#d-char-audio'); audio.src = data; audio.hidden = false; }
      else if (kind === 'avatar') {
        draft.avatar = data;
        $('#d-char-avatar img').src = data;
        $$('[data-state]').forEach(select => updateCharacterPreview(select.dataset.state));
      } else { draft.media[kind] = data; updateCharacterPreview(kind); }
    } catch (error) { toast(error.message || '素材读取失败'); }
    finally { if (objectUrl) URL.revokeObjectURL(objectUrl); }
  };
  input.click();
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
  'agent-connect': async (el) => {
    state.info = await api.connectAgent(el.dataset.id);
    renderAll();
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
  'open-link': el => api.openExternal(el.dataset.url),
  'character-open': (el) => openCharacterDrawer(el.dataset.id),
  'char-media': el => pickCharacterMedia(el.dataset.kind),
  'char-reset-media': el => { if (characterDraft) { characterDraft.media[el.dataset.kind] = ''; updateCharacterPreview(el.dataset.kind); } },
  'char-save': async el => {
    if (!characterDraft || el.disabled) return;
    const draft = characterDraft;
    const states = {};
    $$('[data-state]').forEach(select => { states[select.dataset.state] = select.value; });
    el.disabled = true;
    try {
      await api.saveCharacter(draft.id, {
        name: $('#d-char-name').value.trim(), tags: $('#d-char-tags').value.split(/[,，]/).map(v => v.trim()).filter(Boolean),
        personaText: $('#d-char-persona').value, skillsText: $('#d-char-skills').value,
        voice: { text: $('#d-char-voice-text').value }, states, media: draft.media,
        ...(draft.avatar !== undefined ? { avatar: draft.avatar } : {}),
        ...(draft.voiceAudio !== undefined ? { voiceAudio: draft.voiceAudio } : {})
      });
      state.info = await api.info();
      if (characterDraft === draft) closeDrawer();
      renderAll(); toast('角色已保存');
    } finally { el.disabled = false; }
  },
  'drawer-close': closeDrawer,
  'clear-model': async el => {
    if (el.disabled) return;
    el.disabled = true;
    try {
      state.info = await api.saveSettings({ clearModel: true });
      renderAll();
      toast('模型配置已清除');
    } finally { el.disabled = false; }
  },
  'save-settings': async () => {
    syncConversationModeOptions();
    const value = {
      desktopName: $('#s-desktopName').value.trim(),
      workspaceRoot: $('#s-workspaceRoot').value.trim(),
      permission: $('input[name=permission]:checked').value,
      network: {
        port: Number($('#s-net-port').value),
        publicUrl: $('#s-net-public').value.trim(),
        voicePublicUrl: $('#s-net-voice').value.trim()
      },
      conversationMode: $('#s-conversation-mode').value,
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
  'voice-toggle': (el) => {
    state.voiceEnabled = !state.voiceEnabled;
    el.classList.toggle('on', state.voiceEnabled);
    el.setAttribute('aria-checked', String(state.voiceEnabled));
  },
  'launch-toggle': (el) => {
    state.launchAtLogin = !state.launchAtLogin;
    el.classList.toggle('on', state.launchAtLogin);
    el.setAttribute('aria-checked', String(state.launchAtLogin));
  },
  'open-models': () => api.openPath(`${state.info.link?.endpoint ? '' : ''}`).catch(() => {}),
  'choose-workspace': async () => {
    const field = $('#s-workspaceRoot');
    const selected = await api.selectDirectory(field.value);
    if (selected) field.value = selected;
  },
  'open-workspace': () => api.openPath($('#s-workspaceRoot').value.trim()).catch((error) => toast(String(error.message || error))),
  'open-path': (el) => api.openPath(el.dataset.path).catch((error) => toast(String(error.message || error))),
  'restart': async (el) => {
    toast('正在重启…');
    state.info = await api.restart(el.dataset.name);
    renderAll({ preserveSettings: true });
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

function renderTriggers(pages) {
  const agents = state.info.agents.filter(a => a.installed);
  const signature = JSON.stringify(agents.map(a => [a.id, a.name, a.workspace]));
  if ($('#trigger-list')?.dataset.agents === signature) return;
  const draft = $('#trigger-name')?.value || '';
  pages.innerHTML = `
    <section class="trigger-layout">
      <div class="card-block">
        <div class="field"><label for="trigger-name">名称</label>
          <input id="trigger-name" maxlength="60" placeholder="例如，企微助手"></div>
        <div class="field"><label for="trigger-agent">Agent</label>
          <select id="trigger-agent">${agents.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('') || '<option>暂无已安装的 Agent</option>'}</select></div>
        <div class="field"><label for="trigger-dir">工作目录</label>
          <div class="row"><input id="trigger-dir" readonly value="${esc(agents[0]?.workspace)}">
          <button class="btn ghost" data-act="trigger-dir">选择目录</button></div></div>
        <div class="field"><label for="trigger-kind">接入方式</label>
          <select id="trigger-kind"><option value="ws">通用 WebSocket</option></select></div>
        <div id="channel-fields"></div>
        <button id="channel-test" hidden class="btn ghost" data-act="trigger-test">测试连接</button>
        <button class="btn primary" data-act="trigger-create" ${agents.length ? '' : 'disabled'}>创建触发器</button>
      </div>
      <div id="trigger-list"></div>
    </section>`;
  $('#trigger-list').dataset.agents = signature;
  $('#trigger-name').value = draft;
  $('#trigger-agent').onchange = event => {
    $('#trigger-dir').value = agents.find(a => a.id === event.target.value)?.workspace || '';
  };
  refreshTriggers().catch(error => toast(error.message));
}

function triggerStatus(item) {
  const task = item.waiting ? '等待答复' : item.running ? '执行中' : '空闲';
  return [item.online ? 'Agent 在线' : 'Agent 离线', item.enabled===false?'已停用':item.channel ? '渠道 '+item.channel+' · WS '+(item.connected?'已连接':'未连接') : item.connected + ' 个连接', task, '排队 ' + item.pending].join(' · ');
}

setInterval(async () => {
  const list = $('#trigger-list');
  if (!list || document.hidden) return;
  try {
    const { items } = await api.triggers();
    for (const item of items) {
      const node = list.querySelector('[data-trigger-status="' + item.id + '"]');
      if (node) node.textContent = triggerStatus(item);
    }
  } catch { /* Refresh on next tick. */ }
}, 2500);

function integrationFields(plugin, edit=false) {
  return (plugin?.fields||[]).map(f=>`<label class="field">${esc(f.label)}
    <input data-config="${esc(f.key)}" type="${f.private?'password':'text'}" autocomplete="off"
      maxlength="2048" placeholder="${edit?'留空保留原值':'请输入 '+esc(f.label)}"></label>`).join('');
}

function channelValues(root) {
  return Object.fromEntries($$('[data-config]',root).map(el=>[el.dataset.config,el.value.trim()]));
}

function initChannelForm(catalog) {
  const select=$('#trigger-kind');
  if (!select || select.dataset.ready) return;
  select.dataset.ready='1';
  for(const p of catalog)select.add(new Option(p.label,p.id));
  select.onchange=()=>{
    $('#channel-fields').innerHTML=integrationFields(catalog.find(p=>p.id===select.value));
    $('#channel-test').hidden=select.value==='ws';
  };
}

function channelControls(item,plugin) {
  const btn=(action,label)=>`<button class="btn small" data-act="trigger-manage" data-op="${action}" data-id="${esc(item.id)}">${label}</button>`;
  return `<div class="trigger-row">
    ${item.kind!=='ws'?'':`<code>${esc(item.id)}</code><button class="btn small" data-act="trigger-copy">复制 ID</button>
    <button class="btn small" data-act="trigger-secret" data-id="${esc(item.id)}">复制密钥</button>`}
    ${item.enabled===false?btn('enable','启用'):btn('disable','停用')}
    ${plugin?(item.enabled===false?btn('settings','修改配置'):btn('restart','重新连接')):''}
    ${btn('logs','日志')}
    <button class="btn small" data-act="trigger-remove" data-id="${esc(item.id)}">删除</button>
  </div>
  <div class="channel-editor" hidden>${integrationFields(plugin,true)}${btn('edit','验证并保存')}</div>
  <pre class="channel-log" hidden></pre>`;
}

async function refreshTriggers() {
  const list = $('#trigger-list');
  const { url, items, catalog=[] } = await api.triggers();
  if (!list?.isConnected) return;
  initChannelForm(catalog);
  list.innerHTML = `
    <div class="trigger-row"><code>${esc(url || 'WS 未监听，请检查 34210 端口并重启工作台')}</code>
      ${url ? '<button class="btn small" data-act="trigger-copy">复制地址</button>' : ''}</div>
    ${items.map(item => {
      const plugin=catalog.find(p=>p.id===item.kind);
      return `<article class="card-block">
        <h3>${esc(item.name)} · ${esc(state.info.agents.find(a => a.id === item.agentId)?.name || item.agentId)}</h3>
        <div class="desc">${esc(plugin?.label||'通用 WebSocket')} · ${esc(item.workspace)}</div>
        <div class="desc" data-trigger-status="${esc(item.id)}">${esc(triggerStatus(item))}</div>
        ${channelControls(item,plugin)}
      </article>`;
    }).join('') || '<div class="muted">暂无触发器</div>'}`;
}

Object.assign(actions,{
  'trigger-test':async button=>{
    button.disabled=true;
    try {
      await api.manageTrigger('check',{kind:$('#trigger-kind').value,values:channelValues($('#channel-fields'))});
      toast('连接验证通过');
    } finally {button.disabled=false;}
  },
  'trigger-manage':async button=>{
    const {id,op}=button.dataset;
    const article=button.closest('article');
    const editor=$('.channel-editor',article);
    if(op==='settings'){editor.hidden=!editor.hidden;return;}
    button.disabled=true;
    try{
      const result=await api.manageTrigger(op,{id,values:channelValues(editor)});
      if(op==='logs'){
        const log=$('.channel-log',article);
        log.hidden=!log.hidden;
        log.textContent=result.map(x=>[new Date(x.at).toLocaleString(),x.event,x.ref,x.code].filter(Boolean).join('  ')).join('\n')||'暂无日志';
        return;
      }
      await refreshTriggers();
      if(op==='edit')toast('配置已保存，可启用渠道');
    } finally {button.disabled=false;}
  }
});
Object.assign(actions, {
  'trigger-dir': async () => {
    const input = $('#trigger-dir');
    const selected = await api.selectDirectory(input.value);
    if (selected) input.value = selected;
  },
  'trigger-create': async button => {
    button.disabled = true;
    const name = $('#trigger-name');
    try {
      await api.createTrigger({ kind: $('#trigger-kind').value, values:channelValues($('#channel-fields')), name: name.value, agentId: $('#trigger-agent').value, workspace: $('#trigger-dir').value });
      name.value = '';
      $('#channel-fields').querySelectorAll('input').forEach(el=>el.value='');
      await refreshTriggers();
    } finally { button.disabled = false; }
  },
  'trigger-copy': async button => {
    await navigator.clipboard.writeText(button.parentNode.querySelector('code').textContent);
    toast('已复制');
  },
  'trigger-secret': async button => {
    await api.copyTriggerSecret(button.dataset.id);
    toast('密钥已复制，请妥善保管');
  },
  'trigger-remove': async button => {
    if (!confirm('删除触发器并断开连接？已提交给 Agent 的任务可能继续执行。')) return;
    await api.removeTrigger(button.dataset.id);
    await refreshTriggers();
  }
});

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
    if (nav.dataset.page === state.page) return;
    $('#pages').scrollTop = 0;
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
    document.body.innerHTML = `<pre style="padding:40px;font:13px/1.6 monospace">统子哥启动失败\n${esc(error.stack || error.message || error)}</pre>`;
  }
})();

api.onInfoChanged((info) => {
  state.info = info;
  if (state.page === 'settings' && $('.preferences')) {
    renderRail();
    renderServiceStrip();
  } else renderAll({ preserveSettings: true });
});

api.onLinkChanged((link) => {
  if (!state.info) return;
  const addressChanged = state.info.link.endpoint !== link.endpoint;
  state.info.link = link;
  if (state.page === 'chat') renderAll({ preserveSettings: true });
  else {
  renderRail();
  renderServiceStrip();
  updatePhone();
  }
  if (link.paired) closeQr();
  else if (addressChanged && !$('#qr-modal').hidden) void openQr();
});

// 服务和网络可在启动后改变，独立复检，不依赖当前页面或手机绑定状态。
setInterval(() => { if (state.info) void loadDiagnostics(); }, 10000);

let statusRefreshing = false;
setInterval(async () => {
  if (statusRefreshing || !state.info || state.page !== 'agents' || !$('#agent-drawer').hidden) return;
  statusRefreshing = true;
  try {
    const status = await api.phoneStatus();
    if (state.page === 'agents') {
      Object.assign(state.info.link, status);
      updatePhone();
    }
  } catch { /* Keep the last visible state. */ }
  finally { statusRefreshing = false; }
}, 10000);

// Missing/unsupported motion falls back to the character's still image.
document.addEventListener('error', event => {
  const node = event.target;
  if (!node.matches?.('[data-fallback]')) return;
  const fallback = node.dataset.fallback;
  if (!fallback || node.src === fallback) return;
  const image = document.createElement('img'); image.alt = '人物形象'; image.src = fallback;
  node.replaceWith(image);
}, true);
document.addEventListener('change', event => {
  const key = event.target.dataset.state;
  if (key && characterDraft) { characterDraft.media[key] = ''; updateCharacterPreview(key); }
});
document.addEventListener('keydown', event => {
  if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('.char-card')) {
    event.preventDefault(); openCharacterDrawer(event.target.dataset.id).catch(error => toast(error.message));
  }
});
