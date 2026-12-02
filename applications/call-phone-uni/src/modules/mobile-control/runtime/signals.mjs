// The uni-app logic layer can run without the browser's AbortController.
export function createControlAbortController() {
 if (typeof AbortController === 'function') return new AbortController();

 let aborted = false;
 const listeners = new Set();
 return {
  signal: {
   get aborted() { return aborted; },
   addEventListener(_type, listener) { if (!aborted) listeners.add(listener); },
   removeEventListener(_type, listener) { listeners.delete(listener); },
  },
  abort() {
   if (aborted) return;
   aborted = true;
   const pending = [...listeners];
   listeners.clear();
   for (const listener of pending) listener();
  },
 };
}

// AbortSignal.any is not present in every Android System WebView.
export function linkedSignal(...signals){
 const controller=createControlAbortController(),cleanups=[];
 for(const signal of signals.filter(Boolean)){
  if(signal.aborted){controller.abort();break;}
  const abort=()=>controller.abort();signal.addEventListener('abort',abort,{once:true});cleanups.push(()=>signal.removeEventListener('abort',abort));
 }
 return {signal:controller.signal,dispose:()=>cleanups.forEach(fn=>fn())};
}
