const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function client(respond = request => request.success({ statusCode: 200, data: {} })) {
  let rows = [];
  const requests = [], exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/services/agent-link.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, { exports, uni: {
    getStorageSync: () => rows, setStorageSync: (_key, next) => { rows = next; },
    request: request => { requests.push(request); respond(request); }
  } });
  return { api: exports, requests };
}
const first = { agentId: 'codex', name: '电脑 A', icon: 'codex', baseUrl: 'http://192.168.1.2:34120', token: 'a', pairedAt: 1 };
const second = { ...first, name: '电脑 B', baseUrl: 'http://192.168.1.3:34120', token: 'b' };

test('同名 Agent 在两台桌面之间查找、更新和解绑互不影响', () => {
  const { api } = client();
  api.upsertBinding(first); api.upsertBinding(second);
  assert.equal(api.findBinding('codex'), undefined);
  api.updateBinding('codex', { name: '已修改' }, first.baseUrl);
  assert.equal(api.findBinding('codex', first.baseUrl).name, '已修改');
  assert.equal(api.findBinding('codex', second.baseUrl).name, '电脑 B');
  api.removeBinding('codex', first.baseUrl);
  assert.equal(api.loadBindings().length, 1);
  assert.equal(api.loadBindings()[0].token, 'b');
});

test('公网回退同时用于状态、文件地址和连接通道上报', async () => {
  const { api, requests } = client(request => {
    if (request.url.includes('192.168.')) request.fail({ errMsg: 'NETWORK_ERROR' });
    else request.success({ statusCode: 200, data: {} });
  });
  const binding = { ...first, altBaseUrl: 'https://desktop.example.com' };
  assert.equal(await api.probeBinding(binding), 'online');
  assert.equal(api.bindingConnection(binding), 'public');
  assert.equal(requests[0].header['X-Agent-Link-Transport'], 'lan');
  assert.equal(requests[1].header['X-Agent-Link-Transport'], 'public');
  assert.match(api.fileUrl(binding, 'image-id'), /^https:\/\/desktop.example.com\/api\/files\//);
  await api.sendMessage(binding, '', 'voice-id', { type: 'audio', duration: 8 });
  assert.equal(requests.at(-1).data.duration, 8);
});

test('一台桌面配对失效只清除该令牌的绑定', async () => {
  const { api, requests } = client(request => request.success({ statusCode: 401, data: { error: 'UNAUTHORIZED' } }));
  api.upsertBinding(first); api.upsertBinding(second);
  assert.equal(await api.probeBinding(first), 'invalid');
  assert.equal(api.loadBindings().length, 1);
  assert.equal(api.loadBindings()[0].token, 'b');
  assert.equal(requests.length, 1);
});


test('解绑设备同时清理该电脑的所有好友，不影响另一台电脑', () => {
  const { api } = client();
  api.upsertBinding(first); api.upsertBinding({ ...first, agentId: 'claude' }); api.upsertBinding(second);
  api.removeDesktopBindings(first);
  assert.equal(api.loadBindings().length, 1);
  assert.equal(api.loadBindings()[0].token, 'b');
});

test('旧局域网地址已被占用时，从备用地址恢复原配对并保存新地址', async () => {
  const backup = 'https://desktop.example.com';
  const newLan = 'http://192.168.2.6:34120';
  const { api, requests } = client(request => {
    if (request.url.startsWith(first.baseUrl)) {
      request.success({ statusCode: 401, data: { error: 'UNAUTHORIZED', instance: 'other-desktop' } });
    } else {
      request.success({ statusCode: 200, data: { baseUrl: newLan, altBaseUrl: backup, instance: 'desktop-a' } });
    }
  });
  const binding = { ...first, altBaseUrl: backup, linkInstance: 'desktop-a' };
  api.upsertBinding(binding);
  api.upsertBinding({ ...binding, agentId: 'claude' });
  api.upsertBinding(second);

  assert.equal(await api.probeBinding(binding), 'online');
  assert.deepEqual(requests.map(item => item.url), [first.baseUrl, backup].map(base => base + '/api/link/status'));
  assert.equal(api.bindingKey(api.findBinding('codex', first.baseUrl)), api.bindingKey(first));
  assert.equal(api.findBinding('claude', first.baseUrl).lanBaseUrl, newLan);
  assert.equal(api.findBinding('codex', second.baseUrl).lanBaseUrl, undefined);

  api.upsertBinding({ ...binding, name: '最新名称' });
  api.forgetLinkAddress(binding);
  await api.fetchLinkStatus(binding);
  assert.equal(requests.at(-1).url, newLan + '/api/link/status');
});

test('切网时所有已知地址暂时离线仍保留配对，同一工作台明确撤销时才移除', async () => {
  let revoked = false;
  const backup = 'https://desktop.example.com';
  const { api } = client(request => {
    if (revoked && request.url.startsWith(backup)) {
      request.success({ statusCode: 401, data: { error: 'UNAUTHORIZED', instance: 'desktop-a' } });
    } else request.fail({ errMsg: 'NETWORK_ERROR' });
  });
  const binding = { ...first, altBaseUrl: backup, linkInstance: 'desktop-a' };
  api.upsertBinding(binding);
  assert.equal(await api.probeBinding(binding), 'offline');
  assert.equal(api.loadBindings().length, 1);
  revoked = true;
  assert.equal(await api.probeBinding(binding), 'invalid');
  assert.equal(api.loadBindings().length, 0);
});

test('工作群按配对桌面选择成员，私聊不携带群指派', async () => {
  const {api, requests} = client();
  const group = { ...first, agentId:'@workgroup', name:'工作群' };
  api.upsertBinding(first);
  api.upsertBinding(group);
  await api.sendMessage(group, '看下', 'one', { mentions:['codex'] });
  await api.sendMessage(group, '你好', 'two');
  await api.sendMessage(first, '私聊', 'three');
  assert.equal(requests[0].data.agent,'@workgroup');
  assert.equal(requests[0].data.mentions[0],'codex');
  assert.equal(requests[0].data.text,'看下');
  assert.deepEqual([...requests[1].data.mentions],['@coordinator']);
  assert.equal('mentions' in requests[2].data,false);
  await api.sendMessage(group, '各自检查', 'four', { mentions:['@all'] });
  assert.equal(requests[3].data.mentions[0],'@all');
  assert.equal(api.findBinding('codex',first.baseUrl).name,first.name);
});

test('停止群任务只传回执，响应丢失时不换地址重试',async()=>{
  const {api,requests}=client(request=>request.fail({errMsg:'NETWORK_ERROR'}));
  const group={...first,agentId:'@workgroup',altBaseUrl:'https://desktop.example.com'};
  await assert.rejects(api.stopGroupTask(first,'r1'));
  await assert.rejects(api.stopGroupTask(group,'r2'));
  assert.equal(requests.length,1);
  assert.match(requests[0].url,/\/api\/group\/stop$/);
  assert.deepEqual({...requests[0].data},{receiptId:'r2'});
});

test('从群任务回执查进度使用只读路径及原成员',async()=>{
  const {api,requests}=client();
  await api.sendMessage({...first,agentId:'@workgroup'},'','check',{query:'status',mentions:['a'],receiptId:'specific'});
  assert.equal(requests.length,1);
  assert.match(requests[0].url,/\/api\/query$/);
  assert.equal(requests[0].data.receiptId,'specific');
  assert.deepEqual([...requests[0].data.mentions],['a']);
});

test('App chat and voice routes recover encoded IDs only on the paired desktop', () => {
  const { api } = client();
  const runtime = fs.readFileSync(path.join(__dirname,'../node_modules/@dcloudio/uni-app-plus/dist/uni.runtime.esm.js'),'utf8');
  const encodeRoute = vm.runInNewContext('(' + runtime.match(/function encodeQueryString\(url\) \{[\s\S]*?\n\}/)[0] + ')', {isString: v=>typeof v==='string'});
  for (const agentId of ['@coordinator','@workgroup','codex']) {
    for (const host of [first,second]) api.upsertBinding({...host,agentId});
    const route = encodeRoute('/chat?agentId='+encodeURIComponent(agentId)+'&baseUrl='+encodeURIComponent(second.baseUrl));
    const query = new URL(route,'https://local.test').searchParams;
    const id = query.get('agentId'), base = query.get('baseUrl');
    if (agentId.startsWith('@')) assert.equal(api.findBinding(id,decodeURIComponent(base)),undefined);
    assert.equal(api.findRouteBinding(id,base).token,'b');
    assert.equal(api.findRouteBinding(agentId,first.baseUrl).token,'a');
    assert.equal(api.findRouteBinding(id),undefined);
    assert.equal(api.findRouteBinding(id,'http://other.test'),undefined);
    assert.equal(api.findRouteBinding(id,'%zz'),undefined);
  }
});
