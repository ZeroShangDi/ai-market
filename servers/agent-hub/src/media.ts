import type { DialogueAttachment } from './dialogue.js';
import type { VoiceTranscriber } from './voice.js';

const defaults: Record<string, string> = {
  image: '用户发来一张图片，请查看附件。',
  audio: '用户发来一段语音，请查看附件。',
  file: '用户发来一个文件，请查看附件。'
};

export async function prepareMedia(kind: string, text: string, attachments: DialogueAttachment[], voice?: VoiceTranscriber | null) {
  const fromVoice = kind === 'audio' || kind === 'voiceText';
  if (kind === 'audio' && attachments.length) {
    if (!voice) throw Object.assign(new Error('语音识别服务未配置，请在电脑端配置语音服务或改用文字。'), { code: 'VOICE_UNAVAILABLE' });
    try { text = await voice.transcribe(attachments[0].buffer, attachments[0].mime); }
    catch (error) { throw new Error('语音转写失败：' + (error as Error).message.slice(0, 100)); }
    attachments = [];
  }
  return { text: text || defaults[kind] || '', fromVoice, attachments };
}
