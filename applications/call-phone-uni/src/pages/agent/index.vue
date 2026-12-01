<template>
  <view class="page"><PromptHost />
    <view class="wrap">
      <MobileHeader title="" action-icon-name="add" action-label="添加 Agent" @action="addAgent" />

      <view class="search">
        <AppIcon name="search" :size="17" color="#8b95a8" />
        <input v-model="query" placeholder="搜索 Agent 或消息" placeholder-class="placeholder" confirm-type="search" />
        <view v-if="query" class="clear" role="button" aria-label="清空搜索" @tap="query = ''">
          <AppIcon name="close" :size="14" color="#8b95a8" />
        </view>
      </view>

      <view class="list">
        <view
          v-for="item in filtered"
          :key="item.id"
          class="conversation"
          role="button"
          :aria-label="`打开与${item.name}的会话`"
          @tap="openChat(item)"
        >
          <view v-if="desktopCount > 1 && item.groupStart" class="desktop-heading">{{ item.desktopName }} · {{ item.groupCount }}</view>
          <view class="row">
          <ChatAvatar
            :name="item.name"
            :color="item.color"
            :src="item.avatar"
            :fallback-src="agentAvatar({ agentId: item.agentId || '' }, false)"
            :size="48"
            :radius="15"
            :badge="item.unread"
          />
          <view class="main">
            <view class="line-1">
              <text class="name">{{ item.name }}</text>
              <text class="time">{{ friendlyTime(item.time) }}</text>
            </view>
            <view class="line-2">
              <view class="dot" :class="item.status" />
              <text class="type">{{ item.typeLabel }}</text>
              <text class="sep">·</text>
              <text class="status">{{ statusText(item.status) }}</text>
            </view>
            <text class="preview">{{ item.lastMessage }}</text>
          </view>
          </view>
        </view>

        <view v-if="!filtered.length" class="empty">
          <text>{{ query ? '没有匹配的 Agent' : '还没有连接的 Agent，点右上角 + 扫码' }}</text>
        </view>
      </view>
    </view>

    <TabBar current="agent" />
  </view>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import MobileHeader from '@/components/MobileHeader.vue';
import TabBar from '@/components/TabBar.vue';
import AppIcon from '@/components/AppIcon.vue';
import ChatAvatar from '@/components/chat/ChatAvatar.vue';
import PromptHost from '@/components/prompt/PromptHost.vue';
import { agentAvatar } from '@/modules/agent-avatar';
import { friendlyTime } from '@/components/chat/format';
import { statusText, type AgentConversation, type AgentStatus } from '@/types/chat';
import {
  AgentLinkError,
  bindingKey,
  bindingConnection,
  claimPair,
  fetchLinkStatus,
  loadBindings,
  pairErrorText,
  parsePairPayload,
  probeBinding,
  updateBinding,
  upsertBinding,
  type AgentLinkBinding
} from '@/services/agent-link';

const STATUS_INTERVAL = 10000;
const query = ref('');

const bindings = ref<AgentLinkBinding[]>(loadBindings());
const statuses = ref<Record<string, AgentStatus>>({});
let statusTimer: ReturnType<typeof setInterval> | undefined;
let statusBusy = false;
let pageVisible = false;

onShow(() => {
  pageVisible = true;
  bindings.value = loadBindings();
  for (const binding of bindings.value) {
    if (!statuses.value[bindingKey(binding)]) statuses.value[bindingKey(binding)] = 'offline';
  }
  void refreshStatuses();
  if (!statusTimer) statusTimer = setInterval(() => void refreshStatuses(), STATUS_INTERVAL);
});

onHide(() => {
  pageVisible = false;
  clearInterval(statusTimer);
  statusTimer = undefined;
});

onUnload(() => {
  pageVisible = false;
  clearInterval(statusTimer);
  statusTimer = undefined;
});

async function refreshStatuses() {
  if (statusBusy || !pageVisible || !bindings.value.length) return;
  statusBusy = true;
  const targets = bindings.value;
  try {
    const results = await Promise.all(
      targets.map(async (binding) => ({ key: bindingKey(binding), binding, state: await probeBinding(binding) }))
    );
    if (!pageVisible) return;
    const next = { ...statuses.value };
    for (const { key, binding, state } of results) next[key] = state === 'online' ? bindingConnection(binding) : 'offline';
    statuses.value = next;
    await syncAgents(targets.filter(binding => !results.some(result => result.key === bindingKey(binding) && result.state === 'invalid')));
    bindings.value = loadBindings();
    for (const binding of bindings.value) {
      if (results.some(result => result.binding.baseUrl === binding.baseUrl && result.state === 'online')) statuses.value[bindingKey(binding)] = bindingConnection(binding);
    }
  } catch {
    /* 本轮探测失败时保留上一次状态，等待下一轮。 */
  } finally {
    statusBusy = false;
  }
}

/** 同一台桌面只查询一次；新增 Agent 自动补成好友，改名换头像同步过来。 */
async function syncAgents(targets: AgentLinkBinding[]) {
  const seen = new Set<string>();
  let changed = false;
  for (const source of targets) {
    if (seen.has(source.baseUrl)) continue;
    seen.add(source.baseUrl);
    try {
      const status = await fetchLinkStatus(source);
      if (!Array.isArray(status.agents)) continue;
      const enabled = new Set(status.agents.filter(agent => !agent.state || agent.state === 'ready').map(agent => agent.id));
      for (const saved of loadBindings().filter(item => item.baseUrl === source.baseUrl)) {
        const visible = enabled.has(saved.agentId);
        if ((saved.hostEnabled !== false) !== visible || saved.desktopName !== (status.desktop?.name || saved.desktopName)) {
          upsertBinding({ ...saved, hostEnabled: visible, desktopName: status.desktop?.name || saved.desktopName });
          changed = true;
        }
      }
      for (const agent of status.agents.filter(agent => enabled.has(agent.id))) {
        const existing = loadBindings().find(
          (item) => item.agentId === agent.id && item.baseUrl === source.baseUrl
        );
        if (!existing) {
          upsertBinding({
            ...source,
            agentId: agent.id,
            hostEnabled: true,
            desktopName: status.desktop?.name || source.desktopName,
            name: agent.name || agent.id,
            icon: agent.icon || '',
            token: source.token,
            pairedAt: source.pairedAt,
            lastMessage: '已连接，点击开始聊天',
            lastAt: Date.now()
          });
          changed = true;
        } else if (existing.name !== agent.name || existing.icon !== (agent.icon || '')) {
          updateBinding(existing.agentId, { name: agent.name || existing.name, icon: agent.icon || '' }, existing.baseUrl);
          changed = true;
        }
      }
    } catch {
      // 单台桌面同步失败不影响其他连接
    }
  }
  if (changed) bindings.value = loadBindings();
}

const desktopCount = computed(() => new Set(bindings.value.filter(item => item.hostEnabled !== false).map(item => item.baseUrl)).size);
const conversations = computed(() => {
  const visible = bindings.value.filter(binding => binding.hostEnabled !== false);
  const groups = new Map<string, AgentLinkBinding[]>();
  for (const binding of visible) {
    const rows = groups.get(binding.baseUrl) || [];
    rows.push(binding);
    groups.set(binding.baseUrl, rows);
  }
  return [...groups.values()].flatMap(rows => rows.map((binding, index) => ({
    id: bindingKey(binding), agentId: binding.agentId, baseUrl: binding.baseUrl,
    name: binding.name, desktopName: binding.desktopName || binding.baseUrl.replace(/^https?:\/\//, ''),
    groupStart: index === 0, groupCount: rows.length,
    color: '#e8eeff',
    avatar: agentAvatar(binding, ['lan', 'public', 'online'].includes(statuses.value[bindingKey(binding)] || '')),
    typeLabel: '本地 Agent', status: statuses.value[bindingKey(binding)] || 'offline' as AgentStatus,
    lastMessage: binding.lastMessage || '已连接，点击开始聊天',
    time: binding.lastAt || binding.pairedAt, unread: binding.unread || 0, remote: true
  })));
});

const filtered = computed(() => {
  const keyword = query.value.trim().toLowerCase();
  const rows = keyword ? conversations.value.filter(item =>
    `${item.name}${item.desktopName}${item.typeLabel}${item.lastMessage}`.toLowerCase().includes(keyword)
  ) : conversations.value;
  const seen = new Set<string>();
  return rows.map(item => {
    const groupStart = !seen.has(item.baseUrl);
    seen.add(item.baseUrl);
    return { ...item, groupStart, groupCount: rows.filter(row => row.baseUrl === item.baseUrl).length };
  });
});

function openChat(item: AgentConversation) {
  if (item.remote) {
    if (item.agentId && item.baseUrl) uni.navigateTo({ url: `/pages/agent/chat?remote=1&agentId=${encodeURIComponent(item.agentId)}&baseUrl=${encodeURIComponent(item.baseUrl)}` });
    return;
  }
  item.unread = 0;
  const params = [
    `id=${encodeURIComponent(item.id)}`,
    `name=${encodeURIComponent(item.name)}`,
    `color=${encodeURIComponent(item.color)}`,
    `type=${encodeURIComponent(item.typeLabel)}`,
    `status=${encodeURIComponent(item.status)}`
  ].join('&');
  uni.navigateTo({ url: `/pages/agent/chat?${params}` });
}

function addAgent() {
  uni.showActionSheet({
    itemList: ['扫码连接本地 Agent', '粘贴配对链接'],
    success: ({ tapIndex }) => {
      if (tapIndex === 0) scanAgent();
      if (tapIndex === 1) pastePairLink();
    }
  });
}

function scanAgent() {
  // #ifdef H5
  pastePairLink();
  return;
  // #endif
  // #ifndef H5
  uni.scanCode({
    scanType: ['qrCode'],
    success: (result) => {
      const raw = result.result || '';
      if (!raw) {
        uni.showModal({ title: '没有读到二维码内容', content: '请对准二维码再试一次', showCancel: false });
        return;
      }
      void pairAgent(raw);
    },
    fail: () => uni.showToast({ title: '没有识别到二维码', icon: 'none' })
  });
  // #endif
}

function pastePairLink() {
  uni.showModal({
    title: '粘贴配对链接',
    editable: true,
    placeholderText: 'agentlink://pair?...',
    success: (result) => {
      if (result.confirm && result.content) void pairAgent(result.content);
    }
  });
}

async function pairAgent(raw: string) {
  try {
    const payload = parsePairPayload(raw);
    if (!payload) {
      uni.showModal({
        title: '二维码内容不对',
        content: `扫到：${String(raw || '(空)').slice(0, 120)}`,
        showCancel: false
      });
      return;
    }
    uni.showLoading({ title: '正在连接…', mask: true });
    const deviceName = uni.getSystemInfoSync().deviceModel || '手机';
    const claimed = await claimPair(payload, deviceName);
    const agents = (Array.isArray(claimed.agents) ? claimed.agents : [claimed.agent]).filter(agent => !agent.state || agent.state === 'ready');
    const altBaseUrl = claimed.altBaseUrl || payload.altBaseUrl;
    const linkAddresses = { altBaseUrl, lanBaseUrl: claimed.baseUrl, linkInstance: claimed.instance };
    const current = loadBindings().find(item => (claimed.instance && item.linkInstance === claimed.instance)
      || item.baseUrl === payload.baseUrl || item.lanBaseUrl === payload.baseUrl);
    const baseUrl = current?.baseUrl || payload.baseUrl;
    const now = Date.now();
    for (const saved of loadBindings().filter(item => item.baseUrl === baseUrl)) upsertBinding({ ...saved, token: claimed.token, hostEnabled: agents.some(agent => agent.id === saved.agentId), desktopName: claimed.desktop?.name || payload.name, ...linkAddresses });
    if (!agents.length) upsertBinding({ agentId: '__desktop__', name: payload.name, icon: '', baseUrl, ...linkAddresses, token: claimed.token, pairedAt: now, hostEnabled: false, desktopName: claimed.desktop?.name || payload.name });
    for (const agent of agents) {
      upsertBinding({
        agentId: agent.id,
        desktopName: claimed.desktop?.name || payload.name,
        hostEnabled: true,
        name: agent.name || payload.name,
        icon: agent.icon || payload.icon,
        baseUrl,
        ...linkAddresses,
        token: claimed.token,
        pairedAt: now,
        lastMessage: '已连接，点击开始聊天',
        lastAt: now
      });
    }
    bindings.value = loadBindings();
    const nextStatus = { ...statuses.value };
    for (const agent of agents) nextStatus[bindingKey({ baseUrl, agentId: agent.id })] = 'offline';
    statuses.value = nextStatus;
    void refreshStatuses();
    uni.hideLoading();
    uni.showToast({
      title: !agents.length ? '已配对，电脑暂无可用 Agent' : agents.length > 1 ? `已连接 ${agents.length} 个 Agent` : `已连接 ${agents[0]?.name || payload.name}`,
      icon: 'none'
    });
  } catch (error) {
    uni.hideLoading();
    const message = error instanceof AgentLinkError
      ? pairErrorText(error)
      : `连接失败：${(error as Error)?.message || String(error)}`;
    uni.showModal({ title: '连接失败', content: message, showCancel: false });
  }
}
</script>

<style scoped lang="scss">
.page {
  min-height: 100vh;
  background: #f7f8fc;
  padding-bottom: calc(112px + env(safe-area-inset-bottom));
}
.wrap {
  max-width: 500px;
  margin: auto;
  padding: 0 15px;
}
.search {
  height: 38px;
  margin-top: 2px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border-radius: 12px;
  background: #eef1f6;
}
.search input {
  flex: 1;
  min-width: 0;
  height: 38px;
  font-size: 14px;
  color: #1a1f2e;
}
.placeholder {
  color: #9aa4b5;
}
.clear {
  width: 20px;
  height: 20px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.desktop-heading { padding: 14px 15px 4px; font-size: 12px; color: #8791a4; }
.list {
  margin-top: 12px;
  background: #fff;
  border-radius: 18px;
  overflow: hidden;
  box-shadow: 0 6px 16px rgba(20, 31, 51, 0.06);
}
.row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 13px 15px;
  position: relative;
}
.row::after {
  content: '';
  position: absolute;
  left: 75px;
  right: 0;
  bottom: 0;
  height: 1px;
  background: #f0f2f6;
}
.row:last-child::after {
  display: none;
}
.row:active {
  background: #fafbfd;
}
.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.line-1 {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.name {
  flex: 1;
  min-width: 0;
  font-size: 16px;
  font-weight: 500;
  color: #1a1f2e;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.time {
  flex-shrink: 0;
  font-size: 11px;
  color: #a2abbb;
}
.line-2 {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  line-height: 14px;
  color: #7b8598;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #98a2b3;
  flex-shrink: 0;
}
.dot.online, .dot.lan, .dot.public {
  background: #12b76a;
}
.dot.busy {
  background: #f79009;
}
.type {
  color: #5d6a80;
}
.sep {
  color: #c2c9d6;
}
.status {
  color: #8b95a8;
}
.preview {
  font-size: 13px;
  line-height: 17px;
  color: #8b95a8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.empty {
  padding: 40px 0;
  text-align: center;
  color: #98a2b3;
  font-size: 13px;
}
</style>
