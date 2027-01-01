// Same local media tap as the Android inline WebView.
import '../../../../../servers/voice/src/voice_service/web/recorder.js';
export interface CallRecorder {
  attach(role: 'user' | 'assistant', stream?: MediaStream | null): void;
  message(data: unknown): void;
  flush(): void;
  close(): void;
}
export function startCapture(save: (id:string, audio:Uint8Array)=>void, fail:()=>void): CallRecorder {
  return (window as any).createCallRecorder(save, fail);
}
