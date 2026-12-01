import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createPhoneLink } from '../src/index.js';

function nextFrame(ws: WebSocket) {
  return new Promise<any>((resolve, reject) => {
    const onClose = () => reject(new Error('Control socket closed before the expected frame'));
    ws.once('close', onClose);
    ws.once('message', bytes => {
      ws.off('close', onClose);
      resolve(JSON.parse(bytes.toString()));
    });
  });
}

async function connect(base: string, token: string, epoch: string) {
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/api/control/socket', {
    headers: { Authorization: `Bearer ${token}` }
  });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const ready = nextFrame(socket);
  socket.send(JSON.stringify({ type: 'hello', deviceId: 'phone', epoch, capabilities: ['observe'] }));
  return { socket, ready: await ready };
}

it('advertises the new LAN address to a connected phone and permits reconnect through the existing backup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-roaming-'));
  let address = '192.168.27.152';
  const interfaces = vi.spyOn(os, 'networkInterfaces').mockImplementation(() => ({
    test: [{ address, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: `${address}/24` }]
  }));
  // Bind a stable TCP relay independently of the changing advertised LAN address.
  let servicePort = 0;
  const relay = net.createServer(client => {
    const service = net.connect(servicePort, '127.0.0.1');
    client.on('error', () => service.destroy());
    service.on('error', () => client.destroy());
    client.on('close', () => service.destroy());
    service.on('close', () => client.destroy());
    client.pipe(service).pipe(client);
  });
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
  const backup = `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}`;
  const link = createPhoneLink({ dataDir: dir, port: 0, publicUrl: backup });
  try {
    const initial = await link.start();
    servicePort = initial.port;
    const code = new URL(initial.payload).searchParams;
    const claim = await fetch(backup + '/api/pair/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code.get('c'), secret: code.get('s'), deviceName: 'test-phone' })
    });
    expect(claim.status).toBe(200);
    const { token } = await claim.json();
    const first = await connect(backup, token, 'first');
    expect(first.ready.addresses.baseUrl).toBe(initial.baseUrl);
    expect(first.ready.addresses.altBaseUrl).toBe(backup);

    const pushed = nextFrame(first.socket);
    address = '192.168.31.99';
    expect((await link.status()).baseUrl).toBe(`http://${address}:${initial.port}`);
    expect(await pushed).toMatchObject({
      type: 'addresses', addresses: { baseUrl: `http://${address}:${initial.port}`, instance: initial.instance }
    });
    const pong = nextFrame(first.socket);
    first.socket.send(JSON.stringify({ type: 'ping' }));
    expect(await pong).toEqual({ type: 'pong' });
    first.socket.terminate();

    address = '192.168.31.100';
    const second = await connect(backup, token, 'second');
    expect(second.ready).toMatchObject({
      type: 'ready', deviceEpoch: 'second', addresses: { baseUrl: `http://${address}:${initial.port}` }
    });
    const result = await fetch(backup + '/api/link/status', { headers: { Authorization: `Bearer ${token}` } });
    expect(await result.json()).toMatchObject({ baseUrl: `http://${address}:${initial.port}`, paired: true });
  } finally {
    await link.stop();
    await new Promise<void>(resolve => relay.close(() => resolve()));
    interfaces.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
