#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { createPhoneLink } from '../dist/index.js';
import startupConfig from './startup-config.cjs';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const name = arg('name', 'dsh');
const port = Number(arg('port', '34120'));
const host = arg('host', '0.0.0.0');
const dataDir = arg('data-dir', path.join(os.homedir(), '.dsh', 'agent-link'));
const hostToken = arg('host-token', process.env.AGENT_LINK_HOST_TOKEN || undefined);
const voiceUrl = arg('voice-url', process.env.VOICE_PUBLIC_URL || '');
const voiceHostToken = arg('voice-host-token', process.env.VOICE_HOST_TOKEN || '');
const voiceLocalPort = Number(arg('voice-local-port', '0'));
const echo = process.argv.includes('--echo');
const publicUrl = arg('public-url', process.env.AGENT_LINK_PUBLIC_URL || '');
const desktopName = arg('desktop-name', process.env.AGENT_LINK_DESKTOP_NAME || 'AI Market Workbench');
let agents;
if (process.argv.includes('--agents-stdin')) {
  try { agents = await startupConfig.readAgentConfig(); }
  catch (error) { console.error(error.message); process.exit(1); }
} else try {
  const raw = arg('agents', process.env.AGENT_LINK_AGENTS || '');
  if (raw) agents = JSON.parse(raw);
} catch {
  console.warn('[agent-link] --agents 不是合法 JSON，回退到单个 Agent');
}

const link = createPhoneLink({
  dataDir,
  hostToken,
  voiceUrl,
  voiceLocalPort,
  voiceHostToken,
  agentName: name,
  desktopName,
  agents,
  publicUrl,
  port,
  host,
  log: (_level, message) => {
    if (/^workbench-(agents|binding|network):/.test(message)) console.log(message);
  },
  onMessage: async (message) => {
    console.log(`[agent-link] 收到手机消息 #${message.seq}: ${JSON.stringify(message.text)}`);
    if (echo) link.send(`收到：${message.text}`);
  }
});

const info = await link.start();
const pairing = await link.status();
console.log('配对页:', info.localUrl);
console.log('扫码内容:', info.payload);
console.log('局域网地址:', info.baseUrl);
if (info.altBaseUrl) console.log('外网地址:', info.altBaseUrl);
console.log('Agent:', info.agents.map((item) => `${item.name}(${item.id})`).join(', '));
console.log('数据目录:', dataDir);
console.log('host token:', info.hostToken);
console.log('info:', JSON.stringify({
  baseUrl: info.baseUrl,
  altBaseUrl: info.altBaseUrl || '',
  instance: info.instance,
  code: info.code,
  expiresAt: info.expiresAt,
  payload: info.payload,
  qr: info.qr,
  agents: info.agents,
  paired: pairing.paired,
  device: pairing.device
}));
if (echo) console.log('模式: echo（仅联调，不代表真实 Agent）');

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await link.stop();
    process.exit(0);
  });
}
