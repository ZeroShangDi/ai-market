#!/usr/bin/env node
// Live transport + actual compiled update core. Does not request a device installation.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { inspectApk } from '../tools/app-update/release.mjs';

const [envFile, baseline, project = 'applications/call-phone-uni', previousManifest] = process.argv.slice(2);
if (!envFile || !baseline) throw new Error('用法：node scripts/smoke-app-update.mjs client.env 原正式包.apk');
const settings = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter(line => line.includes('=')).map(line => { const i=line.indexOf('='); return [line.slice(0,i),line.slice(i+1)]; }));
const root = path.resolve(project);
const modules = new Map(), storage = new Map();
const require = createRequire(root + '/package.json'), ts = require('typescript');
const signatureKey = createPublicKey({ key: Buffer.from(settings.VITE_UPDATE_PUBLIC_KEY, 'base64'), type: 'spki', format: 'der' });
const verifySignature = (payload, signature) => verify('RSA-SHA256', Buffer.from(payload), signatureKey, Buffer.from(signature, 'base64'));
function load(name) {
  if (modules.has(name)) return modules.get(name);
  const exports = {};
  modules.set(name, exports);
  const code = ts.transpileModule(readFileSync(root + '/src/modules/app-update/' + name + '.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  vm.runInNewContext(code, { exports, require: id => { if (id !== './core') throw new Error('Unexpected import'); return load('core'); }, AbortController, Error, console, uni: { getStorageSync: key => storage.get(key), setStorageSync: (key,value) => storage.set(key,value), request(options) {
    const controller = new AbortController();
    fetch(options.url, { signal: controller.signal, redirect: 'error' }).then(async response => options.success({ statusCode: response.status, data: await response.json() })).catch(options.fail).finally(options.complete);
    return { abort: () => controller.abort() };
  } } });
  return exports;
}
const { createSignedReleaseSource } = load('source'), { createUpdateService } = load('core');
const source = createSignedReleaseSource(settings.VITE_UPDATE_MANIFEST_URL, settings.VITE_UPDATE_DOWNLOAD_ORIGINS.split(','), verifySignature, (settings.VITE_UPDATE_LAN_ORIGINS || '').split(','));
function installedMetadata(file) {
  const entries = execFileSync('unzip', ['-Z', '-1', file], { encoding: 'utf8' }).split('\n');
  const manifests = entries.filter(name => /^assets\/apps\/[^/]+\/www\/manifest.json$/.test(name));
  assert.equal(manifests.length, 1, 'APK 必须包含唯一应用资源清单');
  const runtime = JSON.parse(execFileSync('unzip', ['-p', file, manifests[0]], { encoding: 'utf8' }));
  assert.ok(runtime.id && manifests[0].includes('/' + runtime.id + '/'));
  return { ...inspectApk(file), appId: runtime.id };
}
const old = installedMetadata(baseline);
if (previousManifest) {
  // Restore the trust record from an authentic historical receipt, including expired ones.
  const {payload, signature} = JSON.parse(readFileSync(previousManifest, 'utf8'));
  assert.ok(verifySignature(payload, signature));
  const {target, sequence, schemaVersion, release} = JSON.parse(payload);
  assert.equal(schemaVersion, 2);
  assert.deepEqual(target, {appId:old.appId, packageName:old.packageName, platform:'android',
    architecture:old.architecture, channel:settings.VITE_UPDATE_CHANNEL || 'stable'});
  const key = 'release.trust.' + encodeURIComponent([target.appId,target.packageName,target.platform,target.architecture,target.channel].join('|'));
  storage.set(key, { sequence, signature, versionCode:release.versionCode });
  console.log('历史清单序号', sequence);
}
const release = await source.latest({ ...old, platform: 'android', channel: settings.VITE_UPDATE_CHANNEL || 'stable', baseVersionCode: old.versionCode }, new AbortController().signal);
assert.ok(release);
const temp = mkdtempSync(path.join(os.tmpdir(), 'update-live-'));
try {
  let downloadedMetadata;
  // Read APK identity and client channel independently of the remote release.
  // This remains a transport/core smoke, not a phone Native.js bridge test.
  const identity = metadata => ({ ...metadata, platform: 'android', channel: settings.VITE_UPDATE_CHANNEL || 'stable', baseVersionCode: metadata.versionCode });
  const adapter = {
    identity: async () => identity(old),
    async download(value, signal, progress) {
      const controller = new AbortController(), abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      try {
        const response = await fetch(value.artifact.url, { signal: controller.signal, redirect: 'error' });
        assert.equal(response.status, 200); assert.equal(Number(response.headers.get('content-length')), value.artifact.bytes);
        const body = Buffer.from(await response.arrayBuffer());
        assert.equal(createHash('sha256').update(body).digest('hex'), value.artifact.sha256);
        const file = path.join(temp, 'download.apk'); writeFileSync(file, body); progress(100); return file;
      } finally { signal.removeEventListener('abort', abort); }
    },
    async verify(file, value) {
      downloadedMetadata = installedMetadata(file);
      assert.deepEqual(downloadedMetadata.certificates, old.certificates);
      assert.equal(downloadedMetadata.packageName, value.artifact.packageName);
      assert.equal(downloadedMetadata.versionCode, value.versionCode);
      return true;
    },
    install: async () => { throw new Error('本检查不会调用手机系统安装'); }, cleanup: async () => {},
  };
  const service = createUpdateService(source, adapter);
  await service.check(); assert.equal(service.getState().status, 'available');
  await service.download(); assert.equal(service.getState().status, 'readyToInstall', JSON.stringify(service.getState()));
  const response = await fetch(release.artifact.url, { headers: { Range: 'bytes=0-31' }, redirect: 'error' });
  assert.equal(response.status, 206); assert.equal((await response.arrayBuffer()).byteLength, 32);
  const head = await fetch(release.artifact.url, { method: 'HEAD', redirect: 'error' });
  assert.equal(head.status, 200); assert.equal(Number(head.headers.get('content-length')), release.artifact.bytes);
  const current = createUpdateService(source, { ...adapter, identity: async () => identity(downloadedMetadata) });
  await current.check(); assert.equal(current.getState().status, 'upToDate');
  console.log(JSON.stringify({ clientProject: project, checkUrl: settings.VITE_UPDATE_MANIFEST_URL, oldVersion: old.versionName, newVersion: release.versionName, bytes: release.artifact.bytes, sha256: release.artifact.sha256, anonymousSignedManifest: true, downloadVerified: true, sameCertificate: true, rangeAndHead: true, oldVersionState: 'available', installedVersionState: 'upToDate', androidInstallation: '待真机确认' }, null, 2));
} finally { rmSync(temp, { recursive: true, force: true }); }
