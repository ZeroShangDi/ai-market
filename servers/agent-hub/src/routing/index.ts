import { loadConversationPlugin } from '../conversation-plugin.js';

/** Program routes are structural; text intent is the only replaceable semantic part. */
export type ConversationMode = 'auto' | 'llm' | 'agent';

export type TurnKind = 'text' | 'image' | 'video' | 'file' | 'voice';

export interface Turn {
  history?: import('../dialogue.js').CallHistory;
  kind: TurnKind;
  text: string;
  fromVoice: boolean;
  attachments: Array<{ name: string; mime: string; size?: number }>;
}

export interface TextIntent {
  target: 'direct' | 'agent' | 'read';
  query?: 'status' | 'history';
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

export class RuleTextIntentRouter implements TextIntentRouter {
  async route(text: string): Promise<TextIntent> {
    return loadConversationPlugin().ruleRoute(text);
  }
}

export class TurnRouter {
  constructor(private readonly textIntent: TextIntentRouter) {}

  async route(turn: Turn, mode: ConversationMode = 'auto', hasLlm = true): Promise<RouteDecision> {
    return loadConversationPlugin().routeMode(mode, turn, hasLlm, () => this.automatic(turn));
  }

  private async automatic(turn: Turn): Promise<RouteDecision> {
    // Program routing: no semantic model involved, and not replaceable by Laya.
    if (turn.attachments.length || turn.kind === 'image' || turn.kind === 'video' || turn.kind === 'file') {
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
    const structural = loadConversationPlugin().ruleRoute(text);
    if (structural.target !== 'direct' || structural.reason === 'no-tools') return structural;
    try {
      const raw = await this.llm.complete([
        {
          role: 'system',
          content: loadConversationPlugin().intentPrompt
        },
        { role: 'user', content: text.slice(0, 4000) }
      ]);
      const match = /\{[\s\S]*\}/.exec(raw);
      return loadConversationPlugin().validateIntent(JSON.parse(match ? match[0] : raw));
    } catch {
      return this.fallback.route(text);
    }
  }
}

export function createRouter(llm?: IntentLlm): TurnRouter {
  return new TurnRouter(llm ? new LlmTextIntentRouter(llm) : new RuleTextIntentRouter());
}
