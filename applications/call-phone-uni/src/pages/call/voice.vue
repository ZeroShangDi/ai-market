<template>
  <view class="call-page">
    <view class="top">
      <view class="collapse" role="button" aria-label="收起" @tap="collapseCall">
        <ChatIcon name="back" :size="20" color="rgba(255,255,255,0.9)" />
      </view>
    </view>

    <view class="head">
      <text class="name">{{ peerName }}</text>
      <text class="status">{{ statusLabel }}</text>
    </view>

    <VoiceOrb v-if="visible" :phase="activity" />
    <scroll-view v-if="transcript" scroll-y class="transcript" :scroll-top="transcript.length * 100">
      <text>{{ transcript }}</text>
    </scroll-view>

    <view class="bottom">
      <view v-if="!incoming" class="controls">
        <view class="ctrl" @tap="toggleMute">
          <view class="ctrl-btn" :class="{ off: muted }">
            <ChatIcon name="mic" :size="26" :color="muted ? '#a2afbe' : '#a5f3ff'" />
          </view>
          <text class="ctrl-label">{{ muted ? '麦克风已关' : '麦克风' }}</text>
        </view>

        <view class="ctrl" @tap="toggleSpeaker">
          <view class="ctrl-btn" :class="{ off: !speaker }">
            <ChatIcon name="speaker" :size="26" :color="speaker ? '#a5f3ff' : '#a2afbe'" />
          </view>
          <text class="ctrl-label">{{ speaker ? '扬声器' : '扬声器已关' }}</text>
        </view>

        <view class="ctrl" @tap="hangup">
          <view class="ctrl-btn hangup"><ChatIcon name="hangup" :size="28" color="#fff" /></view>
          <text class="ctrl-label">挂断</text>
        </view>
      </view>

      <view v-else class="controls incoming">
        <view class="ctrl" @tap="reject">
          <view class="ctrl-btn hangup"><ChatIcon name="hangup" :size="28" color="#fff" /></view>
          <text class="ctrl-label">拒绝</text>
        </view>
        <view class="ctrl" @tap="accept">
          <view class="ctrl-btn accept"><ChatIcon name="phone" :size="26" color="#fff" /></view>
          <text class="ctrl-label">接听</text>
        </view>
      </view>
    </view>
  </view>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { onHide, onLoad, onShow } from '@dcloudio/uni-app';
import VoiceOrb from './VoiceOrb.vue';
import ChatIcon from '@/components/chat/ChatIcon.vue';
import { clock } from '@/components/chat/format';
import { closeVoice, controlVoice, openInlineVoice, openInlineVoiceLan, supportsInlineVoiceLan } from '@/modules/voice/native-agent';
import { saveCallRecord } from '@/modules/call-history';
import { AgentLinkError, findRouteBinding, requestVoiceSession, type AgentLinkBinding } from '@/services/agent-link';
import { requestRuntimePermissions } from '@/modules/device-readiness';
import { logger } from '@/services/logger';

import type { CallRecorder } from '@/modules/voice/browser-capture';
// #ifdef H5
import { startCapture } from '@/modules/voice/browser-capture';
import { saveBrowserClip } from '@/modules/voice/clip-store';
// #endif

const peerName = ref('研究 Agent');
const incoming = ref(false);
const connected = ref(false);
const muted = ref(false);
const speaker = ref(true);
const seconds = ref(0);
const errorText = ref('');
const transcript = ref('');
const turns: import('@/modules/voice/transcript').VoiceTranscript[] = [];
let consent = false;
const recording = ref(false);
let recorder: CallRecorder | undefined;
let recordingTimer: ReturnType<typeof setTimeout> | undefined;
const byEvent = new Map<string, typeof turns[number]>();
const sealed = new WeakSet<typeof turns[number]>();
const pendingClips = new Set<Promise<void>>();
function recordingFailed() {
  if (!consent) return;
  consent = false;
  recording.value = false;
  clearTimeout(recordingTimer);
  recorder?.close();
  // #ifndef H5
  if (!ended) controlVoice({record:false});
  // #endif
  uni.showToast({title:'部分原声未保存，通话记录保留转写',icon:'none'});
}
function confirmRecording() {
  return new Promise<boolean>(resolve => {
    uni.showModal({title:'保存本次通话原声？', content:'双方语音仅保存在这台设备，可在通话记录中回放。请确认双方同意录音。',
      confirmText:'保存原声',cancelText:'不录音',success:r=>resolve(r.confirm === true),fail:()=>resolve(false)});
  });
}
const transcriptIds = new Set<string>();
function receiveTranscript(role: unknown, value: unknown, eventId?: unknown) {
  if (ended || typeof value !== 'string' || !value.trim()) return;
  if (typeof eventId === 'string' && eventId) {
    if (transcriptIds.has(eventId)) return;
    transcriptIds.add(eventId);
  }
  transcript.value = value;
  if (role !== 'user' && role !== 'assistant') return;
  const previous = turns[turns.length - 1];
  if (role === 'assistant' && previous?.role === role && !previous.localClip && !sealed.has(previous)) previous.text += value;
  else turns.push({ role, text: value });
  if (consent && typeof eventId === 'string') byEvent.set(eventId, turns[turns.length-1]);
  recorder?.message({type:'transcript',role,eventId});
}
const activity = ref('listening');
const visible = ref(true);
const warning = ref(false);
function updatePhase(state?: string) {
  if (state === 'warning') { warning.value = true; return; }
  if (state === 'working') state = 'thinking';
  if (state !== 'thinking' && state !== 'listening' && state !== 'speaking') return;
  if (state !== 'listening') warning.value = false;
  activity.value = state;
}
let ended = false;
let attempt = 0;
let callBinding: { baseUrl: string; agentId: string } | undefined;
let startedAt = 0;
let connectedAt: number | undefined;
let callSaved = false;
let callId = '';
let connectionTimer: ReturnType<typeof setTimeout> | undefined;

let tickTimer: ReturnType<typeof setInterval> | undefined;
let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
let h5pc: RTCPeerConnection | undefined;
let h5stream: MediaStream | undefined;
let h5audio: HTMLAudioElement | undefined;

const statusLabel = computed(() => {
  if (errorText.value) return errorText.value;
  if (connected.value) return `${recording.value ? '录音中 · ' : ''}${warning.value ? '⚠ · ' : ''}${clock(seconds.value)}`;
  return incoming.value ? '邀请你语音通话…' : '正在呼叫…';
});

onLoad(async (options = {}) => {
  if (options.name) peerName.value = decodeURIComponent(options.name);
  incoming.value = options.mode === 'incoming';
  if (incoming.value) {
    // Incoming calls require a signaling channel, which is not part of M1 yet.
    errorText.value = '当前版本不支持接听来电';
    return;
  }
  const binding = options.agentId ? findRouteBinding(options.agentId, options.baseUrl) : undefined;
  if (!binding) {
    errorText.value = '未找到配对的 Agent';
    return;
  }
  callBinding = { baseUrl: binding.baseUrl, agentId: binding.agentId };
  startedAt = Date.now();
  callId = `call-${startedAt}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    await requestRuntimePermissions(['android.permission.RECORD_AUDIO']);
    if (ended) return;
    consent = await confirmRecording();
    if (ended) return;
    startedAt = Date.now();
    let preferLan = false;
    // #ifndef H5
    preferLan = supportsInlineVoiceLan();
    // #endif
    await dial(binding, preferLan);
  } catch {
    if (!ended) failCall('无法使用手机麦克风，请检查权限');
  }
});

function privateIPv4(baseUrl: string): string {
  const host = /^https?:\/\/(\d{1,3}(?:\.\d{1,3}){3})(?=[:/]|$)/i.exec(baseUrl)?.[1];
  if (!host) return '';
  const parts = host.split('.').map(Number);
  if (parts.some(part => part > 255) || parts.join('.') !== host) return '';
  const [first, second] = parts;
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
    ? host : '';
}

async function dial(binding: AgentLinkBinding, preferLan: boolean) {
  const current = ++attempt;
  try {
    const session = await requestVoiceSession(binding, preferLan);
    if (ended || current !== attempt) return;
    const port = session.lanPort ?? 0;
    const lanHost = preferLan ? privateIPv4(session.lanBaseUrl || binding.lanBaseUrl || binding.baseUrl) : '';
    const lanPort = lanHost && Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
    const transport = lanPort ? 'lan' : 'public';
    logger.info('voice-call', 'connection_attempt', { callId, transport });
    const failed = () => {
      if (ended || current !== attempt) return;
      logger.warn('voice-call', 'connection_failed', { callId, transport });
      if (lanPort && !connectedAt) {
        clearTimeout(connectionTimer);
        attempt++;
        closeVoice();
        void dial(binding, false);
      } else {
        failCall('语音连接失败，请检查电脑语音服务和网络');
      }
    };
    connectionTimer = setTimeout(failed, lanPort ? 18000 : 30000);

    // #ifdef H5
    await startH5Call(session.url);
    // #endif

    // #ifndef H5
    const onEvent = (event: string) => {
      if (ended || current !== attempt) return;
      if (event === 'recording' && consent) { clearTimeout(recordingTimer); recording.value = true; return; }
      if (event === 'recording-error') { recordingFailed(); return; }
      if (event.startsWith('voice-clip:')) {
        const match = /^voice-clip:(\d+):(file:\/\/\/[^?#]+\/no_backup\/voice-clips\/[a-f0-9-]+\.wav)$/.exec(event);
        const turn = match && byEvent.get(match[1]);
        if (consent && match && turn) turn.localClip = match[2];
        else recordingFailed();
        return;
      }
      if (event.startsWith('{')) {
        try {
          const payload = JSON.parse(event) as { type?: string; text?: string; role?: string; eventId?: string; state?: string };
          if (payload.type === 'activity' || payload.type === 'voice') updatePhase(payload.state);
          if (payload.type === 'transcript' && payload.text) receiveTranscript(payload.role, payload.text, payload.eventId);
          return;
        } catch {
          // Fall through to connection events.
        }
      }
      if (event === 'connected') {
        markConnected();
        if (consent && !recording.value) {
          recordingTimer = setTimeout(recordingFailed, 3000);
          controlVoice({ record:true });
        }
      }
      if (event === 'closed') hangup(false);
      if (event === 'error') failed();
      if (event === 'microphone-error') failCall('无法使用手机麦克风，请检查权限');
    };
    try {
      if (lanPort) openInlineVoiceLan(session.url, lanHost, lanPort, onEvent);
      else openInlineVoice(session.url, onEvent);
    } catch {
      failed();
    }
    // #endif
  } catch (error) {
    if (!ended && current === attempt) {
      logger.warn('voice-call', 'session_request_failed', { callId, status: error instanceof AgentLinkError ? error.status : undefined });
      failCall(error instanceof AgentLinkError && error.status === 503 ? '电脑语音服务未就绪' : '语音连接失败，请检查电脑和网络');
    }
  }
}

// Keep this page (and its native media callback) on the stack while showing chat.
let collapsed = false;
function collapseCall() {
  if (!connected.value || !callBinding || ended) return hangup();
  if (collapsed) return;
  collapsed = true;
  const {agentId,baseUrl} = callBinding;
  uni.navigateTo({
    url: '/pages/agent/chat?remote=1&activeVoice=1&agentId=' + encodeURIComponent(agentId) + '&baseUrl=' + encodeURIComponent(baseUrl),
    fail: () => { collapsed = false; }
  });
}
onShow(() => {
  visible.value = true;
  if (!collapsed) return;
  collapsed = false;
  if (ended) uni.navigateBack();
});
onHide(() => { visible.value = false; if (!collapsed) hangup(false); });
const background = () => { if (collapsed && !ended) hangup(false); };
uni.onAppHide?.(background);
onUnmounted(() => uni.offAppHide?.(background));
onUnmounted(() => hangup(false));

function markConnected() {
  if (ended) return;
  clearTimeout(connectionTimer);
  connectedAt ||= Date.now();
  connected.value = true;
  h5stream?.getAudioTracks().forEach(track => { track.enabled = !muted.value; });
  controlVoice({ muted: muted.value, speaker: speaker.value });
  errorText.value = '';
  if (!tickTimer) tickTimer = setInterval(() => { seconds.value = Math.floor((Date.now() - connectedAt!) / 1000); }, 1000);
}

async function startH5Call(url: string) {
  try {
    const base = new URL(url).origin;
    const ticket = new URL(url).searchParams.get('ticket') || '';
    if (!ticket) throw new Error('missing ticket');
    h5stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (ended) { closeH5Call(); return; }
    h5pc = new RTCPeerConnection({ iceServers: [] });
    h5stream.getTracks().forEach((track) => h5pc!.addTrack(track, h5stream!));
    h5audio = new Audio();
    h5audio.autoplay = true;
    h5audio.muted = !speaker.value;
    h5pc.ontrack = (event) => {
      if (h5audio) {
        h5audio.srcObject = event.streams[0] || new MediaStream([event.track]);
        try { recorder?.attach('assistant', h5audio.srcObject as MediaStream); } catch { recordingFailed(); }
        void h5audio.play().catch(() => {});
      }
    };
    h5pc.onconnectionstatechange = () => {
      if (ended || !h5pc) return;
      if (h5pc.connectionState === 'connected') {
        clearTimeout(disconnectTimer);
        disconnectTimer = undefined;
        markConnected();
        // #ifdef H5
        if (consent && !recorder) {
          try {
            recorder = startCapture((id, wav) => {
              const turn = byEvent.get(id);
              if (!turn) return;
              sealed.add(turn);
              const saving = saveBrowserClip(callId + '-' + id, wav).then(key=>{ turn.localClip = key; }).catch(recordingFailed);
              pendingClips.add(saving);
              void saving.finally(()=>pendingClips.delete(saving));
            }, recordingFailed);
            recorder.attach('user',h5stream);
            recorder.attach('assistant', h5audio?.srcObject as MediaStream);
            recording.value = true;
          } catch { recordingFailed(); }
        }
        // #endif
      } else if (h5pc.connectionState === 'disconnected' && connectedAt) {
        disconnectTimer ??= setTimeout(() => {
          if (!ended && h5pc && h5pc.connectionState !== 'connected') failCall('语音连接已断开');
        }, 12000);
      } else if (['failed', 'closed', 'disconnected'].includes(h5pc.connectionState)) failCall('语音连接已断开');
    };
    const channel = h5pc.createDataChannel('chat');
    channel.onmessage = event => {
      try {
        const envelope = JSON.parse(event.data);
        const data = envelope.type === 'app-message' ? envelope.data : envelope;
        if (data.type === 'voice') recorder?.message(data);
        if (data.type === 'transcript') receiveTranscript(data.role, data.text, data.eventId);
        if (data.type === 'voice' || data.type === 'activity') updatePhase(data.state);
        if (data.type === 'voice' && data.state === 'error') failCall('电脑语音服务处理失败');
      } catch {}
    };
    const offer = await h5pc.createOffer();
    await h5pc.setLocalDescription(offer);
    if (h5pc.iceGatheringState !== 'complete') await new Promise(resolve => {
      const timer = setTimeout(resolve, 8000);
      h5pc!.addEventListener('icegatheringstatechange', () => {
        if (h5pc?.iceGatheringState === 'complete') { clearTimeout(timer); resolve(undefined); }
      });
    });
    if (ended || !h5pc) return;
    const response = await fetch(`${base}/offer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ticket}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'offer', sdp: h5pc.localDescription?.sdp || '' })
    });
    if (!response.ok) throw new Error(`offer ${response.status}`);
    const answer = await response.json();
    if (ended || !h5pc) return;
    await h5pc.setRemoteDescription(answer);
  } catch {
    if (ended) return;
    failCall('语音连接失败，请检查麦克风权限');
  }
}

function closeH5Call() {
  clearTimeout(disconnectTimer);
  disconnectTimer = undefined;
  h5stream?.getTracks().forEach((track) => track.stop());
  h5stream = undefined;
  h5pc?.close();
  h5pc = undefined;
  if (h5audio) {
    h5audio.pause();
    h5audio.srcObject = null;
  }
  h5audio = undefined;
}

function failCall(message: string) {
  errorText.value = message;
  hangup(false);
}

function toggleMute() {
  muted.value = !muted.value;
  h5stream?.getAudioTracks().forEach(track => { track.enabled = !muted.value; });
  controlVoice({ muted: muted.value });
}

function toggleSpeaker() {
  speaker.value = !speaker.value;
  if (h5audio) h5audio.muted = !speaker.value;
  // #ifndef H5
  controlVoice({ speaker: speaker.value });
  // #endif
}

function accept() {
  incoming.value = false;
  errorText.value = '当前版本不支持接听来电';
}

function reject() {
  hangup();
}

function hangup(goBack = true) {
  clearTimeout(recordingTimer);
  recorder?.flush();
  recorder?.close();
  recorder = undefined;
  if (!callSaved && consent && turns.some(t => !t.localClip && !sealed.has(t))) {
    uni.showToast({title:'部分发言没有可回放的原声',icon:'none'});
  }
  if (!callSaved && callBinding && startedAt) {
    callSaved = true;
    const endedAt = Date.now();
    const duration = connectedAt ? Math.max(0, Math.floor((endedAt - connectedAt) / 1000)) : 0;
    const record: import('@/modules/call-history').CallRecord = {
      ...callBinding, id: callId, turns: turns.slice(), startedAt, connectedAt, endedAt, duration,
      outcome: errorText.value ? 'failed' : connectedAt ? 'completed' : 'cancelled'
    };
    const saved = saveCallRecord(record);
    if (saved && pendingClips.size) void Promise.all(pendingClips).then(() => {
      if (!saveCallRecord(record)) recordingFailed();
      else uni.$emit('local-call-clips-ready', record.id);
    });
    if (!saved) uni.showToast({ title: '通话记录保存失败', icon: 'none' });
  }
  if (collapsed && !ended) uni.$emit('voice-call-finished', callId);
  ended = true;
  clearTimeout(connectionTimer);
  clearInterval(tickTimer);
  tickTimer = undefined;
  connected.value = false;
  closeH5Call();
  closeVoice();
  if (goBack) uni.navigateBack({ fail: () => uni.reLaunch({ url: '/pages/agent/index' }) });
}
</script>

<style scoped lang="scss">
.call-page {
  position: relative;
  height: 100vh;
  height: 100dvh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  color: #fff;
  background: radial-gradient(ellipse 80% 48% at 50% 39%, #103459, #081c34 48%, transparent 95%), linear-gradient(#07111f,#030912);
}
.top {
  position: absolute;
  z-index: 3;
  padding: calc(env(safe-area-inset-top) + 14px) 16px 0;
}
.collapse {
  width: 34px;
  height: 34px;
  border-radius: 17px;
  background: rgba(255, 255, 255, 0.12);
  display: flex;
  align-items: center;
  justify-content: center;
  transform: rotate(-90deg);
}
.head {
  position: relative;
  z-index: 2;
  padding: calc(env(safe-area-inset-top) + 6vh) 50px 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9px;
}
.name {
  font-size: clamp(21px, 3.2vh, 28px);
  max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  font-weight: 500;
  letter-spacing: 0.5px;
}
.status {
  font-size: 13px;
  color: rgba(255, 255, 255, 0.62);
  font-variant-numeric: tabular-nums;
}
.bottom {
  position: relative;
  z-index: 2;
  margin-top: auto;
  padding: 0 34px calc(env(safe-area-inset-bottom) + 5vh);
}
.controls {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
}
.controls.incoming {
  justify-content: space-around;
  padding: 0 36px;
}
.ctrl {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9px;
}
.ctrl-btn {
  width: 62px;
  height: 62px;
  border-radius: 31px;
  position: relative;
  background: linear-gradient(#16405a,#10263c);
  box-shadow: inset 0 0 0 1px #80e6ff55;
  display: flex;
  align-items: center;
  justify-content: center;
}
.ctrl-btn.off { background:#1a222e; box-shadow:inset 0 0 0 1px #ffffff1f; }
.ctrl-btn.off::after {
  content: '';
  position: absolute;
  width: 31px;
  height: 2px;
  background: #ffafb3;
  transform: rotate(45deg);
  box-shadow: 0 0 0 2px #1a222e;
}
.ctrl-btn.hangup {
  width: 66px;
  height: 66px;
  border-radius: 33px;
  background: #f04438;
  box-shadow: 0 8px 24px rgba(240, 68, 56, 0.35);
}
.ctrl-btn.accept {
  width: 66px;
  height: 66px;
  border-radius: 33px;
  background: #12b76a;
  box-shadow: 0 8px 24px rgba(18, 183, 106, 0.35);
  animation: breathe 1.6s ease-in-out infinite;
}
@keyframes breathe {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.06); }
}
.ctrl-label {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.72);
}
.transcript {
  position: absolute;
  top: 72%;
  transform: translateY(-50%);
  left: 9%;
  width: 82%;
  max-height: min(14vh, 4.95em);
  text-align: center;
  color: #eefaff;
  font-size: clamp(16px, 2.3vh, 21px);
  line-height: 1.65;
  font-weight: 500;
  overflow-wrap: anywhere;
}
@media (max-height: 680px) {
  .transcript { top: 68%; max-height: 10vh; }
  .bottom { padding-bottom: calc(env(safe-area-inset-bottom) + 12px); }
}
</style>
