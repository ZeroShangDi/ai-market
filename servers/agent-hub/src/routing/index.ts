/** Program routes are structural; text intent is the only replaceable semantic part. */
export type TurnKind = 'text' | 'image' | 'video' | 'file' | 'voice';

export interface Turn {
  kind: TurnKind;
  text: string;
  fromVoice: boolean;
  attachments: Array<{ name: string; mime: string; size?: number }>;
}

export interface TextIntent {
  target: 'direct' | 'agent';
  needsSearch: boolean;
  needsTask: boolean;
  reason: string;
}

export interface TextIntentRouter {
  route(text: string): Promise<TextIntent>;
}

export interface RouteDecision extends TextIntent {
  reply: 'text' | 'voice';
}

const SEARCH = /天气|新闻|股价|汇率|实时|查一下|搜一下|搜索|网上|最新|今天|明天/;
const TASK = /帮我|执行|打开|关闭|运行|安装|部署|下载|整理|创建|修改|删除|发送|定时|提醒/;

/** Current rules. Replace this class with a semantic/Laya model later. */
export class RuleTextIntentRouter implements TextIntentRouter {
  async route(text: string): Promise<TextIntent> {
    const needsSearch = SEARCH.test(text);
    const needsTask = TASK.test(text);
    return {
      target: needsSearch || needsTask ? 'agent' : 'direct',
      needsSearch,
      needsTask,
      reason: needsSearch ? 'search' : needsTask ? 'task' : 'direct-text'
    };
  }
}

export class TurnRouter {
  constructor(private readonly textIntent: TextIntentRouter) {}

  async route(turn: Turn): Promise<RouteDecision> {
    // Program routing: no semantic model involved, and not replaceable by Laya.
    if (turn.kind === 'image' || turn.kind === 'video' || turn.kind === 'file') {
      return { target: 'agent', reply: turn.fromVoice ? 'voice' : 'text', needsSearch: false, needsTask: false, reason: 'attachment' };
    }
    if (turn.kind === 'voice' || turn.fromVoice) {
      const intent = await this.textIntent.route(turn.text);
      // Speech only changes the reply modality; intent still decides direct vs agent.
      return { ...intent, reply: 'voice', reason: `speech:${intent.reason}` };
    }
    const intent = await this.textIntent.route(turn.text);
    return { ...intent, reply: 'text' };
  }
}

interface IntentLlm {
  complete(messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>): Promise<string>;
}

/** Ask the configured model for intent, then fall back to deterministic rules. */
export class LlmTextIntentRouter implements TextIntentRouter {
  private readonly fallback = new RuleTextIntentRouter();

  constructor(private readonly llm: IntentLlm) {}

  async route(text: string): Promise<TextIntent> {
    try {
      const raw = await this.llm.complete([
        {
          role: 'system',
          content: [
            '你是消息路由器，只输出一个 JSON 对象，不要 Markdown。',
            '字段：target = "direct" | "agent"，needsSearch = boolean，needsTask = boolean，reason = 简短中文。',
            'direct：普通聊天、知识问答、写作、解释，不需要外部实时信息或工具。',
            'agent：需要联网/实时信息、执行任务、操作设备、查看附件、图片视频、跨应用操作。',
            '如果用户说天气、新闻、股价、汇率、最新、搜索、查一下、现在几点等实时信息，needsSearch=true，target=agent。',
            '如果用户要求执行动作，needsTask=true，target=agent。'
          ].join('\n')
        },
        { role: 'user', content: text.slice(0, 4000) }
      ]);
      const match = /\{[\s\S]*\}/.exec(raw);
      const parsed = JSON.parse(match ? match[0] : raw) as Partial<TextIntent>;
      const needsSearch = Boolean(parsed.needsSearch);
      const needsTask = Boolean(parsed.needsTask);
      return {
        target: needsSearch || needsTask || parsed.target === 'agent' ? 'agent' : 'direct',
        needsSearch,
        needsTask,
        reason: String(parsed.reason || 'llm')
      };
    } catch {
      return this.fallback.route(text);
    }
  }
}

export function createRouter(llm?: IntentLlm): TurnRouter {
  return new TurnRouter(llm ? new LlmTextIntentRouter(llm) : new RuleTextIntentRouter());
}
