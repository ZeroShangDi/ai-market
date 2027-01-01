import copyText from './resources/index.json';
import { LlmClient } from '../llm.js';
import { LlmDialogue } from '../dialogue.js';
import { loadConversationPlugin } from '../conversation-plugin.js';

/** Program routes are structural; text intent is the only replaceable semantic part. */
export type ConversationMode = 'auto' | 'llm' | 'agent';

export type TurnKind = 'text' | 'image' | 'video' | 'file' | 'voice';

export interface Environment {
  id: string;
  name: string;
  provider: string;
  workspace?: string;
  ready: boolean;
  execute: boolean;
  read: boolean;
  stop: boolean;
  taskSessions: boolean;
}

export interface Turn {
  allowExecution?: boolean;
  availableFiles?: (raw: string) => string[];
  collectOutputs?: (raw: string) => void;
  tasks?: Map<string, unknown>;
  interactions?: Map<string, { agentId: string; origin: string }>;
  boundId?: string;
  origin?: string;
  taskId?: string;
  query?: 'status' | 'history';
  queryTask?: {id:string;status:string};
  broadcast?: boolean;
  coordinator?: boolean;
  directory?: Environment[];
  refreshIndex?: () => Turn["index"];
  index?: Array<{ id: string; agentId: string; origin: string; title: string; status: string }>;
  binding?: Environment;
  history?: import('../dialogue.js').CallHistory;
  kind: TurnKind;
  text: string;
  fromVoice: boolean;
  liveCall?: boolean;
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
  groupId?: string;
  agentId?: string;
  taskId?: string;
  sessionMode?: 'new' | 'continue';
  parentTask?: string;
  answer?: string;
  delegation?: { prompt?: string; context?: string };
  report?: (raw: string, signal?: AbortSignal) => Promise<string>;
  notification?: string;
  reply: 'text' | 'voice';
}

export class RuleTextIntentRouter implements TextIntentRouter {
  async route(text: string): Promise<TextIntent> {
    return loadConversationPlugin().defaultRoute();
  }
}

export class TurnRouter {
  constructor(private readonly textIntent: TextIntentRouter, private readonly model?: IntentLlm) {}

  async forMessage(turn: Turn, mode: ConversationMode, hasLlm: boolean) {
    const decision = await this.route(turn, mode, hasLlm);
    if (decision.target === 'agent' && this.model && hasLlm && mode !== 'agent') {
      const text = await loadConversationPlugin().notification(this.model, turn);
      if (text) return { ...decision, notification: text };
    }
    return decision;
  }

  async route(turn: Turn, mode: ConversationMode = 'auto', hasLlm = true): Promise<RouteDecision> {
    return loadConversationPlugin().routeMode(mode, turn, hasLlm, () => this.automatic(turn), this.model);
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

/** Ask the configured model for intent, never infer an execution from a failed model response. */
export class LlmTextIntentRouter implements TextIntentRouter {
  private readonly fallback = new RuleTextIntentRouter();

  constructor(private readonly llm: IntentLlm) {}

  async route(text: string): Promise<TextIntent> {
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
  return new TurnRouter(llm ? new LlmTextIntentRouter(llm) : new RuleTextIntentRouter(), llm);
}

type Model = { url: string; key: string; model: string } | null;

function modelOptions(model: Model) {
  if (!model || !loadConversationPlugin().hasLlmConfiguration(model)) return null;
  return { url: model.url.trim(), apiKey: model.key.trim(), model: model.model.trim() };
}

export function configuredRouter(model: Model) {
  const config = modelOptions(model);
  return createRouter(config ? new LlmClient({ ...config, timeoutMs: 8000 }) : undefined);
}

export function configuredDialogue(model: Model) {
  const config = modelOptions(model);
  return config ? new LlmDialogue(new LlmClient(config)) : null;
}

type MessageInput = Omit<Parameters<ReturnType<typeof loadConversationPlugin>['run']>[0], 'route' | 'turn'> & {
  checkTarget?: () => void;
  selectAgent?: (agentId: string, taskId?: string) => { agent: import('../dialogue.js').DialogueBackend; tasks: Map<string, unknown> };
  turn: Turn & { attachments: import('../dialogue.js').DialogueAttachment[] };
};

// Both transports enter here after Agent Link has serialized their conversation.
export async function runMessage(router: TurnRouter | null, input: MessageInput) {
  const { turn, mode = 'auto', direct } = input;
  const route = await loadConversationPlugin().plan(turn, direct, mode, input.signal)
    ?? (router ? await (router.forMessage || router.route).call(router, turn, mode, direct.name !== 'unconfigured') : null);
  input.signal?.throwIfAborted();
  if (route?.agentId) {
    if (!turn.coordinator || !input.selectAgent) throw new Error(copyText.restricted);
    const selected = input.selectAgent(route.agentId, route.taskId);
    input = { ...input, agent: selected.agent, turn: { ...turn, tasks: selected.tasks } };
  }
  if (route?.report || turn.broadcast) input.checkTarget?.();
  const started = Date.now();
  const result = await loadConversationPlugin().run({ ...input, route });
  return { result, route, started };
}
