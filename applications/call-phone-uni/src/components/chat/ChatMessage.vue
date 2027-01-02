<template>
  <view v-if="message.type === 'time'" class="time-tip">
    <text>{{ chatTime(message.time) }}</text>
  </view>

  <view v-else-if="message.type === 'system'" class="system-tip">
    <text>{{ message.text }}</text>
  </view>

  <view v-else-if="message.type === 'call'" class="call-record">
    <view class="call-heading" :role="message.turns?.length ? 'button' : undefined"
      :aria-expanded="message.turns?.length ? expandedCall === message.id : undefined"
      @tap.stop="message.turns?.length && (expandedCall = expandedCall === message.id ? '' : message.id)">
      <view class="call-symbol"><ChatIcon name="phone" :size="19" color="#087b65" /></view>
      <view class="call-copy">
        <text class="call-title">{{ message.text }}</text>
        <text v-if="message.turns?.length" class="call-meta">{{ expandedCall === message.id ? '收起转写' : '查看转写' }} · {{ message.turns.length }} 条</text>
      </view>
      <view v-if="hasRecording" class="replay" role="button"
        :aria-label="playing ? '停止' : '依次播放'" @tap.stop="$emit('replay', message)">
        <view :class="playing ? 'stop-mark' : 'play-mark'" />
      </view>
      <view v-if="message.turns?.length" class="call-arrow" :class="{ open: expandedCall === message.id }" />
    </view>
    <view v-if="expandedCall === message.id && message.turns?.length" class="call-turns">
      <view v-for="(turn, i) in message.turns" :key="i" class="call-turn"
        :class="{ mine: turn.role === 'user', playable: !!turn.localClip, active: playing?.index === i }"
        :role="turn.localClip ? 'button' : undefined" @tap.stop="turn.localClip && $emit('replay', message, i)">
        <view v-if="turn.localClip" class="replay" :aria-label="playing?.index === i ? '停止' : '播放本条'">
          <view :class="playing?.index === i ? 'stop-mark' : 'play-mark'" />
        </view>
        <text class="call-speaker">{{ turn.role === 'user' ? meName : peer.name }}</text>
        <text class="text">{{ turn.text }}</text>
      </view>
    </view>
  </view>

  <view v-else class="row" :class="message.side">
    <ChatAvatar
      :name="message.side === 'me' ? meName : peer.name"
      :color="message.side === 'me' ? meColor : peer.color"
      :src="message.side === 'me' ? '' : peer.avatar"
      :fallback-src="message.side === 'me' ? '' : peer.fallbackAvatar"
      :size="34"
      :radius="10"
    />

    <view class="content" @longpress="$emit('longpress', message)">
      <view v-if="message.question" class="question-card" :class="{ pending: message.question.status === 'pending' }"
        role="button" @tap.stop="$emit('question', message)">
        <text class="question-title">{{ questionTitle(message.question) }}</text>
        <view class="question-caption"><text>{{ questionSummary(message.question) }}</text><text>›</text></view>
      </view>
      <view v-else-if="message.attachments?.length" class="message-parts">
        <view v-if="message.text" class="bubble" :class="{ self: message.side === 'me' }">
          <text class="text"><text v-for="(part,index) in parts" :key="index" :class="{ inlineMention:part.mention }">{{ part.text }}</text></text>
        </view>
        <view v-for="attachment in message.attachments" :key="attachment.id" class="attachment-part">
          <image v-if="attachment.type === 'image'" class="msg-image" :src="attachment.src" mode="widthFix" @tap="$emit('preview', attachment)" />
          <view v-else class="file-card" @tap="$emit('open-file', attachment)">
            <view class="file-copy"><text class="file-name">{{ attachment.name }}</text><text class="file-size">{{ fileSize(attachment.size) }}</text></view>
            <view class="file-icon"><ChatIcon name="file" :size="24" color="#fff" /></view>
          </view>
        </view>
      </view>
      <view v-else-if="message.type === 'text'" class="bubble" :class="{ self: message.side === 'me' }">
        <text class="text"><text v-for="(part,index) in parts" :key="index" :class="{ inlineMention:part.mention }">{{ part.text }}</text></text>
      </view>

      <image
        v-else-if="message.type === 'image'"
        class="msg-image"
        :src="message.src"
        mode="widthFix"
        @tap="$emit('preview', message)"
      />

      <view
        v-else-if="message.type === 'voice'"
        class="bubble voice"
        :class="{ self: message.side === 'me' }"
        :style="{ width: voiceWidth(message.duration || 1) }"
        @tap="$emit('play-voice', message)"
      >
        <text v-if="message.side === 'me' && message.duration" class="duration">{{ message.duration }}"</text>
        <view class="wave" :class="{ reverse: message.side === 'me' }">
          <view class="bar b1" /><view class="bar b2" /><view class="bar b3" />
        </view>
        <text v-if="message.side !== 'me' && message.duration" class="duration">{{ message.duration }}"</text>
      </view>

      <view v-else-if="message.type === 'video'" class="msg-video" @tap="$emit('play-video', message)">
        <image v-if="message.src" class="poster" :src="message.src" mode="aspectFill" />
        <view v-else class="poster poster-fallback" />
        <view class="video-mask">
          <view class="play"><ChatIcon name="play" :size="20" color="#fff" /></view>
          <text class="video-duration">{{ clock(message.duration || 0) }}</text>
        </view>
      </view>

      <view v-else-if="message.type === 'file'" class="file-card" @tap="$emit('open-file', message)">
        <view class="file-copy">
          <text class="file-name">{{ message.name }}</text>
          <text class="file-size">{{ fileSize(message.size || 0) }}</text>
        </view>
        <view class="file-icon"><ChatIcon name="file" :size="24" color="#fff" /></view>
      </view>

      <view v-if="message.side !== 'me' && message.origin" class="origin-tip" :class="message.origin.target">
        <ChatIcon
          :name="message.origin.target === 'agent' ? 'desktop' : 'sparkle'"
          :size="10"
          :color="message.origin.target === 'agent' ? '#8fbfae' : '#9aa8d8'"
        />
        <text>{{ originText(message.origin) }}</text>
      </view>

      <view v-if="message.side === 'me'" class="read-tip"><text>{{ message.read ? '已读' : '未读' }}</text></view>
    </view>
  </view>
</template>

<script setup lang="ts">
import { ref } from 'vue';
const expandedCall = ref('');
import { mentionParts } from '@/modules/chat-mentions';
import { computed } from 'vue';
import { questionSummary, questionTitle } from '@/modules/chat-interactions';
import ChatAvatar from './ChatAvatar.vue';
import ChatIcon from './ChatIcon.vue';
import { isTaskResult, originText, type ChatMessage } from '@/types/chat';
import { chatTime, clock, fileSize } from './format';

const props = withDefaults(
  defineProps<{
    message: ChatMessage;
    replayState?: import('@/modules/voice/replay').Replay;
    mentionLabels?: string[];
    peer: { name: string; color: string; avatar?: string; fallbackAvatar?: string };
    meName?: string;
    meColor?: string;
  }>(),
  { meName: '我', meColor: '#294fdb' }
);

const hasRecording = computed(() => props.message.turns?.some(turn => !!turn.localClip));
const playing = computed(() => props.replayState?.id === props.message.id ? props.replayState : undefined);

const parts = computed(() => {
  const text=props.message.text || '';
  const result = mentionParts(text, (props.mentionLabels || []).map(label => '@' + label));
  if (isTaskResult(props.message)) result.unshift({ text: '@我 ', mention: true });
  return result;
});

defineEmits<{
  (event: 'question', message: ChatMessage): void;
  (event: 'longpress', message: ChatMessage): void;
  (event: 'preview', message: { src?: string }): void;
  (event: 'replay', message: ChatMessage, index?: number): void;
  (event: 'play-voice', message: ChatMessage): void;
  (event: 'play-video', message: ChatMessage): void;
  (event: 'open-file', message: { src?: string }): void;
}>();

function voiceWidth(duration: number): string {
  return `${Math.min(190, 86 + duration * 5)}px`;
}
</script>

<style scoped lang="scss">
.message-parts { display: flex; flex-direction: column; gap: 8px; max-width: 100%; }
.row.me .message-parts { align-items: flex-end; }
.attachment-part { max-width: 100%; }
.question-card {
  background: #fff; border-left: 3px solid #9daabd; border-radius: 4px 12px 12px 4px;
  padding: 11px 14px; min-width: 176px; max-width: 66vw;
}
.question-card.pending { border-color: #4165d7; }
.question-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-size: 15px; line-height: 22px; font-weight: 550; word-break: break-word; }
.question-caption { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-top: 6px; font-size: 12px; color: #596980; }
.question-caption text:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.question-caption text:last-child { font-size: 18px; }
.pending .question-caption { color: #3156bf; }
.row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 7px 14px;
  width: 100%;
}
.row.me {
  flex-direction: row-reverse;
}
.content {
  max-width: calc(100% - 96px);
  display: flex;
  flex-direction: column;
  margin-top: 1px;
}
.row.me .content {
  align-items: flex-end;
}
.bubble {
  position: relative;
  background: #fff;
  border-radius: 14px;
  padding: 9px 13px;
  min-height: 38px;
  display: flex;
  align-items: center;
  box-shadow: 0 1px 2px rgba(29, 42, 68, 0.04);
}
.bubble.self {
  background: #d9e6ff;
}
.bubble::before {
  content: '';
  position: absolute;
  top: 12px;
  left: -5px;
  width: 0;
  height: 0;
  border-top: 5px solid transparent;
  border-bottom: 5px solid transparent;
  border-right: 6px solid #fff;
}
.bubble.self::before {
  left: auto;
  right: -5px;
  border-right: 0;
  border-left: 6px solid #d9e6ff;
}
.text {
  font-size: 15px;
  line-height: 22px;
  color: #1a1f2e;
  word-break: break-word;
  white-space: pre-wrap;
}
.msg-image {
  width: 180px;
  max-width: 100%;
  border-radius: 12px;
  display: block;
}
.voice {
  min-width: 86px;
  gap: 8px;
  justify-content: space-between;
}
.call-record {
  margin: 10px auto 2px;
  width: calc(100% - 40px);
  max-width: 368px;
  background: #fff;
  border-radius: 18px;
  box-shadow: 0 2px 10px rgba(29, 42, 68, .045);
}
.call-heading { display: flex; align-items: center; gap: 12px; padding: 16px 18px; }
.call-symbol {
  display: flex; align-items: center; justify-content: center;
  width: 40px; height: 40px; flex: none; background: #e1f6ed; border-radius: 50%;
}
.call-copy { display: flex; flex: 1; flex-direction: column; gap: 4px; }
.call-title { font-size: 16px; font-weight: 600; color: #182436; font-variant-numeric: tabular-nums; }
.call-meta { font-size: 12px; color: #667487; }
.call-arrow {
  width: 7px; height: 7px; margin: 0 4px 4px;
  border: solid #778397; border-width: 0 1.5px 1.5px 0;
  transform: rotate(45deg);
}
.call-arrow.open { transform: rotate(225deg); margin-bottom: -4px; }
.call-turns { margin: 0 18px; border-top: 1px solid #edf0f4; padding: 0 0 18px; }
.call-turn { display: flex; flex-direction: column; gap: 3px; margin-top: 14px; }
.replay { display: flex; align-items: center; justify-content: center; width: 38px; height: 38px; flex: none; border-radius: 50%; background: #087b65; color: #fff; }
.play-mark { width: 0; height: 0; border: 6px solid transparent; border-left: 10px solid currentColor; transform: translateX(4px); }
.stop-mark { width: 11px; height: 11px; border-radius: 2px; background: currentColor; }
.call-turn.playable { position: relative; padding-right: 44px; }
.call-turn .replay { position: absolute; right: 0; top: 4px; width: 32px; height: 32px; background: #eff4f6; color: #476175; }
.call-turn.active .replay { color: white; background: #087b65; }
.call-turn.active .text { color: #087b65; }
.call-speaker { font-size: 12px; color: #087b65; font-weight: 600; overflow-wrap: anywhere; }
.mine .call-speaker { color: #4761ad; }
.call-turn .text { line-height: 23px; overflow-wrap: anywhere; }
.duration {
  font-size: 13px;
  color: #465268;
  flex-shrink: 0;
}
.wave {
  display: flex;
  align-items: center;
  gap: 3px;
  height: 16px;
  flex: 1;
}
.wave.reverse {
  justify-content: flex-end;
}
.bar {
  width: 3px;
  border-radius: 2px;
  background: #465268;
  opacity: 0.7;
}
.b1 { height: 7px; }
.b2 { height: 13px; }
.b3 { height: 10px; }
.msg-video {
  width: 200px;
  height: 150px;
  border-radius: 12px;
  overflow: hidden;
  position: relative;
  background: #1b2735;
}
.poster {
  width: 100%;
  height: 100%;
}
.poster-fallback {
  background: linear-gradient(150deg, #263b56, #16233a 60%, #2c2447);
}
.video-mask {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.play {
  width: 42px;
  height: 42px;
  border-radius: 21px;
  background: rgba(0, 0, 0, 0.42);
  border: 1px solid rgba(255, 255, 255, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  padding-left: 3px;
}
.video-duration {
  position: absolute;
  right: 8px;
  bottom: 6px;
  font-size: 11px;
  color: #fff;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.6);
}
.file-card {
  width: 250px;
  max-width: 100%;
  background: #fff;
  border-radius: 14px;
  padding: 12px;
  display: flex;
  align-items: center;
  gap: 10px;
  box-shadow: 0 1px 2px rgba(29, 42, 68, 0.04);
}
.file-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.file-name {
  font-size: 14px;
  color: #1a1f2e;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-size {
  font-size: 11px;
  color: #98a2b3;
}
.file-icon {
  width: 42px;
  height: 42px;
  border-radius: 11px;
  background: linear-gradient(135deg, #4267f5, #2f4fd8);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.read-tip {
  font-size: 10px;
  color: #a7b0c0;
  margin-top: 3px;
}
.origin-tip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-top: 3px;
  padding: 0 2px;
  font-size: 10px;
  line-height: 13px;
  color: #98a2b3;
}
.time-tip {
  text-align: center;
  padding: 14px 0 6px;
  font-size: 11px;
  color: #98a2b3;
}
.system-tip {
  text-align: center;
  padding: 8px 44px;
  font-size: 11px;
  line-height: 17px;
  color: #98a2b3;
}
.inlineMention { color: #125eca; font-weight: 500; }
</style>
