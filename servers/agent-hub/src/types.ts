export type TaskStatus = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'cancelled';

export interface Task {
  id: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  assignee?: string;
  conversationId?: string;
  createdAt: number;
  updatedAt: number;
  result?: string;
  error?: string;
}

export interface CreateTaskInput {
  title?: string;
  prompt: string;
  assignee?: string;
  conversationId?: string;
}

export interface TaskPatch {
  status?: TaskStatus;
  result?: string;
  error?: string;
}

export interface HubStatus {
  ok: boolean;
  service: 'agent-hub';
  version: string;
  tasks: number;
  hostAuth: boolean;
}
