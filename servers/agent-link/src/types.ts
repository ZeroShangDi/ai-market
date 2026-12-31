export type MessageDirection = 'in' | 'out';
export type MessageType = 'text' | 'image' | 'audio' | 'file' | 'approval' | 'approval-result' | 'question' | 'question-result';
export type PairingDecision = 'allow' | 'deny';
export type PromptAnswer = { id: string; selected: string[]; custom?: string };
export type PairingStatus = 'pending' | 'allowed' | 'denied' | 'expired' | 'answered';

export interface PairingSession {
  code: string;
  secret: string;
  expiresAt: number;
}

export interface Pairing {
  id: string;
  name: string;
  tokenHash: string;
  pairedAt: number;
}

export interface PromptOption {
  label: string;
  description?: string;
}

export interface PromptQuestion {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: PromptOption[];
  multiSelect?: boolean;
  intent?: { kind: string; approve?: string };
}

export interface AgentDescriptor {
  id: string;
  name: string;
  icon: string;
  /** 接入类型：dsh / cmb / 其他，宿主自定 */
  kind?: string;
  state?: 'ready' | 'stopped' | 'error';
  detail?: string;
}

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
}

/** 宿主回复经过的路由；仅助手消息携带，供手机区分直连 LLM 与桌面 Agent。 */
export interface ReplySource {
  taskTitle?: string;
  memberId?: string;
  taskId?: string;
  taskStatus?: 'processing' | 'waiting' | 'completed' | 'failed' | 'interrupted';
  target: 'direct' | 'agent';
  backend?: string;
  reason?: string;
}

export interface StoredMessage {
  query?: 'status' | 'history';
  queryTask?: { id:string; status:NonNullable<ReplySource['taskStatus']> };
  id: string;
  seq: number;
  direction: MessageDirection;
  text: string;
  clientId?: string | null;
  at: number;
  read: boolean;
  type?: MessageType;
  approvalId?: string;
  requestId?: string;
  title?: string;
  reason?: string;
  status?: PairingStatus | 'closed' | 'submitted' | 'unconfirmed';
  answers?: PromptAnswer[];
  pairingId?: string;
  questions?: PromptQuestion[];
  attachments?: Attachment[];
  /** 音频时长，单位秒；旧记录允许缺失。 */
  duration?: number;
  source?: ReplySource;
  device?: string;
  /** 消息归属的 Agent；v2 起必填，旧数据迁移为默认 Agent */
  mentions?: string[];
  recipients?: string[];
  agent?: string;
}

export interface StoreData {
  version: number;
  pairing: Pairing | null;
  /** 这台桌面可接入的 Agent 列表；一条链路承载多个 */
  agents: AgentDescriptor[];
  messages: StoredMessage[];
  nextSeq: number;
}

export interface StartedInfo {
  port: number;
  baseUrl: string;
  /** 配置了外网地址时给出，手机作为备用通道 */
  altBaseUrl?: string;
  instance: string;
  desktop: { name: string };
  agents: AgentDescriptor[];
  localUrl: string;
  code: string;
  expiresAt: number;
  qr: string;
  payload: string;
  hostToken: string;
}

export interface PairStatus {
  paired: boolean;
  device: { name: string; pairedAt: number } | null;
  code: string | null;
  expiresAt: number | null;
  baseUrl: string;
  altBaseUrl?: string;
  instance: string;
  desktop: { name: string };
  agents: AgentDescriptor[];
  /** 兼容旧客户端：首个 Agent */
  agent: { name: string; icon: string };
}

export interface PhoneLinkOptions {
  dataDir: string;
  /** 桌面名称，显示在手机连接信息里 */
  desktopName?: string;
  /** 可接入的 Agent；兼容旧调用只传 agentName 时自动生成一个 */
  agents?: AgentDescriptor[];
  agentName?: string;
  agentIcon?: string;
  /** 外网（内网穿透/反代）根地址，例如 https://home.example.com；手机配对后自动降级使用 */
  publicUrl?: string;
  port?: number;
  host?: string;
  onMessage?: (message: StoredMessage) => Promise<void> | void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** 宿主（DSH/Codex 插件）访问 /api/host/* 的令牌；不传则每次启动随机生成 */
  hostToken?: string;
  /** HTTPS base URL of servers/voice, e.g. https://host.ts.net:48083 */
  voiceUrl?: string;
  voiceLocalPort?: number;
  voiceHostToken?: string;
}

export interface ApprovalRequest {
  title?: string;
  reason?: string;
  timeoutMs?: number;
  agent?: string;
  signal?: AbortSignal;
}

export interface QuestionRequest {
  confirmDelivery?: boolean;
  title?: string;
  questions: PromptQuestion[];
  timeoutMs?: number;
  agent?: string;
  signal?: AbortSignal;
}

export interface PhoneLink {
  start(): Promise<StartedInfo>;
  stop(): Promise<void>;
  status(): Promise<PairStatus>;
  refresh(): { code: string; expiresAt: number; payload: string; qr: string };
  send(text: string, attachments?: Attachment[], agent?: string): StoredMessage;
  setAgents(agents: AgentDescriptor[]): AgentDescriptor[];
  agents(): AgentDescriptor[];
  readonly instance: string;
  requestApproval(request: ApprovalRequest): Promise<PairingDecision>;
  decideApproval(id: string, decision: PairingDecision): boolean;
  requestQuestion(request: QuestionRequest): Promise<{ answers: PromptAnswer[] } | null>;
  answerQuestion(id: string, answers: PromptAnswer[]): boolean;
  markRead(ids: string[]): boolean;
  messagesAfter(seq: number, agent?: string): StoredMessage[];
  readonly baseUrl: string;
  readonly pageUrl: string;
}
