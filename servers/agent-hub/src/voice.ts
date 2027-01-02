import { formatText } from './format-text.js';
import copyText from './resources/voice.json';
export interface VoiceTranscriber {
  speak?(callId: string, text: string, noticeId?: string, contextText?: string): Promise<void>;
  withdraw?(callId: string, noticeId: string): Promise<void>;
  transcribe(buffer: Buffer, mime: string): Promise<string>;
  synthesize(text: string): Promise<Buffer>;
}

export function createVoiceTranscriber(baseUrl: string, hostToken: string): VoiceTranscriber {
  const playback = async (body: object) => {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/speak/session`, {
      method: 'POST', signal: AbortSignal.timeout(2500),
      headers: { Authorization: `Bearer ${hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!response.ok) throw new Error(formatText(copyText.delivery, response.status));
  };
  return {
    speak: (callId, text, noticeId, contextText) => playback({callId, text, noticeId, contextText}),
    withdraw: (callId, noticeId) => playback({ callId, noticeId, cancel: true }),
    async transcribe(buffer, mime) {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}/transcribe`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hostToken}`,
          'Content-Type': mime || 'application/octet-stream'
        },
        body: buffer
      });
      if (!response.ok) throw new Error(formatText(copyText.asr, response.status));
      const body = await response.json() as { text?: string };
      const text = String(body.text || '').trim();
      if (!text) throw new Error(copyText.empty);
      return text;
    },
    async synthesize(text) {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}/tts`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${hostToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }), signal: AbortSignal.timeout(30000)
      });
      if (!response.ok) throw new Error(formatText(copyText.tts, response.status));
      return Buffer.from(await response.arrayBuffer());
    }
  };
}
