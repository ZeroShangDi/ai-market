type Job = {
  key: string;
  start: () => void;
  cancel: () => void;
};

/** Independent sessions share capacity. A session has at most one native writer. */
export class TaskQueue {
  private active = new Set<string>();
  private pending: Job[] = [];
  constructor(private capacity = 3) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('INVALID_TASK_CAPACITY');
  }
  async run<T>(key: string, action: () => Promise<T>, signal?: AbortSignal, onQueued?: () => void): Promise<T> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const job: Job = {
        key,
        start: () => {
          signal?.removeEventListener('abort', job.cancel);
          this.active.add(key);
          resolve();
        },
        cancel: () => {
          this.pending = this.pending.filter(item => item !== job);
          reject(signal?.reason);
        }
      };
      if (this.active.size < this.capacity && !this.active.has(key)) return job.start();
      this.pending.push(job);
      signal?.addEventListener('abort', job.cancel, { once: true });
      onQueued?.();
    });
    try {
      signal?.throwIfAborted();
      return await action();
    } finally {
      this.active.delete(key);
      const next = this.pending.findIndex(job => !this.active.has(job.key));
      if (next >= 0) this.pending.splice(next, 1)[0].start();
    }
  }
}
