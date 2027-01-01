import { ref } from 'vue';

export type Replay = { id: string; index: number; all: boolean };
export interface ClipPlayer {
  src: string;
  play(): void;
  destroy(): void;
  onEnded(fn: () => void): void;
  onError(fn: () => void): void;
}

/** One active clip. Invalidate late end/error callbacks before releasing a player. */
export function createReplay(make: () => ClipPlayer, failed: () => void) {
  const current = ref<Replay>();
  let player: ClipPlayer | undefined;
  function stop() {
    const old = player;
    player = undefined;
    current.value = undefined;
    old?.destroy();
  }
  function toggle(id: string, clips: (string | undefined)[], index?: number) {
    const active = current.value;
    const stopping = active?.id === id && (index === undefined || active.index === index);
    stop();
    if (stopping) return;
    function next(i: number) {
      if (index === undefined) while (i < clips.length && !clips[i]) i++;
      const src = clips[i];
      if (!src) return;
      try {
        const clip = player = make();
        current.value = {id, index:i, all:index === undefined};
        clip.onEnded(() => {
          if (player !== clip) return;
          stop();
          if (index === undefined) next(i + 1);
        });
        clip.onError(() => {
          if (player !== clip) return;
          stop();
          failed();
        });
        clip.src = src;
        clip.play();
      } catch { stop(); failed(); }
    }
    next(index ?? 0);
  }
  return { current, stop, toggle };
}
