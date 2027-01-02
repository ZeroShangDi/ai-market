import * as native from '@/uni_modules/portable-voice';

/** Open the portable voice WebView for an agent call URL and forward native events. */
export function openVoice(url: string, callback: (event: string) => void) {
  native.openVoice(url, callback);
}

export function openInlineVoice(url: string, callback: (event: string) => void) {
  native.openInlineVoice(url, callback);
}

export function supportsInlineVoiceLan() {
  return typeof native.openInlineVoiceLan === 'function';
}

export function openInlineVoiceLan(url: string, host: string, port: number, callback: (event: string) => void) {
  native.openInlineVoiceLan(url, host, port, callback);
}

export function closeVoice() {
  native.closeVoice();
}

/** Controls the active inline call through the same managed native surface. */
export function controlVoice(control: { muted?: boolean; speaker?: boolean; record?: boolean }) {
  // The legacy speaker field switches Android audio routes. Mute only this call.
  const { speaker, ...rest } = control;
  native.deliverTask(JSON.stringify({ type: 'call-control', ...rest, playbackMuted: speaker === undefined ? undefined : !speaker }));
}
