/* Desktop presentation of the existing agent-link conversation. No capability routing here. */
(() => {
  const api = window.workbench;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let root, info, selected = '', rows = [], status = {}, polling = false;
  let recorder, stream, recordingAt = 0, recordTimer, recordingCancelled = false, recordAgent = '';
  let call, callGeneration = 0;
  const queues = new Map(), sending = new Set(), retries = new Map();
  const queued = id => queues.get(id) || [];
  const urls = new Map(), drafts = new Map(), seen = new Map();
  let calls = [];
  let fingerprint = '';
  const handled = new Set();
  const questionDrafts = new Map(), pendingCursor = new Map(), submitting = new Set();
  const promptDialog = document.createElement('dialog'); promptDialog.className = 'chat-prompt'; document.body.appendChild(promptDialog);
  promptDialog.addEventListener('click', event => { const button = event.target.closest('button'); if (button?.dataset.decision || button?.dataset.answer) void submitPrompt(button); });
  try { calls = JSON.parse(localStorage.getItem('desktop-agent-calls.v1') || '[]'); if (!Array.isArray(calls)) calls = []; } catch {}
  const COORDINATOR = '@coordinator';
  const GROUP = '@workgroup';
  const mentioned = new Map();
  const agents = () => [...(status.coordinator ? [{id:COORDINATOR,name:'总控'}] : []),...(info?.agents || []), ...(status.workgroup ? [{ id: GROUP, name: '工作群' }] : [])];
  function choices() {
    const members = status.agents || [];
    return [{id:'@coordinator',label:'总控'}, {id:'@all',label:'全体'}, ...members.map(item => ({
      id:item.id, label:members.some(other=>other.id!==item.id && other.name===item.name) ||
        ['总控','全体'].includes(item.name) ? item.name+'('+item.id+')' : item.name || item.id
    }))];
  }
  function matchesMention(text, token, index) {
    return text.startsWith(token, index) && !/^[\p{L}\p{N}_-]/u.test(text.slice(index + token.length));
  }
  function activeMentions(text) {
    const entries = [...mentioned.entries()].sort(([a],[b])=>b.length-a.length);
    const matches = new Map();
    for (let i=0; i<text.length; i++) {
      if (text[i] !== '@') continue;
      const match = entries.find(([token]) => matchesMention(text, token, i));
      if (match) {
        matches.set(...match);
        i += match[0].length - 1;
      }
    }
    return matches;
  }
  function targets(target) {
    if (target !== GROUP) return {};
    const text = root.querySelector('.chat-input').value;
    const ids = [];
    for (const id of activeMentions(text).values()) {
      if (!choices().some(item=>item.id===id)) throw new Error('提及的成员已离线');
      ids.push(id);
    }
    if (ids.length>1 && ids.some(id=>id==='@all'||id===COORDINATOR)) throw new Error('全体或总控请单独提及');
    return { mentions: ids.length ? [...new Set(ids)] : [COORDINATOR] };
  }
  function renderMembers() {
    const menu = root.querySelector('[data-group-target]');
    if (!menu) return;
    const input = root.querySelector('.chat-input');
    const mirror = root.querySelector('.chat-draft-mirror');
    const tokens = selected === GROUP ? [...activeMentions(input.value).keys()] : [];
    mirror.hidden = !tokens.length;
    if (tokens.length) {
      mirror.innerHTML = highlightTokens(input.value,tokens);
      mirror.scrollTop = input.scrollTop;
    }
    menu.hidden = selected !== GROUP || input.value[input.selectionStart-1] !== '@';
    if (menu.hidden) return;
    menu.innerHTML = choices().map(item=>'<button type="button" data-mention="'+escape(item.id)+'">@'+escape(item.label)+'</button>').join('');
  }
  function insertMember(id) {
    const input = root.querySelector('.chat-input');
    const item = choices().find(row=>row.id===id);
    const end = input.selectionStart;
    if (!item || input.value[end-1]!=='@') return;
    const token = '@'+item.label;
    input.setRangeText(token+' ',end-1,end,'end');
    mentioned.set(token,id);
    drafts.set(selected,input.value);
    input.focus();
    renderMembers();
  }
  // The transport may split one long assignment into several text records.
  // Keep the original first id for navigation and copy the complete text.
  function joinAssignments(messages) {
    const parts = new Map();
    const joined = [];
    for (const row of messages) {
      if (row.source?.reason !== 'delegation' || !row.source.taskId ||
          row.type !== 'text' || row.direction !== 'out' || row.attachments?.length) {
        joined.push(row);
        continue;
      }
      const key = JSON.stringify([row.agent, row.source.memberId, row.source.taskId]);
      const first = parts.get(key);
      if (first) first.text += row.text;
      else {
        const assignment = { ...row };
        parts.set(key, assignment);
        joined.push(assignment);
      }
    }
    return joined;
  }
  const traceLabels = new Map([
    ['delegation','委派原文'], ['acknowledgement','受理'], ['queued','排队'],
    ['member-question','成员提问'], ['coordinator-answer','总控答复'],
    ['follow-up','追补要求'], ['plan-step','成员反馈'], ['plan-outline','分工'], ['review','验收']
  ]);
  const taskStates = new Map([
    ['completed','已返回'], ['waiting','待答复'], ['failed','未完成'], ['interrupted','待核实']
  ]);
  const eventStates = new Map([
    ['queued','排队中'], ['member-question','有疑问'], ['coordinator-answer','已答复'],
    ['follow-up','补做中'], ['delegation','派发中'], ['acknowledgement','已接收']
  ]);
  function isProcess(row) {
    return row.direction === 'out' && row.type === 'text' && !row.attachments?.length &&
      row.source?.taskId && traceLabels.has(row.source.reason);
  }
  function taskGroups(items) {
    const groups = new Map();
    for (const row of items) {
      const source = row.source;
      if (row.direction !== 'out' || !source?.taskId) continue;
      const key = source.taskId;
      if (isProcess(row)) {
        if (!groups.has(key)) groups.set(key, { key, events:[] });
        const group = groups.get(key);
        group.events.push(row);
        if (source.taskTitle) group.title = source.taskTitle;
        if (source.memberId) group.member = source.memberId;
      }
      const group = groups.get(key);
      if (group && taskStates.has(source.taskStatus)) group.stage = source.taskStatus;
    }
    for (const group of groups.values()) {
      const first = group.events[0], last = group.events.at(-1);
      group.title ||= first.source.reason === 'delegation' ? '委派任务' : traceLabels.get(first.source.reason);
      group.state = taskStates.get(group.stage) || eventStates.get(last.source.reason);
      group.active = !group.stage && !!group.state;
      group.at = last.at;
    }
    return [...groups.values()].sort((a,b) => Number(b.active)-Number(a.active) || b.at-a.at);
  }
  function taskHtml(group) {
    const member = agents().find(a => a.id === group.member) || agent();
    const details = group.events.map(row => {
      const name = traceLabels.get(row.source.reason);
      const stop = group.active && row.agent === GROUP && row.source.memberId &&
        row.source.reason === 'acknowledgement' && row.source.taskStatus === 'processing'
        ? '<button type="button" class="btn ghost" data-chat-stop-group="' + escape(row.id) + '">停止任务</button>' : '';
      return `<section><div class="chat-task-caption"><small>${escape(name)}</small>
        <time>${escape(timeText(row.at))}</time>
        <button type="button" data-chat-copy="${escape(row.id)}" aria-label="复制${escape(name)}">${icon('copy')}</button></div>
        <div class="chat-text">${inlineText(row)}</div>${stop}</section>`;
    }).join('');
    const state = group.state ? `<span class="chat-stage" data-stage="${escape(group.stage || 'processing')}">${escape(group.state)}</span>` : '';
    return `<details class="chat-assignment" data-task="${escape(group.key)}"><summary title="${escape(member?.name)} · ${escape(group.title)}">${avatar(member)}<strong>${escape(group.title)}</strong>${state}</summary>${details}</details>`;
  }
  function renderTasks(items) {
    const groups = taskGroups(items);
    const dock = root.querySelector('[data-task-dock]');
    const panel = dock.querySelector('[data-task-panel]');
    const list = panel.querySelector('[data-task-list]');
    if (dock.dataset.owner !== selected || !groups.length) {
      dock.closePanel();
      list.replaceChildren();
      list.scrollTop = 0;
      dock.dataset.owner = selected;
    }
    dock.hidden = !groups.length;
    dock.updatePreview(groups);
    if (!groups.length) return;
    const previous = new Map([...list.children].map(node=>[node.dataset.task,node]));
    groups.forEach((group,i)=>{
      let node = previous.get(group.key);
      previous.delete(group.key);
      const html = taskHtml(group);
      if (node?.rendered !== html) {
        const template = document.createElement('template');
        template.innerHTML = html;
        const next = template.content.firstElementChild;
        next.rendered = html;
        next.open = !!node?.open;
        const focused = node?.contains(document.activeElement);
        node?.replaceWith(next);
        node = next;
        if (focused) node.querySelector('summary').focus({preventScroll:true});
      }
      if (list.children[i] !== node) list.insertBefore(node,list.children[i] || null);
    });
    for (const stale of previous.values()) stale.remove();
  }
  function mountTaskDock() {
    const dock = root.querySelector('[data-task-dock]');
    const toggle = dock.querySelector('[data-task-toggle]');
    const panel = dock.querySelector('[data-task-panel]');
    const preview = toggle.querySelector('[data-task-preview]');
    const label = toggle.querySelector('[data-task-label]');
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let pinned = false, hovering = false, active = [], current, timer, lastWheel = -Infinity;
    function schedule() {
      clearTimeout(timer);
      if (active.length < 2 || !panel.hidden || hovering || dock.contains(document.activeElement) ||
          reduced?.matches || document.visibilityState === 'hidden' || !dock.isConnected) return;
      timer = setTimeout(()=>advance(1), 4500);
    }
    function paint(direction = 0) {
      const group = active.find(item=>item.key===current);
      preview.hidden = !group;
      toggle.classList.toggle('active',!!group);
      if (!group) {
        preview.replaceChildren();
        toggle.removeAttribute('aria-label');
        return;
      }
      const member = agents().find(a=>a.id===group.member) || agent();
      const position = (active.indexOf(group)+1)+'/'+active.length;
      const name = [member?.name,group.title,group.state,position].filter(Boolean).join(' · ');
      label.dataset.position = position;
      toggle.setAttribute('aria-label',name);
      preview.innerHTML = avatar(member)+'<span>'+escape(group.title)+'</span>';
      if (direction && !reduced?.matches) preview.animate?.([
        {transform:'translateY('+direction*100+'%)',opacity:0},
        {transform:'translateY(0)',opacity:1}
      ],{duration:240,easing:'ease-out'});
    }
    function advance(step) {
      if (active.length < 2) return;
      const index = active.findIndex(item=>item.key===current);
      current = active[(index+step+active.length)%active.length].key;
      paint(step);
      schedule();
    }
    dock.updatePreview = groups => {
      if (!groups.length && !active.length) return;
      const previousCount = active.length;
      active = groups.filter(group=>group.active);
      if (!active.some(item=>item.key===current)) current = active[0]?.key;
      label.textContent = active.length ? active.length+' 项进行中' : '任务 · '+groups.length;
      paint();
      if (previousCount!==active.length) schedule();
    };
    dock.dispose = () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange',schedule);
      reduced?.removeEventListener('change',schedule);
    };
    reduced?.addEventListener('change',schedule);
    document.addEventListener('visibilitychange',schedule);
    dock.addEventListener('focusin',()=>clearTimeout(timer));
    dock.addEventListener('focusout',()=>queueMicrotask(schedule));
    toggle.addEventListener('wheel',event=>{
      if (!event.deltaY || active.length<2 || event.ctrlKey) return;
      event.preventDefault();
      const now = performance.now();
      if (now-lastWheel>280) advance(Math.sign(event.deltaY));
      lastWheel = now;
    },{passive:false});
    toggle.addEventListener('keydown',event=>{
      if (active.length<2 || !['ArrowUp','ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      advance(event.key==='ArrowDown'?1:-1);
    });
    function show(visible) {
      panel.hidden = !visible;
      toggle.setAttribute('aria-expanded',String(visible));
      schedule();
    }
    dock.closePanel = () => { pinned = false; show(false); };
    dock.addEventListener('mouseenter',()=>{ hovering = true; show(true); });
    dock.addEventListener('mouseleave',()=>{ hovering = false; if (!pinned) show(false); });
    toggle.addEventListener('click',()=>{
      pinned = !pinned;
      show(pinned);
    });
    panel.addEventListener('click',()=>{ pinned = true; });
    root.addEventListener('pointerdown',e=>{ if (!dock.contains(e.target)) dock.closePanel(); });
    root.addEventListener('focusin',e=>{ if (!dock.contains(e.target)) dock.closePanel(); });
    root.addEventListener('keydown',e=>{
      if (e.key !== 'Escape' || panel.hidden) return;
      dock.closePanel();
      toggle.focus();
    });
  }
  const isResult = row => row.direction==='out' && row.source?.taskStatus==='completed' &&
    ['fc-call','group-all','fc-plan'].includes(row.source?.reason) && !!row.text && !row.attachments?.length;
  const viewedResults = new Map();
  let resultObserver;
  function bindResults(container, items) {
    resultObserver?.disconnect();
    resultObserver = undefined;
    const jump = root.querySelector('[data-jump-result]');
    if (!jump) return;
    const key = 'seen-results.v1:' + selected;
    if (!viewedResults.has(key)) {
      let ids = [];
      try { const stored = JSON.parse(localStorage.getItem(key)); if (Array.isArray(stored)) ids = stored; } catch {}
      viewedResults.set(key, new Set(ids));
    }
    const viewed = viewedResults.get(key);
    const pending = new Set(items.filter(isResult).map(row => row.id).filter(id => !viewed.has(id)));
    function update() {
      jump.hidden = !pending.size;
      jump.textContent = '@我 · ' + pending.size;
    }
    function acknowledge(id) {
      if (!pending.delete(id)) return;
      viewed.add(id);
      try { localStorage.setItem(key, JSON.stringify([...viewed])); } catch {}
      update();
    }
    update();
    jump.onclick = () => {
      const id = [...pending].at(-1);
      if (!id) return;
      const node = [...container.children].find(item => item.dataset.message === id);
      if (!node) return;
      acknowledge(id);
      node.scrollIntoView?.({block:'center',behavior:'smooth'});
      node.animate?.([{background:'#cedfff'},{background:'transparent'}],1600);
    };
    if (!pending.size || document.hidden || typeof IntersectionObserver === 'undefined') return;
    const observer = resultObserver = new IntersectionObserver(entries => {
      if (document.hidden || observer !== resultObserver) return;
      for (const entry of entries) if (entry.intersectionRatio >= 0.5) {
        acknowledge(entry.target.closest('[data-message]').dataset.message);
        observer.unobserve(entry.target);
      }
    }, {root:container, threshold:0.5});
    for (const tag of container.querySelectorAll('.chat-result-tag')) {
      if (pending.has(tag.closest('[data-message]').dataset.message)) observer.observe(tag);
    }
  }
  function inlineText(row) {
    const tokens = (row.mentions || []).map(id=>choices().find(item=>item.id===id))
      .filter(Boolean).map(item=>'@'+item.label).sort((a,b)=>b.length-a.length);
    const text = row.text || '';
    // Typography only. Plain-text alternatives never become approval buttons.
    if (isResult(row) && !tokens.length && /[?？]\s*$/u.test(text) && !text.includes('```')) {
      const parts = text.trim().split(/\r?\n[ \t]*\r?\n/u);
      const question = parts.pop();
      if (parts.length > 1 && !question.includes('\n') && parts.every(part=>part.indexOf('\n')>0)) {
        const sections = parts.map(part=>{
          const line = part.indexOf('\n');
          return '<span class="chat-alternative"><b>'+escape(part.slice(0,line))+'</b>'+escape(part.slice(line+1))+'</span>';
        });
        return sections.join('')+'<strong class="chat-choice-question">'+escape(question)+'</strong>';
      }
    }
    // Only format escaped result prose. Keep code, user input, task details
    // and the underlying copy payload verbatim.
    if (isResult(row) && !tokens.length && !text.includes('`')) {
      return escape(text).replace(/\*\*([^*\r\n]+)\*\*/gu, '<strong>$1</strong>');
    }
    return highlightTokens(text, tokens);
  }
  function highlightTokens(text, tokens) {
    if (!tokens.length) return escape(text);
    let html = '', start=0;
    for (let i=0;i<text.length;i++) {
      if (text[i]!=='@') continue;
      const token=tokens.find(value => matchesMention(text, value, i));
      if (!token) continue;
      html += escape(text.slice(start,i))+'<span class="chat-at">'+escape(token)+'</span>';
      start=i+token.length;
      i=start-1;
    }
    return html+escape(text.slice(start));
  }
  let query = '', chatUnavailable = false;
  function linkStarting() {
    return ['not-started','starting'].includes(info?.link?.status);
  }
  function presentation(a) {
    if (linkStarting()) return {canSend:false, tone:'warn', label:'连接中', detail:'消息服务正在启动'};
    if (info?.link?.status && info.link.status!=='running')
      return {canSend:false,tone:'bad',label:'未连接',detail:'请在服务详情检查本地消息服务'};
    if (chatUnavailable) return {canSend:false,tone:'bad',label:'未连接',detail:'本地消息服务无响应，正在重试'};
    if (a?.id === COORDINATOR) return {canSend:true,tone:'ok',label:'总控',detail:'自动调度'};
    if (a?.id === GROUP) {
      const count = status.agents?.length || 0;
      return { canSend: count > 0, tone: count ? 'ok' : 'bad',
        label: count + ' 位在线', detail: '工作群' };
    }
    const remote = status.agents?.find(row => row.id === a?.id);
    // A missing row in a fresh response must not revive a cached ready snapshot.
    const view = window.AgentPresentation.describe(a, info, { state: remote ? remote.state || 'ready' : 'stopped' });
    if (!status.agents && view.label === '等待接入') {
      return { ...view, label: '检查中', detail: '正在获取聊天连接状态' };
    }
    return { ...view, label: view.canSend ? '已连接' : view.label === '检查中' ? '检查中' : '未连接' };
  }
  const agent = () => agents().find(a => a.id === selected);
  const label = row => {
    const count = row.attachments?.length || 0;
    if (row.type === 'audio') return '[语音]';
    if (row.type === 'question') return row.questions?.map(q=>q.question).join('\n') || row.title || row.text || '';
    if (!count) return row.text || '';
    const prefix = count > 1 ? `[${count} 个附件]` : attachmentKind(row) === 'image' ? '[图片]' : '[文件]';
    return [prefix, row.text || row.attachments[0].name].filter(Boolean).join(' ');
  };
  const fail = error => window.chatToast(String(error?.message || error).replace(/^Error invoking remote method '[^']+': /, ''));
  function avatar(a, mine = false) {
    const image = !mine && (info?.agentIcons?.[a?.icon] || (/^(data:image\/|https?:\/\/|file:\/\/)/.test(a?.icon || '') ? a.icon : ''));
    return `<span class="chat-avatar ${mine ? 'self' : ''}" aria-hidden="true">${image ? `<img src="${escape(image)}" alt="">` : escape(mine ? '我' : (a?.name || '?').slice(0, 1))}</span>`;
  }
  function timeText(at) {
    if (!at) return '';
    const date = new Date(at);
    return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : date.toLocaleDateString([], { month: 'numeric', day: 'numeric' });
  }
  const icons = {
    tasks: '<path d="m3 6 2 2 3-4m-5 9 2 2 3-4m-5 9 2 2 3-4M12 6h9M12 13h9M12 20h9"/>',
    copy: '<rect x="4" y="7" width="12" height="14" rx="2"/><path d="M8 4V3h10a2 2 0 0 1 2 2v11h-1"/>',
    search: '<circle cx="10" cy="10" r="6.5"/><path d="m15 15 5 5"/>',
    send: '<path d="m3 10 18-7-7 18-3-8zM11 13 21 3"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 5-5 4 4 4-6 5 7"/>',
    file: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 14h8M8 17h5"/>',
    mic: '<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/>',
    phone: '<path d="m8 3 3 5-3 3c2 3 3 4 6 5l3-3 4 3c-1 5-4 6-9 3S3 12 3 7s2-5 5-4z"/>'
  };
  const icon = name => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
  function requireSend(target) {
    const view = presentation(agents().find(a => a.id === target));
    if (!view.canSend) throw new Error(view.detail);
  }
  function recordLabel(text) {
    if (!root) return;
    const button = root.querySelector('[data-chat-record]');
    root.querySelector('[data-chat-record] span').textContent = text;
    button.setAttribute('aria-label', text);
    button.title = text;
    root.querySelector('[data-chat-cancel-record]').hidden = text !== '结束并发送';
  }
  function mediaStop() {
    recordLabel('录音');
    recordingCancelled = true;
    if (recorder?.state === 'recording') recorder.stop();
    stream?.getTracks().forEach(t => t.stop()); stream = undefined;
    clearTimeout(recordTimer);
  }
  async function tick() {
    if (polling || !info || info.link?.status !== 'running') return;
    polling = true;
    let received = false;
    try {
      const [page, current] = await Promise.all([api.chatHistory(), api.chatStatus()]);
      if (info.link?.status !== 'running') return;
      received = true;
      chatUnavailable = false;
      rows = mergePromptReceipts(joinAssignments(page.messages || [])); status = current;
      const pendingIds = new Set(rows.filter(unresolved).map(row=>row.id));
      for (const cache of [handled, questionDrafts, submitting]) {
        for (const id of cache.keys()) if (!pendingIds.has(id)) cache.delete(id);
      }
      const next = JSON.stringify([rows, status.activityByAgent, status.agents, status.coordinator, status.workgroup]);
      if (fingerprint !== next) {
        fingerprint = next;
        renderMessages(); renderList();
      }
      renderStatus();
      if (root?.isConnected) root.querySelector('[data-chat-error]').textContent = '';
      const pending = root?.isConnected && rows.find(m => m.agent === selected && m.type === 'approval' && unresolved(m) && !handled.has(m.id));
      if (!promptDialog.open && pending) showPrompt(pending);
      if (promptDialog.open && !unresolved(rows.find(m => m.id === promptDialog.dataset.message) || {})) promptDialog.close();
    } catch {
      fingerprint = '';
      if (received) {
        if (root?.isConnected) root.querySelector('[data-chat-error]').textContent = '消息显示出了点问题，正在重新加载';
        return;
      }
      chatUnavailable = true;
      if (root?.isConnected) { renderList(); renderStatus(); root.querySelector('[data-chat-error]').textContent = '暂时无法连接本地服务，正在重试'; }
    }
    finally { polling = false; }
  }
  function renderList() {
    if (!root) return;
    const needle = query.trim().toLowerCase();
    const directory = agents().sort((a,b) => Number(b.id === COORDINATOR) - Number(a.id === COORDINATOR) || Number(b.id === GROUP) - Number(a.id === GROUP));
    const items = directory.map(a => {
      const history = rows.filter(m => m.agent === a.id);
      const last = history.findLast(row=>!isProcess(row)), view = presentation(a);
      const draft = a.id !== selected && (drafts.get(a.id)?.trim() || (queued(a.id).length ? `${queued(a.id).length} 个附件` : ''));
      let previewAt = last?.at;
      let preview = draft ? '[草稿] ' + draft : last ? label(last) : view.canSend ? '开始聊天' : '暂无消息';
      if (needle && !a.name.toLowerCase().includes(needle)) {
        const match = history.findLast(m => label(m).toLowerCase().includes(needle));
        if (!match) return '';
        previewAt = match.at;
        const text = label(match), start = Math.max(0, text.toLowerCase().indexOf(needle) - 12);
        preview = (start ? '…' : '') + text.slice(start);
      }
      const waiting = history.some(m=>['question','approval'].includes(m.type) && unresolved(m));
      const unread = a.id !== selected && history.some(m => !isProcess(m) && m.direction === 'out' && m.seq > (seen.get(a.id) || 0));
      return `<button class="chat-friend ${a.id === selected ? 'active' : ''}" title="${escape(view.detail)}" data-chat-agent="${escape(a.id)}" aria-pressed="${a.id === selected}">${avatar(a)}<span class="chat-friend-copy"><span class="chat-friend-title"><b>${escape(a.name)}</b><time>${escape(timeText(previewAt))}</time></span><span class="chat-friend-state ${view.tone}"><i></i>${escape(a.surface === 'cli' ? 'CLI' : '桌面')} · ${escape(view.label)}</span><span class="chat-friend-preview">${escape((waiting ? '待你处理 · ' : '')+preview.slice(0, 60))}</span></span>${unread ? '<span class="chat-unread" aria-label="有未读消息"></span>' : ''}</button>`;
    }).filter(Boolean);
    root.querySelector('[data-chat-count]').textContent = needle ? `${items.length} / ${directory.length}` : `${directory.length} ${status.workgroup ? '个会话' : '位 Agent'}`;
    root.querySelector('.chat-friend-items').innerHTML = items.join('') || '<div class="chat-empty">没有匹配的 Agent</div>';
  }
  function renderStatus() {
    if (!root) return;
    renderMembers();
    root.querySelector('[data-chat-call]').hidden = selected === GROUP;
    const a = agent(), view = presentation(a);
    if (linkStarting()) root.querySelector('[data-chat-error]').textContent = '';
    root.querySelector('[data-chat-name]').textContent = a?.name || '选择 Agent';
    root.querySelector('[data-chat-avatar]').innerHTML = avatar(a);
    const activity = status.activityByAgent?.[selected];
    const thinking = activity?.state === 'thinking' && Date.now() - activity.updatedAt < 120000;
    const latest = rows.filter(m => m.agent === selected && m.source).at(-1);
    const origin = latest?.source?.target === 'agent' ? '桌面 Agent' : latest ? '快速回复' : ({ agent: '仅 Agent', llm: '仅 LLM', auto: '智能总控' }[info?.settings?.conversationMode] || '智能总控');
    const meta = root.querySelector('[data-chat-status]');
    meta.className = `chat-peer-state ${view.tone}`;
    meta.textContent = selected===COORDINATOR && view.canSend ? '在线' :
      selected===GROUP || selected===COORDINATOR ? view.label : `${a?.surface === 'cli' ? 'CLI' : '桌面'} · ${view.label}`;
    meta.dataset.hint = view.detail;
    meta.setAttribute('aria-label', `${meta.textContent}，${view.detail}`);
    root.querySelector('[data-chat-thinking]').textContent = thinking && view.canSend ? '思考中…' : '';
    const badge = root.querySelector('[data-chat-origin]');
    badge.textContent = origin;
    badge.hidden = selected===COORDINATOR || selected===GROUP || !!root.querySelector('[data-task-toggle].active');
    const empty = root.querySelector('.chat-messages .chat-empty');
    if (empty) empty.textContent = emptyHint(view);
    for (const button of root.querySelectorAll('[data-chat-send], [data-chat-image], [data-chat-file], [data-chat-record], [data-chat-call]')) {
      button.disabled = !view.canSend || sending.has(selected);
      if (button.hasAttribute?.('data-chat-send')) button.setAttribute('aria-busy', String(sending.has(selected)));
      button.title = view.canSend ? button.getAttribute('aria-label') || button.textContent : view.detail;
    }
  }
  // One card per request. Retain orphan receipts when the original has left history.
  function mergePromptReceipts(messages) {
    const key = row => JSON.stringify([row.agent,row.approvalId ? 'approval' : 'question',row.approvalId || row.requestId]);
    const originals = new Map();
    for (const row of messages) {
      if (['approval','question'].includes(row.type) && (row.approvalId || row.requestId))
        originals.set(key(row),{...row});
    }
    return messages.flatMap(row=>{
      if (!row.approvalId && !row.requestId) return [row];
      const card = originals.get(key(row));
      if (!card) return [row];
      if (row.type === card.type) return [card];
      if (row.type !== card.type+'-result' || !row.status) return [row];
      card.status = row.status;
      if (row.answers) card.answers = row.answers;
      return [];
    });
  }
  function unresolved(row) {
    return row.status === 'pending' && ['approval','question'].includes(row.type);
  }
  function questionFields(row) {
    return (row.questions || []).map((q,index)=>{
      const draft = questionDrafts.get(row.id)?.answers.find(item=>item.id===q.id);
      const options = (q.options || []).map(o=>
        '<label><input type="'+(q.multiSelect?'checkbox':'radio')+'" name="choice-'+index+'" value="'+escape(o.label)+'"'+
        (draft?.selected.includes(o.label)?' checked':'')+'><span>'+escape(o.label)+
        (o.description?'<small>'+escape(o.description)+'</small>':'')+'</span></label>').join('');
      return '<fieldset data-question="'+escape(q.id)+'"><legend>'+escape(q.question)+'</legend>'+
        (q.detail?'<p>'+escape(q.detail)+'</p>':'')+
        (options && q.multiSelect?'<small>可多选</small>':'')+options+
        '<textarea rows="1" maxlength="2000" aria-label="'+escape(q.question)+'" placeholder="'+
        (options?'也可以自己写或补充':'在这里回复')+'">'+escape(draft?.custom)+'</textarea></fieldset>';
    }).join('');
  }
  function promptCard(row) {
    const answerable = unresolved(row), question = row.type === 'question';
    const title = row.title || (!question ? row.text : '');
    const context = (title && !row.questions?.some(q=>q.question===title) ? '<b>'+escape(title)+'</b>' : '') +
      (row.reason && row.reason!==title ? '<p class="chat-text">'+escape(row.reason)+'</p>' : '');
    if (answerable && question) {
      const busy = submitting.has(row.id);
      return '<form class="chat-question" data-prompt-id="'+escape(row.id)+'">'+context+
        '<div data-fields'+(questionDrafts.get(row.id)?.later?' hidden':'')+'>'+questionFields(row)+
        '<div class="question-actions"><button type="button" class="btn small ghost" data-answer="skip">稍后再说</button>'+
        '<button type="button" class="btn small primary" data-answer="submit"'+(busy?' disabled':'')+'>'+(busy?'发送中…':'发送回答')+'</button></div>'+
        '<p data-prompt-error role="alert"></p></div>'+
        '<button class="btn small" type="button" data-chat-prompt="'+escape(row.id)+'"'+
        (questionDrafts.get(row.id)?.later?'':' hidden')+'>'+escape(title?'继续回答':row.questions?.[0]?.question || '继续回答')+'</button></form>';
    }
    if (answerable) return context+'<button class="btn primary" data-chat-prompt="'+escape(row.id)+'">查看并确认</button>';
    const status = {submitted:'已提交，等待送达',answered:'已送达',unconfirmed:'尚未确认送达',
      expired:'已过期',closed:'已关闭',allowed:'已允许',denied:'已拒绝'}[row.status] || '已处理';
    const exchanges = (row.questions || []).map(q=>{
      const answer = row.answers?.find(a=>a.id===q.id);
      const text = [...(answer?.selected || []),answer?.custom].filter(Boolean).join('、');
      return '<div class="chat-text">'+escape(q.question)+'</div>'+
        (text?'<div class="chat-text chat-human-answer">你答了「'+escape(text)+'」</div>':'');
    }).join('');
    return context+exchanges+'<small class="chat-prompt-state">'+status+'</small>';
  }
  const imageMime = /^image\/(png|jpeg|gif|webp|avif)$/i;
  function attachmentKind(row, file = row.attachments?.[0]) {
    if (row.type === 'audio') return 'audio';
    if (file?.mime) return imageMime.test(file.mime) ? 'image' : 'file';
    return row.type === 'image' ? 'image' : 'file';
  }
  const sizeLabel = size => size >= 1048576 ? (size / 1048576).toFixed(1) + ' MB' : Math.ceil(size / 1024) + ' KB';
  function attachmentHtml(row, file) {
    const id = escape(file.id), url = urls.get(file.id), kind = attachmentKind(row, file);
    if (url === null) return `<button class="btn ghost" data-chat-retry="${id}">附件加载失败，重试</button>`;
    if (kind === 'image') return url ? `<button class="chat-image-button" data-chat-preview="${id}" data-name="${escape(file.name)}"><img class="chat-image" data-media="${id}" src="${url}" alt="图片"></button>` : '<span>图片加载中…</span>';
    if (kind === 'audio') return url ? `<audio controls data-media="${id}" src="${url}"></audio>` : '<span>语音加载中…</span>';
    return `<button class="chat-file-card" data-chat-save="${id}" data-name="${escape(file.name)}" title="${escape(file.name)}"><span><b>${escape(file.name)}</b><small>${sizeLabel(file.size)} · 点击保存</small></span>${icon('file')}</button>`;
  }
  function messageHtml(row) {
    const files = row.attachments || [];
    let body = files.map(file => attachmentHtml(row, file)).join('');
    if (!files.length || (row.text && row.type !== 'audio')) body += `<div class="chat-text">${inlineText(row)}</div>`;
    if (row.type === 'approval' || row.type === 'question') body = promptCard(row);
    if (isResult(row)) body='<span class="chat-at chat-result-tag">@我 </span>'+body;
    const source = row.source ? row.source.target === 'agent' ? ['桌面 Agent', row.source.backend].filter(Boolean).join(' · ') : '快速回复' : '';
    const mine = row.direction === 'in';
    const memberId = mine ? row.mentions?.[0] : row.source?.memberId;
    const a = agents().find(a => a.id === (memberId || row.agent));
    if (row.agent === GROUP && !mine) {
      const name = memberId === '@coordinator' ? '总控' : memberId === '@all' ? '全体' : memberId ? a?.name || memberId : '总控';
      if (!mine && memberId && row.source?.reason === 'acknowledgement' && row.source.taskStatus === 'processing' && row.source.taskId)
        body += `<button class="btn ghost" data-chat-stop-group="${escape(row.id)}">停止任务</button>`;
      body = '<small class="chat-member">' + (mine ? '@ ' : '') + escape(name) + '</small>' + body;
    }
    return `<article class="chat-message ${mine ? 'mine' : row.source?.backend === 'router' && row.type === 'text' ? 'receipt' : ''}" data-message="${escape(row.id)}">${avatar(a, mine)}<div class="chat-message-content"><div class="chat-bubble-wrap"><div class="chat-bubble">${body}</div><div class="chat-message-actions"><button data-chat-copy="${escape(row.id)}" aria-label="复制" title="复制">${icon('copy')}</button><div class="chat-meta"><small title="${escape(source)}">${escape(timeText(row.at))} ${row.direction === 'in' ? row.read ? '已读' : '未读' : ''}</small></div></div></div></div></article>`;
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
  function emptyHint(view) {
    return view.canSend ? '发送消息，开始对话' : view.detail;
  }
  const nearEnd = box => box.scrollHeight - box.clientHeight - box.scrollTop < 60;
  function renderMessages() {
    if (!root) return;
    const container = root.querySelector('.chat-messages');
    const bottom = nearEnd(container);
    const items = rows.filter(m => m.agent === selected);
    const inbox = root.querySelector('[data-chat-pending]');
    const pending = items.filter(row=>['approval','question'].includes(row.type) && unresolved(row));
    inbox.hidden = !pending.length;
    inbox.textContent = '待你处理 · '+pending.length;
    inbox.onclick = () => {
      const last = pending.findIndex(row=>row.id===pendingCursor.get(selected));
      const row = pending[(last+1) % pending.length];
      if (!row || promptDialog.open) return;
      const card = [...container.children].find(node=>node.dataset.message===row.id);
      card?.scrollIntoView?.({block:'center'});
      showPrompt(row);
    };
    seen.set(selected, Math.max(seen.get(selected) || 0, ...items.map(m => m.seq)));
    renderTasks(items);
    const visible = items.filter(row=>!isProcess(row)).map(row => ({
      key:row.id, at:row.at, html:messageHtml(row),
      signature:JSON.stringify([row, row.attachments?.map(file => urls.get(file.id)),
        ['approval','question'].includes(row.type) && unresolved(row)])
    }));
    for (const c of calls.filter(c => c.agent === selected)) visible.push({ key: `call-${c.at}`, at: c.at, signature: JSON.stringify(c), html: `<div class="chat-call-record">语音通话 · ${escape(c.result)} · ${c.duration} 秒 · ${escape(new Date(c.at).toLocaleString())}</div>` });
    visible.sort((a, b) => a.at - b.at);
    const keys = new Set(visible.map(item => item.key));
    for (const node of [...container.children]) if (!keys.has(node.dataset.key)) node.remove();
    visible.forEach((item, index) => {
      let node = [...container.children].find(n => n.dataset.key === item.key);
      if (!node || node.dataset.signature !== item.signature) {
        const template = document.createElement('template'); template.innerHTML = item.html;
        const next = template.content.firstElementChild; next.dataset.key = item.key; next.dataset.signature = item.signature;
        if (node?.querySelector?.('details[open]')) next.querySelector('details')?.setAttribute('open','');
        if (node) node.replaceWith(next); node = next;
      }
      if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
    });
    if (!visible.length) container.innerHTML = `<div class="chat-empty">${escape(emptyHint(presentation(agent())))}</div>`;
    if (bottom) container.scrollTop = container.scrollHeight;
    bindResults(container, items);
    for (const row of items) for (const file of row.attachments || []) {
      if (attachmentKind(row, file) !== 'file') void loadMedia(file);
    }

  }
  function readDraft(form) {
    return [...form.querySelectorAll('fieldset')].map(field=>({
      id:field.dataset.question,
      selected:[...field.querySelectorAll('input:checked')].map(input=>input.value),
      custom:field.querySelector('textarea').value
    }));
  }
  function showPrompt(row) {
    if (!row || !unresolved(row)) return;
    pendingCursor.set(row.agent,row.id);
    if (row.type === 'question') {
      const form = [...root.querySelectorAll('[data-prompt-id]')].find(node=>node.dataset.promptId===row.id);
      if (!form) return;
      form.querySelector('[data-fields]').hidden = false;
      form.querySelector('[data-chat-prompt]').hidden = true;
      questionDrafts.set(row.id,{answers:readDraft(form)});
      form.querySelector('input,textarea')?.focus({preventScroll:true});
      return;
    }
    handled.add(row.id);
    promptDialog.dataset.message = row.id;
    promptDialog.innerHTML = '<form method="dialog"><h2>'+escape(row.title || '需要你确认')+'</h2>'+
      '<p class="chat-text">'+escape(row.reason || row.text || '')+'</p>'+
      '<div class="chat-toolbar"><button class="btn ghost" value="cancel">关闭</button>'+
      '<button type="button" class="btn ghost" data-decision="deny">拒绝</button>'+
      '<button type="button" class="btn primary" data-decision="allow">允许</button></div>'+
      '<p data-prompt-error role="alert"></p></form>';
    promptDialog.showModal();
  }
  async function submitPrompt(button) {
    const form = button.closest('[data-prompt-id],dialog');
    const id = form.dataset.promptId || form.dataset.message;
    const row = rows.find(m=>m.id===id);
    if (!row || !unresolved(row) || submitting.has(id)) return;
    const error = form.querySelector('[data-prompt-error]');
    const answers = readDraft(form);
    if (button.dataset.answer === 'skip') {
      questionDrafts.set(id,{answers,later:true});
      form.querySelector('[data-fields]').hidden = true;
      form.querySelector('[data-chat-prompt]').hidden = false;
      return;
    }
    for (const answer of answers) {
      if (answer.custom.trim()) answer.custom = answer.custom.trim();
      else delete answer.custom;
    }
    if (row.type === 'question' && (!answers.length || answers.some(a=>!a.selected.length && !a.custom))) {
      error.textContent = answers.length>1?'还有问题没回答，选一项或写下你的想法。':'选一项或写下你的想法再发送。';
      return;
    }
    submitting.add(id);
    error.textContent = '';
    const controls = form.querySelectorAll('button,input,textarea');
    for (const control of controls) control.disabled = true;
    try {
      await api.chatPrompt({agent:row.agent,id:row.approvalId || row.requestId,kind:row.type,decision:button.dataset.decision,answers});
      if (form === promptDialog) {
        if (form.dataset.message===id) form.close();
      } else button.textContent = '已提交';
      await tick();
    } catch (e) {
      submitting.delete(id);
      for (const control of controls) control.disabled = false;
      error.textContent = String(e.message || e);
    }
  }
  function renderQueue(scroll = false) {
    if (!root) return;
    const box = root.querySelector('.chat-messages'), pinned = nearEnd(box);
    const tray = root.querySelector('.chat-tray'), items = queued(selected);
    tray.hidden = !items.length;
    tray.innerHTML = items.map(({ file, url, id }) => `<div class="chat-chip" title="${escape(file.name)}">
      ${url ? `<button class="chat-thumb" data-draft-preview="${id}" aria-label="预览 ${escape(file.name)}"><img src="${url}" alt=""></button>` : icon('file')}
      <span><b>${escape(file.name)}</b><small>${sizeLabel(file.size)}</small></span>
      <button class="chat-remove" data-remove-file="${id}" aria-label="移除 ${escape(file.name)}" ${sending.has(selected) ? 'disabled' : ''}>×</button>
    </div>`).join('');
    if (scroll) tray.scrollLeft = tray.scrollWidth;
    if (pinned) box.scrollTop = box.scrollHeight;
  }
  function stage(files, imagesOnly, target) {
    try {
      requireSend(target);
      if (sending.has(target)) return;
      const items = queued(target), errors = new Set();
      for (const file of files) {
        if (!file.size) { errors.add('无法添加空文件或文件夹'); continue; }
        if (file.size > 25 * 1024 * 1024) { errors.add('文件超过 25 MB'); continue; }
        const image = imageMime.test(file.type);
        if (imagesOnly && !image) { errors.add('请选择 PNG、JPEG、GIF、WebP 或 AVIF 图片'); continue; }
        items.push({ file, id: crypto.randomUUID(), url: image ? URL.createObjectURL(file) : '' });
      }
      queues.set(target, items);
      if (target === selected && root) {
        renderQueue(true);
        root.querySelector('.chat-input').focus();
      }
      if (errors.size) window.chatToast([...errors].join('；'));
    } catch (error) { fail(error); }
  }
  function discard(target, id) {
    const keep = [];
    for (const item of queued(target)) {
      if (id && id !== item.id) keep.push(item);
      else if (item.url) URL.revokeObjectURL(item.url);
    }
    if (keep.length) queues.set(target, keep);
    else queues.delete(target);
    retries.delete(target);
    if (selected === target) renderQueue();
  }
  async function uploadFile(file) {
    const result = await api.chatUpload({ bytes: new Uint8Array(await file.arrayBuffer()), name: file.name || 'voice.webm', mime: file.type || 'application/octet-stream' });
    return result.file;
  }
  async function sendText() {
    const input = root.querySelector('.chat-input'), draft = input.value, text = draft.trim(), target = selected;
    const items = queued(target);
    if ((!text && !items.length) || sending.has(target)) return;
    try {
      requireSend(target);
      const routing = targets(target);
      sending.add(target);
      renderQueue(); renderStatus();
      const attachments = [];
      for (const item of items) {
        item.uploaded ||= await uploadFile(item.file);
        attachments.push(item.uploaded);
      }
      requireSend(target);
      const type = !items.length ? 'text' : items.every(item => item.url) ? 'image' : 'file';
      const signature = JSON.stringify([text, routing, items.map(item => item.id)]);
      if (retries.get(target)?.signature !== signature) retries.set(target, { signature, clientId: crypto.randomUUID() });
      await api.chatSend({ agent: target, ...routing, text, type, clientId: retries.get(target).clientId, ...(items.length ? { attachments } : {}) });
      discard(target);
      if (drafts.get(target) === draft) { drafts.delete(target); if (target===GROUP) mentioned.clear(); }
      const current = root?.querySelector('.chat-input');
      if (target === selected && current?.value === draft) current.value = '';
      renderList();
      await tick();
      if (root && target === selected) {
        const box = root.querySelector('.chat-messages');
        box.scrollTop = box.scrollHeight;
      }
    } catch (e) { fail(e); }
    finally { sending.delete(target); if (target === selected) { renderQueue(); renderStatus(); } }
  }
  async function uploadVoice(file, duration, target, routing) {
    requireSend(target);
    if (file.size > 25 * 1024 * 1024) throw new Error('文件超过 25 MB');
    const attachment = await uploadFile(file);
    requireSend(target);
    await api.chatSend({ agent: target, ...routing, text: '', type: 'audio', clientId: crypto.randomUUID(), attachments: [attachment], duration });
    if (target === GROUP) {
      let draft = drafts.get(target) || '';
      for (const [token,id] of mentioned) {
        if (routing.mentions?.includes(id)) {
          draft = draft.replaceAll(token, (value, index, text) => matchesMention(text, value, index) ? '' : value);
          mentioned.delete(token);
        }
      }
      drafts.set(target,draft.trim());
      if (selected === target) root.querySelector('.chat-input').value = draft.trim();
    }
    await tick();
  }
  async function startRecording() {
    if (recorder || call) return;
    recordAgent = selected; if (!recordAgent) return;
    requireSend(recordAgent);
    recordingCancelled = false; recorder = { state: 'requesting' };
    recordLabel('取消录音');
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (recordingCancelled || !root?.isConnected || recordAgent !== selected) { media.getTracks().forEach(t => t.stop()); recorder = undefined; return; }
      stream = media;
      const chunks = [], target = recordAgent, routing = targets(target);
      const current = new MediaRecorder(media); recorder = current;
      recordingAt = Date.now();
      current.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      current.onstop = async () => {
        clearTimeout(recordTimer); media.getTracks().forEach(t => t.stop()); stream = undefined; recorder = undefined;
        if (root?.isConnected) recordLabel('录音');
        if (recordingCancelled || !chunks.length) return;
        try { await uploadVoice(new File(chunks, 'voice.webm', { type: current.mimeType.split(';')[0] || 'audio/webm' }), Math.max(1, Math.ceil((Date.now() - recordingAt) / 1000)), target, routing); } catch (e) { fail(e); }
      };
      current.onerror = () => { recordingCancelled = true; mediaStop(); recorder = undefined; fail(new Error('录音失败，请检查麦克风')); };
      current.start();
      recordLabel('结束并发送');
      recordTimer = setTimeout(() => { if (current.state === 'recording') current.stop(); }, 60000);
    } catch (e) { recorder = undefined; mediaStop(); fail(e); }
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
    requireSend(selected);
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
      const ready = info?.link?.status !== 'running' && value.link?.status === 'running';
      info = value;
      if (ready && root?.isConnected) void tick();
      if (selected && !agents().some(a => a.id === selected)) {
        mediaStop(); selected = agents()[0]?.id || '';
        if (root) { root.querySelector('.chat-input').value = drafts.get(selected) || ''; renderQueue(); renderMessages(); }
      }
      if (root?.isConnected) { renderList(); renderStatus(); }
    },
    mount(container, value) {
      info = value;
      if (root?.isConnected && root.parentElement === container) { renderList(); renderStatus(); return; }
      root?.querySelector('[data-task-dock]')?.dispose();
      root = document.createElement('section'); root.className = 'desktop-chat';
      root.innerHTML = `<aside class="chat-friends" aria-label="Agent 会话"><div class="chat-list-head"><h2>会话</h2><span data-chat-count></span></div><label class="chat-filter">${icon('search')}<input type="search" class="chat-search" aria-label="搜索 Agent 或消息" placeholder="搜索 Agent 或消息"></label><div class="chat-friend-items"></div></aside><section class="chat-detail"><header class="chat-heading"><div class="chat-peer"><span data-chat-avatar></span><div><h2><span data-chat-name></span><small data-chat-thinking aria-live="polite"></small></h2><small data-chat-status tabindex="0"></small><small data-chat-origin></small></div></div><div class="chat-task-dock" data-task-dock hidden>
        <button type="button" data-task-toggle aria-expanded="false" aria-controls="chat-task-panel">${icon('tasks')}<span data-task-preview hidden></span><span data-task-label></span></button>
        <div id="chat-task-panel" data-task-panel hidden><div data-task-list role="region" aria-label="会话任务"></div></div>
      </div><button class="btn ghost" data-chat-pending hidden></button><button class="btn ghost chat-at" data-jump-result hidden></button><button class="chat-icon-button" aria-label="语音通话" data-chat-call>${icon('phone')}</button></header><p data-chat-error role="status"></p><div class="chat-messages" aria-label="聊天消息"></div><div class="chat-call" hidden><b data-call-state></b><p data-call-transcript></p><button class="btn ghost" data-chat-mute>静音</button><button class="btn" data-chat-hangup>挂断</button></div><div class="chat-compose"><div class="chat-tray" aria-label="待发送附件" hidden></div><div class="chat-draft"><div class="chat-draft-mirror" aria-hidden="true" hidden></div><textarea class="chat-input" maxlength="500" aria-label="消息" placeholder="输入消息，Enter 发送，Shift+Enter 换行"></textarea></div><div class="chat-toolbar"><div class="chat-mention" data-group-target aria-label="工作群成员" hidden></div><button class="chat-icon-button" aria-label="图片" data-chat-image>${icon('image')}</button><button class="chat-icon-button" aria-label="文件" data-chat-file>${icon('file')}</button><button class="chat-icon-button" aria-label="录音" data-chat-record>${icon('mic')}<span>录音</span></button><button class="btn ghost" data-chat-cancel-record hidden>取消录音</button><button class="btn primary" data-chat-send>${icon('send')}发送</button></div></div></section><dialog class="chat-preview"><form method="dialog"><button class="btn ghost">关闭</button> <button type="button" class="btn primary" data-preview-save hidden>另存为</button></form><img alt="图片预览"></dialog>`;
      container.replaceChildren(root);
      mountTaskDock();
      if (!agents().some(a => a.id === selected)) selected = agents()[0]?.id || '';
      root.querySelector('.chat-input').value = drafts.get(selected) || ''; renderQueue();
      root.querySelector('.chat-search').value = query;
      const box = root.querySelector('.chat-messages');
      let follow = true;
      document.addEventListener('visibilitychange', () => {
        if (root?.isConnected) bindResults(root.querySelector('.chat-messages'), rows.filter(m => m.agent === selected));
      });
      root.addEventListener('scroll', event => {
        if (event.target === box) follow = nearEnd(box);
      }, true);
      root.addEventListener('load', event => {
        if (follow && event.target.matches('img.chat-image')) box.scrollTop = box.scrollHeight;
      }, true);
      const detail = root.querySelector('.chat-detail');
      const overFiles = event => event.dataTransfer?.types.includes('Files') || event.dataTransfer?.files.length;
      root.addEventListener('dragover', event => {
        if (!overFiles(event)) return;
        event.preventDefault();
        const allowed = detail.contains(event.target) && presentation(agent()).canSend && !sending.has(selected);
        event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
        detail.classList.toggle('dragging', allowed);
      });
      root.addEventListener('dragleave', event => {
        if (!detail.contains(event.relatedTarget)) detail.classList.remove('dragging');
      });
      root.addEventListener('drop', event => {
        detail.classList.remove('dragging');
        if (!overFiles(event)) return;
        event.preventDefault();
        if (detail.contains(event.target)) stage(event.dataTransfer.files, false, selected);
      });
      root.addEventListener('error', event => {
        if (!event.target.matches('img.chat-image, audio')) return;
        const id = event.target.dataset.media;
        if (id) { const url = urls.get(id); if (url) URL.revokeObjectURL(url); urls.set(id, null); renderMessages(); }
      }, true);
      root.addEventListener('scroll', e => {
        if (e.target.matches('.chat-input')) root.querySelector('.chat-draft-mirror').scrollTop = e.target.scrollTop;
      }, true);
      root.addEventListener('submit',e=>{ if (e.target.matches('.chat-question')) e.preventDefault(); });
      root.addEventListener('input', e => {
        const question = e.target.form?.matches('.chat-question') && e.target.form;
        if (question) {
          questionDrafts.set(question.dataset.promptId,{answers:readDraft(question)});
          question.querySelector('[data-prompt-error]').textContent = '';
          return;
        }
        if (e.target.matches(".chat-search")) { query = e.target.value; renderList(); return; }
        if (e.target.matches(".chat-input")) drafts.set(selected, e.target.value);
        if (!e.target.matches('.chat-input') || selected!==GROUP) return;
        const active = activeMentions(e.target.value);
        for (const token of mentioned.keys()) if (!active.has(token)) mentioned.delete(token);
        renderMembers();
      });
      root.addEventListener('click', e => {
        const id=e.target.closest('[data-mention]')?.dataset.mention;
        if (id) insertMember(id);
      });
      root.addEventListener('keydown', e => { if (e.target.matches('.chat-input') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendText(); } });
      root.addEventListener('click', async e => {
        const button = e.target.closest('button'); if (!button) return;
        try {
          if (button.dataset.chatAgent) { mediaStop(); selected = button.dataset.chatAgent; root.querySelector('.chat-input').value = drafts.get(selected) || ''; renderQueue(); renderMessages(); renderList(); renderStatus(); root.querySelector('.chat-messages').scrollTop = 1e9; }
          else if (button.hasAttribute('data-chat-send')) await sendText();
          else if (button.hasAttribute('data-chat-image') || button.hasAttribute('data-chat-file')) {
            const type = button.hasAttribute('data-chat-image') ? 'image' : 'file', target = selected;
            const input = document.createElement('input'); input.type = 'file'; input.multiple = true; if (type === 'image') input.accept = 'image/png,image/jpeg,image/gif,image/webp,image/avif';
            input.onchange = () => stage(input.files, type === 'image', target); input.click();
          } else if (button.dataset.chatRetry) { urls.delete(button.dataset.chatRetry); renderMessages(); }
          else if (button.dataset.chatSave) { if (await api.chatSaveFile({ id: button.dataset.chatSave, name: button.dataset.name })) window.chatToast('附件已保存'); }
          else if (button.dataset.chatStopGroup && selected === GROUP) {
            button.disabled = true;
            try {
              if (await api.chatStopGroup(button.dataset.chatStopGroup)) window.chatToast('已请求停止');
            } catch { window.chatToast('未确认停止，请核对原会话'); }
            finally { button.disabled = false; }
          }
          else if (button.dataset.chatCopy) { const row = rows.find(m => m.id === button.dataset.chatCopy); await navigator.clipboard.writeText(label(row)); window.chatToast('已复制'); }
          else if (button.dataset.removeFile && !sending.has(selected)) discard(selected, button.dataset.removeFile);
          else if (button.dataset.draftPreview || button.dataset.chatPreview) {
            const preview = root.querySelector('.chat-preview');
            const save = preview.querySelector('[data-preview-save]');
            const id = button.dataset.chatPreview;
            save.hidden = !id;
            if (id) save.dataset.chatSave = id;
            else delete save.dataset.chatSave;
            preview.onclose = () => {
              delete save.dataset.chatSave;
              delete save.dataset.name;
              save.hidden = true;
            };
            save.dataset.name = button.dataset.name || '';
            preview.querySelector('img').src = id ? urls.get(id)
              : queued(selected).find(item => item.id === button.dataset.draftPreview).url;
            preview.showModal();
          }
          else if (button.dataset.chatPrompt) showPrompt(rows.find(m => m.id === button.dataset.chatPrompt));
          else if (button.dataset.decision || button.dataset.answer) await submitPrompt(button);
          else if (button.hasAttribute('data-chat-cancel-record')) { mediaStop(); }
          else if (button.hasAttribute('data-chat-record')) { if (recorder?.state === 'recording') { recorder.stop(); root.querySelector('[data-chat-cancel-record]').hidden = true; } else if (recorder) mediaStop(); else await startRecording(); }
          else if (button.hasAttribute('data-chat-call')) await startCall();
          else if (button.hasAttribute('data-chat-hangup')) endCall();
          else if (button.hasAttribute('data-chat-mute') && call?.stream) { const tracks = call.stream.getAudioTracks(), enabled = !tracks[0]?.enabled; tracks.forEach(t => { t.enabled = enabled; }); button.textContent = enabled ? '静音' : '取消静音'; }
        } catch (error) { fail(error); }
      });
      renderList(); renderStatus(); renderMessages(); void tick();
    },
    unmount() { root?.querySelector('[data-task-dock]')?.dispose(); mediaStop(); endCall(); root = undefined; for (const value of urls.values()) if (value) URL.revokeObjectURL(value); urls.clear(); }
  };
  setInterval(() => void tick(), 2000);
  window.addEventListener('beforeunload', () => { mediaStop(); endCall(); });
})();
