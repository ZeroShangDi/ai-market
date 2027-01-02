<template>
  <view class="chat-page"><PromptHost />
    <view v-if="activeVoice" class="voice-return" role="button" aria-label="返回语音通话" @tap.stop="back">
      <ChatIcon name="phone" :size="24" color="#fff" />
    </view>
    <view class="chat-head">
      <view class="status-space" />
      <view class="head-row">
        <view class="back" role="button" aria-label="返回" @tap="back">
          <AppIcon name="chevron-left" :size="20" color="#1a1f2e" />
        </view>

        <view class="peer">
          <ChatAvatar :name="peer.name" :color="peer.color" :src="peer.avatar" :fallback-src="peer.fallbackAvatar" :size="34" :radius="10" />
          <view class="peer-copy">
            <view class="peer-title"><text class="peer-name">{{ peer.name }}</text><text v-if="queuedTurn" class="thinking">已排队</text><text v-else-if="thinking" class="thinking" aria-live="polite">思考中…</text></view>
            <view class="peer-meta">
              <view class="dot" :class="peer.status" />
              <text>{{ peer.typeLabel }} · {{ statusText(peer.status) }}</text>
              <view class="route-pill">
                <ChatIcon
                  :name="latestOrigin ? (latestOrigin.target === 'agent' ? 'desktop' : 'sparkle') : 'route'"
                  :size="10"
                  :color="'#98a2b3'"
                />
                <text>{{ routeLabel }}</text>
              </view>
            </view>
          </view>
        </view>

        <view class="actions">
          <view v-if="runningTurn || queuedTurn" class="action" role="button" :aria-label="runningTurn ? '停止当前任务' : '取消首条排队消息'" @tap="stopTurn">■</view>
          <view v-if="remote && !isGroup" class="action" role="button" aria-label="语音通话" @tap="startCall">
            <ChatIcon name="phone" :size="20" color="#1a1f2e" />
          </view>
          <view v-if="!isGroup" class="action" role="button" aria-label="更多" @tap="openMenu">
            <ChatIcon name="more" :size="20" color="#1a1f2e" />
          </view>
        </view>
      </view>
    </view>

    <view v-if="results.length" class="todo-strip" role="button" @tap="jumpResult">
      <text class="todo-count">@我 · {{ results.length }}</text>
      <text class="todo-title">{{ results[results.length-1].text }}</text>
      <AppIcon name="chevron-right" :size="15" color="#3156bf" />
    </view>
    <view v-if="pendingQuestions.length" class="todo-strip" role="button" @tap="jumpQuestion">
      <text class="todo-count">待回答 {{ pendingQuestions.length }}</text>
      <text class="todo-title">{{ pendingQuestions[0].text }}</text>
      <AppIcon name="chevron-right" :size="15" color="#3156bf" />
    </view>
    <scroll-view
      class="messages"
      scroll-y
      :scroll-into-view="anchor"
      :scroll-with-animation="true"
      :show-scrollbar="false"
      :lower-threshold="48"
      @tap="closePanels"
      @scroll="onMessagesScroll"
      @scrolltolower="onScrollToLower"
    >
      <view v-for="message in messages" :key="message.id" :id="`msg-${message.id}`" :class="{ highlighted: highlighted === message.id, 'unseen-result': unseenIds.has(message.id) }">
        <view v-if="isGroup && message.side === 'other'" class="member-label">
          {{ memberName(message.memberId) }}
          <text v-if="message.side === 'other' && message.memberId && message.origin?.reason === 'acknowledgement' && message.origin.taskId && message.origin.taskStatus === 'processing'"
            role="button" class="stop-member-task" @tap="confirmGroupStop(message.id)">停止任务</text>
        </view>
        <ChatMessage
          :message="message"
          :mention-labels="message.mentions?.map(memberName)"
          :peer="peer"
          @question="openQuestion"
          @longpress="onLongPress"
          @preview="previewImage"
          :replay-state="replayState"
          @replay="playCall"
          @play-voice="playVoice"
          @play-video="playVideo"
          @open-file="openFile"
        />
      </view>
      <view id="msg-bottom" class="bottom-pad" />
    </scroll-view>

    <view class="composer">
      <view v-if="attachmentDraft" class="attachment-draft">
        <image v-if="attachmentDraft.type === 'image'" class="draft-image" :src="attachmentDraft.path" mode="aspectFill" />
        <ChatIcon v-else name="file" :size="24" color="#465268" />
        <text class="draft-name">{{ attachmentDraft.name }}</text>
        <view class="draft-remove" role="button" aria-label="移除附件" :aria-disabled="sending" @tap="removeAttachment">×</view>
      </view>
      <scroll-view v-if="isGroup && mentionAt >= 0" scroll-y class="mention-list">
        <view v-for="id in mentionOptions" :key="id" role="button" @tap="insertMember(id)">@{{ memberName(id) }}</view>
      </scroll-view>
      <view class="input-bar">
        <view class="bar-btn" role="button" :aria-label="voiceMode ? '切换键盘' : '切换语音'" @tap="toggleVoice">
          <ChatIcon :name="voiceMode ? 'keyboard' : 'mic'" :size="24" color="#1a1f2e" />
        </view>

        <view class="field">
          <textarea
            v-if="!voiceMode"
            v-model="draft"
            :cursor="draftCursor"
            @input="onDraftInput"
            class="input"
            :maxlength="4000"
            :disabled="sending"
            :auto-height="true"
            :show-confirm-bar="false"
            :cursor-spacing="16"
            confirm-type="send"
            @focus="onInputFocus"
            @confirm="sendText"
          />
          <view
            v-else
            class="hold"
            :class="{ holding }"
            @touchstart.prevent="onHoldStart"
            @touchmove.prevent="onHoldMove"
            @touchend.prevent="onHoldEnd"
            @touchcancel.prevent="onHoldEnd"
          >
            <text>{{ holding ? '松开发送' : '按住 说话' }}</text>
          </view>
        </view>

        <view class="bar-btn" role="button" aria-label="表情" @tap="togglePanel('emoji')">
          <ChatIcon name="smile" :size="24" color="#1a1f2e" />
        </view>

        <view v-if="canSend" class="send" role="button" :aria-disabled="sending" @tap="sendText">{{ sending ? '发送中…' : '发送' }}</view>
        <view v-else class="bar-btn" role="button" aria-label="更多功能" @tap="togglePanel('more')">
          <ChatIcon name="plus" :size="24" color="#1a1f2e" />
        </view>
      </view>

      <ChatEmojiPanel v-if="panel === 'emoji'" @select="insertEmoji" @delete="deleteEmoji" />
      <ChatMorePanel v-if="panel === 'more'" @action="onMoreAction" />
    </view>

    <ChatVoiceOverlay :visible="recording" :seconds="recordSeconds" />

    <view v-if="menuVisible" class="menu-mask" @tap="closeMenu">
      <view class="menu-sheet" @tap.stop>
        <view v-if="!isGroup" class="menu-danger" role="button" aria-label="解绑设备" @tap="unbindRemote">
          <AppIcon name="unbind" :size="20" color="#d92d20" />
          <text>解绑设备</text>
        </view>
        <view class="menu-cancel" role="button" @tap="closeMenu">取消</view>
      </view>
    </view>
  </view>
</template>

<script setup lang="ts">
import { mentionParts } from '@/modules/chat-mentions';
import { isTaskResult } from '@/types/chat';
import { computed, getCurrentInstance, watch, nextTick, onUnmounted, ref, shallowRef } from 'vue';
import { onHide, onLoad, onShow } from '@dcloudio/uni-app';
import AppIcon from '@/components/AppIcon.vue';
import ChatAvatar from '@/components/chat/ChatAvatar.vue';
import ChatIcon from '@/components/chat/ChatIcon.vue';
import ChatMessage from '@/components/chat/ChatMessage.vue';
import ChatEmojiPanel from '@/components/chat/ChatEmojiPanel.vue';
import ChatMorePanel from '@/components/chat/ChatMorePanel.vue';
import ChatVoiceOverlay from '@/components/chat/ChatVoiceOverlay.vue';
import PromptHost from '@/components/prompt/PromptHost.vue';
import { showQuestion } from '@/services/approval-watcher';
import { promptState } from '@/services/prompt-store';
import { reconcileInteractions } from '@/modules/chat-interactions';
import { agentAvatar } from '@/modules/agent-avatar';
import { applyReadReceipts } from '@/modules/read-receipts';
import { chatTime as callEndTime } from '@/components/chat/format';
import { createReplay } from '@/modules/voice/replay';
// #ifdef H5
import { readBrowserClip } from '@/modules/voice/clip-store';
// #endif
import { loadCallRecords, callMessages } from '@/modules/call-history';
import { audioSeconds, recordingSeconds, isThinking } from '@/modules/chat-media';
import { chatHistory } from '@/modules/chat-history';
import { createDraftDelivery, MAX_ATTACHMENT_SIZE, type DraftAttachment } from '@/modules/chat-draft';
import { pickAndroidChatFile, copyChatImage } from '@/modules/chat-file-picker';
import { requestRuntimePermissions } from '@/modules/device-readiness';
import { originText, statusText, type AgentStatus, type ChatMessage as ChatMessageItem, type MessageOrigin } from '@/types/chat';
import {
  cancelTurn,
  fileUrl,
  uploadAttachment,
  AgentLinkError,
  fetchMessages,
  findRouteBinding,
  fetchLinkStatus,
  bindingConnection,
  removeDesktopBindings,
  sendMessage,
  stopGroupTask,
  unbindAgent,
  updateBinding,
  waitMessages,
  type AgentLinkBinding,
  type RemoteMessage
} from '@/services/agent-link';

const peer = ref({
  id: '1',
  name: '研究 Agent',
  color: '#5b7cfa',
  typeLabel: '本地 Agent',
  status: 'checking' as AgentStatus,
  avatar: '',
  fallbackAvatar: ''
});

const remote = ref<AgentLinkBinding | null>(null);
const isGroup = computed(() => remote.value?.agentId === '@workgroup');
const members = ref<Array<{ id: string; name: string }>>([]);
const mentionAt = ref(-1);
const draftCursor = ref(-1);
const mentioned = new Map<string,string>();
const mentionOptions = computed(()=>['@coordinator','@all',...members.value.map(item=>item.id)]);
function memberName(id?: string) {
  if (!id || id === '@coordinator') return '总控';
  if (id === '@all') return '全体';
  const row = members.value.find(item => item.id === id);
  if (!row) return id;
  return members.value.some(item => item.id !== id && item.name === row.name) || ['总控','全体'].includes(row.name) ? row.name + '(' + id + ')' : row.name;
}
function onDraftInput(event: Event) {
  if (!isGroup.value) return;
  const {value,cursor}=(event as CustomEvent<{value:string;cursor:number}>).detail;
  draftCursor.value=-1;
  mentionAt.value=value[cursor-1]==='@' ? cursor-1 : -1;
  const active = new Set(mentionParts(value, mentioned.keys()).filter(part => part.mention).map(part => part.text));
  for (const token of mentioned.keys()) if (!active.has(token)) mentioned.delete(token);
}
function insertMember(id:string) {
  const start=mentionAt.value;
  if (draft.value[start]!=='@') return;
  const token='@'+memberName(id);
  draft.value=draft.value.slice(0,start)+token+' '+draft.value.slice(start+1);
  mentioned.set(token,id);
  draftCursor.value=start+token.length+1;
  mentionAt.value=-1;
}
function draftTargets() {
  const tokens = mentionParts(draft.value, mentioned.keys()).filter(part => part.mention);
  const ids = [...new Set(tokens.map(part => mentioned.get(part.text)!))];
  if (ids.some(id=>!mentionOptions.value.includes(id)) ||
      (ids.length>1 && ids.some(id=>id==='@all'||id==='@coordinator'))) {
    uni.showToast({title:'请检查提及成员，全体或总控需单独提及',icon:'none'});
    return;
  }
  return ids;
}
const messages = ref<ChatMessageItem[]>([]);
const draft = ref('');
const attachmentDraft = shallowRef<DraftAttachment>();
const sending = ref(false);
const delivery = createDraftDelivery();
let disposed = false;
let picking = false;
let pickerInput: HTMLInputElement | undefined;
let cleanupPicker: (() => void) | undefined;
const voiceMode = ref(false);
const panel = ref('');
const anchor = ref('');
const pendingQuestions = computed(() => messages.value.filter(item => item.question?.status === 'pending'));
const highlighted = ref('');
let highlightTimer: ReturnType<typeof setTimeout>;

const pageInstance = getCurrentInstance()?.proxy;
const resultKey = computed(() => 'seen-results.v1:' + JSON.stringify([remote.value?.baseUrl, remote.value?.agentId]));
const viewed = ref(new Set<string>());
const pageVisible = ref(false);
const results = computed(() => messages.value.filter(row => isTaskResult(row) && !viewed.value.has(row.id)));
const unseenIds = computed(() => new Set(results.value.map(row => row.id)));
function acknowledge(id: string) {
  if (!unseenIds.value.has(id)) return;
  viewed.value.add(id);
  try { uni.setStorageSync(resultKey.value, [...viewed.value]); } catch { /* Keep in-memory reads. */ }
}
function jumpResult() {
  const row = results.value[results.value.length - 1];
  if (!row) return;
  acknowledge(row.id);
  jump(row);
}
watch(resultKey, key => {
  let ids: string[] = [];
  try { const stored = uni.getStorageSync(key); if (Array.isArray(stored)) ids = stored; } catch {}
  viewed.value = new Set(ids);
}, { flush: 'sync' });
watch([pageVisible, () => JSON.stringify([...unseenIds.value])], (_, __, cleanup) => {
  if (!pageVisible.value || !results.value.length) return;
  const observer = uni.createIntersectionObserver(pageInstance, { observeAll: true, thresholds: [0, 0.01, 0.1, 0.5] });
  let active = true;
  cleanup(() => { active = false; observer.disconnect(); });
  observer.relativeTo('.messages').observe('.unseen-result', (entry: any) => {
    if (active && pageVisible.value && entry.intersectionRatio > 0 &&
        (entry.intersectionRatio >= 0.5 || entry.intersectionRect.height >= 32)) {
      acknowledge(entry.id.slice(4));
    }
  });
}, { flush: 'post' });
function jump(item:ChatMessageItem) {
    clearTimeout(bottomTimer);
    clearTimeout(highlightTimer);
    stickToBottom = false;
    anchor.value = '';
    highlighted.value = item.id;
    nextTick(() => { anchor.value = 'msg-' + item.id; });
    highlightTimer = setTimeout(() => { highlighted.value = ''; }, 1800);
}
function jumpQuestion() {
  const pending = pendingQuestions.value;
  if (pending.length === 1) jump(pending[0]);
  else if (pending.length) uni.showActionSheet({
    itemList: pending.map(item => (item.text || '待回答').slice(0, 30)),
    success: ({ tapIndex }) => jump(pending[tapIndex])
  });
}

function openQuestion(item: ChatMessageItem) {
  if (!remote.value || !item.question || promptState.current) return;
  showQuestion(remote.value, item.question, text => {
    voiceMode.value = false;
    if (text.length + draft.value.length + 1 > 4000) {
      uni.showToast({ title: '引用过长，请手动补充回答', icon: 'none' });
      return;
    }
    draft.value = [text, draft.value].filter(Boolean).join('\n');
    scrollToBottom();
  });
}

const recording = ref(false);
const recordSeconds = ref(0);
const holding = ref(false);
const menuVisible = ref(false);
const runningTurn = ref('');
const queuedTurn = ref('');
function confirmGroupStop(receiptId: string) {
  const binding = remote.value;
  if (!binding || !isGroup.value) return;
  uni.showModal({
    title:'停止这条回执对应的任务？',confirmText:'请求停止',
    success:async choice=>{
      if (!choice.confirm || disposed || remote.value !== binding) return;
      try {
        await stopGroupTask(binding,receiptId);
        if (!disposed) uni.showToast({title:'已请求停止',icon:'none'});
      } catch {
        if (!disposed) uni.showToast({title:'未确认停止，请核对原会话',icon:'none'});
      }
    }
  });
}
async function stopTurn() {
  const target = runningTurn.value || queuedTurn.value;
  if (!remote.value || !target) return;
  try {
    await cancelTurn(remote.value, target);
    uni.showToast({ title: '已请求停止', icon: 'none' });
  } catch {
    uni.showToast({ title: '未确认停止，请检查原会话', icon: 'none' });
  }
  void refreshStatus();
}
const thinking = ref(false);

const STATUS_INTERVAL = 10000;
const BOTTOM_SLACK = 48;

let recordTimer: ReturnType<typeof setInterval> | undefined;
let remoteTimer: ReturnType<typeof setTimeout> | undefined;
let statusTimer: ReturnType<typeof setInterval> | undefined;
let activityTimer: ReturnType<typeof setTimeout> | undefined;
let bottomTimer: ReturnType<typeof setTimeout> | undefined;
let statusBusy = false;
let menuBusy = false;
let remoteAfter = 0;
let remoteVisible = false;
let remotePolling = false;
let remoteReady = false;
let startY = 0;
let recordCancelled = false;
let recordingStartedAt = 0;
let uid = 1000;
let recorder: UniApp.RecorderManager | undefined;
let recorderHooked = false;
let audioPlayer: UniApp.InnerAudioContext | undefined;
const blobUrls = new Set<string>();
let h5Recorder: MediaRecorder | undefined;
let h5Stream: MediaStream | undefined;
let h5Chunks: Blob[] = [];
let keyboardHandler: ((result: { height: number }) => void) | undefined;
let keyboardTimer: ReturnType<typeof setTimeout> | undefined;
let keyboardChanging = false;
let scrollViewHeight = 0;
let scrollHeight = 0;
let currentScrollTop = 0;
let stickToBottom = true;

const canSend = computed(() => draft.value.trim().length > 0 || !!attachmentDraft.value);

const latestOrigin = computed<MessageOrigin | undefined>(() => {
  for (let index = messages.value.length - 1; index >= 0; index -= 1) {
    const message = messages.value[index];
    if (message.side === 'other' && message.origin) return message.origin;
  }
  return undefined;
});

const routeLabel = computed(() => {
  const origin = latestOrigin.value;
  return origin ? originText(origin) : '智能总控';
});


const activeVoice = ref(false);
function voiceFinished() {
  if (!activeVoice.value) return;
  activeVoice.value = false;
  mergeCallHistory();
}
onLoad((options = {}) => {
  activeVoice.value = options.activeVoice === '1' && getCurrentPages().some(page => page.route === 'pages/call/voice');
  if (activeVoice.value) uni.$on('voice-call-finished', voiceFinished);
  keyboardHandler = (result) => {
    keyboardChanging = true;
    clearTimeout(keyboardTimer);
    keyboardTimer = setTimeout(() => {
      keyboardChanging = false;
      measureMessagesView();
    }, 300);
    measureMessagesView();
    if (result.height > 0 && stickToBottom) scrollToBottom(80);
  };
  (uni as any).onKeyboardHeightChange?.(keyboardHandler);
  setTimeout(measureMessagesView, 120);

  if (options.remote === '1') {
    const binding = findRouteBinding(options.agentId || '', options.baseUrl);
    if (!binding) {
      uni.showToast({ title: '配对不存在，请重新扫码', icon: 'none' });
      setTimeout(() => uni.navigateBack(), 600);
      return;
    }
    remote.value = binding;
    peer.value = {
      id: binding.agentId,
      name: binding.name,
      color: binding.icon === 'dsh' ? '#e8eeff' : '#294fdb',
      typeLabel: binding.agentId === '@coordinator' ? '总控' : isGroup.value ? '工作群' : '本地 Agent',
      status: 'checking',
      avatar: agentAvatar(binding, false),
      fallbackAvatar: agentAvatar(binding, false)
    };
    void loadRemote();
    return;
  }

  messages.value = [{ id: 'system', type: 'system', text: '请从 Agent 列表打开会话', time: Date.now() }];
});

function refreshCallClips(id: string) {
  const binding = remote.value;
  const row = messages.value.find(item => item.id === id && item.type === 'call');
  if (!binding || !row) return;
  const stored = loadCallRecords(binding).find(item => item.id === id);
  if (stored) row.turns = stored.turns;
}
uni.$on?.('local-call-clips-ready', refreshCallClips);

onShow(() => {
  pageVisible.value = true;
  if (!remote.value) return;
  mergeCallHistory();
  startRemotePolling();
  startStatusPolling();
});

onHide(() => {
  pageVisible.value = false;
  replay.stop();
  stopRemotePolling();
  stopStatusPolling();
  cancelRecording();
});

onUnmounted(() => {
  pageVisible.value = false;
  replay.stop();
  uni.$off?.('local-call-clips-ready', refreshCallClips);
  uni.$off?.('voice-call-finished', voiceFinished);
  disposed = true;
  cleanupPicker?.();
  // An in-flight upload still owns its source until it settles.
  if (!sending.value) clearAttachment();
  clearTimeout(highlightTimer);
  if (keyboardHandler) (uni as any).offKeyboardHeightChange?.(keyboardHandler);
  clearTimeout(keyboardTimer);
  clearTimeout(bottomTimer);
  cancelRecording();
  audioPlayer?.destroy();
  stopRemotePolling();
  stopStatusPolling();
  blobUrls.forEach((url) => URL.revokeObjectURL(url));
  blobUrls.clear();
});

function startStatusPolling() {
  stopStatusPolling();
  void refreshStatus();
  statusTimer = setInterval(() => void refreshStatus(), STATUS_INTERVAL);
}

function stopStatusPolling() {
  clearInterval(statusTimer);
  statusTimer = undefined;
  clearTimeout(activityTimer);
  activityTimer = undefined;
}

async function refreshStatus() {
  const binding = remote.value;
  if (!binding || statusBusy || !remoteVisible) return;
  statusBusy = true;
  try {
    const status = await fetchLinkStatus(binding);

    if (remote.value?.agentId !== binding.agentId || remote.value?.baseUrl !== binding.baseUrl) return;
    runningTurn.value = status.channel?.running || '';
    queuedTurn.value = status.channel?.queuedId || '';
    if (!remoteReady) void loadRemote();
    const agent = status.agents?.find(item => item.id === binding.agentId);
    if (isGroup.value && !sending.value) members.value = (status.agents || []).filter(item => !item.state || item.state === 'ready');
    const available = binding.agentId === '@coordinator' ? !!status.coordinator : isGroup.value ? !!status.workgroup && !!members.value.length : !Array.isArray(status.agents) || Boolean(agent && (!agent.state || agent.state === 'ready'));
    peer.value.status = available ? bindingConnection(binding) : 'offline';
    if (messages.value.some(item => item.side === 'me' && item.read === false && item.type !== 'call')) {
      const page = await fetchMessages(binding, 0);
      for (const row of page.messages) {
        if (row.direction !== 'in' || !row.clientId) continue;
        const pending = messages.value.find(item => item.id === 'pending:' + row.clientId);
        if (pending) pending.id = row.id;
      }
      applyReadReceipts(messages.value, page.messages);
    }
    thinking.value = available && isThinking(status.activityByAgent?.[binding.agentId]);
    if (agent) {
      binding.name = agent.name || binding.name;
      binding.icon = agent.icon || '';
      updateBinding(binding.agentId, { name: binding.name, icon: binding.icon }, binding.baseUrl);
      peer.value.name = binding.name;
    }
    peer.value.avatar = agentAvatar(binding, available);
  } catch {
    peer.value.status = 'offline';
    peer.value.avatar = agentAvatar(binding, false);
    runningTurn.value = '';
    queuedTurn.value = '';
    thinking.value = false;
  } finally {
    statusBusy = false;
    clearTimeout(activityTimer);
    if ((thinking.value || runningTurn.value) && remoteVisible) activityTimer = setTimeout(() => void refreshStatus(), 2000);
  }
}

function isChatRow(row: RemoteMessage) {
  return (row.type === 'question' && !!row.requestId) || !row.type || row.type === 'text' || row.type === 'image' || row.type === 'audio' || row.type === 'file';
}

function toChatMessages(rows: RemoteMessage[], binding: AgentLinkBinding): ChatMessageItem[] {
  return chatHistory(rows, id => fileUrl(binding, id));
}

async function loadRemote() {
  const binding = remote.value;
  if (!binding) return;
  try {
    const page = await fetchMessages(binding, 0);
    remoteAfter = page.cursor || 0;
    remoteReady = true;
    peer.value.status = bindingConnection(binding);
    const allRows = page.messages || [];
    const rows = allRows.filter(isChatRow);
    if (rows.length) {
      messages.value = [{ id: 'remote-time', type: 'time', time: rows[0].at }, ...toChatMessages(rows, binding)];
      reconcileInteractions(messages.value, allRows);
      const last = rows[rows.length - 1];
      updateBinding(binding.agentId, { lastMessage: last.text, lastAt: last.at, unread: 0 }, binding.baseUrl);
    } else {
      messages.value = [{ id: 'remote-system', type: 'system', text: '已连接到本地 Agent，可以开始聊天了', time: Date.now() }];
    }
    mergeCallHistory();
    scrollToBottom(120);
    startRemotePolling();
  } catch (error) {
    peer.value.status = 'offline';
    const message = error instanceof AgentLinkError ? `连接失败：${error.code}` : '连接失败';
    uni.showToast({ title: message, icon: 'none' });
    messages.value = [{ id: 'remote-system', type: 'system', text: '暂时连不上本地 Agent，请检查电脑和网络', time: Date.now() }];
    mergeCallHistory();
  }
}

function mergeCallHistory() {
  const binding = remote.value;
  if (!binding) return;
  const known = new Set(messages.value.map(item => item.id));
  for (const record of loadCallRecords(binding)) {
    for (const item of callMessages(record, callEndTime)) {
      if (known.has(item.id)) continue;
      known.add(item.id);
      messages.value.push(item);
    }
  }
  messages.value.sort((a, b) => a.time - b.time);
}

function cancelRecording() {
  recordCancelled = true;
  holding.value = false;
  recording.value = false;
  stopRecordTimer();
  if (h5Recorder?.state === 'recording') h5Recorder.stop();
  else { h5Stream?.getTracks().forEach(track => track.stop()); h5Stream = undefined; }
  try { recorder?.stop(); } catch { /* 录音尚未开始。 */ }
}

function startRemotePolling() {
  remoteVisible = true;
  if (!remoteReady) return;
  if (!remotePolling) void pollRemote();
}

function stopRemotePolling() {
  remoteVisible = false;
  clearTimeout(remoteTimer);
  remoteTimer = undefined;
}

let remoteRetryDelay = 1000;

async function pollRemote() {
  const binding = remote.value;
  if (!binding || !remoteVisible || remotePolling) return;
  remotePolling = true;
  try {
    const page = await waitMessages(binding, remoteAfter, 20000);
    if (!remoteVisible) return;
    remoteRetryDelay = 1000;
    remoteAfter = Math.max(remoteAfter, page.cursor || 0);
    peer.value.status = bindingConnection(binding);
    const incoming = page.messages || [];
    const known = new Set(messages.value.map((item) => item.id));
    const rows = incoming.filter(
      (item) => item.direction === 'out' && isChatRow(item) && !known.has(item.id)
    );
    if (rows.length) {
      for (const message of toChatMessages(rows, binding)) messages.value.push(message);
      const last = rows[rows.length - 1];
      updateBinding(binding.agentId, { lastMessage: last.text, lastAt: last.at }, binding.baseUrl);
      void refreshStatus();
      if (stickToBottom) scrollToBottom();
    }
    reconcileInteractions(messages.value, incoming);
    const record = promptState.current?.record;
    const matching = record && messages.value.find(item => item.question?.requestId === record.requestId)?.question;
    if (record && matching && matching.status !== 'pending') Object.assign(record, matching);
  } catch (error) {
    if (!remoteVisible) return;
    peer.value.status = 'offline';
    if (error instanceof AgentLinkError && error.status === 401) {
      stopRemotePolling();
      uni.showModal({
        title: '配对已失效',
        content: '请返回列表重新扫码连接本地 Agent。',
        showCancel: false,
        success: () => uni.navigateBack()
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, remoteRetryDelay + Math.random() * 500));
    remoteRetryDelay = Math.min(remoteRetryDelay * 2, 30000);
  } finally {
    remotePolling = false;
    if (remoteVisible) remoteTimer = setTimeout(() => void pollRemote(), 200);
  }
}


function scrollToBottom(delay = 60) {
  stickToBottom = true;
  clearTimeout(bottomTimer);
  anchor.value = '';
  bottomTimer = setTimeout(() => {
    anchor.value = 'msg-bottom';
  }, delay);
}

function measureMessagesView() {
  uni.createSelectorQuery()
    .select('.messages')
    .boundingClientRect((rect: any) => {
      if (rect && typeof rect.height === 'number' && rect.height > 0) scrollViewHeight = rect.height;
    })
    .exec();
}

function onMessagesScroll(event: any) {
  const detail = event?.detail || {};
  if (typeof detail.scrollHeight === 'number' && detail.scrollHeight > 0) scrollHeight = detail.scrollHeight;
  const top = Number(detail.scrollTop);
  if (Number.isFinite(top)) currentScrollTop = top;
  // 键盘/面板改变高度时系统会收紧滚动位置，这不是用户主动上滑，不能因此取消吸底。
  if (keyboardChanging) return;
  if (scrollViewHeight && scrollHeight) {
    stickToBottom = scrollHeight - currentScrollTop - scrollViewHeight <= BOTTOM_SLACK;
  } else if (Number(detail.deltaY) < 0) {
    stickToBottom = false;
  }
}

function onScrollToLower() {
  if (!keyboardChanging) stickToBottom = true;
}

// 键盘或底部面板改变可用高度后，只在用户原本停留于底部时继续吸底。
function keepLatestVisible(force = false) {
  if (force || stickToBottom) scrollToBottom(120);
}

function onInputFocus() {
  panel.value = '';
  keepLatestVisible();
}

function pushMessage(payload: Omit<ChatMessageItem, 'id' | 'time'>) {
  const item = { id: `m${uid++}`, time: Date.now(), ...payload } as ChatMessageItem;
  messages.value.push(item);
  scrollToBottom();
  return item;
}

async function sendText() {
  const text = draft.value.trim();
  const selected = attachmentDraft.value;
  const binding = remote.value;
  if (sending.value || (!text && !selected) || disposed) return;
  if (!binding) {
    if (selected) { uni.showToast({ title: '请先连接 Agent 后发送附件', icon: 'none' }); return; }
    pushMessage({ type: 'text', side: 'me', text, read: false });
    draft.value = '';
    panel.value = '';
    return;
  }
  const mentions = draftTargets();
  if (!mentions) return;
  sending.value = true;
  panel.value = '';
  try {
    const sent = await delivery.send(JSON.stringify([binding.baseUrl, binding.agentId, mentions]), text, selected,
      () => uploadAttachment(binding, selected!.path, selected!.name, selected!.mime),
      (body, clientId, attachment) => sendMessage(binding, body, clientId, {
        mentions, type: selected?.type || 'text', attachments: attachment ? [attachment] : []
      }));
    if (!sent) return;
    const { result, uploaded } = sent;
    if (!disposed) {
      const known = messages.value.find(item => item.id === result.id);
      if (!known) messages.value.push(...chatHistory([{
        id: result.id, seq: result.seq, mentions, direction: 'in', at: Date.now(), text, read: false,
        type: selected?.type || 'text', attachments: uploaded ? [uploaded] : []
      }], id => fileUrl(binding, id)));
      draft.value = '';
      mentioned.clear();
      mentionAt.value=-1;
      clearAttachment();
      activityTimer = setTimeout(() => void refreshStatus(), 400);
      peer.value.status = bindingConnection(binding);
      scrollToBottom();
    }
    updateBinding(binding.agentId, { lastMessage: text || (selected?.type === 'image' ? '[图片]' : `[文件] ${selected?.name}`), lastAt: Date.now() }, binding.baseUrl);
  } catch (error) {
    const uncertain = error instanceof AgentLinkError && error.code === 'OUTCOME_UNKNOWN';
    if (!disposed) uni.showToast({ title: uncertain ? '发送结果未知，请先核对会话' : '发送失败，草稿已保留，请重试', icon: 'none' });
  } finally {
    sending.value = false;
    if (disposed) clearAttachment();
  }
}

function clearAttachment() {
  attachmentDraft.value?.dispose?.();
  attachmentDraft.value = undefined;
}

function removeAttachment() {
  if (!sending.value) { clearAttachment(); keepLatestVisible(); }
}

function setAttachment(item: DraftAttachment) {
  if (disposed || sending.value) { item.dispose?.(); return; }
  if (item.size > MAX_ATTACHMENT_SIZE || item.size === 0) {
    item.dispose?.();
    uni.showToast({ title: item.size === 0 ? '不能发送空文件' : '附件不能超过 25 MB', icon: 'none' });
    return;
  }
  clearAttachment();
  attachmentDraft.value = item;
  voiceMode.value = false;
  panel.value = '';
  keepLatestVisible();
}

function insertEmoji(emoji: string) {
  if (sending.value) return;
  draft.value += emoji;
}

function deleteEmoji() {
  if (sending.value) return;
  draft.value = draft.value.slice(0, -1);
}

function startCall() {
  if (activeVoice.value) return back();
  if (!remote.value) return;
  closePanels();
  uni.navigateTo({ url: `/pages/call/voice?agentId=${encodeURIComponent(remote.value.agentId)}&baseUrl=${encodeURIComponent(remote.value.baseUrl)}&name=${encodeURIComponent(peer.value.name)}` });
}

function toggleVoice() {
  const wasAtBottom = stickToBottom;
  voiceMode.value = !voiceMode.value;
  panel.value = '';
  keepLatestVisible(wasAtBottom);
}

function togglePanel(name: string) {
  const wasAtBottom = stickToBottom;
  panel.value = panel.value === name ? '' : name;
  if (panel.value) voiceMode.value = false;
  keepLatestVisible(wasAtBottom);
}

function closePanels() {
  if (panel.value) panel.value = '';
}

function startRecordTimer() {
  stopRecordTimer();
  recordSeconds.value = 0;
  recordingStartedAt = Date.now();
  recordCancelled = false;
  recordTimer = setInterval(() => {
    recordSeconds.value = recordingSeconds(recordingStartedAt);
    if (recordSeconds.value >= 60) onHoldEnd();
  }, 1000);
}

function stopRecordTimer() {
  if (recordTimer) {
    clearInterval(recordTimer);
    recordTimer = undefined;
  }
}

function getRecorder(): UniApp.RecorderManager | undefined {
  try {
    recorder ||= uni.getRecorderManager();
    if (recorder && !recorderHooked) {
      recorder.onStart(() => { if (holding.value) startRecordTimer(); else { recordCancelled = true; recorder?.stop(); } });
      recorder.onStop((result) => {
        stopRecordTimer();
        if (recordCancelled) return;
        const path = result.tempFilePath;
        if (!path) return;
        recording.value = false;
        holding.value = false;
        void sendVoice(path, audioSeconds(result.duration ? result.duration / 1000 : undefined) || recordingSeconds(recordingStartedAt));
      });
      recorder.onError(() => {
        stopRecordTimer();
        recording.value = false;
        holding.value = false;
        uni.showToast({ title: '录音失败，请检查麦克风权限', icon: 'none' });
      });
      recorderHooked = true;
    }
    return recorder;
  } catch {
    return undefined;
  }
}

function onHoldStart(event: any) {
  if (sending.value) return;
  holding.value = true;
  recording.value = true;
  startY = event.touches?.[0]?.clientY || 0;
  recordCancelled = false;

  // #ifdef H5
  void beginRecording(null as unknown as UniApp.RecorderManager);
  return;
  // #endif

  // #ifndef H5
  const manager = getRecorder();
  if (!manager) {
    holding.value = false;
    recording.value = false;
    stopRecordTimer();
    uni.showToast({ title: '当前设备不支持录音', icon: 'none' });
    return;
  }
  void beginRecording(manager!);
  // #endif
}

async function beginRecording(manager: UniApp.RecorderManager) {
  // #ifdef H5
  await beginH5Recording();
  return;
  // #endif

  // #ifndef H5
  try {
    await requestRuntimePermissions(['android.permission.RECORD_AUDIO']);
  } catch {
    holding.value = false;
    recording.value = false;
    stopRecordTimer();
    uni.showToast({ title: '需要麦克风权限才能录音', icon: 'none' });
    return;
  }
  if (!holding.value) return;
  manager.start({ duration: 60000, format: 'mp3', sampleRate: 16000, numberOfChannels: 1 });
  // #endif
}

async function beginH5Recording() {
  try {
    h5Stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!holding.value) { h5Stream.getTracks().forEach(track => track.stop()); h5Stream = undefined; return; }
    h5Chunks = [];
    h5Recorder = new MediaRecorder(h5Stream);
    h5Recorder.ondataavailable = (event) => {
      if (event.data.size > 0) h5Chunks.push(event.data);
    };
    h5Recorder.onstop = () => {
      const duration = recordingSeconds(recordingStartedAt);
      const chunks = [...h5Chunks];
      h5Chunks = [];
      h5Stream?.getTracks().forEach((track) => track.stop());
      h5Stream = undefined;
      h5Recorder = undefined;
      if (recordCancelled || !chunks.length) return;
      const url = URL.createObjectURL(new Blob(chunks, { type: 'audio/webm' }));
      blobUrls.add(url);
      void sendVoice(url, duration, 'audio/webm');
    };
    h5Recorder.start();
    startRecordTimer();
  } catch {
    holding.value = false;
    recording.value = false;
    stopRecordTimer();
    uni.showToast({ title: '需要麦克风权限才能录音', icon: 'none' });
  }
}

function onHoldMove(event: any) {
  if (!holding.value) return;
  const currentY = event.touches?.[0]?.clientY || startY;
  if (startY - currentY > 50) {
    holding.value = false;
    recording.value = false;
    recordCancelled = true;
    stopRecordTimer();
    cancelRecording();
  }
}

function onHoldEnd() {
  const wasHolding = holding.value;
  holding.value = false;
  recording.value = false;
  stopRecordTimer();
  if (!wasHolding) return;
  if (h5Recorder && h5Recorder.state === 'recording') {
    h5Recorder.stop();
    return;
  }
  const manager = getRecorder();
  if (manager) manager.stop();
  if (recordCancelled) return;
}

function onMoreAction(key: string) {
  if (key === 'album') return pickImage('album');
  if (key === 'camera') return pickImage('camera');
  if (key === 'file') return pickFile();
  uni.showToast({ title: '位置功能待接入', icon: 'none' });
}

function pickImage(source: 'album' | 'camera') {
  if (sending.value || picking || disposed) return;
  // #ifdef H5
  pickH5Attachment('image');
  // #endif

  // #ifndef H5
  picking = true;
  let copying = false;
  uni.chooseImage({
    count: 1, sizeType: ['compressed'], sourceType: [source],
    success: async (result) => {
      const path = result.tempFilePaths?.[0];
      if (!path) return;
      const file = Array.isArray(result.tempFiles) ? result.tempFiles[0] : undefined;
      copying = true;
      try { setAttachment(await copyChatImage(path, file?.size ?? -1)); }
      catch { if (!disposed) uni.showToast({ title: '图片暂存失败，请重新选择', icon: 'none' }); }
      finally { picking = false; }
    },
    complete: () => { if (!copying) picking = false; }
  });
  // #endif
}

function pickH5Attachment(type: 'image' | 'file') {
  picking = true;
  const input = document.createElement('input');
  pickerInput = input;
  input.type = 'file';
  if (type === 'image') input.accept = 'image/*';
  input.style.display = 'none';
  let focusTimer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => {
    clearTimeout(focusTimer);
    window.removeEventListener('focus', onPickerFocus);
    input.remove();
    if (pickerInput === input) { pickerInput = undefined; cleanupPicker = undefined; picking = false; }
  };
  // Older WebViews may omit the input cancel event. Delay until change has had a chance to run.
  const onPickerFocus = () => { focusTimer = setTimeout(cleanup, 1000); };
  cleanupPicker = cleanup;
  window.addEventListener('focus', onPickerFocus);
  input.addEventListener('cancel', cleanup, { once: true });
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    cleanup();
    if (!file) return;
    const path = URL.createObjectURL(file);
    setAttachment({ path, type, name: file.name || (type === 'image' ? 'image.jpg' : 'file'),
      mime: file.type || 'application/octet-stream', size: file.size, dispose: () => URL.revokeObjectURL(path) });
  }, { once: true });
  document.body.appendChild(input);
  input.click();
}

async function pickFile() {
  if (sending.value || picking || disposed) return;
  // #ifdef H5
  pickH5Attachment('file');
  // #endif
  // #ifndef H5
  picking = true;
  try {
    const selected = await pickAndroidChatFile();
    if (selected) setAttachment(selected);
  } catch (error) {
    if (!disposed) uni.showToast({ title: error instanceof Error ? error.message : '文件选择失败，请重试', icon: 'none' });
  } finally { picking = false; }
  // #endif
}

async function sendVoice(path: string, duration: number, mime = 'audio/mpeg') {
  const destinations = draftTargets();
  if (!destinations) return;
  const local = pushMessage({ type: 'voice', side: 'me', duration, src: path, read: false, memberId: destinations[0], mentions: destinations });
  const binding = remote.value;
  if (!binding) return;
  try {
    const attachment = await uploadAttachment(binding, path, mime === 'audio/webm' ? 'voice.webm' : 'voice.mp3', mime);
    local.src = fileUrl(binding, attachment.id);
    const clientId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const result = await sendMessage(binding, '', clientId, { mentions: destinations, attachments: [attachment], type: 'audio', duration });
    local.id = result.id;
    if (destinations.length) {
      draft.value = mentionParts(draft.value, mentioned.keys()).filter(part => !part.mention).map(part => part.text).join('');
      draft.value=draft.value.trim();
      mentioned.clear();
    }
    activityTimer = setTimeout(() => void refreshStatus(), 400);
    updateBinding(binding.agentId, { lastMessage: '[语音]', lastAt: Date.now() }, binding.baseUrl);
  } catch {
    uni.showToast({ title: '语音发送失败，请检查连接', icon: 'none' });
  }

}

function openMenu() {
  if (!remote.value) {
    uni.showToast({ title: '资料页待接入', icon: 'none' });
    return;
  }
  panel.value = '';
  (uni as any).hideKeyboard?.();
  menuVisible.value = true;
}

function closeMenu() {
  menuVisible.value = false;
}

async function unbindRemote() {
  const binding = remote.value;
  if (!binding || menuBusy) return;
  menuVisible.value = false;
  uni.showModal({
    title: '解绑设备',
    content: '解绑后需要重新扫码才能继续聊天，本机聊天记录会保留。',
    confirmText: '解绑',
    cancelText: '取消',
    confirmColor: '#d92d20',
    success: async (result) => {
      if (!result.confirm || menuBusy) return;
      menuBusy = true;
      stopRemotePolling();
      stopStatusPolling();
      uni.showLoading({ title: '正在解绑…', mask: true });
      try {
        await unbindAgent(binding);
      } catch {
        /* 桌面端可能已先解绑，本地仍然清理 */
      }
      removeDesktopBindings(binding);
      uni.hideLoading();
      menuBusy = false;
      uni.showToast({ title: '已解绑', icon: 'none' });
      setTimeout(back, 300);
    }
  });
}

function onLongPress(message: ChatMessageItem) {
  if (message.type === 'time' || message.type === 'system') return;
  if (message.type === 'call') return;
  uni.showActionSheet({
    itemList: ['复制', '删除'],
    success: ({ tapIndex }) => {
      if (tapIndex === 0) {
        const text = message.type === 'text' ? message.text || '' : `[${message.type}]`;
        uni.setClipboardData({ data: text });
      }
      if (tapIndex === 1) {
        messages.value = messages.value.filter((item) => item.id !== message.id);
      }
    }
  });
}

function previewImage(message: { src?: string }) {
  if (message.src) uni.previewImage({ urls: [message.src] });
}

const replay = createReplay(() => {
  // #ifdef H5
  const audio = new Audio();
  let src = '', url = '', disposed = false;
  let failed = () => {};
  return {
    set src(value: string) { src = value; },
    get src() { return src; },
    onEnded(fn:()=>void) { audio.onended = fn; },
    onError(fn:()=>void) { failed = fn; audio.onerror = fn; },
    play() {
      void readBrowserClip(src.slice(4)).then(blob=>{
        if (disposed) return;
        url = URL.createObjectURL(blob);
        audio.src = url;
        return audio.play();
      }).catch(failed);
    },
    destroy() {
      disposed = true;
      audio.onended = audio.onerror = null;
      audio.pause();
      if (url) URL.revokeObjectURL(url);
    }
  };
  // #endif
  // #ifndef H5
  return uni.createInnerAudioContext();
  // #endif
}, () => uni.showToast({title:'无法播放本机原声',icon:'none'}));
const replayState = replay.current;
function playCall(message: ChatMessageItem, index?: number) {
  if (message.type !== 'call' || !message.turns) return;
  audioPlayer?.stop();
  const clips = message.turns.map(turn => {
    const src = turn.localClip;
    if (!src) return;
    // #ifdef H5
    return src.startsWith('idb:call-') ? src : undefined;
    // #endif
    // #ifndef H5
    return /^file:\/\/\/[^?#]+\/no_backup\/voice-clips\/[a-f0-9-]+\.wav$/.test(src || '') ? src : undefined;
    // #endif
  });
  replay.toggle(message.id,clips,index);
}

function playVoice(message: ChatMessageItem) {
  replay.stop();
  if (!message.src) return;
  audioPlayer?.stop();
  audioPlayer?.destroy();
  audioPlayer = uni.createInnerAudioContext();
  const player = audioPlayer;
  const updateDuration = () => { const duration = audioSeconds(player.duration); if (duration) message.duration = duration; };
  player.onCanplay(updateDuration);
  player.onTimeUpdate(updateDuration);
  audioPlayer.src = message.src;
  audioPlayer.play();
}

function playVideo() {
  uni.showToast({ title: '视频播放待接入', icon: 'none' });
}

function openFile(message: { src?: string }) {
  if (!message.src) return;
  uni.downloadFile({
    url: message.src,
    success: (result) => {
      if (result.statusCode !== 200) return;
      uni.openDocument({ filePath: result.tempFilePath, showMenu: true });
    }
  });
}

function back() {
  uni.navigateBack({ fail: () => uni.reLaunch({ url: '/pages/agent/index' }) });
}
</script>

<style scoped lang="scss">
.voice-return {
  position: fixed; right: 16px; top: calc(var(--status-bar-height, 0px) + 88px);
  width: 52px; height: 52px; border-radius: 50%; z-index: 50;
  display: flex; align-items: center; justify-content: center;
  background: #12885c; border: 2px solid #fff; box-shadow: 0 4px 14px rgba(10,73,49,.25);
}
.attachment-draft { display: flex; align-items: center; gap: 10px; padding: 8px 14px; border-bottom: 1px solid #e9edf4; }
.draft-image { width: 42px; height: 42px; border-radius: 6px; flex-shrink: 0; }
.draft-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; color: #465268; }
.draft-remove { padding: 6px 10px; font-size: 24px; color: #68778e; }
.send[aria-disabled="true"], .draft-remove[aria-disabled="true"] { opacity: 0.5; }
.chat-page {
  height: 100vh;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  background: #f2f4f8;
  overflow: hidden;
}
.chat-head {
  flex-shrink: 0;
  background: #f7f8fc;
  border-bottom: 1px solid #e9edf4;
  padding-top: max(var(--status-bar-height, 0px), env(safe-area-inset-top, 0px));
}
.status-space {
  height: 0;
}
.head-row {
  max-width: 500px;
  margin: auto;
  height: 56px;
  padding: 0 14px;
  display: flex;
  align-items: center;
  gap: 10px;
}
.back {
  width: 32px;
  height: 32px;
  border-radius: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.peer {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 9px;
}
.peer-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.peer-title { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.thinking { flex-shrink: 0; font-size: 11px; color: #98a2b3; font-weight: 400; }
.peer-name {
  font-size: 16px;
  font-weight: 500;
  color: #1a1f2e;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.peer-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  overflow: hidden;
  font-size: 11px;
  color: #8b95a8;
}
.route-pill {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: #98a2b3;
  font-size: 10px;
  line-height: 14px;
  white-space: nowrap;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #98a2b3;
}
.dot.online, .dot.lan, .dot.public {
  background: #12b76a;
}
.dot.checking {
  background: #98a2b3;
}
.dot.busy {
  background: #f79009;
}
.actions {
  display: flex;
  align-items: center;
  gap: 4px;
}
.action {
  width: 34px;
  height: 34px;
  border-radius: 17px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.action:active {
  background: #eef1f6;
}
.todo-strip { display: flex; align-items: center; gap: 10px; background: #edf3ff; padding: 11px 16px; font-size: 13px; }
.todo-count { font-weight: 600; color: #3156bf; }
.todo-title { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: #364969; }
.highlighted { background: #dce8ff; }
.messages {
  flex: 1;
  height: 0;
  min-height: 0;
}
.bottom-pad {
  height: 12px;
}
.composer {
  flex-shrink: 0;
  background: #fff;
  border-top: 1px solid #e9edf4;
  padding-bottom: env(safe-area-inset-bottom);
}
.member-label { font-size: 12px; margin: 8px 48px 0; color: #506483; }
.stop-member-task { color: #ad3838; padding: 8px 12px; }
.member-label.mine { text-align: right; }
.mention-list { max-height: 190px; background: white; color: #165fc6; }
.mention-list view { padding: 10px 16px; font-size: 15px; }
.input-bar {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 8px 10px;
}
.bar-btn {
  width: 36px;
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.field {
  flex: 1;
  min-width: 0;
  background: #f3f5fa;
  border-radius: 10px;
  min-height: 36px;
  display: flex;
  align-items: center;
  overflow: hidden;
}
.input {
  width: 100%;
  min-height: 36px;
  max-height: 80px;
  box-sizing: border-box;
  padding: 7px 12px;
  font-size: 15px;
  line-height: 22px;
  color: #1a1f2e;
}
/* auto-height 会写死内部高度，限制在三行内并让原生输入区自己滚动。 */
.input :deep(.uni-textarea-wrapper) {
  min-height: 0;
  max-height: 66px;
  overflow: hidden;
}
.input :deep(.uni-textarea-textarea) {
  overflow-y: auto !important;
}
.input :deep(.uni-textarea-textarea)::-webkit-scrollbar {
  width: 0;
  height: 0;
}
.hold {
  width: 100%;
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  font-weight: 500;
  color: #3d4a63;
}
.hold.holding {
  background: #e6eaf2;
  color: #667085;
}
.send {
  height: 36px;
  padding: 0 15px;
  border-radius: 9px;
  background: #294fdb;
  color: #fff;
  font-size: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.menu-mask {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  background: rgba(15, 23, 42, 0.42);
}
.menu-sheet {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px 16px calc(14px + env(safe-area-inset-bottom));
  border-radius: 18px 18px 0 0;
  background: #fff;
}
.menu-danger {
  height: 52px;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: #fef3f2;
  color: #d92d20;
  font-size: 15px;
  font-weight: 500;
}
.menu-danger:active {
  background: #fee4e2;
}
.menu-cancel {
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #475467;
  font-size: 15px;
}
</style>
