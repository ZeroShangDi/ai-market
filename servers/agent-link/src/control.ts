import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

interface LinkAddresses { baseUrl?: string; altBaseUrl: string; instance: string }
interface Device { deviceId: string; deviceEpoch: string; capabilities: string[]; connectedAt: number }
interface Command { requestId: string; deviceId: string; deviceEpoch: string; expiresAt: string; call: unknown }
interface RecordEntry { fingerprint: string; promise: Promise<any>; resolve: (result: any) => void; timer?: ReturnType<typeof setTimeout>; result?: any; command: Command }
const result = (status: string, code: string) => ({ status, verified: false, error: { code } });
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;
const validRequestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

/** Generic, authenticated control transport. No action implementation or task planning belongs here. */
export class PhoneControl {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  private socket?: WebSocket;
  private device?: Device;
  private readonly requests = new Map<string, RecordEntry>();
  constructor(
    private readonly authenticate: (request: http.IncomingMessage) => boolean,
    private readonly journalFile: string,
    private readonly addresses: () => LinkAddresses
  ) {
    try {
      for (const row of JSON.parse(fs.readFileSync(journalFile, 'utf8'))) {
        if (!validRequestId(row.requestId) || typeof row.fingerprint !== 'string') continue;
        const value = result('unknown', 'PREVIOUS_EXECUTION_UNCONFIRMED');
        this.requests.set(row.requestId, { fingerprint: row.fingerprint, promise: Promise.resolve(value), resolve: () => {}, result: value, command: { requestId: row.requestId } as Command });
      }
    } catch (error: any) { if (error.code !== 'ENOENT') throw new Error('CONTROL_JOURNAL_UNREADABLE'); }
  }
  private checkpoint() {
    fs.mkdirSync(path.dirname(this.journalFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.journalFile + '.tmp', JSON.stringify([...this.requests.values()].map(entry => ({ requestId: entry.command.requestId, fingerprint: entry.fingerprint }))), { mode: 0o600 });
    fs.renameSync(this.journalFile + '.tmp', this.journalFile);
  }

  upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.authenticate(req)) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    this.wss.handleUpgrade(req, socket, head, ws => this.connect(ws));
  }
  status() { return { connected: Boolean(this.socket && this.device), device: this.device || null }; }
  publishAddresses() {
    if (this.device && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'addresses', addresses: this.addresses() }));
    }
  }

  private connect(ws: WebSocket) {
    this.disconnect('CONNECTION_REPLACED');
    this.socket = ws;
    const helloTimer = setTimeout(() => ws.close(1008, 'HELLO_REQUIRED'), 5000);
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const heartbeat = setInterval(() => { if (!alive) { ws.terminate(); return; } alive = false; if (ws.readyState === WebSocket.OPEN) ws.ping(); }, 20000);
    ws.on('error', () => { /* Close event owns pending requests. */ });
    ws.on('close', () => {
      clearTimeout(helloTimer); clearInterval(heartbeat);
      if (this.socket === ws) this.disconnect('PHONE_DISCONNECTED');
    });
    ws.on('message', bytes => {
      if (this.socket !== ws) return;
      let message: any;
      try { message = JSON.parse(bytes.toString()); } catch { ws.close(1008, 'INVALID_JSON'); return; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) { ws.close(1008, 'INVALID_MESSAGE'); return; }
      if (!this.device) {
        if (message.type !== 'hello' || !identifier(message.deviceId) || !identifier(message.epoch) || !Array.isArray(message.capabilities) || message.capabilities.length > 100 || message.capabilities.some((v: unknown) => !identifier(v))) { ws.close(1008, 'INVALID_HELLO'); return; }
        clearTimeout(helloTimer);
        this.device = { deviceId: message.deviceId, deviceEpoch: message.epoch, capabilities: message.capabilities, connectedAt: Date.now() };
        ws.send(JSON.stringify({ type: 'ready', deviceId: message.deviceId, deviceEpoch: message.epoch, addresses: this.addresses() }));
        return;
      }
      if (message.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (message.type === 'result' && message.deviceEpoch === this.device.deviceEpoch && validRequestId(message.requestId)) {
        const entry = this.requests.get(message.requestId);
        if (!entry || entry.result || entry.command.deviceEpoch !== message.deviceEpoch) return;
        if (!message.result || !['completed', 'dispatched', 'failed', 'unknown'].includes(message.result.status)) { this.finish(entry, result('unknown', 'INVALID_PHONE_RESULT')); return; }
        this.finish(entry, { ...message.result, verified: false });
      }
    });
  }
  private finish(entry: RecordEntry, value: any) {
    if (entry.result) return;
    clearTimeout(entry.timer); entry.result = value; entry.resolve(value); entry.resolve = () => {};
    // Keep deduplication IDs, but bound retained screen/body data across settled receipts.
    entry.command.call = undefined;
    let retained = 0;
    for (const cached of [...this.requests.values()].reverse()) {
      if (!cached.result) continue;
      const bytes = Buffer.byteLength(JSON.stringify(cached.result));
      if (retained + bytes > 4 * 1024 * 1024) {
        cached.result = result('unknown', 'RECEIPT_DATA_EVICTED');
        cached.promise = Promise.resolve(cached.result);
      } else retained += bytes;
    }
  }
  execute(input: any): Promise<any> {
    if (!input || !validRequestId(input.requestId) || !identifier(input.deviceId) || !identifier(input.deviceEpoch) || typeof input.expiresAt !== 'string' || !input.call || typeof input.call !== 'object') return Promise.resolve(result('failed', 'INVALID_REQUEST'));
    const expires = Date.parse(input.expiresAt);
    if (!Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + 60000) return Promise.resolve(result('failed', 'INVALID_EXPIRY'));
    const command: Command = { requestId: input.requestId, deviceId: input.deviceId, deviceEpoch: input.deviceEpoch, expiresAt: input.expiresAt, call: input.call };
    const encoded = JSON.stringify(command);
    if (Buffer.byteLength(encoded) > 64 * 1024) return Promise.resolve(result('failed', 'COMMAND_TOO_LARGE'));
    const fingerprint = createHash('sha256').update(encoded).digest('hex');
    const previous = this.requests.get(command.requestId);
    if (previous) return previous.fingerprint === fingerprint ? previous.promise : Promise.resolve(result('failed', 'REQUEST_CONFLICT'));
    if (!this.device || !this.socket || this.socket.readyState !== WebSocket.OPEN) return Promise.resolve(result('failed', 'PHONE_OFFLINE'));
    if (this.device.deviceId !== command.deviceId || this.device.deviceEpoch !== command.deviceEpoch) return Promise.resolve(result('failed', 'STALE_DEVICE_EPOCH'));
    if ([...this.requests.values()].filter(entry => !entry.result).length >= 16) return Promise.resolve(result('failed', 'CONTROL_BUSY'));
    // Keep all accepted IDs for this service lifetime. Never evict an ID and silently replay it.
    if (this.requests.size >= 10000) return Promise.resolve(result('failed', 'RECEIPT_CAPACITY'));
    let resolve!: (value: any) => void;
    const promise = new Promise<any>(done => { resolve = done; });
    const entry: RecordEntry = { fingerprint, promise, resolve, command };
    this.requests.set(command.requestId, entry);
    try { this.checkpoint(); } catch { this.requests.delete(command.requestId); return Promise.resolve(result('failed', 'CONTROL_JOURNAL_FAILED')); }
    entry.timer = setTimeout(() => {
      this.sendCancel(command.requestId, command.deviceEpoch);
      this.finish(entry, result('unknown', 'CONTROL_TIMEOUT'));
    }, expires - Date.now());
    this.socket.send(JSON.stringify({ type: 'execute', requestId: command.requestId, deviceId: command.deviceId, deviceEpoch: command.deviceEpoch, expiresAt: command.expiresAt, call: command.call }), error => { if (error) this.finish(entry, result('unknown', 'DELIVERY_UNCONFIRMED')); });
    return promise;
  }
  private sendCancel(requestId: string, deviceEpoch: string) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'cancel', requestId, deviceEpoch }));
  }
  cancel(requestId: unknown) {
    if (!validRequestId(requestId)) return { ok: false, error: 'INVALID_REQUEST' };
    const entry = this.requests.get(requestId);
    if (!entry) return { ok: false, error: 'REQUEST_NOT_FOUND' };
    if (entry.result) return { ok: true, settled: true, result: entry.result };
    this.sendCancel(requestId, entry.command.deviceEpoch);
    // Cancellation is a request; the phone must confirm the actual queued/in-flight outcome.
    return { ok: true, settled: false };
  }
  disconnect(code = 'PAIRING_REVOKED') {
    const ws = this.socket; this.socket = undefined; this.device = undefined;
    for (const entry of this.requests.values()) if (!entry.result) this.finish(entry, result('unknown', code));
    if (ws) ws.close(1000, code);
  }
  close() { this.disconnect('SERVER_STOPPED'); for (const ws of this.wss.clients) ws.terminate(); this.wss.close(); }
}
