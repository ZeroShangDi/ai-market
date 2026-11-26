import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createHubServer } from './server.js';
import { AgentLinkClient } from './agent-link.js';
import { LlmClient } from './llm.js';
import { CmbAdapter } from './adapters/cmb.js';
import { ChatService } from './chat.js';
import { createVoiceTranscriber } from './voice.js';
import { createRouter } from './routing/index.js';
import { CmbDialogue, EchoDialogue, LlmDialogue, type DialogueBackend } from './dialogue.js';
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
}

const host = arg('host', '127.0.0.1');
const port = Number(arg('port', '34200'));
const dataDir = arg('data-dir', path.join(os.homedir(), '.ai-market', 'agent-hub'));
const hostToken = arg('host-token', process.env.HUB_HOST_TOKEN || randomBytes(24).toString('base64url'));
const linkUrl = arg('agent-link', process.env.AGENT_LINK_URL || '');
const linkToken = arg('agent-link-token', process.env.AGENT_LINK_HOST_TOKEN || '');
const desktopName = process.env.HUB_DESKTOP_NAME || os.hostname();

function llmConfig(): { url: string; key: string; model: string } | null {
  const url = process.env.HUB_LLM_URL || '';
  const key = process.env.HUB_LLM_API_KEY || '';
  const model = process.env.HUB_LLM_MODEL || '';
  return url && key && model ? { url, key, model } : null;
}

function llmDialogue(): LlmDialogue | null {
  const config = llmConfig();
  return config ? new LlmDialogue(new LlmClient({ url: config.url, apiKey: config.key, model: config.model })) : null;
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
function buildConfiguredEntry(config: AgentConfig, fallbackLlm: LlmDialogue | null): AgentEntry {
  const id = String(config.id || '').trim().slice(0, 40);
  const base = {
    id,
    name: String(config.name || id).slice(0, 40),
    icon: String(config.icon || id).slice(0, 200),
    kind: config.kind || 'cmb',
    ...(config.workspace ? { workspace: config.workspace } : {}),
    ...(config.character ? { character: config.character } : {})
  };
  switch (base.kind) {
    case 'cmb': {
      const dialogue = cmbDialogue(String(config.entry || 'desktop'));
      if (dialogue) return { ...base, dialogue, agent: dialogue };
      break;
    }
    case 'dsh-connector': {
      const dialogue = new DshConnectorAdapter(undefined, { workspace: config.workspace });
      return { ...base, dialogue, agent: dialogue };
    }
    case 'dsh-cli': {
      const dialogue = new DshAdapter({ cwd: config.workspace });
      return { ...base, dialogue, agent: dialogue };
    }
  }
  const fallback = fallbackLlm || new EchoDialogue();
  return { ...base, dialogue: fallback, agent: null };
}

/** 未配置 HUB_AGENTS 时保持旧行为：一个 Agent，LLM 直聊 + 桌面后端执行任务。 */
function legacyEntry(): AgentEntry {
  const llm = llmDialogue();
  const cmbReady = process.env.HUB_AGENT === 'cmb' && process.env.CMB_BASE_URL && process.env.CMB_COOKIE && process.env.CMB_CSRF;
  const cmb = cmbReady ? cmbDialogue(process.env.CMB_ENTRY || 'desktop') : null;
  const dialogue: DialogueBackend = cmb || llm || new EchoDialogue();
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
    agent: cmb ? null : agent
  };
}

function buildRegistry(): AgentRegistry {
  const raw = process.env.HUB_AGENTS || '';
  if (raw.trim()) {
    try {
      const list = JSON.parse(raw) as AgentConfig[];
      if (Array.isArray(list) && list.length) {
        const fallbackLlm = llmDialogue();
        const entries = list
          .filter((item) => item && item.id)
          .map((item) => buildConfiguredEntry(item, fallbackLlm));
        if (entries.length) return new AgentRegistry(entries);
      }
    } catch (error) {
      console.warn(`HUB_AGENTS 不是合法 JSON：${(error as Error).message}`);
    }
  }
  return new AgentRegistry([legacyEntry()]);
}

async function main() {
  const registry = buildRegistry();
  const voiceUrl = process.env.VOICE_SERVICE_URL || '';
  const voiceToken = process.env.VOICE_HOST_TOKEN || '';
  const transcriber = voiceUrl && voiceToken ? createVoiceTranscriber(voiceUrl, voiceToken) : null;
  const config = llmConfig();
  const intentLlm = config ? new LlmClient({ url: config.url, apiKey: config.key, model: config.model }) : undefined;
  const chat = new ChatService(registry, transcriber, createRouter(intentLlm));
  const hub = createHubServer({
    dataDir,
    hostToken,
    host,
    port,
    voiceTurn: (text) => chat.voiceTurn(text),
    routeTurn: (text) => chat.routeText(text),
    agents: () => registry.list()
  });
  const info = await hub.start();
  console.log(`agent-hub listening on ${info.baseUrl}`);
  console.log(`data: ${dataDir}`);
  console.log(`agents: ${registry.list().map((item) => `${item.name}(${item.id})`).join(', ')}`);
  console.log(`host token: ${hostToken}`);

  let link: AgentLinkClient | null = null;
  if (linkUrl && linkToken) {
    link = new AgentLinkClient({
      baseUrl: linkUrl,
      hostToken: linkToken,
      cursorFile: path.join(dataDir, 'agent-link-cursor.json'),
      onMessage: (message) => chat.handle(message)
    });
    chat.attach(link);
    link.start();
    try {
      await link.setAgents(registry.list());
    } catch (error) {
      console.warn(`同步 Agent 列表失败：${(error as Error).message}`);
    }
    console.log(`agent-link: ${linkUrl} (${desktopName})`);
  } else {
    console.log('agent-link: disabled (set AGENT_LINK_URL and AGENT_LINK_HOST_TOKEN)');
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      await link?.stop();
      await hub.stop();
      process.exit(0);
    });
  }
}

void main();
