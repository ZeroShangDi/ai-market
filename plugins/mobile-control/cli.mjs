#!/usr/bin/env node
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2), command = args.shift() || 'status';
const value = flag => { const i = args.indexOf(`--${flag}`); return i >= 0 ? args[i + 1] : undefined; };
const configFile = value('config') || process.env.MOBILE_CONTROL_CONFIG;
if (!configFile) throw new Error('请用 --config 指定本机私有配置，包含 baseUrl 与 hostToken 或 tokenFile');
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const token = config.tokenFile ? fs.readFileSync(config.tokenFile, 'utf8').trim() : config.hostToken;
if (!token || !/^https?:\/\//.test(config.baseUrl || '')) throw new Error('控制服务配置不完整');
const base = config.baseUrl.replace(/\/+$/, '');
async function request(endpoint, body) {
 const response = await fetch(base + '/api/host/control/' + endpoint, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(65000) });
 if (!response.ok) throw new Error(`控制请求失败 HTTP ${response.status}`);
 return response.json();
}
if (command === 'status') console.log(JSON.stringify(await request('status'), null, 2));
else if (command === 'cancel') console.log(JSON.stringify(await request('cancel', { requestId: value('request-id') }), null, 2));
else if (command === 'execute') {
 const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
 const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
 const status = await request('status');
 if (!status.connected || !status.device) throw new Error('手机控制未连接，请在已配对手机上显式开启控制');
 const envelope = { requestId: input.requestId || randomUUID(), deviceId: input.deviceId || status.device.deviceId, deviceEpoch: input.deviceEpoch || status.device.deviceEpoch, expiresAt: input.expiresAt || new Date(Date.now() + 30000).toISOString(), call: input.call || input };
 console.log(JSON.stringify({ requestId: envelope.requestId, ...await request('execute', envelope) }, null, 2));
} else throw new Error('支持 status、execute、cancel');
