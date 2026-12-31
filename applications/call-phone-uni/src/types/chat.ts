import type { RemoteMessage } from '../services/agent-link';
export type AgentStatus = 'checking' | 'online' | 'offline' | 'busy' | 'lan' | 'public';

export interface AgentConversation {
  id: string;
  name: string;
  color: string;
  /** 头像图片；为空时用文字头像 */
  avatar?: string;
  /** 展示在名称下方的 Agent 类型，例如「桌面 Agent」 */
  typeLabel: string;
  status: AgentStatus;
  lastMessage: string;
  time: number;
  unread: number;
  /** 是否来自局域网配对的本地 Agent */
  remote?: boolean;
  agentId?: string;
  baseUrl?: string;
  desktopName?: string;
}

export type ChatMessageType = 'text' | 'image' | 'voice' | 'video' | 'file' | 'time' | 'system' | 'call' | 'question';

export interface MessageOrigin {
  target: 'direct' | 'agent';
  backend?: string;
  reason?: string;
  taskId?: string;
  taskStatus?: 'processing' | 'completed' | 'failed' | 'interrupted';
}

export interface ChatAttachment {
  id: string;
  type: 'image' | 'file';
  src: string;
  name: string;
  size: number;
}

export interface ChatMessage {
  id: string;
  type: ChatMessageType;
  side?: 'me' | 'other';
  time: number;
  text?: string;
  src?: string;
  turns?: import('../modules/voice/transcript').VoiceTranscript[];
  duration?: number;
  name?: string;
  size?: number;
  read?: boolean;
  attachments?: ChatAttachment[];
  /** 助手回复的来源，仅助手消息携带 */
  origin?: MessageOrigin;
  question?: RemoteMessage;
}

export function statusText(status: AgentStatus): string {
  if (status === 'lan') return '局域网';
  if (status === 'public') return '公网';
  if (status === 'checking') return '连接中';
  if (status === 'online') return '在线';
  if (status === 'busy') return '忙碌';
  return '离线';
}

export function originText(origin?: MessageOrigin): string {
  if (!origin) return '';
  if (origin.reason === 'acknowledgement') {
    if (!origin.taskStatus) return '已交接';
    return { processing: '处理中', completed: '已完成', failed: '处理失败', interrupted: '已中断' }[origin.taskStatus];
  }
  if (origin.target === 'agent') return '桌面 Agent';
  return '直连 LLM';
}
