import path from 'node:path';
import type { DialogueAttachment, DialogueBackend } from './dialogue.js';
import type { RouteDecision, TextIntent } from './routing/index.js';
import type { HandleAgentPrompt } from './agent-control.js';

interface ConversationPlugin {
  directPrompt: string;
  intentPrompt: string;
  ruleRoute(text: string): TextIntent;
  validateIntent(value: unknown): TextIntent;
  run(input: {
    turn: { text: string; fromVoice: boolean; attachments: DialogueAttachment[] };
    route: RouteDecision | null;
    direct: DialogueBackend;
    agent: DialogueBackend | null;
    onText?: (text: string) => Promise<void>;
    signal?: AbortSignal;
    onAccepted?: () => Promise<void>;
    onPrompt?: HandleAgentPrompt;
    notify?: (text: string) => Promise<void>;
  }): Promise<{ text: string; backend: string; target: 'direct' | 'agent' }>;
}

/** Load the managed policy package without adding capability-specific branches to transports. */
export function loadConversationPlugin(root = path.resolve(__dirname, '../../../plugins/conversation-router')): ConversationPlugin {
  const manifest = require(path.join(root, 'plugin.json'));
  if (!manifest.entry || path.basename(manifest.entry) !== manifest.entry) throw new Error('INVALID_PLUGIN_ENTRY');
  return require(path.join(root, manifest.entry));
}
