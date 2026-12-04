/* Desktop presentation of the existing agent-link conversation. No capability routing here. */
(() => {
  const api = window.workbench;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let root, info, selected = '', rows = [], status = {}, busy = false, polling = false;
  let recorder, stream, recordingAt = 0, recordTimer, recordingCancelled = false, recordAgent = '';
  let call, callGeneration = 0;
  const urls = new Map(), drafts = new Map(), hidden = new Set(), seen = new Map();
  let calls = [];
  let fingerprint = '';
  const handled = new Set();
  const promptDialog = document.createElement('dialog'); promptDialog.className = 'chat-prompt'; document.body.appendChild(promptDialog);
  promptDialog.addEventListener('click', event => { const button = event.target.closest('button'); if (button?.dataset.decision || button?.dataset.answer) void submitPrompt(button); });
  try { calls = JSON.parse(localStorage.getItem('desktop-agent-calls.v1') || '[]'); if (!Array.isArray(calls)) calls = []; } catch {}
  const agents = () => (info?.agents || []).filter(a => a.enabled && a.installed);
  const agent = () => agents().find(a => a.id === selected);
  const label = row => row.type === 'image' ? '[图片]' : row.type === 'audio' ? '[语音]' : row.type === 'file' ? '[文件]' : row.text || '';
  const fail = error => window.chatToast(String(error?.message || error).replace(/^Error invoking remote method '[^']+': /, ''));
  function mediaStop() {
    recordingCancelled = true;
    if (recorder?.state === 'recording') recorder.stop();
    stream?.getTracks().forEach(t => t.stop()); stream = undefined;
    clearTimeout(recordTimer);
  }
  async function tick() {
    if (polling || !info) return;
    polling = true;
    try {
      const [page, current] = await Promise.all([api.chatHistory(), api.chatStatus()]);
      rows = page.messages || []; status = current;
      const next = JSON.stringify([rows, status.activityByAgent, status.agents]);
      if (fingerprint !== next) {
        fingerprint = next;
        renderList(); renderMessages(); renderStatus();
      }
      renderStatus();
      if (root?.isConnected) root.querySelector('[data-chat-error]').textContent = '';
      const pending = rows.find(m => ['approval', 'question'].includes(m.type) && unresolved(m) && !handled.has(m.id));
      if (!promptDialog.open && pending) showPrompt(pending);
      if (promptDialog.open && !unresolved(rows.find(m => m.id === promptDialog.dataset.message) || {})) promptDialog.close();
    } catch { if (root?.isConnected) root.querySelector('[data-chat-error]').textContent = '暂时无法连接本地服务，正在重试'; }
    finally { polling = false; }
  }
  function renderList() {
    if (!root) return;
    root.querySelector('.chat-friends').innerHTML = agents().map(a => {
      const history = rows.filter(m => m.agent === a.id), last = history.at(-1);
      const unread = a.id !== selected && history.some(m => m.direction === 'out' && m.seq > (seen.get(a.id) || 0));
      return `<button class="chat-friend ${a.id === selected ? 'active' : ''}" data-chat-agent="${escape(a.id)}"><b>${escape(a.name)}${unread ? ' · ●' : ''}</b><span>${escape(last ? label(last).slice(0, 60) : '开始聊天')}</span></button>`;
    }).join('') || '<div class="chat-empty">暂无已启用的 Agent</div>';
  }
  function renderStatus() {
    if (!root) return;
    const a = agent();
    root.querySelector('[data-chat-name]').textContent = a?.name || '选择 Agent';
    const activity = status.activityByAgent?.[selected];
    const thinking = activity?.state === 'thinking' && Date.now() - activity.updatedAt < 120000;
    const latest = rows.filter(m => m.agent === selected && m.source).at(-1);
    const origin = latest?.source?.target === 'agent' ? `桌面 Agent · ${latest.source.backend || ''}` : latest ? '快速回复' : '自动路由';
    const remote = status.agents?.find(item => item.id === selected);
    const connection = remote?.state === 'ready' ? (thinking ? '思考中…' : '已连接') : remote?.state === 'error' ? '连接异常' : '等待接入';
    root.querySelector('[data-chat-status]').textContent = `${connection} · ${origin}`;
  }
  function unresolved(row) {
    const id = row.approvalId || row.requestId;
    return row.status === 'pending' && !rows.some(m => m.id !== row.id && ((row.approvalId && m.type === 'approval-result' && m.approvalId === id) || (row.requestId && m.type === 'question-result' && m.requestId === id)));
  }
  function messageHtml(row) {
    const file = row.attachments?.[0], url = file && urls.get(file.id);
    let body = `<div class="chat-text">${escape(row.text)}</div>`;
    if (file && urls.get(file.id) === null) body = `<button class="btn ghost" data-chat-retry="${escape(file.id)}">附件加载失败，重试</button>`;
    else if (file && row.type === 'image') body = url ? `<button class="chat-image-button" data-chat-preview="${escape(file.id)}"><img class="chat-image" src="${url}" alt="图片"></button>` : '<span>图片加载中…</span>';
    else if (file && row.type === 'audio') body = url ? `<audio controls src="${url}"></audio>` : '<span>语音加载中…</span>';
    else if (file && row.type === 'file') body = `<button class="btn ghost" data-chat-save="${escape(file.id)}" data-name="${escape(file.name)}">${escape(file.name)} · ${Math.ceil(file.size / 1024)} KB ↓</button>`;
    if (row.type === 'approval' || row.type === 'question') {
      body = `<b>${escape(row.title || row.text)}</b><p class="chat-text">${escape(row.reason || '')}</p>`;
      if (unresolved(row)) body += `<button class="btn primary" data-chat-prompt="${escape(row.id)}">查看并答复</button>`;
      else body += '<span class="muted">已处理或已过期</span>';
    }
    const source = row.source ? row.source.target === 'agent' ? `桌面 Agent · ${row.source.backend || ''}` : '快速回复' : '';
    return `<article class="chat-message ${row.direction === 'in' ? 'mine' : ''}" data-message="${escape(row.id)}"><div class="chat-bubble">${body}</div><small>${escape(new Date(row.at).toLocaleString())} ${row.direction === 'in' ? row.read ? '已读' : '未读' : escape(source)}</small><div class="chat-message-actions"><button data-chat-copy="${escape(row.id)}">复制</button><button data-chat-hide="${escape(row.id)}">删除</button></div></article>`;
  }
  async function loadMedia(file) {
    if (urls.has(file.id)) return;
    urls.set(file.id, '');
    try {
      const data = await api.chatFile(file.id);
      // Never render active document formats as images or executable HTML.
      const mime = /^(image\/(png|jpeg|gif|webp|avif)|audio\/[\w.+-]+)$/.test(data.mime) ? data.mime : 'application/octet-stream';
      urls.set(file.id, URL.createObjectURL(new Blob([data.bytes], { type: mime })));
      if (root?.isConnected) renderMessages();
    } catch { urls.set(file.id, null); if (root?.isConnected) renderMessages(); }
  }
  function renderMessages() {
    if (!root) return;
    const container = root.querySelector('.chat-messages');
    const bottom = container.scrollHeight - container.clientHeight - container.scrollTop < 60;
    const items = rows.filter(m => m.agent === selected && !hidden.has(m.id));
    seen.set(selected, Math.max(seen.get(selected) || 0, ...items.map(m => m.seq)));
    const visible = items.map(row => ({ key: row.id, at: row.at, signature: JSON.stringify([row, row.attachments?.[0] && urls.get(row.attachments[0].id), ['approval', 'question'].includes(row.type) && unresolved(row)]), html: messageHtml(row) }));
    for (const c of calls.filter(c => c.agent === selected)) visible.push({ key: `call-${c.at}`, at: c.at, signature: JSON.stringify(c), html: `<div class="chat-call-record">语音通话 · ${escape(c.result)} · ${c.duration} 秒 · ${escape(new Date(c.at).toLocaleString())}</div>` });
    visible.sort((a, b) => a.at - b.at);
    const keys = new Set(visible.map(item => item.key));
    for (const node of [...container.children]) if (!keys.has(node.dataset.key)) node.remove();
    visible.forEach((item, index) => {
      let node = [...container.children].find(n => n.dataset.key === item.key);
      if (!node || node.dataset.signature !== item.signature) {
        const template = document.createElement('template'); template.innerHTML = item.html;
        const next = template.content.firstElementChild; next.dataset.key = item.key; next.dataset.signature = item.signature;
        if (node) node.replaceWith(next); node = next;
      }
      if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
    });
    if (!visible.length) container.innerHTML = '<div class="chat-empty">发送消息，开始对话</div>';
    if (bottom) container.scrollTop = container.scrollHeight;
    for (const row of items) if (['image', 'audio'].includes(row.type) && row.attachments?.[0]) void loadMedia(row.attachments[0]);

  }
  function showPrompt(row) {
    const dialog = promptDialog;
    handled.add(row.id);
    dialog.dataset.message = row.id;
    dialog.innerHTML = `<form method="dialog"><h2>${escape(row.title || '需要你确认')}</h2><p class="chat-text">${escape(row.reason || '')}</p>${row.type === 'question' ? (row.questions || []).map(q => `<fieldset data-question="${escape(q.id)}"><legend>${escape(q.question)}</legend><p>${escape(q.detail || '')}</p>${(q.options || []).map(o => `<label><input type="${q.multiSelect ? 'checkbox' : 'radio'}" name="q-${escape(q.id)}" value="${escape(o.label)}">${escape(o.label)} <small>${escape(o.description || '')}</small></label>`).join('')}<textarea maxlength="2000" aria-label="${escape(q.question)}" placeholder="${q.options?.length ? '其他回答（可选）' : '输入你的回答'}"></textarea></fieldset>`).join('') : ''}<div class="chat-toolbar"><button class="btn ghost" value="cancel">关闭</button>${row.type === 'approval' ? '<button type="button" class="btn ghost" data-decision="deny">拒绝</button><button type="button" class="btn primary" data-decision="allow">允许</button>' : '<button type="button" class="btn ghost" data-answer="skip">跳过</button><button type="button" class="btn primary" data-answer="submit">提交</button>'}</div><p data-prompt-error role="alert"></p></form>`;
    dialog.showModal();
  }
  async function submitPrompt(button) {
    const dialog = button.closest('dialog'), row = rows.find(m => m.id === dialog.dataset.message);
    if (!row || !unresolved(row) || dialog.dataset.busy === '1') return;
    dialog.dataset.busy = '1';
    try {
      const answers = [...dialog.querySelectorAll('fieldset')].map(f => ({ id: f.dataset.question, selected: button.dataset.answer === 'skip' ? [] : [...f.querySelectorAll('input:checked')].map(i => i.value), ...(button.dataset.answer !== 'skip' && f.querySelector('textarea').value.trim() ? { custom: f.querySelector('textarea').value.trim() } : {}) }));
      await api.chatPrompt({ agent: row.agent, id: row.approvalId || row.requestId, kind: row.type, decision: button.dataset.decision, answers });
      dialog.close(); await tick();
    } catch (e) { dialog.querySelector('[data-prompt-error]').textContent = String(e.message || e); }
    finally { dialog.dataset.busy = ''; }
  }
  async function send(text, type = 'text', file, duration, target = selected) {
    if (!target) throw new Error('请选择 Agent');
    await api.chatSend({ agent: target, text, type, clientId: crypto.randomUUID(), ...(file ? { attachments: [file] } : {}), ...(duration ? { duration } : {}) });
    await tick();
  }
  async function sendText() {
    const input = root.querySelector('.chat-input'), text = input.value.trim(), target = selected;
    if (!text || busy) return;
    busy = true;
    try { await send(text, 'text', undefined, undefined, target); drafts.delete(target); if (target === selected) input.value = ''; }
    catch (e) { fail(e); }
    finally { busy = false; }
  }
  async function upload(file, type, duration, target = selected) {
    if (file.size > 25 * 1024 * 1024) throw new Error('文件超过 25 MB');
    const result = await api.chatUpload({ bytes: new Uint8Array(await file.arrayBuffer()), name: file.name || 'voice.webm', mime: file.type || 'application/octet-stream' });
    await send('', type, result.file, duration, target);
  }
  async function startRecording() {
    if (recorder || call) return;
    recordAgent = selected; if (!recordAgent) return;
    recordingCancelled = false; recorder = { state: 'requesting' };
    root.querySelector('[data-chat-record]').textContent = '取消录音';
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (recordingCancelled || !root?.isConnected || recordAgent !== selected) { media.getTracks().forEach(t => t.stop()); recorder = undefined; return; }
      stream = media;
      const chunks = [], target = recordAgent;
      const current = new MediaRecorder(media); recorder = current;
      recordingAt = Date.now();
      current.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      current.onstop = async () => {
        clearTimeout(recordTimer); media.getTracks().forEach(t => t.stop()); stream = undefined; recorder = undefined;
        if (root?.isConnected) root.querySelector('[data-chat-record]').textContent = '录音';
        if (recordingCancelled || !chunks.length) return;
        try { await upload(new File(chunks, 'voice.webm', { type: current.mimeType.split(';')[0] || 'audio/webm' }), 'audio', Math.max(1, Math.ceil((Date.now() - recordingAt) / 1000)), target); } catch (e) { fail(e); }
      };
      current.onerror = () => { recordingCancelled = true; mediaStop(); recorder = undefined; if (root?.isConnected) root.querySelector('[data-chat-record]').textContent = '录音'; fail(new Error('录音失败，请检查麦克风')); };
      current.start();
      root.querySelector('[data-chat-record]').textContent = '结束并发送';
      root.querySelector('[data-chat-cancel-record]').hidden = false;
      recordTimer = setTimeout(() => { if (current.state === 'recording') current.stop(); }, 60000);
    } catch (e) { recorder = undefined; mediaStop(); root.querySelector('[data-chat-record]').textContent = '录音'; fail(e); }
  }
  function endCall(result) {
    callGeneration++;
    if (!call) return;
    const current = call; call = undefined;
    current.pc?.close(); current.stream?.getTracks().forEach(t => t.stop());
    if (current.audio) { current.audio.pause(); current.audio.srcObject = null; }
    clearTimeout(current.timer);
    calls.push({ agent: current.agent, at: current.at, duration: current.connected ? Math.floor((Date.now() - current.connected) / 1000) : 0, result: result || (current.connected ? '已结束' : '已取消') });
    calls = calls.slice(-200);
    try { localStorage.setItem('desktop-agent-calls.v1', JSON.stringify(calls)); } catch { fail(new Error('通话记录保存失败')); }
    if (root?.isConnected) { root.querySelector('.chat-call').hidden = true; renderMessages(); }
  }
  async function startCall() {
    if (call || recorder || !selected) return;
    const generation = ++callGeneration;
    const current = { agent: selected, at: Date.now() }; call = current;
    const panel = root.querySelector('.chat-call'); panel.hidden = false;
    panel.querySelector('[data-call-state]').textContent = '正在连接…';
    current.timer = setTimeout(() => { if (call === current) { fail(new Error('语音连接超时')); endCall('未接通'); } }, 45000);
    try {
      const session = await api.chatVoice(current.agent);
      if (generation !== callGeneration) return;
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (generation !== callGeneration) { media.getTracks().forEach(t => t.stop()); return; }
      current.stream = media;
      const pc = new RTCPeerConnection({ iceServers: [] }); current.pc = pc;
      media.getTracks().forEach(t => pc.addTrack(t, media));
      current.audio = new Audio(); current.audio.autoplay = true;
      pc.ontrack = e => { current.audio.srcObject = e.streams[0]; void current.audio.play().catch(fail); };
      pc.onconnectionstatechange = () => {
        if (call !== current) return;
        if (pc.connectionState === 'connected') { clearTimeout(current.timer); current.connected ||= Date.now(); panel.querySelector('[data-call-state]').textContent = '通话中'; }
        else if (['failed', 'disconnected'].includes(pc.connectionState)) { fail(new Error('语音连接已断开')); endCall('连接中断'); }
      };
      const channel = pc.createDataChannel('chat');
      channel.onmessage = event => {
        if (call !== current) return;
        try { const envelope = JSON.parse(event.data), data = envelope.type === 'app-message' ? envelope.data : envelope;
          if (data.type === 'transcript') panel.querySelector('[data-call-transcript]').textContent = data.text || '';
          if (data.type === 'voice' && data.state === 'error') { fail(new Error('语音服务处理失败')); endCall('连接中断'); }
        } catch {}
      };
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise(resolve => { if (pc.iceGatheringState === 'complete') return resolve(); const timer = setTimeout(resolve, 8000); pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); } }); });
      if (generation !== callGeneration) return;
      const url = new URL(session.url), ticket = url.searchParams.get('ticket');
      const response = await fetch(`${url.origin}/offer`, { method: 'POST', headers: { Authorization: `Bearer ${ticket}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'offer', sdp: pc.localDescription.sdp }), signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error('语音连接失败');
      const answer = await response.json(); if (generation === callGeneration) await pc.setRemoteDescription(answer);
    } catch (e) { if (generation === callGeneration) { fail(e); endCall('未接通'); } }
  }
  window.DesktopChatView = {
    configure(value) {
      info = value;
      if (selected && !agents().some(a => a.id === selected)) {
        mediaStop(); selected = agents()[0]?.id || '';
        if (root) { root.querySelector('.chat-input').value = drafts.get(selected) || ''; renderMessages(); }
      }
    },
    mount(container, value) {
      info = value;
      if (root?.isConnected && root.parentElement === container) { renderList(); renderStatus(); return; }
      root = document.createElement('section'); root.className = 'desktop-chat';
      root.innerHTML = `<aside class="chat-friends" aria-label="Agent 会话"></aside><section class="chat-detail"><header class="chat-heading"><div><h2 data-chat-name></h2><small data-chat-status></small></div><button class="btn ghost" data-chat-call>语音通话</button></header><p data-chat-error role="status"></p><div class="chat-messages" aria-label="聊天消息"></div><div class="chat-call" hidden><b data-call-state></b><p data-call-transcript></p><button class="btn ghost" data-chat-mute>静音</button><button class="btn" data-chat-hangup>挂断</button></div><div class="chat-compose"><textarea class="chat-input" maxlength="500" aria-label="消息" placeholder="输入消息，Enter 发送，Shift+Enter 换行"></textarea><div class="chat-toolbar"><button class="btn ghost" data-chat-emoji>表情</button><button class="btn ghost" data-chat-image>图片</button><button class="btn ghost" data-chat-file>文件</button><button class="btn ghost" data-chat-record>录音</button><button class="btn ghost" data-chat-cancel-record hidden>取消录音</button><button class="btn primary" data-chat-send>发送</button></div><div class="chat-emojis" hidden>${'😀 😄 😂 🙂 😊 😍 🤔 👍 👏 🙏 🎉 ❤️'.split(' ').map(e => `<button data-emoji="${e}">${e}</button>`).join('')}</div></div></section><dialog class="chat-preview"><form method="dialog"><button class="btn ghost">关闭</button></form><img alt="图片预览"></dialog>`;
      container.replaceChildren(root);
      if (!agents().some(a => a.id === selected)) selected = agents()[0]?.id || '';
      root.querySelector('.chat-input').value = drafts.get(selected) || '';
      root.addEventListener('error', event => {
        if (!event.target.matches('img.chat-image, audio')) return;
        const row = rows.find(m => m.id === event.target.closest('[data-message]')?.dataset.message), id = row?.attachments?.[0]?.id;
        if (id) { const url = urls.get(id); if (url) URL.revokeObjectURL(url); urls.set(id, null); renderMessages(); }
      }, true);
      root.addEventListener('input', e => { if (e.target.matches('.chat-input')) drafts.set(selected, e.target.value); });
      root.addEventListener('keydown', e => { if (e.target.matches('.chat-input') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendText(); } });
      root.addEventListener('click', async e => {
        const button = e.target.closest('button'); if (!button) return;
        try {
          if (button.dataset.chatAgent) { mediaStop(); selected = button.dataset.chatAgent; root.querySelector('.chat-input').value = drafts.get(selected) || ''; renderList(); renderMessages(); renderStatus(); root.querySelector('.chat-messages').scrollTop = 1e9; }
          else if (button.hasAttribute('data-chat-send')) await sendText();
          else if (button.hasAttribute('data-chat-image') || button.hasAttribute('data-chat-file')) {
            const type = button.hasAttribute('data-chat-image') ? 'image' : 'file', target = selected;
            const input = document.createElement('input'); input.type = 'file'; if (type === 'image') input.accept = 'image/*';
            input.onchange = () => { if (input.files[0]) void upload(input.files[0], type, undefined, target).catch(fail); }; input.click();
          } else if (button.dataset.chatRetry) { urls.delete(button.dataset.chatRetry); renderMessages(); }
          else if (button.dataset.chatSave) { if (await api.chatSaveFile({ id: button.dataset.chatSave, name: button.dataset.name })) window.chatToast('附件已保存'); }
          else if (button.dataset.chatCopy) { const row = rows.find(m => m.id === button.dataset.chatCopy); await navigator.clipboard.writeText(label(row)); window.chatToast('已复制'); }
          else if (button.dataset.chatHide) { hidden.add(button.dataset.chatHide); renderMessages(); }
          else if (button.hasAttribute('data-chat-emoji')) root.querySelector('.chat-emojis').hidden = !root.querySelector('.chat-emojis').hidden;
          else if (button.dataset.emoji) { const input = root.querySelector('.chat-input'); input.value = (input.value + button.dataset.emoji).slice(0, 500); drafts.set(selected, input.value); input.focus(); }
          else if (button.dataset.chatPreview) { const preview = root.querySelector('.chat-preview'); preview.querySelector('img').src = urls.get(button.dataset.chatPreview); preview.showModal(); }
          else if (button.dataset.chatPrompt) showPrompt(rows.find(m => m.id === button.dataset.chatPrompt));
          else if (button.dataset.decision || button.dataset.answer) await submitPrompt(button);
          else if (button.hasAttribute('data-chat-cancel-record')) { mediaStop(); button.hidden = true; root.querySelector('[data-chat-record]').textContent = '录音'; }
          else if (button.hasAttribute('data-chat-record')) { if (recorder?.state === 'recording') { recorder.stop(); root.querySelector('[data-chat-cancel-record]').hidden = true; } else if (recorder) mediaStop(); else await startRecording(); }
          else if (button.hasAttribute('data-chat-call')) await startCall();
          else if (button.hasAttribute('data-chat-hangup')) endCall();
          else if (button.hasAttribute('data-chat-mute') && call?.stream) { const tracks = call.stream.getAudioTracks(), enabled = !tracks[0]?.enabled; tracks.forEach(t => { t.enabled = enabled; }); button.textContent = enabled ? '静音' : '取消静音'; }
        } catch (error) { fail(error); }
      });
      renderList(); renderStatus(); renderMessages(); void tick();
    },
    unmount() { mediaStop(); endCall(); root = undefined; for (const value of urls.values()) if (value) URL.revokeObjectURL(value); urls.clear(); }
  };
  setInterval(() => void tick(), 2000);
  window.addEventListener('beforeunload', () => { mediaStop(); endCall(); });
})();
