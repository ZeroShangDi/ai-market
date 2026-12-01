import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPhoneLink } from '../src/index.js';

it('audio seconds survive phone and host message persistence, invalid values stay absent', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-duration-'));
  const link = createPhoneLink({ dataDir, agentName: 'dsh', port: 0, host: '127.0.0.1' });
  try {
    const started = await link.start();
    const payload = new URL(started.payload);
    const pair = await (await fetch(`${started.baseUrl}/api/pair/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: payload.searchParams.get('c'), secret: payload.searchParams.get('s'), deviceName: 'test' })
    })).json();
    for (const [index, duration] of [2.4, -1, '3', 100000].entries()) {
      const response = await fetch(`${started.baseUrl}/api/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${pair.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'audio', type: 'audio', duration, clientId: `audio-${index}` })
      });
      expect(response.status).toBe(200);
    }
    const host = await fetch(`${started.baseUrl}/api/host/send`, {
      method: 'POST', headers: { Authorization: `Bearer ${started.hostToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'reply audio', type: 'audio', duration: 5.2 })
    });
    expect(host.status).toBe(200);
    const rows = await (await fetch(`${started.baseUrl}/api/messages?after=0`, { headers: { Authorization: `Bearer ${pair.token}` } })).json();
    expect(rows.messages.map((item: { duration?: number }) => item.duration)).toEqual([3, undefined, undefined, undefined, 6]);
    const savedFiles = fs.readdirSync(dataDir).filter(name => name.endsWith('.json'));
    const stored = savedFiles.map(name => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'))).find(item => item.messages);
    expect(stored.messages[0].duration).toBe(3);
  } finally {
    await link.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
