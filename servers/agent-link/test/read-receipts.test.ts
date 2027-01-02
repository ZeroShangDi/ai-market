import { PhoneStore } from '../src/store.js';
import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPhoneLink } from '../src/index.js';

it('inbox delivery is unread until an authenticated host acceptance receipt persists', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-receipts-'));
  const link = createPhoneLink({ dataDir, port: 0, host: '127.0.0.1' });
  try {
    const info = await link.start(), payload = new URL(info.payload);
    const pair = await (await fetch(`${info.baseUrl}/api/pair/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: payload.searchParams.get('c'), secret: payload.searchParams.get('s'), deviceName: 'test' }) })).json();
    const phone = { Authorization: `Bearer ${pair.token}`, 'Content-Type': 'application/json' };
    const host = { Authorization: `Bearer ${info.hostToken}`, 'Content-Type': 'application/json' };
    const sent = await (await fetch(`${info.baseUrl}/api/messages`, { method: 'POST', headers: phone, body: JSON.stringify({ text: 'hello', clientId: 'read-test' }) })).json();
    const inbox = await (await fetch(`${info.baseUrl}/api/host/inbox?after=0`, { headers: host })).json();
    expect(inbox.messages[0].read).toBe(false);
    expect((await fetch(`${info.baseUrl}/api/host/read`, { method: 'POST', headers: phone, body: JSON.stringify({ ids: [sent.id] }) })).status).toBe(401);
    expect(link.messagesAfter(0)[0].read).toBe(false);
    expect((await fetch(`${info.baseUrl}/api/host/read`, { method: 'POST', headers: host, body: JSON.stringify({ ids: [sent.id] }) })).status).toBe(200);
    expect(link.messagesAfter(0)[0].read).toBe(true);
    const restored = new PhoneStore(path.join(dataDir, 'phone-link.json')).load();
    try { expect(restored.after(0)[0].read).toBe(true); } finally { restored.close(); }
  } finally { await link.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
