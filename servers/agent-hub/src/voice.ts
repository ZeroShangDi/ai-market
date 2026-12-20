export interface VoiceTranscriber {
  transcribe(buffer: Buffer, mime: string): Promise<string>;
  synthesize(text: string): Promise<Buffer>;
}

export function createVoiceTranscriber(baseUrl: string, hostToken: string): VoiceTranscriber {
  return {
    async transcribe(buffer, mime) {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}/transcribe`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hostToken}`,
          'Content-Type': mime || 'application/octet-stream'
        },
        body: buffer
      });
      if (!response.ok) throw new Error(`ASR ${response.status}`);
      const body = await response.json() as { text?: string };
      const text = String(body.text || '').trim();
      if (!text) throw new Error('ASR empty text');
      return text;
    },
    async synthesize(text) {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}/tts`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${hostToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }), signal: AbortSignal.timeout(30000)
      });
      if (!response.ok) throw new Error(`TTS ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    }
  };
}
