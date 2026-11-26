export type AgentStatus = 'checking' | 'online' | 'offline' | 'busy';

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
}

export type ChatMessageType = 'text' | 'image' | 'voice' | 'video' | 'file' | 'time' | 'system';

export interface MessageOrigin {
  target: 'direct' | 'agent';
  backend?: string;
  reason?: string;
}

export interface ChatMessage {
  id: string;
  type: ChatMessageType;
  side?: 'me' | 'other';
  time: number;
  text?: string;
  src?: string;
  duration?: number;
  name?: string;
  size?: number;
  read?: boolean;
  /** 助手回复的来源，仅助手消息携带 */
  origin?: MessageOrigin;
}

export function statusText(status: AgentStatus): string {
  if (status === 'checking') return '连接中';
  if (status === 'online') return '在线';
  if (status === 'busy') return '忙碌';
  return '离线';
}

export function originText(origin?: MessageOrigin): string {
  if (!origin) return '';
  if (origin.target === 'agent') return '桌面 Agent';
  return '直连 LLM';
}
