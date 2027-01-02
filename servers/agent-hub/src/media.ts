import copyText from './resources/media.json';
import type { DialogueAttachment } from './dialogue.js';
import type { VoiceTranscriber } from './voice.js';

export async function prepareMedia(kind: string, text: string, attachments: DialogueAttachment[], voice?: VoiceTranscriber | null) {
  const fromVoice = kind === 'audio' || kind === 'voiceText';
  if (kind === 'audio' && attachments.length) {
    if (!voice) throw Object.assign(new Error(copyText.unavailable), { code: 'VOICE_UNAVAILABLE' });
    try { text = await voice.transcribe(attachments[0].buffer, attachments[0].mime); }
    catch (error) { throw new Error(copyText.failed + (error as Error).message.slice(0, 100)); }
    attachments = [];
  }
  return { text, fromVoice, attachments };
}
