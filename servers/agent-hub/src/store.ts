import copyText from './resources/store.json';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CreateTaskInput, Task, TaskPatch, TaskStatus } from './types.js';

const STATUSES: TaskStatus[] = ['queued', 'running', 'waiting', 'done', 'failed', 'cancelled'];

interface StoreData {
  version: 1;
  tasks: Task[];
}

export class TaskStore {
  readonly file: string;
  data: StoreData;

  constructor(file: string) {
    this.file = file;
    this.data = { version: 1, tasks: [] };
  }

  load(): this {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<StoreData>;
      if (raw && Array.isArray(raw.tasks)) this.data = { version: 1, tasks: raw.tasks };
    } catch {
      // First run or unreadable state starts empty.
    }
    return this;
  }

  save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  list(): Task[] {
    return [...this.data.tasks].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): Task | undefined {
    return this.data.tasks.find((task) => task.id === id);
  }

  create(input: CreateTaskInput): Task {
    const prompt = String(input.prompt || '').trim();
    if (!prompt) throw new Error('EMPTY_PROMPT');
    const now = Date.now();
    const title = String(input.title || prompt).trim().slice(0, 80) || copyText.untitled;
    const task: Task = {
      id: randomUUID(),
      title,
      prompt: prompt.slice(0, 12000),
      status: 'queued',
      assignee: input.assignee,
      conversationId: input.conversationId,
      createdAt: now,
      updatedAt: now
    };
    this.data.tasks.push(task);
    this.save();
    return task;
  }

  update(id: string, patch: TaskPatch): Task | undefined {
    const task = this.get(id);
    if (!task) return undefined;
    if (patch.status !== undefined) {
      if (!STATUSES.includes(patch.status)) throw new Error('INVALID_STATUS');
      task.status = patch.status;
    }
    if (patch.result !== undefined) task.result = String(patch.result).slice(0, 20000);
    if (patch.error !== undefined) task.error = String(patch.error).slice(0, 4000);
    task.updatedAt = Date.now();
    this.save();
    return task;
  }
}
