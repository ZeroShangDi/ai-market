import copyText from './resources/index.json';
import { formatText } from './format-text.js';
import { ContextSession } from './context-session.js';
import { loadConversationPlugin } from './conversation-plugin.js';
import os from 'node:os';
import fs from 'node:fs';
import { AgentTestManager } from './agent-tests.js';
import { ControllerDialogue } from './adapters/controller.js';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createHubServer } from './server.js';
import { AgentLinkClient } from './agent-link.js';
import { CmbAdapter } from './adapters/cmb.js';
import { ChatService } from './chat.js';
import { createVoiceTranscriber } from './voice.js';
import { configuredRouter, configuredDialogue } from './routing/index.js';
import { CmbDialogue, LlmDialogue, UnconfiguredDialogue, type DialogueBackend } from './dialogue.js';
import { DshAdapter } from './adapters/dsh.js';
import { DshConnectorAdapter } from './adapters/dsh-connector.js';
import { AgentRegistry, type AgentEntry } from './agents.js';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

interface AgentConfig {
  id: string;
  name?: string;
  icon?: string;
  kind?: string;
  entry?: string;
  workspace?: string;
  character?: string;
  createRequiresMessage?: boolean;
}

const host = arg('host', '127.0.0.1');
const port = Number(arg('port', '34200'));
const dataDir = arg('data-dir', path.join(os.homedir(), '.ai-market', 'agent-hub'));
const hostToken = arg('host-token', process.env.HUB_HOST_TOKEN || randomBytes(24).toString('base64url'));
const linkUrl = arg('agent-link', process.env.AGENT_LINK_URL || '');
const linkToken = arg('agent-link-token', process.env.AGENT_LINK_HOST_TOKEN || '');
const desktopName = process.env.HUB_DESKTOP_NAME || os.hostname();

function llmConfig(): { url: string; key: string; model: string } | null {
  const url = (process.env.HUB_LLM_URL || '').trim();
  const key = (process.env.HUB_LLM_API_KEY || '').trim();
  const model = (process.env.HUB_LLM_MODEL || '').trim();
  return loadConversationPlugin().hasLlmConfiguration({ url, key, model }) ? { url, key, model } : null;
}

function llmDialogue(): LlmDialogue | null {
  return configuredDialogue(llmConfig());
}

function cmbDialogue(entry: string): CmbDialogue | null {
  const baseUrl = process.env.CMB_BASE_URL || '';
  const cookie = process.env.CMB_COOKIE || '';
  const csrf = process.env.CMB_CSRF || '';
  if (!baseUrl || !cookie || !csrf) return null;
  return new CmbDialogue(new CmbAdapter({
    baseUrl,
    cookie,
    csrf,
    project: process.env.CMB_PROJECT || '',
    entry
  }));
}

/** 一个 Agent 一套后端；同一种传输只写一次，Agent 只是配置行。 */
export function buildConfiguredEntry(config: AgentConfig): AgentEntry {
  const id = String(config.id || '').trim().slice(0, 40);
  const base = {
    id,
    name: String(config.name || id).slice(0, 40),
    icon: String(config.icon || id).slice(0, String(config.icon || '').startsWith('data:image/') ? 2 * 1024 * 1024 : 2048),
    kind: config.kind || 'cmb',
    ...(config.workspace ? { workspace: config.workspace } : {}),
    ...(config.character ? { character: config.character } : {})
  };
  switch (base.kind) {
    case 'cmb-controller': {
      const endpoint = process.env.CMB_CONTROLLER_URL || '';
      const token = process.env.CMB_CONTROLLER_TOKEN || '';
      if (!endpoint || !token) throw new Error(copyText.controller);
      const capacity = process.env.HUB_AGENT_CONCURRENCY?.trim();
      const dialogue = new ControllerDialogue({
        concurrency: capacity ? Number(capacity) : undefined,
        endpoint, token, provider: String(config.entry || id), createRequiresMessage: config.createRequiresMessage,
        workspace: config.workspace, sessionFile: path.join(dataDir, `cmb-${id}-session.json`)
      });
      return { ...base, controllerProvider: String(config.entry || id), state: 'stopped', dialogue: llmDialogue() || new UnconfiguredDialogue(), agent: dialogue };
    }
    case 'cmb': {
      const dialogue = cmbDialogue(String(config.entry || 'desktop'));
      if (dialogue) return { ...base, dialogue: llmDialogue() || new UnconfiguredDialogue(), agent: dialogue };
      break;
    }
    case 'dsh-connector': {
      const dialogue = new DshConnectorAdapter(undefined, { workspace: config.workspace });
      return { ...base, dialogue: llmDialogue() || new UnconfiguredDialogue(), agent: dialogue };
    }
    case 'dsh-cli': {
      const dialogue = new DshAdapter({ cwd: config.workspace });
      return { ...base, dialogue: llmDialogue() || new UnconfiguredDialogue(), agent: dialogue };
    }
  }
  const fallback = llmDialogue() || new UnconfiguredDialogue();
  return { ...base, dialogue: fallback, agent: null };
}

/** 未配置 HUB_AGENTS 时保持旧行为：一个 Agent，LLM 直聊 + 桌面后端执行任务。 */
function legacyEntry(): AgentEntry {
  const llm = llmDialogue();
  const cmbReady = process.env.HUB_AGENT === 'cmb' && process.env.CMB_BASE_URL && process.env.CMB_COOKIE && process.env.CMB_CSRF;
  const cmb = cmbReady ? cmbDialogue(process.env.CMB_ENTRY || 'desktop') : null;
  const dialogue: DialogueBackend = llm || new UnconfiguredDialogue();
  const agent: DialogueBackend | null = process.env.HUB_AGENT_BACKEND === 'cmb'
    ? null
    : process.env.HUB_DSH_BACKEND === 'cli'
      ? new DshAdapter()
      : new DshConnectorAdapter();
  return {
    id: 'dsh',
    name: process.env.HUB_AGENT_NAME || 'DSH',
    icon: 'dsh',
    kind: cmb ? 'cmb' : 'dsh-connector',
    dialogue,
    agent: cmb || agent
  };
}

function buildRegistry(configuredAgents?: AgentConfig[]): AgentRegistry {
  const raw = configuredAgents ? JSON.stringify(configuredAgents) : process.env.HUB_AGENTS || '';
  if (raw.trim()) {
    try {
      const list = JSON.parse(raw) as AgentConfig[];
      if (Array.isArray(list)) {
        const entries = list
          .filter((item) => item && item.id)
          .map((item) => buildConfiguredEntry(item));
        return new AgentRegistry(entries);
      }
    } catch (error) {
      console.warn(formatText(copyText.invalidAgents, (error as Error).message));
    }
  }
  return new AgentRegistry([legacyEntry()]);
}

async function main() {
  const configuredAgents: AgentConfig[] | undefined = process.argv.includes('--agents-stdin')
    ? await require('../../agent-link/bin/startup-config.cjs').readAgentConfig() : undefined;
  const registry = buildRegistry(configuredAgents);
  const voiceUrl = process.env.VOICE_SERVICE_URL || '';
  const voiceToken = process.env.VOICE_HOST_TOKEN || '';
  const transcriber = voiceUrl && voiceToken ? createVoiceTranscriber(voiceUrl, voiceToken) : null;
  const config = llmConfig();
  const mode = loadConversationPlugin().normalizeMode(process.env.HUB_CONVERSATION_MODE, Boolean(config));
  const chat = new ChatService(registry, transcriber, configuredRouter(config), mode,
    new ContextSession(path.join(dataDir, 'context-session.json')));
  const managed = Boolean(process.env.CMB_CONTROLLER_URL);
  let refreshingController = false;
  let link: AgentLinkClient | null = null;
  const hub = createHubServer({
    stopTurn: (agent, id, memberId) => chat.stopTurn(agent, id, memberId),
    agentTests: process.env.CMB_CONTROLLER_URL && process.env.CMB_CONTROLLER_TOKEN ? new AgentTestManager({ endpoint: process.env.CMB_CONTROLLER_URL, token: process.env.CMB_CONTROLLER_TOKEN }) : undefined,
    dataDir,
    hostToken,
    host,
    port,
    voiceGreeting: agent => chat.describeEvent('call_connected',agent,true),
    voiceTurn: (text, agentId, onText, signal, callId, history) => chat.voiceTurn(text, agentId, onText, signal, callId, history),
    routeTurn: (text) => chat.routeText(text),
    agents: () => registry.list(),
    configureAgents: async (configs: AgentConfig[]) => {
      const entries = configs.map(config => {
        if (registry.has(config.id)) {
          const current = registry.get(config.id);
          if (current.workspace === config.workspace && current.kind === config.kind && current.controllerProvider === config.entry) {
            current.name = String(config.name || config.id).slice(0, 40);
            current.icon = String(config.icon || config.id).slice(0, String(config.icon || '').startsWith('data:image/') ? 2 * 1024 * 1024 : 2048);
            return current;
          }
        }
        return buildConfiguredEntry(config);
      });
      registry.replace(entries);
      if (managed) await refreshController();
      else await link?.setAgents(registry.list());
    }
  });
  const info = await hub.start();
  console.log(`agent-hub listening on ${info.baseUrl}`);
  console.log(`data: ${dataDir}`);
  console.log(`agents: ${registry.list().map((item) => `${item.name}(${item.id})`).join(', ')}`);
  console.log(`host token: ${hostToken}`);

  if (linkUrl && linkToken) {
    link = new AgentLinkClient({
      baseUrl: linkUrl,
      hostToken: linkToken,
      cursorFile: path.join(dataDir, 'agent-link-cursor.json'),
      recoveryNotice: agent => chat.describeEvent('restart_outcome_unknown', agent),
      onMessage: (message) => chat.handle(message)
    });
    chat.attach(link);
    link.start();
    try {
      await link.setAgents(registry.list(), managed);
    } catch (error) {
      console.warn(formatText(copyText.syncFailed, (error as Error).message));
    }
    console.log(`agent-link: ${linkUrl} (${desktopName})`);
  } else {
    console.log('agent-link: disabled (set AGENT_LINK_URL and AGENT_LINK_HOST_TOKEN)');
  }

  async function refreshController() {
    if (refreshingController || !managed) return;
    refreshingController = true;
    try {
      const response = await fetch(process.env.CMB_CONTROLLER_URL!, {
        method: 'POST', headers: { Authorization: `Bearer ${process.env.CMB_CONTROLLER_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'clients' }), signal: AbortSignal.timeout(10000)
      });
      const value = await response.json() as any;
      if (!response.ok) throw new Error(copyText.unavailable);
      for (const entry of registry.list().filter(item => item.kind === 'cmb-controller')) {
        const provider = registry.get(entry.id).controllerProvider || entry.id;
        const client = (value.clients || []).find((item: any) => item.id === provider);
        const workspace = registry.get(entry.id).workspace;
        let writable = false;
        try {
          if (workspace && fs.statSync(workspace).isDirectory()) {
            fs.accessSync(workspace, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
            writable = true;
          }
        } catch { /* Wait for a usable working directory. */ }
        registry.setState(entry.id, writable && client?.connected && client?.available ? 'ready' : 'stopped');
      }
    } catch {
      for (const entry of registry.list().filter(item => item.kind === 'cmb-controller')) registry.setState(entry.id, 'error');
    }
    try { await link?.setAgents(registry.list(), true); }
    catch { /* Next refresh retries state sync only. */ }
    finally { refreshingController = false; }
  }
  const controllerTimer = setInterval(() => { void refreshController(); }, 10000);
  void refreshController();

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      clearInterval(controllerTimer);
      const stoppingLink = link?.stop();
      chat.stop();
      await stoppingLink;
      await hub.stop();
      process.exit(0);
    });
  }
}

if (require.main === module) void main().catch(error => {
  console.error(error instanceof Error ? error.message : copyText.agent);
  process.exitCode = 1;
});
