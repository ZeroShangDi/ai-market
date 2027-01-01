import path from 'node:path';
import type { DialogueAttachment, DialogueBackend } from './dialogue.js';
import type { ConversationMode, Turn, RouteDecision, TextIntent } from './routing/index.js';
import type { HandleAgentPrompt } from './agent-control.js';

interface ConversationPlugin {
  historyLimits: {hits:number;following:number;spanMs:number};
  searchHistory(records: Array<{at:number; window?:string; text:string; content:string}>, keyword:string, window?:string): string;
  excerpt(text: string, limit: number): string;
  resolveGroupMention(mentions: unknown, members: readonly { id: string }[]):
    | { agentId: string }
    | { error: 'INVALID_MENTIONS' | 'MENTION_REQUIRED' | 'MULTIPLE_MENTIONS' | 'UNKNOWN_MEMBER' };
  hasLlmConfiguration(model: { url?: string; model?: string; key?: string; hasKey?: boolean }): boolean;
  normalizeMode(mode: unknown, hasLlm: boolean): ConversationMode;
  describeEvent(model: DialogueBackend, event: Record<string, unknown>, voice?: boolean, signal?: AbortSignal): Promise<string>;
  directPrompt: string;
  voicePrompt: string;
  intentPrompt: string;
  notification(model: unknown, turn: Turn): Promise<string | undefined>;
  defaultRoute(): TextIntent;
  planBroadcast(turn: { text:string; history?: import('./dialogue.js').CallHistory; query?: string }, direct: DialogueBackend, mode: ConversationMode, signal?: AbortSignal): Promise<{target:'agent'|'direct'|'read'; answer?:string;query?:'status'|'history'}>;
  validateIntent(value: unknown): TextIntent;
  plan(turn: Turn, direct: DialogueBackend, mode: ConversationMode, signal?: AbortSignal, onText?: (text: string) => Promise<void>): Promise<RouteDecision | null>;
  routeMode(mode: ConversationMode, turn: Turn, hasLlm: boolean, automatic: () => Promise<RouteDecision>, model?: unknown): Promise<RouteDecision>;
  run(input: {
    liveCall?: boolean;
    turn: { availableFiles?: Turn['availableFiles']; collectOutputs?: Turn['collectOutputs']; history?: import('./dialogue.js').CallHistory; text: string; fromVoice: boolean; attachments: DialogueAttachment[] };
    route: RouteDecision | null;
    mode?: ConversationMode;
    direct: DialogueBackend;
    agent: DialogueBackend | null;
    onText?: (text: string) => Promise<void>;
    signal?: AbortSignal;
    onNoticeUnavailable?: () => void;
    onDispatched?: () => (() => Promise<boolean>) | void;
    onAccepted?: () => Promise<void>;
    onPrompt?: HandleAgentPrompt;
    notify?: (text: string, reason?: string) => Promise<void>;
  }): Promise<{ speech?: string; uncertain?: boolean; failed?: boolean; waiting?: boolean; text: string; backend: string; target: 'direct' | 'agent' }>;
}

/** Load the managed policy package without adding capability-specific branches to transports. */
export function loadConversationPlugin(root = path.resolve(__dirname, '../../../plugins/conversation-router')): ConversationPlugin {
  const manifest = require(path.join(root, 'plugin.json'));
  if (!manifest.entry || path.basename(manifest.entry) !== manifest.entry) throw new Error('INVALID_PLUGIN_ENTRY');
  return require(path.join(root, manifest.entry));
}
